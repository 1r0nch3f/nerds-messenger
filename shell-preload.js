const { contextBridge } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// The shell (index.html) can't touch Node, so hand it the two things it
// needs to build each <webview>: the absolute file:// URL of the guest
// preload, and a clean Chrome user-agent (Meta blocks anything with
// "Electron" in the UA — this is the login fix, now applied per pane).
contextBridge.exposeInMainWorld('__nerdsShell', {
  guestPreload: pathToFileURL(path.join(__dirname, 'preload.js')).href,
  userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`,
});
