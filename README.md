# AtlasHost v0.5.8 — Updated Development Build

## Requirements
- Node.js 20 or newer
- Java installed and available as `java` on PATH for Minecraft server processes
- Windows: the built-in `tar.exe` utility; Linux/macOS: `zip` and `unzip` utilities

## Run
1. Extract the ZIP.
2. Open a terminal in this folder.
3. Run `npm start`.
4. Visit http://localhost:3000.

## Included
- Original AtlasHost UI and Cherry Blossom parallax background.
- Server creation with Minecraft 26.3 version selection.
- File manager, text editing, large streaming uploads, ZIP extraction and selected-file ZIP backup (limited by available host disk space and system resources, not a built-in 1 GB cap).
- Five owned servers per account.
- Playit.gg setup panel with the correct per-server local port and a field to save each public hostname. Playit agent must be installed and claimed separately.
- Click the AtlasHost logo to set a browser-local PNG/JPG/WEBP logo.
- Modrinth plugin search/install for Paper-compatible servers where compatible releases exist.
- Server lifecycle handling improvements: graceful save/stop, restart queue state, Windows process-tree termination fallback, and clearer live status refresh.
- Persistent site-wide note banner and a vertical server-management sidebar.
- ZIP operations use `tar.exe` on Windows and `zip`/`unzip` on Linux/macOS.

## Important runtime notes
- The Java executable must be installed and available on PATH.
- Minecraft's EULA must be accepted before starting a server.
- Vanilla server JAR provisioning uses Mojang's version manifest and requires internet access.
- Paper/plugin support depends on a published compatible Paper build and compatible plugin release for the selected Minecraft version.
- Port forwarding/firewall rules may be needed for other players to connect.
- This is a self-hosted development build; test with a disposable server and keep backups before moving production worlds.

## Data
User accounts and server data are stored under `data/`. Keep this folder when upgrading. Do not replace it with a fresh empty `data/` folder if you want to preserve accounts and servers.
