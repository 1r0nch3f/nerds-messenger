const { contextBridge, ipcRenderer } = require('electron');

// Expose IPC methods to the messenger.com page
// This is the secure way to do it with contextIsolation: true
contextBridge.exposeInMainWorld('__nerdsIPC', {
  sendUnreadCount: (count) => {
    ipcRenderer.send('unread-count', count);
  },
  sendNotification: ({ title, body }) => {
    ipcRenderer.send('new-notification', { title, body });
  },
});
