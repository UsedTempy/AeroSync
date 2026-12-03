'use strict';
// Tests the helper on its own: listing, starting, the safety rules, and its lifetime.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EXT, check, finish, sleep, request, makeSandbox, testEnv } = require('./helpers');

const PORT = 34971;
const WINDOW = 'aaaaaaaa-1111-2222-3333-444444444444';

(async () => {
	const sandbox = makeSandbox();
	fs.writeFileSync(
		path.join(sandbox.data, 'projects.json'),
		JSON.stringify({
			version: 1,
			files: [sandbox.projects.alpha, sandbox.projects.beta, sandbox.projects.broken, '/etc/passwd', 'relative/default.project.json', 42],
			roots: [sandbox.root, '/nonexistent'],
		})
	);

	const env = testEnv(sandbox, PORT, { AEROSYNC_WINDOW_TIMEOUT_MS: '2500' });
	const hub = spawn(process.execPath, [path.join(EXT, 'hub.js')], { env, stdio: 'inherit' });
	let hubExited = false;
	hub.on('exit', () => (hubExited = true));
	for (let i = 0; i < 40; i++) {
		if ((await request(PORT, 'GET', '/api/aerosync')).status === 200) {
			break;
		}
		await sleep(100);
	}
	const state = JSON.parse(fs.readFileSync(path.join(sandbox.data, 'hub.json'), 'utf8'));
	const token = { 'X-AeroSync-Token': state.token };

	console.log('basics');
	let r = await request(PORT, 'GET', '/api/aerosync');
	check('identifies itself', r.json && r.json.app === 'AeroSync');
	r = await request(PORT, 'GET', '/api/projects');
	const names = r.json.projects.map((p) => p.name);
	check('lists registered and folder projects, skips junk entries', JSON.stringify(names) === JSON.stringify(['Alpha Game', 'Beta Game', 'Broken', 'Gamma From Root']), names);
	check('no file paths in the list', !r.text.includes(sandbox.dir) && !r.text.includes('passwd'));
	check('nothing running yet', r.json.projects.every((p) => p.state === 'stopped' && p.port === null));
	const byName = Object.fromEntries(r.json.projects.map((p) => [p.name, p]));
	const alphaId = byName['Alpha Game'].id;

	console.log('safety');
	r = await request(PORT, 'GET', '/api/projects', { headers: { Host: 'evil.example.com' } });
	check('wrong Host header refused (DNS rebinding)', r.status === 403);
	r = await request(PORT, 'GET', '/api/projects', { headers: { Host: 'localhost:1234' } });
	check('wrong port in Host refused', r.status === 403);
	r = await request(PORT, 'GET', '/api/projects', { headers: { Origin: 'https://evil.example.com' } });
	check('foreign Origin refused', r.status === 403);
	r = await request(PORT, 'GET', '/api/projects', { headers: { Origin: 'null' } });
	check('null Origin refused', r.status === 403);
	r = await request(PORT, 'POST', '/api/start', { rawBody: JSON.stringify({ id: alphaId }), headers: { 'Content-Type': 'text/plain' } });
	check('non-JSON content type refused (blocks simple cross-site POST)', r.status === 415);
	r = await request(PORT, 'OPTIONS', '/api/start');
	check('CORS preflight refused', r.status === 405 && !r.headers['access-control-allow-origin']);
	r = await request(PORT, 'POST', '/api/start', { body: { id: '../../etc/passwd' } });
	check('path as id refused', r.status === 400);
	r = await request(PORT, 'POST', '/api/start', { body: { id: 'ffffffffffff' } });
	check('unknown id refused', r.status === 404);
	r = await request(PORT, 'POST', '/api/start', { body: { id: alphaId, file: '/etc/passwd', command: 'calc.exe', port: 80 } });
	check('extra fields ignored, start works', r.status === 200 && r.json.project.state === 'running', r.json);
	const alphaPort = r.json.project.port;
	check('port from the reserved range', alphaPort >= 34873 && alphaPort <= 34899, alphaPort);
	const calls = fs.readFileSync(sandbox.rojoLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	check('exact command: serve default.project.json --port N --color never', JSON.stringify(calls[0].args) === JSON.stringify(['serve', 'default.project.json', '--port', String(alphaPort), '--color', 'never']), calls[0]);
	check('ran inside the project folder', fs.realpathSync(calls[0].cwd) === fs.realpathSync(path.dirname(sandbox.projects.alpha)));
	r = await request(PORT, 'POST', '/api/stop', { body: { id: alphaId } });
	check('stop without token refused', r.status === 401);
	r = await request(PORT, 'POST', '/api/stop', { body: { id: alphaId }, headers: { 'X-AeroSync-Token': 'x'.repeat(64) } });
	check('stop with wrong token refused', r.status === 401);
	r = await request(PORT, 'POST', '/api/shutdown', { body: {} });
	check('shutdown without token refused', r.status === 401);
	r = await request(PORT, 'GET', '/api/log?id=' + alphaId);
	check('log without token refused', r.status === 401);
	r = await request(PORT, 'POST', '/api/heartbeat', { body: { window: WINDOW } });
	check('heartbeat without token refused', r.status === 401);
	r = await request(PORT, 'POST', '/api/start', { rawBody: '{"id":"' + 'a'.repeat(6000) + '"}', headers: { 'Content-Type': 'application/json' } });
	check('oversized body refused', r.status === 413 || r.status === 0, r.status);
	r = await request(PORT, 'POST', '/api/start', { rawBody: '{nope', headers: { 'Content-Type': 'application/json' } });
	check('broken JSON refused', r.status === 400);
	r = await request(PORT, 'GET', '/api/whatever');
	check('unknown route 404', r.status === 404);
	r = await request(PORT, 'DELETE', '/api/projects');
	check('other methods refused', r.status === 405);

	console.log('several at once');
	r = await request(PORT, 'POST', '/api/heartbeat', { body: { window: WINDOW }, headers: token });
	check('heartbeat with token ok', r.status === 200);
	// Keep the window alive like VS Code does, so a slow machine can't time it out mid-test.
	const keepAlive = setInterval(() => {
		request(PORT, 'POST', '/api/heartbeat', { body: { window: WINDOW }, headers: token });
	}, 500);
	const [b1, b2, g] = await Promise.all([
		request(PORT, 'POST', '/api/start', { body: { id: byName['Beta Game'].id, window: WINDOW }, headers: token }),
		request(PORT, 'POST', '/api/start', { body: { id: byName['Beta Game'].id, window: WINDOW }, headers: token }),
		request(PORT, 'POST', '/api/start', { body: { id: byName['Gamma From Root'].id } }),
	]);
	check('second project starts (project file with comments)', b1.status === 200 && b1.json.project.name === 'Beta Game', b1.json);
	check('double start gives the same server, not two', b1.json.project.port === b2.json.project.port);
	check('third project starts at the same time', g.status === 200);
	const ports = new Set([alphaPort, b1.json.project.port, g.json.project.port]);
	check('three projects, three different ports', ports.size === 3, [...ports]);
	for (const port of ports) {
		const answer = await request(port, 'GET', '/api/rojo');
		check('server on ' + port + ' answers as ' + (answer.json && answer.json.projectName), answer.status === 200);
	}
	r = await request(PORT, 'GET', '/api/projects');
	const now = Object.fromEntries(r.json.projects.map((p) => [p.name, p]));
	check('list shows who started what', now['Alpha Game'].startedBy === 'studio' && now['Beta Game'].startedBy === 'vscode' && now['Gamma From Root'].startedBy === 'studio');
	r = await request(PORT, 'POST', '/api/start', { body: { id: byName['Broken'].id } });
	check('a project that fails to start reports why', r.status === 500 && /bad project file/.test(r.json.error), r.json);
	r = await request(PORT, 'GET', '/api/projects');
	const broken = r.json.projects.find((p) => p.name === 'Broken');
	check('failed project is listed as stopped with the error', broken.state === 'stopped' && !!broken.lastError);
	r = await request(PORT, 'GET', '/api/log?id=' + alphaId, { headers: token });
	check('log with token works', r.status === 200 && r.json.lines.length > 0, r.json);
	r = await request(PORT, 'POST', '/api/stop', { body: { id: alphaId }, headers: token });
	check('stop with token works', r.status === 200 && r.json.stopped === true);
	await sleep(300);
	r = await request(alphaPort, 'GET', '/api/rojo');
	check('stopped server is really gone', r.status === 0);

	console.log('a project registered while the helper runs');
	const late = path.join(sandbox.dir, 'projects', 'Late', 'default.project.json');
	fs.mkdirSync(path.dirname(late), { recursive: true });
	fs.writeFileSync(late, '{"name":"Late Game","tree":{}}');
	await request(PORT, 'GET', '/api/projects');
	const registry = JSON.parse(fs.readFileSync(path.join(sandbox.data, 'projects.json'), 'utf8'));
	registry.files.push(late);
	fs.writeFileSync(path.join(sandbox.data, 'projects.json'), JSON.stringify(registry));
	r = await request(PORT, 'POST', '/api/start', { body: { id: require(path.join(EXT, 'common.js')).projectId(late) } });
	check('can be started straight away', r.status === 200 && r.json.project.name === 'Late Game', r.json);

	console.log('second helper');
	const second = spawn(process.execPath, [path.join(EXT, 'hub.js')], { env, stdio: 'ignore' });
	const secondCode = await new Promise((resolve) => second.on('exit', resolve));
	const stateAfter = JSON.parse(fs.readFileSync(path.join(sandbox.data, 'hub.json'), 'utf8'));
	check('a second helper exits and leaves the first one alone', secondCode === 0 && stateAfter.pid === state.pid && stateAfter.token === state.token);

	console.log('lifetime');
	clearInterval(keepAlive);
	const betaPort = b1.json.project.port;
	const gammaPort = g.json.project.port;
	for (let i = 0; i < 60 && !hubExited; i++) {
		await sleep(200);
	}
	check('helper exits by itself after the last VS Code window is gone', hubExited);
	r = await request(betaPort, 'GET', '/api/rojo');
	const r2 = await request(gammaPort, 'GET', '/api/rojo');
	check('it stopped every server on the way out', r.status === 0 && r2.status === 0);
	check('it removed its token file', !fs.existsSync(path.join(sandbox.data, 'hub.json')));
	r = await request(PORT, 'GET', '/api/aerosync');
	check('nothing is listening any more', r.status === 0);

	finish();
})();
