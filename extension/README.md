# AeroSync for VS Code

Run several Rojo sync sessions at once.

- Click **AeroSync** in the status bar (bottom right) to start or stop syncing the project in this window.
- Each project gets its own port, so every VS Code window can sync its own project to its own Studio window.
- In Roblox Studio, the AeroSync panel lists what is running. Pick a project and press Connect.

AeroSync runs the normal `rojo` program underneath. Your projects stay ordinary Rojo projects.

## The helper

The extension starts a small background helper that runs the Rojo servers. It only listens on this PC,
does not start with Windows, and exits by itself shortly after you close the last VS Code window.

## Settings

- `aerosync.projectFolders`: folders that hold your projects, so Studio can launch any of them.
- `aerosync.rojoPath`: only needed when `rojo` is not on your PATH.
