'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');

let passed = 0;
let failed = 0;

function check(name, condition, extra) {
	if (condition) {
		passed++;
		console.log('  ok   ' + name);
	} else {
		failed++;
		console.log('  FAIL ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
	}
}

function finish() {
	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function request(port, method, urlPath, options) {
	const { body, headers = {}, rawBody } = options || {};
	return new Promise((resolve) => {
		const allHeaders = Object.assign({}, headers);
		const data = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined;
		if (body !== undefined && !('Content-Type' in allHeaders)) {
			allHeaders['Content-Type'] = 'application/json';
		}
		if (data !== undefined) {
			allHeaders['Content-Length'] = Buffer.byteLength(data);
		}
		const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: allHeaders }, (res) => {
			let text = '';
			res.on('data', (chunk) => (text += chunk));
			res.on('end', () => {
				let json = null;
				try {
					json = JSON.parse(text);
				} catch (err) {
					// not JSON
				}
				resolve({ status: res.statusCode, json, text, headers: res.headers });
			});
		});
		req.on('error', (err) => resolve({ status: 0, error: err.message }));
		if (data !== undefined) {
			req.write(data);
		}
		req.end();
	});
}

// A throwaway folder with a few fake projects and an empty data folder.
function makeSandbox() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-test-'));
	const write = (rel, text) => {
		const file = path.join(dir, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	};
	const projects = {
		alpha: write('projects/Alpha/default.project.json', '{"name":"Alpha Game","tree":{}}'),
		beta: write('projects/Beta/default.project.json', '{\n  // a comment\n  "name": "Beta Game",\n  "tree": {},\n}\n'),
		broken: write('projects/Broken/default.project.json', '{"name":"Broken","fail":true}'),
		gamma: write('root/Gamma/default.project.json', '{"name":"Gamma From Root","tree":{}}'),
	};
	fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
	return { dir, projects, data: path.join(dir, 'data'), rojoLog: path.join(dir, 'rojo-calls.log'), root: path.join(dir, 'root') };
}

function testEnv(sandbox, hubPort, extra) {
	return Object.assign(
		{},
		process.env,
		{
			PATH: path.join(__dirname, 'fake-rojo') + path.delimiter + process.env.PATH,
			AEROSYNC_DATA_DIR: sandbox.data,
			AEROSYNC_HUB_PORT: String(hubPort),
			FAKE_ROJO_LOG: sandbox.rojoLog,
			AEROSYNC_TICK_MS: '500',
			AEROSYNC_IDLE_EXIT_MS: '1500',
			AEROSYNC_BOOT_GRACE_MS: '60000',
		},
		extra || {}
	);
}

module.exports = { ROOT, EXT, check, finish, sleep, request, makeSandbox, testEnv };
