'use strict';
/*
	The VS Code side.

	Does what the Rojo extension does for serving (a status bar button and a menu to
	start and stop syncing the project in this window), with one difference: the
	servers are run by the helper (hub.js), which gives every project its
	own port, so several projects can sync at the same time.
*/

const vscode = require('vscode');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const common = require('./common');

const windowId = crypto.randomUUID();
const NAME = common.NAME;
const ID = common.ID;

let statusItem;
let output;
let pollTimer;
let heartbeatTimer;

let token = null;
let hubStarting = null;
let hubOnline = false;
let lastHubError = null;

let projects = []; // everything the helper knows, from /api/projects
let workspaceProjects = []; // project files at the root of this window's folders
const busy = new Set(); // project ids being started or stopped from this window

// ---------------------------------------------------------------- helper process

function request(method, pathname, body, timeoutMs) {
	return new Promise((resolve) => {
		const headers = {};
		let data;
		if (body !== undefined) {
			data = JSON.stringify(body);
			headers['Content-Type'] = 'application/json';
			headers['Content-Length'] = Buffer.byteLength(data);
		}
		if (token) {
			headers['X-AeroSync-Token'] = token;
		}
		const req = http.request(
			{ host: '127.0.0.1', port: common.HUB_PORT, path: pathname, method, headers, timeout: timeoutMs || 45000 },
			(res) => {
				let text = '';
				res.setEncoding('utf8');
				res.on('data', (chunk) => {
					text += chunk;
				});
				res.on('end', () => {
					let json = null;
					try {
						json = JSON.parse(text);
					} catch (err) {
						// not JSON: not our helper
					}
					resolve({ status: res.statusCode, json });
				});
			}
		);
		req.on('timeout', () => req.destroy());
		req.on('error', () => resolve({ status: 0, json: null }));
		if (data !== undefined) {
			req.write(data);
		}
		req.end();
	});
}

async function ping() {
	const res = await request('GET', '/api/aerosync', undefined, 2000);
	return res.status === 200 && res.json && res.json.app === common.APP_ID ? res.json : null;
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(test, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await test()) {
			return true;
		}
		await sleep(150);
	}
	return false;
}

function readToken() {
	const state = common.readJson(common.hubStateFile(), null);
	token = state && typeof state.token === 'string' ? state.token : null;
	return token;
}

function startHubProcess() {
	// VS Code's own runtime doubles as Node, so no separate Node install is needed.
	const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
	const rojoPath = String(vscode.workspace.getConfiguration(ID).get('rojoPath') || '').trim();
	if (rojoPath !== '') {
		env.AEROSYNC_ROJO = rojoPath;
	} else {
		delete env.AEROSYNC_ROJO;
	}
	const child = spawn(process.execPath, [path.join(__dirname, 'hub.js')], {
		detached: true,
		stdio: 'ignore',
		windowsHide: true,
		env,
	});
	child.on('error', () => {});
	child.unref();
}

// Makes sure exactly one helper of this version is running and that we hold its token.
function ensureHub() {
	if (hubStarting) {
		return hubStarting;
	}
	hubStarting = (async () => {
		let info = await ping();

		if (info && info.version !== common.VERSION) {
			// An older helper is still around after an update: replace it.
			readToken();
			await request('POST', '/api/shutdown', {}, 3000);
			await waitFor(async () => !(await ping()), 6000);
			info = null;
		}

		if (!info) {
			startHubProcess();
			const up = await waitFor(async () => !!(await ping()), 8000);
			if (!up) {
				throw new Error(
					`The ${NAME} helper didn't start. Something else may be using port ${common.HUB_PORT}.`
				);
			}
		}

		if (!readToken()) {
			throw new Error(`Couldn't read the ${NAME} helper's token file.`);
		}
		const beat = await request('POST', '/api/heartbeat', { window: windowId }, 3000);
		if (beat.status !== 200) {
			throw new Error(`The ${NAME} helper refused this window.`);
		}
		hubOnline = true;
		lastHubError = null;
	})().finally(() => {
		hubStarting = null;
	});
	return hubStarting;
}

