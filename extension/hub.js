'use strict';
/*
	The sync helper.

	A small background program that the VS Code extension starts. It runs `rojo serve`
	for your projects, each on its own port, and tells the VS Code extension and the
	Studio plugin what is running.

	Safety rules this file keeps:
	  1. It listens on 127.0.0.1 only, so nothing outside this PC can reach it.
	  2. It only answers requests addressed to localhost (blocks DNS rebinding) and
	     refuses requests that come from a web page on another site.
	  3. Requests never carry a path or a command. They carry a project id, and the id
	     has to match a project from projects.json, a file only programs on this PC write.
	  4. The one program it ever starts is `rojo serve <project file> --port <port>`,
	     started without a shell, so nothing in a request can become a command.
	  5. Without the secret token (kept in hub.json in your user folder), a caller can
	     only list projects and start one. Stopping, logs and shutdown need the token.
	  6. It does not start with Windows and it exits by itself, stopping every server
	     it started, shortly after the last VS Code window closes.
*/

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const common = require('./common');

const HOST = '127.0.0.1';
const HUB_PORT = common.HUB_PORT;
const ROJO = process.env.AEROSYNC_ROJO || 'rojo';

const MAX_BODY_BYTES = 4096;
const WINDOW_TIMEOUT_MS = Number(process.env.AEROSYNC_WINDOW_TIMEOUT_MS) || 40000;
const IDLE_EXIT_MS = Number(process.env.AEROSYNC_IDLE_EXIT_MS) || 30000;
const BOOT_GRACE_MS = Number(process.env.AEROSYNC_BOOT_GRACE_MS) || 90000;
const READY_TIMEOUT_MS = 30000;
const LOG_LINES = 200;
const TICK_MS = Number(process.env.AEROSYNC_TICK_MS) || 5000;

const token = crypto.randomBytes(32).toString('hex');
const startedAt = Date.now();

const servers = new Map(); // project id -> running entry
const lastErrors = new Map(); // project id -> why it last stopped by itself
const windows = new Map(); // VS Code window id -> last heartbeat time

let noWindowsSince = startedAt + BOOT_GRACE_MS - IDLE_EXIT_MS;
let shuttingDown = false;

// ---------------------------------------------------------------- logging

const logFile = path.join(common.dataDir(), 'hub.log');

function log(message) {
	const line = `${new Date().toISOString()} ${message}\n`;
	try {
		fs.appendFileSync(logFile, line);
	} catch (err) {
		// Logging must never take the helper down.
	}
}

function prepareLog() {
	try {
		fs.mkdirSync(common.dataDir(), { recursive: true });
		if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) {
			fs.writeFileSync(logFile, '');
		}
	} catch (err) {
		// ignore
	}
}

// ---------------------------------------------------------------- registry

let registryCache = null;
let registryCacheAt = 0;
let registryStamp = '';

function registryFileStamp() {
	try {
		const stat = fs.statSync(common.registryFile());
		return `${stat.mtimeMs}:${stat.size}`;
	} catch (err) {
		return 'missing';
	}
}

// Known projects come from projects.json only. The VS Code extension writes that
// file straight to disk; there is no HTTP route that adds a project.
function getProjects(force) {
	const now = Date.now();
	const stamp = registryFileStamp();
	if (!force && registryCache && stamp === registryStamp && now - registryCacheAt < 2000) {
		return registryCache;
	}
	registryStamp = stamp;

	const registry = common.readJson(common.registryFile(), {});
	const files = new Set();

	for (const file of Array.isArray(registry.files) ? registry.files : []) {
		if (common.isProjectFile(file)) {
			files.add(path.resolve(file));
		}
	}

	for (const root of Array.isArray(registry.roots) ? registry.roots : []) {
		if (typeof root !== 'string' || !path.isAbsolute(root)) {
			continue;
		}
		try {
			for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
				if (!entry.isDirectory()) {
					continue;
				}
				const file = path.join(root, entry.name, 'default.project.json');
				if (fs.existsSync(file)) {
					files.add(file);
				}
			}
		} catch (err) {
			// A missing or unreadable folder just contributes nothing.
		}
	}

	const projects = new Map();
	for (const file of files) {
		if (!fs.existsSync(file)) {
			continue;
		}
		const id = common.projectId(file);
		projects.set(id, {
			id,
			file,
			dir: path.dirname(file),
			name: common.readProjectName(file),
			folder: path.basename(path.dirname(file)),
		});
	}

	registryCache = projects;
	registryCacheAt = now;
	return projects;
}

function describe(project, entry) {
	return {
		id: project.id,
		name: project.name,
		folder: project.folder,
		state: entry ? entry.state : 'stopped',
		port: entry ? entry.port : null,
		startedBy: entry ? (entry.owner === 'studio' ? 'studio' : 'vscode') : null,
		lastError: lastErrors.get(project.id) || null,
	};
}

