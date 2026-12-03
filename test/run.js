'use strict';
// Runs every test. Usage: node test/run.js
const { spawnSync } = require('child_process');
const path = require('path');

if (process.platform === 'win32') {
	console.log('The tests use a stand-in "rojo" script that Windows cannot start directly.');
	console.log('They run on Linux and macOS, and on GitHub for every push.');
	process.exit(0);
}

// Git on Windows does not keep the executable bit, so set it here.
require('fs').chmodSync(path.join(__dirname, 'fake-rojo', 'rojo'), 0o755);

let failed = false;
for (const file of ['hub.test.js', 'extension.test.js']) {
	console.log(`\n=== ${file} ===`);
	const result = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
	if (result.status !== 0) {
		failed = true;
	}
}
process.exit(failed ? 1 : 0);