async function ensureHubQuietly() {
	try {
		await ensureHub();
		return true;
	} catch (err) {
		hubOnline = false;
		lastHubError = err.message;
		return false;
	}
}

// ---------------------------------------------------------------- projects

function findWorkspaceProjects() {
	const found = [];
	for (const folder of vscode.workspace.workspaceFolders || []) {
		if (folder.uri.scheme !== 'file') {
			continue;
		}
		let names = [];
		try {
			names = fs.readdirSync(folder.uri.fsPath);
		} catch (err) {
			continue;
		}
		for (const name of names) {
			if (!/\.project\.jsonc?$/i.test(name)) {
				continue;
			}
			const file = path.join(folder.uri.fsPath, name);
			found.push({ file, fileName: name, id: common.projectId(file), name: common.readProjectName(file) });
		}
	}
	// default.project.json first, like Rojo.
	found.sort((a, b) => {
		const aDefault = /^default\.project\.jsonc?$/i.test(a.fileName) ? 0 : 1;
		const bDefault = /^default\.project\.jsonc?$/i.test(b.fileName) ? 0 : 1;
		return aDefault - bDefault || a.fileName.localeCompare(b.fileName);
	});
	workspaceProjects = found;
	return found;
}

// The list of known projects lives in a file in your user folder. It is written
// here, straight to disk. The helper only ever reads it.
function writeRegistry() {
	try {
		const registry = common.readJson(common.registryFile(), {});
		const files = new Map();
		for (const file of Array.isArray(registry.files) ? registry.files : []) {
			if (common.isProjectFile(file) && fs.existsSync(file)) {
				files.set(common.normalizeFile(file), path.resolve(file));
			}
		}
		for (const project of workspaceProjects) {
			files.set(common.normalizeFile(project.file), project.file);
		}
		const configured = vscode.workspace.getConfiguration(ID).get('projectFolders');
		const roots = (Array.isArray(configured) ? configured : []).filter(
			(root) => typeof root === 'string' && path.isAbsolute(root)
		);
		common.writeJsonAtomic(common.registryFile(), {
			version: 1,
			files: [...files.values()].sort(),
			roots,
		});
	} catch (err) {
		log(`Couldn't save the project list: ${err.message}`);
	}
}

function log(message) {
	if (output) {
		output.appendLine(`[${NAME}] ${message}`);
	}
}

function stateOf(id) {
	return projects.find((project) => project.id === id) || null;
}

async function refresh() {
	const res = await request('GET', '/api/projects', undefined, 3000);
	if (res.status === 200 && res.json && Array.isArray(res.json.projects)) {
		projects = res.json.projects;
		hubOnline = true;
	} else {
		projects = [];
		hubOnline = false;
	}
	updateStatus();
}

async function poll() {
	await refresh();
	if (!hubOnline && !hubStarting) {
		// The helper went away (for example after the PC slept). Bring it back.
		if (await ensureHubQuietly()) {
			await refresh();
		} else {
			updateStatus();
		}
	}
}

// ---------------------------------------------------------------- status bar

function updateStatus() {
	if (!statusItem) {
		return;
	}
	const mine = workspaceProjects.map((project) => stateOf(project.id)).filter((state) => state && state.state !== 'stopped');
	const running = projects.filter((project) => project.state !== 'stopped');

	if (!hubOnline) {
		statusItem.text = `$(warning) ${NAME}`;
		statusItem.tooltip = lastHubError || `The ${NAME} helper is not running. Click to retry.`;
	} else if (mine.length > 0) {
		const ports = mine.map((state) => (state.port ? String(state.port) : '...')).join(', ');
		statusItem.text = `$(radio-tower) ${NAME}: ${ports}`;
		statusItem.tooltip = `Syncing ${mine.map((state) => state.name).join(', ')}. ${running.length} project(s) running in total. Click for the menu.`;
	} else {
		statusItem.text = `$(circle-large-outline) ${NAME}`;
		statusItem.tooltip =
			running.length > 0
				? `This project is not syncing. ${running.length} other project(s) running. Click for the menu.`
				: 'Not syncing. Click to start.';
	}
	statusItem.show();
}

