'use strict';
// Shared by the helper (hub.js) and the VS Code extension (extension.js).

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// brand.json holds everything that makes this "AeroSync": the name, the id, the
// version and the helper's port. The build copies it next to this file; when
// running straight from the repository it is one folder up.
function loadBrand() {
	for (const file of [path.join(__dirname, 'brand.json'), path.join(__dirname, '..', 'brand.json')]) {
		try {
			return JSON.parse(fs.readFileSync(file, 'utf8'));
		} catch (err) {
			// try the next place
		}
	}
	throw new Error('brand.json is missing.');
}

const BRAND = loadBrand();
const NAME = String(BRAND.name);
const ID = String(BRAND.id);
// The name as a folder name: without characters Windows does not allow in paths.
const FOLDER_NAME = NAME.replace(/[^A-Za-z0-9 _.-]/g, '').trim() || ID;
const VERSION = String(BRAND.version);

// What the helper calls itself over HTTP. This is part of the protocol between
// the three parts, not branding, so it stays the same when the name changes.
const APP_ID = 'AeroSync';

// The helper always listens here. The Studio plugin gets the same number at build time.
const HUB_PORT = Number(process.env.AEROSYNC_HUB_PORT) || Number(BRAND.hubPort) || 34871;

// Rojo servers get the first free port in this range.
// 34872 (Rojo's own default) is left alone so a hand-started `rojo serve` never collides.
const PORT_MIN = 34873;
const PORT_MAX = 34899;

function dataDir() {
	if (process.env.AEROSYNC_DATA_DIR) {
		return process.env.AEROSYNC_DATA_DIR;
	}
	if (process.platform === 'win32') {
		const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
		return path.join(appData, FOLDER_NAME);
	}
	if (process.platform === 'darwin') {
		return path.join(os.homedir(), 'Library', 'Application Support', FOLDER_NAME);
	}
	return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), ID);
}

function hubStateFile() {
	return path.join(dataDir(), 'hub.json');
}

function registryFile() {
	return path.join(dataDir(), 'projects.json');
}

function normalizeFile(file) {
	const resolved = path.resolve(file);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// A project's id is a short hash of its project file path. Ids are the only thing
// that travels over HTTP: paths never do.
function projectId(file) {
	return crypto.createHash('sha1').update(normalizeFile(file)).digest('hex').slice(0, 12);
}

function isProjectFile(file) {
	return typeof file === 'string' && path.isAbsolute(file) && /\.project\.jsonc?$/i.test(path.basename(file));
}

function readJson(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (err) {
		return fallback;
	}
}

function writeJsonAtomic(file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
	fs.renameSync(tmp, file);
}

// The "name" field of a Rojo project file. Rojo allows comments in project files,
// so fall back to a plain text search when strict JSON parsing fails.
function readProjectName(file) {
	let text = '';
	try {
		text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
	} catch (err) {
		return path.basename(path.dirname(file));
	}
	try {
		const parsed = JSON.parse(text);
		if (parsed && typeof parsed.name === 'string' && parsed.name.trim() !== '') {
			return parsed.name;
		}
	} catch (err) {
		const match = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
		if (match) {
			try {
				return JSON.parse(`"${match[1]}"`);
			} catch (err2) {
				return match[1];
			}
		}
	}
	return path.basename(path.dirname(file));
}

module.exports = {
	NAME,
	ID,
	APP_ID,
	VERSION,
	HUB_PORT,
	PORT_MIN,
	PORT_MAX,
	dataDir,
	hubStateFile,
	registryFile,
	normalizeFile,
	projectId,
	isProjectFile,
	readJson,
	writeJsonAtomic,
	readProjectName,
};
