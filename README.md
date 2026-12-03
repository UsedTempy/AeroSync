<p align="center"><img src="branding/icon.png" width="96" alt=""></p>

# AeroSync

Run several [Rojo](https://rojo.space) sync sessions at the same time: one per project, each to its own Roblox Studio window.

Plain Rojo serves every project on the same port, so a second project fails to start unless you give it a port by hand and type that port into Studio. AeroSync gives every project its own port automatically and shows the running projects in a dropdown in Studio.

Your projects stay normal Rojo projects. AeroSync runs the real `rojo` program underneath and changes nothing in your project folders.

## What you get

- **A VS Code extension.** A status bar button to start and stop syncing the project in that window.
- **A Studio plugin.** A dropdown of your projects instead of a host and port box. Pick one and press Connect.
- **Launch from Studio.** A project that isn't running can be started from the dropdown.
- **A remembered project per place.** After the first connect, a place preselects its own project and warns you before you connect a different one.

Connecting is always your own click. Nothing connects by itself.

## What you need

- Rojo **7.7** installed so that `rojo` works in a terminal (through aftman or rokit, as usual).
- Visual Studio Code.
- Roblox Studio.

AeroSync is built and used on Windows. macOS should work the same way but has not been tested.

## Install

1. Download the two files from the latest release on this repository's **Releases** page:
   - `aerosync-<version>.vsix` (the VS Code extension)
   - `AeroSync.rbxm` (the Studio plugin)
2. **VS Code:** open the Extensions panel, click `...` at the top, choose **Install from VSIX...** and pick the `.vsix` file. Reload VS Code.
3. **Studio:** open the **Plugins** tab, click **Plugins Folder**, and put `AeroSync.rbxm` in the folder that opens. Restart Studio.
4. The first time you use it, Studio asks whether AeroSync may make HTTP requests to `localhost`. Allow it.

If you have the Rojo Studio plugin installed, disable it while you use AeroSync, so you don't get two panels. The Rojo VS Code extension can stay installed; just don't start the same project from both.

## Use

1. Open a Rojo project in VS Code (a folder with a `default.project.json`).
2. Click **AeroSync** in the status bar at the bottom right and choose **Start**. The status bar now shows the port.
3. In Studio, open the **AeroSync** panel from the Plugins tab, pick the project in the dropdown and press **Connect**.

For a second project, do the same in a second VS Code window and a second Studio window.

### Launching from Studio

A project that isn't running shows as "not running" in the dropdown. Press **Launch** to start it, then **Connect**.

The dropdown lists every project you have opened in VS Code with AeroSync at least once. To list all your projects without opening each one first, tell AeroSync where they live: in VS Code's **user** settings, set `aerosync.projectFolders` to the folders that hold your projects, for example:

```json
"aerosync.projectFolders": ["C:\\Users\\you\\Projects\\Roblox"]
```

Every subfolder with a `default.project.json` then shows up.

Launching needs at least one VS Code window open, because the helper only runs while VS Code is open.

### When you close VS Code

Closing a VS Code window stops the project that window started. Closing the last window stops everything.

## Settings

Both can only be set in your user settings, never by a project.

| Setting | What it does |
|---|---|
| `aerosync.projectFolders` | Folders that hold your projects, one project per subfolder. Makes them all launchable from Studio. |
| `aerosync.rojoPath` | Full path to the `rojo` program. Only needed when `rojo` is not on your PATH. |

## How it works

AeroSync has three parts:

| Part | What it does |
|---|---|
| VS Code extension | The button and menu. Starts the helper when you open a Rojo project. |
| Helper | A small background program that runs `rojo serve` for each project on its own port and keeps the list of what is running. |
| Studio plugin | Rojo's own Studio plugin with a different connect screen. The sync itself is unchanged Rojo. |

The helper listens on port 34871. Projects get the first free port from 34873 to 34899. Rojo's own default, 34872, is left free.

## Safety

The helper is the only part that listens for requests, so it is kept deliberately small:

- It listens on your own PC only (`127.0.0.1`). Nothing on your network or the internet can reach it.
- It only answers requests addressed to `localhost`, and refuses requests that come from websites.
- A request carries a project id, never a file path or a command. Ids only match projects in a list that the VS Code extension writes straight to disk.
- The only program it ever starts is `rojo serve <project file> --port <port>`, and it starts it without a shell.
- Listing projects and starting one need no secret, because a Studio plugin has no safe place to keep one. Stopping servers, reading their output and shutting the helper down need a random token that only the VS Code extension can read.
- It does not start with your computer. It stops every server and exits about half a minute after the last VS Code window closes.
- The extension stays off in folders VS Code doesn't trust.

## Troubleshooting

| What you see | What to do |
|---|---|
| "AeroSync isn't running" in Studio | Open a Rojo project in VS Code. The helper starts with it. |
| The dropdown says "No projects" | Open the project in VS Code once, or set `aerosync.projectFolders`. |
| A project won't start | Click **AeroSync** in VS Code and choose **Show Rojo output**. It shows what Rojo said. A common cause is `rojo` not being installed for that project. |
| Studio says the server uses a different protocol version | The plugin is built for Rojo 7.7. Raise the Rojo version the project pins. |
| The warning triangle on the status bar | Something else is using port 34871, or the helper couldn't start. Click it to retry. |
| The AeroSync panel isn't in Studio | Check that `AeroSync.rbxm` is in the plugins folder and restart Studio. |

To go back to plain Rojo, disable the AeroSync extension and plugin and enable Rojo's again. Nothing in your projects needs undoing. AeroSync leaves one small value in a place it has synced, `ServerStorage.__AeroSync_Project`, which plain Rojo ignores.

## Build it yourself

You need Python 3.8 or newer, git, and `rojo`.

```
python tools/build.py --install
```

This builds both files into `dist/` and copies the plugin into Studio's plugins folder. Install the `.vsix` from `dist/` in VS Code as described above.

## Make it your own

The name, the colour, the icons and the Rojo version all live in one file, `brand.json`. Change it and build again. [MAINTAINING.md](MAINTAINING.md) explains each field, how to move to a newer Rojo, and how to make a release.

## Licence and credits

AeroSync is released under the [MIT licence](LICENSE), except the `plugin/` folder.

The Studio plugin is built from [Rojo](https://github.com/rojo-rbx/rojo), which is licensed under the Mozilla Public License 2.0. The files in `plugin/` are changes to Rojo's plugin and carry that same licence. See [plugin/LICENSE](plugin/LICENSE) and [NOTICE.md](NOTICE.md).

AeroSync is not affiliated with the Rojo project or with Roblox.
