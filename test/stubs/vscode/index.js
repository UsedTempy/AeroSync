// Minimal stand-in for the VS Code API, enough to run extension.js in a test.
const state = { folders: [], config: {}, picks: [], messages: [], status: [], lastItems: [] };
const statusItem = { text: '', tooltip: '', command: '', show() {}, dispose() {} };
const output = { lines: [], appendLine(line) { this.lines.push(line); }, show() {}, dispose() {} };
const commands = {};

module.exports = {
	__state: state,
	__statusItem: statusItem,
	__commands: commands,
	StatusBarAlignment: { Right: 2, Left: 1 },
	QuickPickItemKind: { Separator: -1 },
	window: {
		createOutputChannel: () => output,
		createStatusBarItem: () => statusItem,
		setStatusBarMessage: (message) => { state.status.push(message); return { dispose() {} }; },
		showErrorMessage: async (message) => { state.messages.push('ERR ' + message); return undefined; },
		showInformationMessage: async (message) => { state.messages.push('INFO ' + message); return undefined; },
		showQuickPick: async (items) => {
			const want = state.picks.shift();
			state.lastItems = items;
			return items.find((item) => want && item.label && item.label.includes(want));
		},
	},
	workspace: {
		get workspaceFolders() { return state.folders.map((folder) => ({ uri: { scheme: 'file', fsPath: folder } })); },
		getConfiguration: () => ({ get: (key) => state.config[key] }),
		onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
		onDidChangeConfiguration: () => ({ dispose() {} }),
	},
	commands: {
		registerCommand(name, fn) { commands[name] = fn; return { dispose() {} }; },
	},
};
