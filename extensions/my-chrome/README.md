# Stranger Agents: My Chrome

A browser extension that shares tabs from your own Chrome (or Edge, Brave, Arc, any Chromium browser on Mac, Windows or Linux) into the Stranger Agents Browser view. You and your agent then use that tab together, with your real logins, on sites that block server browsers.

Needs the `browser.extension` feature (under `browser`) turned on in the app.

## Install (unpacked, for now)

1. Open `chrome://extensions` (Edge: `edge://extensions`), turn on **Developer mode**.
2. **Load unpacked** → pick this `extensions/my-chrome` folder.
3. In Stranger Agents, open a Browser view → source menu → **Connect My Chrome…** → copy the code.
4. Click the extension's toolbar icon, paste the code, **Connect**.
5. On any web page, click the icon → **Share this tab**. It shows up in the Browser view's source menu as "My Chrome: <title>". Pick it, and the agent's `browser_*` tools act on that tab.

## What it can and can't do

- Only tabs you explicitly share are reachable. Chrome shows its "started debugging this browser" bar while any tab is shared; **Cancel** there stops sharing.
- The app can send only an allowlist of DevTools commands (page navigation, screenshots and screencast, mouse and keyboard input, the accessibility tree, and running script in the shared page). It can't use the Network, Storage, Target or Browser domains, so it can't read your cookie jar or reach other tabs. See `ALLOWED` in `background.js`.
- Script in the shared page runs as you, on that site. Share tabs only on sites where you're fine with your agent acting as you.
- The pairing code holds an API key limited to the `browser:extension` scope. **Disconnect** in the popup forgets it on this browser.
