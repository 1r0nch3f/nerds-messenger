const { contextBridge, ipcRenderer } = require('electron');

// Guest preload for both Messenger panes. Attached by main.js via
// will-attach-webview. Runs sandboxed, so only require('electron') works here.
// This is the secure way to do it with contextIsolation: true
contextBridge.exposeInMainWorld('__nerdsIPC', {
  sendUnreadCount: (count) => {
    ipcRenderer.send('unread-count', count);
  },
  sendNotification: ({ title, body }) => {
    ipcRenderer.send('new-notification', { title, body });
  },
  sendChime: () => {
    ipcRenderer.send('chime');
  },
});