function listProjects() {
	const projects = getProjects();
	const out = [];
	for (const project of projects.values()) {
		out.push(describe(project, servers.get(project.id)));
	}
	for (const entry of servers.values()) {
		if (!projects.has(entry.id)) {
			out.push(describe(entry, entry));
		}
	}
	out.sort((a, b) => a.name.localeCompare(b.name) || a.folder.localeCompare(b.folder));
	return out;
}

// ---------------------------------------------------------------- rojo servers

function httpError(status, message) {
	const err = new Error(message);
	err.status = status;
	return err;
}

function canListen(port) {
	return new Promise((resolve) => {
		const probe = net.createServer();
		probe.once('error', () => resolve(false));
		probe.listen(port, HOST, () => probe.close(() => resolve(true)));
	});
}

async function findFreePort() {
	const taken = new Set();
	for (const entry of servers.values()) {
		taken.add(entry.port);
	}
	for (let port = common.PORT_MIN; port <= common.PORT_MAX; port++) {
		if (!taken.has(port) && (await canListen(port))) {
			return port;
		}
	}
	throw httpError(503, `No free port between ${common.PORT_MIN} and ${common.PORT_MAX}.`);
}

function pushLog(entry, chunk) {
	for (const line of String(chunk).split(/\r?\n/)) {
		if (line.trim() !== '') {
			entry.log.push(line);
		}
	}
	if (entry.log.length > LOG_LINES) {
		entry.log.splice(0, entry.log.length - LOG_LINES);
	}
}

function tail(entry, count) {
	return entry.log.slice(-count).join('\n');
}

function probeRojo(port) {
	return new Promise((resolve) => {
		const req = http.get({ host: HOST, port, path: '/api/rojo', timeout: 1500 }, (res) => {
			res.resume();
			resolve(res.statusCode === 200);
		});
		req.on('timeout', () => req.destroy());
		req.on('error', () => resolve(false));
	});
}

async function waitUntilReady(entry) {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (servers.get(entry.id) !== entry) {
			throw new Error('stopped');
		}
		if (await probeRojo(entry.port)) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error('Rojo did not answer within 30 seconds.');
}

function killTree(child) {
	if (!child || !child.pid) {
		return;
	}
	if (process.platform === 'win32') {
		// aftman and rokit start the real rojo.exe as a child of a small launcher,
		// so the whole process tree has to go. Fixed arguments, no shell.
		const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
			windowsHide: true,
			stdio: 'ignore',
		});
		killer.on('error', () => {
			try {
				child.kill();
			} catch (err) {
				// already gone
			}
		});
	} else {
		try {
			child.kill('SIGTERM');
		} catch (err) {
			// already gone
		}
	}
}

function spawnServer(project, port, owner) {
	const entry = {
		id: project.id,
		name: project.name,
		folder: project.folder,
		port,
		owner,
		state: 'starting',
		stopping: false,
		log: [],
		child: null,
		exited: null,
		ready: null,
	};

	// The only command this program ever runs. Every argument is ours: the file name
	// comes from the registry and the port from findFreePort. shell:false means none
	// of it is interpreted by a command line.
	const child = spawn(ROJO, ['serve', path.basename(project.file), '--port', String(port), '--color', 'never'], {
		cwd: project.dir,
		shell: false,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'],
	});

	entry.child = child;
	servers.set(entry.id, entry);
	lastErrors.delete(entry.id);
	log(`start ${entry.name} on ${port} (asked by ${owner === 'studio' ? 'studio' : 'vscode'})`);

	child.stdout.on('data', (chunk) => pushLog(entry, chunk));
	child.stderr.on('data', (chunk) => pushLog(entry, chunk));

	let settled = false;
	let resolveExit;
	entry.exited = new Promise((resolve) => {
		resolveExit = resolve;
	});

	entry.ready = new Promise((resolve, reject) => {
		const fail = (message) => {
			if (servers.get(entry.id) === entry) {
				servers.delete(entry.id);
			}
			if (!entry.stopping) {
				lastErrors.set(entry.id, message);
			}
			if (!settled) {
				settled = true;
				reject(httpError(500, message));
			}
		};

		child.once('error', (err) => {
			const message =
				err.code === 'ENOENT'
					? "Couldn't find the 'rojo' program. Is Rojo installed (aftman or rokit)?"
					: `Couldn't start Rojo: ${err.message}`;
			log(`error ${entry.name}: ${message}`);
			fail(message);
			resolveExit();
		});

		child.once('exit', (code) => {
			log(`exit ${entry.name} (code ${code})`);
			const wasReady = settled;
			const output = tail(entry, 6);
			if (entry.stopping) {
				fail('Stopped.');
				lastErrors.delete(entry.id);
			} else if (wasReady) {
				fail(`Rojo stopped by itself (exit code ${code}).${output ? '\n' + output : ''}`);
			} else {
				fail(`Rojo could not start (exit code ${code}).${output ? '\n' + output : ''}`);
			}
			resolveExit();
		});

		waitUntilReady(entry).then(
			() => {
				if (!settled) {
					settled = true;
					entry.state = 'running';
					resolve(entry);
				}
			},
			(err) => {
				if (!settled) {
					killTree(child);
					fail(err.message);
				}
			}
		);
	});
	entry.ready.catch(() => {});

	return entry;
}