// ---------------------------------------------------------------- actions

async function startProject(project) {
	if (busy.has(project.id)) {
		return;
	}
	busy.add(project.id);
	try {
		if (!(await ensureHubQuietly())) {
			vscode.window.showErrorMessage(`${NAME}: ${lastHubError}`);
			return;
		}
		writeRegistry();
		const work = request('POST', '/api/start', { id: project.id, window: windowId });
		vscode.window.setStatusBarMessage(`${NAME}: starting ${project.name}...`, work);
		const res = await work;
		if (res.status === 200 && res.json && res.json.ok) {
			const port = res.json.project.port;
			log(`${project.name} is syncing on port ${port}.`);
			vscode.window.setStatusBarMessage(`${NAME}: ${project.name} is syncing on port ${port}`, 5000);
		} else {
			const reason = (res.json && res.json.error) || 'The helper did not answer.';
			log(`${project.name} could not start:\n${reason}`);
			const choice = await vscode.window.showErrorMessage(
				`${NAME} couldn't start ${project.name}: ${reason.split('\n')[0]}`,
				'Show Output'
			);
			if (choice === 'Show Output') {
				output.show(true);
			}
		}
	} finally {
		busy.delete(project.id);
		await refresh();
	}
}

async function stopProject(id, name) {
	if (busy.has(id)) {
		return;
	}
	busy.add(id);
	try {
		const res = await request('POST', '/api/stop', { id }, 10000);
		if (res.status === 200) {
			log(`${name} stopped.`);
			vscode.window.setStatusBarMessage(`${NAME}: ${name} stopped`, 4000);
		} else {
			vscode.window.showErrorMessage(`${NAME} couldn't stop ${name}.`);
		}
	} finally {
		busy.delete(id);
		await refresh();
	}
}

async function stopAll() {
	await request('POST', '/api/stop-all', {}, 15000);
	log('Stopped every project.');
	await refresh();
}

async function showOutput(id, name) {
	const res = await request('GET', `/api/log?id=${encodeURIComponent(id)}`, undefined, 3000);
	output.appendLine('');
	output.appendLine(`----- Rojo output for ${name} -----`);
	if (res.status === 200 && res.json) {
		for (const line of res.json.lines) {
			output.appendLine(line);
		}
		if (res.json.lines.length === 0) {
			output.appendLine(res.json.lastError || '(nothing yet)');
		}
	} else {
		output.appendLine('(could not read the output)');
	}
	output.show(true);
}

async function pickWorkspaceProject(wantRunning) {
	findWorkspaceProjects();
	const candidates = workspaceProjects.filter((project) => {
		const state = stateOf(project.id);
		const running = !!state && state.state !== 'stopped';
		return running === wantRunning;
	});
	if (candidates.length === 0) {
		return null;
	}
	if (candidates.length === 1) {
		return candidates[0];
	}
	const picked = await vscode.window.showQuickPick(
		candidates.map((project) => ({ label: project.name, description: project.fileName, project })),
		{ placeHolder: wantRunning ? 'Stop which project?' : 'Start which project?' }
	);
	return picked ? picked.project : null;
}

