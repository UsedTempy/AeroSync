'use strict';
// Runs extension.js against a stand-in VS Code API and a real helper process.
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { ROOT, EXT, check, finish, sleep, request, makeSandbox, testEnv } = require('./helpers');

const PORT = 34972;
const sandbox = makeSandbox();
Object.assign(process.env, testEnv(sandbox, PORT, { AEROSYNC_WINDOW_TIMEOUT_MS: '30000' }));

// Make require('vscode') find the stand-in.
process.env.NODE_PATH = path.join(__dirname, 'stubs', 'node_modules');
Module._initPaths();

const brand = JSON.parse(fs.readFileSync(path.join(ROOT, 'brand.json'), 'utf8'));
const get = async (port, urlPath) => (await request(port, 'GET', urlPath)).json || null;

// Each call behaves like a new VS Code window with one folder open.
function openWindow(folder) {
	for (const key of Object.keys(require.cache)) {
		if (key.endsWith('extension.js') || key.includes(path.join('vscode', 'index.js'))) {
			delete require.cache[key];
		}
	}
	const vscode = require('vscode');
	vscode.__state.folders = [folder];
	vscode.__state.config = { projectFolders: [sandbox.root, 'relative/ignored'] };
	const extension = require(path.join(EXT, 'extension.js'));
	return { vscode, extension, run: (name) => vscode.__commands[`${brand.id}.${name}`]() };
}

(async () => {
	console.log('window A (Alpha)');
	const a = openWindow(path.dirname(sandbox.projects.alpha));
	await a.extension.activate({ subscriptions: [] });
	const registry = JSON.parse(fs.readFileSync(path.join(sandbox.data, 'projects.json'), 'utf8'));
	check('registers the open project in the project list file', registry.files.some((file) => file.endsWith(path.join('Alpha', 'default.project.json'))), registry);
	check('keeps only full-path project folders from settings', JSON.stringify(registry.roots) === JSON.stringify([sandbox.root]), registry.roots);
	const info = await get(PORT, '/api/aerosync');
	check('activating started the helper', info && info.app === 'AeroSync');
	check('helper reports the version from brand.json', info && info.version === brand.version, info);
	check('status bar shows the brand name, idle', a.vscode.__statusItem.text.includes(brand.name) && !a.vscode.__statusItem.text.includes(':'), a.vscode.__statusItem.text);
	await a.run('start');
	let list = (await get(PORT, '/api/projects')).projects;
	let alpha = list.find((p) => p.name === 'Alpha Game');
	check('Start command runs the project', alpha.state === 'running' && alpha.startedBy === 'vscode', alpha);
	check('status bar shows the port', a.vscode.__statusItem.text.includes(String(alpha.port)), a.vscode.__statusItem.text);
	check('projects from the project folders setting are offered too', list.some((p) => p.name === 'Gamma From Root'));

	console.log('window B (Beta), at the same time');
	const b = openWindow(path.dirname(sandbox.projects.beta));
	await b.extension.activate({ subscriptions: [] });
	b.vscode.__state.picks = ['Start Beta Game'];
	await b.run('openMenu');
	list = (await get(PORT, '/api/projects')).projects;
	const beta = list.find((p) => p.name === 'Beta Game');
	alpha = list.find((p) => p.name === 'Alpha Game');
	check('menu Start runs the second project', beta && beta.state === 'running', beta);
	check('both run at once on different ports', alpha.state === 'running' && beta && alpha.port !== beta.port, [alpha.port, beta && beta.port]);
	b.vscode.__state.picks = ['nothing'];
	await b.run('openMenu');
	const labels = b.vscode.__state.lastItems.map((item) => item.label);
	check('menu lists the other window\'s project under "Also running"', labels.includes('Also running') && labels.some((label) => label.includes('Stop Alpha Game')), labels);

	console.log('failure handling');
	const c = openWindow(path.dirname(sandbox.projects.broken));
	await c.extension.activate({ subscriptions: [] });
	await c.run('start');
	check('a failed start shows the reason', c.vscode.__state.messages.some((message) => message.startsWith('ERR') && message.includes("couldn't start")), c.vscode.__state.messages);
	await c.extension.deactivate();

	console.log('closing windows');
	await b.extension.deactivate();
	await sleep(400);
	list = (await get(PORT, '/api/projects')).projects;
	check('closing window B stops Beta only', list.find((p) => p.name === 'Beta Game').state === 'stopped' && list.find((p) => p.name === 'Alpha Game').state === 'running');
	await a.extension.deactivate();
	let gone = false;
	for (let i = 0; i < 50; i++) {
		if ((await get(PORT, '/api/aerosync')) === null) {
			gone = true;
			break;
		}
		await sleep(200);
	}
	check('closing the last window makes the helper exit', gone);
	check('Alpha stopped with it', (await get(alpha.port, '/api/rojo')) === null);

	finish();
})();