// Port picking and spawning happen one at a time so two starts can't grab the same port.
let allocChain = Promise.resolve();
function withAllocLock(fn) {
	const run = allocChain.then(fn, fn);
	allocChain = run.catch(() => {});
	return run;
}

async function startProject(id, owner) {
	const entry = await withAllocLock(async () => {
		const existing = servers.get(id);
		if (existing) {
			return existing;
		}
		// Re-read the list from disk before giving up on an id: the project may have
		// been opened in VS Code a moment ago.
		const project = getProjects().get(id) || getProjects(true).get(id);
		if (!project) {
			throw httpError(404, 'Unknown project.');
		}
		const port = await findFreePort();
		return spawnServer(project, port, owner);
	});
	await entry.ready;
	return entry;
}

async function stopProject(id) {
	const entry = servers.get(id);
	if (!entry) {
		return false;
	}
	entry.stopping = true;
	killTree(entry.child);
	await Promise.race([entry.exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
	if (servers.get(id) === entry) {
		servers.delete(id);
	}
	return true;
}

async function stopAll() {
	await Promise.all([...servers.keys()].map((id) => stopProject(id)));
}

// ---------------------------------------------------------------- VS Code windows

function touchWindow(windowId) {
	windows.set(windowId, Date.now());
}

function releaseWindow(windowId) {
	windows.delete(windowId);
	for (const entry of [...servers.values()]) {
		if (entry.owner === `vscode:${windowId}`) {
			stopProject(entry.id);
		}
	}
}

let lastTick = Date.now();
function tick() {
	const now = Date.now();

	// After the PC sleeps, every heartbeat looks old. Give the windows a fresh start
	// instead of treating them as closed.
	if (now - lastTick > TICK_MS * 4) {
		for (const windowId of windows.keys()) {
			windows.set(windowId, now);
		}
		noWindowsSince = now;
	}
	lastTick = now;

	for (const [windowId, seen] of [...windows]) {
		if (now - seen > WINDOW_TIMEOUT_MS) {
			log(`window ${windowId.slice(0, 8)} went away`);
			releaseWindow(windowId);
		}
	}

	if (windows.size > 0) {
		noWindowsSince = now;
		return;
	}
	if (now - noWindowsSince > IDLE_EXIT_MS) {
		shutdown('no VS Code windows left');
	}
}

// ---------------------------------------------------------------- HTTP

function send(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(text),
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
	});
	res.end(text);
}

function isLoopback(address) {
	return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isAllowedHost(host) {
	return host === `localhost:${HUB_PORT}` || host === `127.0.0.1:${HUB_PORT}` || host === `[::1]:${HUB_PORT}`;
}

// Studio and VS Code send no Origin header. Browsers always do for cross-site
// requests, so any Origin that is not this PC itself is turned away.
function isAllowedOrigin(origin) {
	if (origin === undefined) {
		return true;
	}
	try {
		const url = new URL(origin);
		return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
	} catch (err) {
		return false;
	}
}

function hasToken(req) {
	const given = req.headers['x-aerosync-token'];
	if (typeof given !== 'string' || given.length !== token.length) {
		return false;
	}
	return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
}

function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const type = String(req.headers['content-type'] || '').toLowerCase();
		if (!type.startsWith('application/json')) {
			reject(httpError(415, 'Send JSON.'));
			req.resume();
			return;
		}
		let size = 0;
		const chunks = [];
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(httpError(413, 'Request too large.'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			try {
				const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
				if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
					throw new Error('not an object');
				}
				resolve(parsed);
			} catch (err) {
				reject(httpError(400, 'Invalid JSON.'));
			}
		});
		req.on('error', () => reject(httpError(400, 'Bad request.')));
	});
}

function validId(value) {
	return typeof value === 'string' && /^[a-f0-9]{12}$/.test(value);
}

function validWindow(value) {
	return typeof value === 'string' && /^[a-f0-9-]{8,64}$/.test(value);
}