async function openMenu() {
	findWorkspaceProjects();
	if (!(await ensureHubQuietly())) {
		const choice = await vscode.window.showErrorMessage(`${NAME}: ${lastHubError}`, 'Retry');
		if (choice === 'Retry') {
			return openMenu();
		}
		return undefined;
	}
	writeRegistry();
	await refresh();

	const items = [];
	const mineIds = new Set(workspaceProjects.map((project) => project.id));

	if (workspaceProjects.length === 0) {
		items.push({ label: '$(info) No Rojo project file in this folder', description: 'Needs a *.project.json at the top level' });
	}
	for (const project of workspaceProjects) {
		const state = stateOf(project.id);
		if (state && state.state !== 'stopped') {
			items.push({
				label: `$(debug-stop) Stop ${project.name}`,
				description: `port ${state.port} · ${project.fileName}`,
				run: () => stopProject(project.id, project.name),
			});
		} else {
			items.push({
				label: `$(play) Start ${project.name}`,
				description: project.fileName,
				detail: state && state.lastError ? `Last time: ${state.lastError.split('\n')[0]}` : undefined,
				run: () => startProject(project),
			});
		}
	}

	const others = projects.filter((project) => project.state !== 'stopped' && !mineIds.has(project.id));
	if (others.length > 0) {
		items.push({ label: 'Also running', kind: vscode.QuickPickItemKind.Separator });
		for (const project of others) {
			items.push({
				label: `$(debug-stop) Stop ${project.name}`,
				description: `port ${project.port} · started from ${project.startedBy === 'studio' ? 'Studio' : 'VS Code'}`,
				run: () => stopProject(project.id, project.name),
			});
		}
	}

	items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
	const anyRunning = projects.filter((project) => project.state !== 'stopped');
	for (const project of anyRunning) {
		items.push({
			label: `$(output) Show Rojo output for ${project.name}`,
			run: () => showOutput(project.id, project.name),
		});
	}
	if (anyRunning.length > 1) {
		items.push({ label: '$(close-all) Stop everything', run: stopAll });
	}
	items.push({ label: `$(list-unordered) Show ${NAME} log`, run: () => output.show(true) });

	const picked = await vscode.window.showQuickPick(items, { placeHolder: NAME });
	if (picked && picked.run) {
		await picked.run();
	}
	return undefined;
}

// ---------------------------------------------------------------- lifecycle

async function activate(context) {
	output = vscode.window.createOutputChannel(NAME);
	statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 200);
	statusItem.command = `${ID}.openMenu`;
	statusItem.text = `$(circle-large-outline) ${NAME}`;
	statusItem.show();
	context.subscriptions.push(output, statusItem);

	context.subscriptions.push(
		vscode.commands.registerCommand(`${ID}.openMenu`, openMenu),
		vscode.commands.registerCommand(`${ID}.start`, async () => {
			await refresh();
			const project = await pickWorkspaceProject(false);
			if (project) {
				await startProject(project);
			} else {
				vscode.window.showInformationMessage(`${NAME}: nothing to start in this folder.`);
			}
		}),
		vscode.commands.registerCommand(`${ID}.stop`, async () => {
			await refresh();
			const project = await pickWorkspaceProject(true);
			if (project) {
				await stopProject(project.id, project.name);
			} else {
				vscode.window.showInformationMessage(`${NAME}: this project is not syncing.`);
			}
		}),
		vscode.commands.registerCommand(`${ID}.stopAll`, stopAll),
		vscode.commands.registerCommand(`${ID}.showOutput`, async () => {
			await refresh();
			const project = await pickWorkspaceProject(true);
			if (project) {
				await showOutput(project.id, project.name);
			} else {
				output.show(true);
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			findWorkspaceProjects();
			writeRegistry();
			updateStatus();
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(`${ID}.projectFolders`)) {
				writeRegistry();
			}
		})
	);

	findWorkspaceProjects();
	writeRegistry();

	if (await ensureHubQuietly()) {
		await refresh();
	} else {
		log(lastHubError);
		updateStatus();
	}

	heartbeatTimer = setInterval(() => {
		if (token) {
			request('POST', '/api/heartbeat', { window: windowId }, 3000);
		}
	}, 10000);
	pollTimer = setInterval(() => {
		poll().catch(() => {});
	}, 3000);
	context.subscriptions.push({
		dispose: () => {
			clearInterval(heartbeatTimer);
			clearInterval(pollTimer);
		},
	});
}

// Closing the window stops what this window started, like the Rojo extension does.
// When it was the last window, the helper stops everything else and exits by itself.
function deactivate() {
	clearInterval(heartbeatTimer);
	clearInterval(pollTimer);
	if (!token) {
		return undefined;
	}
	return request('POST', '/api/release', { window: windowId }, 1500);
}

module.exports = { activate, deactivate };
