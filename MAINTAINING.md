# Maintaining AeroSync

How this repository is put together, how to rename or restyle it, how to move to a newer Rojo, and how to release.

## Layout

| Path | What it is |
|---|---|
| `brand.json` | The name, id, version, colour, icons, helper port and Rojo version. The one place to change them. |
| `branding/` | The icon images. |
| `extension/` | The VS Code extension (`extension.js`) and the helper (`hub.js`). Plain JavaScript, no dependencies. |
| `plugin/files/` | Whole files added to Rojo's Studio plugin. Mirrors Rojo's own `plugin/` folder. |
| `plugin/edits.txt` | Small changes to Rojo's own plugin files, as find and replace blocks. |
| `plugin/upstream.json` | Which Rojo version the plugin changes were made for, and a fingerprint of each Rojo file that is replaced whole. |
| `LICENSE`, `plugin/LICENSE`, `NOTICE.md` | MIT for this project's own code, MPL-2.0 for the changes to Rojo's plugin, and the credit to Rojo. |
| `tools/build.py` | Builds everything. |
| `tools/make_edits.py` | Records plugin changes back into `plugin/`. |
| `test/` | Tests for the helper and the extension. |
| `.github/workflows/build.yml` | Tests and builds on GitHub, and attaches the files to a release when you push a version tag. |

Rojo itself is not in this repository. The build downloads the version named in `brand.json` into `.cache/` and works on a copy.

## Build

```
python tools/build.py              both files into dist/
python tools/build.py --install    the same, and copy the plugin into Studio's plugins folder
python tools/build.py extension    only the .vsix
python tools/build.py plugin       only the .rbxm
```

Needs Python 3.8+, git and `rojo`. `--rojo PATH` picks a specific rojo program. `--rojo-source DIR` uses a Rojo checkout you already have instead of downloading one.

## Change the name, colour or icons

Edit `brand.json`, then build and install again.

| Field | What it changes |
|---|---|
| `name` | The name people see: the VS Code status bar and menu, the Studio panel title, toolbar and header, and all messages. |
| `id` | The extension's id, and the prefix of its commands and settings (`<id>.projectFolders`). Lowercase letters, digits and dashes. |
| `publisher` | The publisher part of the extension's full id (`publisher.id`). |
| `description` | The extension's description. |
| `version` | The version of the extension and the helper. |
| `accentColor` | The colour of the Connect button, the name in the header and the loading spinner in Studio. Six hex digits. |
| `hubPort` | The port the helper listens on. Change it if you run two differently named builds side by side. |
| `icons.vscode` | The extension's icon: a square PNG in this repository, 128 px or larger. |
| `icons.studio.mark` | The Studio toolbar button and the mark in the panel header. A Roblox image asset id. |
| `icons.studio.connected` | The toolbar button while connected. |
| `icons.studio.warning` | The toolbar button after an error. |
| `rojoVersion` | The Rojo version the plugin is built from. See below. |

Things to know:

- **Studio icons are Roblox assets.** Upload your three PNGs to Roblox as images and put their ids in `brand.json` as `rbxassetid://<number>`. The PNGs in `branding/` are the ones AeroSync uses. Other people must be able to load the images, so make sure they are not restricted to your own experiences.
- **Changing `name` starts fresh in a few places**, because the name is part of where things are stored: the plugin's saved settings, the value that remembers a place's project (`ServerStorage.__<Name>_Project`), and the helper's data folder.
- **Changing `id` or `publisher` makes VS Code see a different extension.** Uninstall the old one.
- The file names in `dist/` follow the brand: `<id>-<version>.vsix` and `<Name>.rbxm`.

Not everything is branding. The helper's routes, its token header and the word it identifies itself with are part of how the three parts talk to each other, and they stay the same whatever the name is.

## Move to a newer Rojo

The plugin has to match the Rojo version your projects use, so when you move your projects to a new Rojo, move AeroSync too.

1. Set `rojoVersion` in `brand.json` to the new version.
2. Run `python tools/build.py`.
3. If it builds, test it (below) and you are done.

If Rojo changed a part of its plugin that AeroSync also changes, the build stops and says which:

- **"Could not apply an edit to ..."**: one FIND block in `plugin/edits.txt` no longer matches. The message shows the block. Open that file in the downloaded Rojo (`.cache/rojo-<version>/`), find what those lines look like now, and update the FIND and REPLACE blocks to match.
- **"Rojo changed ... since this project last replaced it"**: Rojo edited a file that AeroSync replaces whole (the connect page). Compare Rojo's new file with the one in `plugin/files/`, bring over anything that matters, then run the three steps under "Change the plugin" so the new fingerprint is recorded.

Things that only show up when it runs: after building, connect to a project, check the diff screen on first connect, disconnect, and stop the server while connected to see the error page.

## Change the plugin

Don't edit Rojo's files inside `.cache/`. Work on the prepared copy instead:

```
python tools/build.py prepare     makes build/plugin-src (changed) and build/plugin-orig (untouched)
...edit files under build/plugin-src/plugin/src...
python tools/make_edits.py        writes your changes back into plugin/
python tools/build.py --install   build and try it
```

`make_edits.py` decides where each change goes: files Rojo doesn't have are stored whole in `plugin/files/`, and changes to Rojo's own files become find and replace blocks in `plugin/edits.txt`. Keep the changes to Rojo's own files small and put logic in the added files (`Hub.lua` and `App/HubMixin.lua`). That is what keeps Rojo updates easy.

`Brand.lua` is generated from `brand.json` on every build and is never stored.

## Change the extension or the helper

Edit the files in `extension/` and build. `extension/package.json` is written for the name AeroSync and the id aerosync; the build swaps in whatever `brand.json` says.

## Tests

```
node test/run.js
```

They start the real helper against a stand-in `rojo` and check listing, starting, running several projects at once, every safety rule, and that the helper exits by itself. They run on Linux and macOS and on GitHub for every push. They do not run on Windows.

The Studio plugin has no automatic tests. Try it in Studio after every plugin change.

## Release

1. Raise `version` in `brand.json`.
2. Commit and push.
3. Create a tag named `v` plus the version, for example `v0.2.0`, and push it.

GitHub then runs the tests, builds both files and attaches them to a release for that tag. You can also build locally and upload the two files from `dist/` to a release by hand.

## Safety rules to keep

When changing the helper, keep these true. The tests check most of them.

- It listens on `127.0.0.1` only.
- It checks the Host header and refuses requests with a foreign Origin.
- Requests never carry a path or a command, only a project id.
- Projects are only added by writing the list file on disk, never over HTTP.
- The only program it starts is `rojo serve`, with fixed arguments and without a shell.
- Stopping, logs and shutdown need the token.
- It never starts with the computer and exits when the last VS Code window is gone.
- The two settings stay limited to user settings (`"scope": "machine"`), so a project can't set them.