async function route(req, res) {
	const url = new URL(req.url, `http://${HOST}`);
	const key = `${req.method} ${url.pathname}`;
	const trusted = hasToken(req);

	const needToken = () => {
		if (!trusted) {
			throw httpError(401, 'Not allowed.');
		}
	};

	switch (key) {
		case 'GET /api/aerosync':
			return send(res, 200, { app: common.APP_ID, name: common.NAME, version: common.VERSION });

		case 'GET /api/projects':
			return send(res, 200, { app: common.APP_ID, name: common.NAME, version: common.VERSION, projects: listProjects() });

		case 'POST /api/start': {
			const body = await readJsonBody(req);
			if (!validId(body.id)) {
				throw httpError(400, 'Bad project id.');
			}
			// A token holder is a VS Code window and owns what it starts. Anyone else
			// is treated as the Studio plugin.
			let owner = 'studio';
			if (trusted && validWindow(body.window)) {
				owner = `vscode:${body.window}`;
				touchWindow(body.window);
			}
			const entry = await startProject(body.id, owner);
			return send(res, 200, { ok: true, project: describe(entry, entry) });
		}

		case 'POST /api/stop': {
			needToken();
			const body = await readJsonBody(req);
			if (!validId(body.id)) {
				throw httpError(400, 'Bad project id.');
			}
			const stopped = await stopProject(body.id);
			return send(res, 200, { ok: true, stopped });
		}

		case 'POST /api/stop-all': {
			needToken();
			await readJsonBody(req);
			await stopAll();
			return send(res, 200, { ok: true });
		}

		case 'POST /api/heartbeat': {
			needToken();
			const body = await readJsonBody(req);
			if (!validWindow(body.window)) {
				throw httpError(400, 'Bad window id.');
			}
			touchWindow(body.window);
			return send(res, 200, { ok: true });
		}

		case 'POST /api/release': {
			needToken();
			const body = await readJsonBody(req);
			if (!validWindow(body.window)) {
				throw httpError(400, 'Bad window id.');
			}
			releaseWindow(body.window);
			return send(res, 200, { ok: true });
		}

		case 'GET /api/log': {
			needToken();
			const id = url.searchParams.get('id');
			if (!validId(id)) {
				throw httpError(400, 'Bad project id.');
			}
			const entry = servers.get(id);
			return send(res, 200, { ok: true, lines: entry ? entry.log : [], lastError: lastErrors.get(id) || null });
		}

		case 'POST /api/shutdown': {
			needToken();
			await readJsonBody(req);
			send(res, 200, { ok: true });
			shutdown('asked to shut down');
			return undefined;
		}

		default:
			throw httpError(404, 'Not found.');
	}
}

const server = http.createServer((req, res) => {
	// Checks that apply to every request, before anything else is looked at.
	if (!isLoopback(req.socket.remoteAddress)) {
		req.destroy();
		return;
	}
	if (!isAllowedHost(req.headers.host)) {
		send(res, 403, { ok: false, error: 'Forbidden.' });
		return;
	}
	if (!isAllowedOrigin(req.headers.origin)) {
		send(res, 403, { ok: false, error: 'Forbidden.' });
		return;
	}
	if (req.method !== 'GET' && req.method !== 'POST') {
		send(res, 405, { ok: false, error: 'Method not allowed.' });
		return;
	}

	route(req, res).catch((err) => {
		if (res.headersSent) {
			return;
		}
		const status = err.status || 500;
		if (!err.status) {
			log(`error ${err.stack || err.message}`);
		}
		send(res, status, { ok: false, error: err.status ? err.message : 'Something went wrong in the helper.' });
	});
});

server.headersTimeout = 10000;
server.requestTimeout = 60000;
server.maxConnections = 64;

// ---------------------------------------------------------------- lifecycle

function removeStateFile() {
	try {
		const state = common.readJson(common.hubStateFile(), null);
		if (state && state.pid === process.pid) {
			fs.unlinkSync(common.hubStateFile());
		}
	} catch (err) {
		// ignore
	}
}

function shutdown(reason) {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	log(`shutdown: ${reason}`);
	stopAll()
		.catch(() => {})
		.then(() => {
			removeStateFile();
			server.close();
			setTimeout(() => process.exit(0), 200);
		});
}

server.on('error', (err) => {
	if (err.code === 'EADDRINUSE') {
		// Another helper is already running. One is enough.
		process.exit(0);
	}
	log(`server error ${err.message}`);
	process.exit(1);
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => log(`uncaught ${err.stack || err.message}`));
process.on('unhandledRejection', (err) => log(`unhandled ${(err && err.stack) || err}`));

prepareLog();
server.listen(HUB_PORT, HOST, () => {
	common.writeJsonAtomic(common.hubStateFile(), {
		pid: process.pid,
		port: HUB_PORT,
		token,
		version: common.VERSION,
		startedAt,
	});
	log(`helper ${common.VERSION} listening on ${HOST}:${HUB_PORT} (pid ${process.pid})`);
	setInterval(tick, TICK_MS);
});
