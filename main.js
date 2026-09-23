const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  MenuItem,
  Notification,
  nativeImage,
  ipcMain,
  shell,
  session,
} = require('electron');
const path = require('node:path');
const Store = require('electron-store');

const store = new Store({
  defaults: {
    windowBounds: { width: 1000, height: 700 },
    windowPosition: null,
    isMaximized: false,
    showNotifications: true,
    notificationSound: true,
    startMinimized: false,
    closeToTray: true,
  },
});

let mainWindow = null;
let tray = null;
let isQuitting = false;

// Per-pane unread counts, summed for the tray badge
const unread = { personal: 0, page: 0 };

// The two isolated logins. persist: prefix = cookies survive restarts.
const PARTITIONS = { personal: 'persist:personal', page: 'persist:page' };

// Single instance lock
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.setAppUserModelId('com.nerdsllc.messenger');

// ─── Session Setup (runs once, before windows) ──────────────────
// Grant Meta the permissions it needs and turn on spellcheck per partition.

function configureSessions() {
  for (const part of Object.values(PARTITIONS)) {
    const ses = session.fromPartition(part);
    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      callback([
        'notifications',
        'clipboard-read',
        'clipboard-sanitized-write',
        'media',
        'fullscreen',
      ].includes(permission));
    });
    try {
      ses.setSpellCheckerLanguages(['en-US']);
    } catch {
      /* spellchecker not available on this platform build */
    }
  }
}

function paneOf(sender) {
  try {
    if (sender.session === session.fromPartition(PARTITIONS.page)) return 'page';
  } catch {
    /* fall through */
  }
  return 'personal';
}

// ─── Window Creation ─────────────────────────────────────────────

function createWindow() {
  const bounds = store.get('windowBounds');
  const position = store.get('windowPosition');

  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: position?.x,
    y: position?.y,
    minWidth: 400,
    minHeight: 300,
    title: 'NERDS Messenger',
    icon: getIconPath(),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#0e0e10',
    webPreferences: {
      preload: path.join(__dirname, 'shell-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
      webviewTag: true, // required for the two <webview> panes
    },
  });

  // The window now hosts a local shell (index.html) that holds both panes.
  mainWindow.loadFile('index.html');

  // Restore maximized state
  if (store.get('isMaximized')) {
    mainWindow.maximize();
  }

  // ─── Window Events ────────────────────────────────────────────

  mainWindow.on('ready-to-show', () => {
    if (!store.get('startMinimized')) {
      mainWindow.show();
    }
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && store.get('closeToTray')) {
      event.preventDefault();
      mainWindow.hide();
      return;
    }
    saveWindowState();
  });

  mainWindow.on('resize', () => saveWindowState());
  mainWindow.on('move', () => saveWindowState());
  mainWindow.on('maximize', () => store.set('isMaximized', true));
  mainWindow.on('unmaximize', () => store.set('isMaximized', false));

  // ─── IPC Handlers (fired by the guest preload in either pane) ──

  ipcMain.on('unread-count', (event, count) => {
    unread[paneOf(event.sender)] = Number(count) || 0;
    updateTrayBadge(unread.personal + unread.page);
  });

  ipcMain.on('new-notification', (event, { title, body }) => {
    if (!store.get('showNotifications')) return;
    if (mainWindow.isFocused()) return;

    const pane = paneOf(event.sender);
    const prefix = pane === 'page' ? 'NERDS Page \u2014 ' : '';

    const notification = new Notification({
      title: prefix + (title || 'New Message'),
      body: body || 'You have a new message',
      icon: getIconPath(),
      silent: !store.get('notificationSound'),
    });

    notification.on('click', () => {
      mainWindow.show();
      mainWindow.focus();
    });

    notification.show();
  });
}

// ─── Per-Pane Guest Wiring ──────────────────────────────────────
// Every <webview> guest gets the same treatment your single window
// used to get: nav allowlist, external-link handling, spellcheck
// context menu, and the notification/unread watcher.

app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'webview') return;

  contents.on('will-navigate', (event, url) => {
    if (!isAllowedUrl(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  contents.setWindowOpenHandler(({ url }) => {
    // Keep Meta auth/switch popups internal; everything else to the browser.
    if (isAllowedUrl(url)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });

  contents.on('did-finish-load', () => injectNotificationWatcher(contents));

  contents.on('context-menu', (event, params) => buildContextMenu(contents, params));
});

// ─── Right-Click Context Menu with Spellcheck ───────────────────

function buildContextMenu(wc, params) {
  const menu = new Menu();

  if (params.misspelledWord) {
    if (params.dictionarySuggestions.length > 0) {
      for (const suggestion of params.dictionarySuggestions) {
        menu.append(new MenuItem({
          label: suggestion,
          click: () => wc.replaceMisspelling(suggestion),
        }));
      }
    } else {
      menu.append(new MenuItem({ label: 'No suggestions', enabled: false }));
    }

    menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({
      label: 'Add to Dictionary',
      click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord),
    }));
    menu.append(new MenuItem({ type: 'separator' }));
  }

  if (params.isEditable) {
    menu.append(new MenuItem({ role: 'undo' }));
    menu.append(new MenuItem({ role: 'redo' }));
    menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({ role: 'cut' }));
    menu.append(new MenuItem({ role: 'copy' }));
    menu.append(new MenuItem({ role: 'paste' }));
    menu.append(new MenuItem({ role: 'selectAll' }));
  } else if (params.selectionText) {
    menu.append(new MenuItem({ role: 'copy' }));
  }

  if (params.linkURL) {
    menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({
      label: 'Open Link in Browser',
      click: () => shell.openExternal(params.linkURL),
    }));
    menu.append(new MenuItem({
      label: 'Copy Link',
      click: () => {
        const { clipboard } = require('electron');
        clipboard.writeText(params.linkURL);
      },
    }));
  }

  if (params.mediaType === 'image') {
    menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({
      label: 'Copy Image',
      click: () => wc.copyImageAt(params.x, params.y),
    }));
    menu.append(new MenuItem({
      label: 'Save Image',
      click: () => wc.downloadURL(params.srcURL),
    }));
  }

  if (menu.items.length > 0) menu.popup();
}

// ─── URL Allowlist ─────────────────────────────────────────────
// Allow all Facebook/Messenger/Meta domains for auth flow.
// business.facebook.com matches via the .facebook.com suffix.

function isAllowedUrl(url) {
  try {
    const { hostname, protocol } = new URL(url);
    if (protocol !== 'https:' && protocol !== 'http:') return false;

    const allowedDomains = [
      'messenger.com',
      'facebook.com',
      'fbcdn.net',
      'fbsbx.com',
      'fb.com',
      'fb.me',
      'accountkit.com',
      'meta.com',
      'instagram.com',
      'microsoftonline.com',
    ];

    return allowedDomains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    );
  } catch {
    return false;
  }
}

// ─── Notification Watcher Injection ────────────────────────────
// Same resilient approach as before, now injected into whichever
// guest just finished loading (personal or page).

function injectNotificationWatcher(wc) {
  wc.executeJavaScript(`
    (function() {
      if (window.__nerdsMessengerInjected) return;
      window.__nerdsMessengerInjected = true;

      // ── Title watcher (unread count) ──
      let lastCount = 0;
      function readCount() {
        const match = document.title.match(/^\\((\\d+)\\)/);
        return match ? parseInt(match[1], 10) : 0;
      }
      function pushCount() {
        const count = readCount();
        if (count !== lastCount) {
          lastCount = count;
          if (window.__nerdsIPC) window.__nerdsIPC.sendUnreadCount(count);
        }
      }

      const titleObserver = new MutationObserver(pushCount);
      const titleEl = document.querySelector('title');
      if (titleEl) {
        titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
      setInterval(pushCount, 2000);

      // ── Notification interceptor ──
      const OriginalNotification = window.Notification;

      window.Notification = class NerdsNotification {
        constructor(title, options = {}) {
          if (window.__nerdsIPC) {
            window.__nerdsIPC.sendNotification({
              title: typeof title === 'string' ? title : 'New Message',
              body: typeof options.body === 'string' ? options.body : '',
            });
          }
          try {
            this._original = new OriginalNotification(title, { ...options, silent: true });
          } catch (e) { /* native path blocked; ignore */ }
        }
        close() { if (this._original) this._original.close(); }
        static get permission() { return 'granted'; }
        static requestPermission(cb) {
          if (cb) cb('granted');
          return Promise.resolve('granted');
        }
      };

      Object.defineProperty(window.Notification, 'permission', { get: () => 'granted' });

      console.log('[NERDS Messenger] Notification watcher initialized');
    })();
  `).catch(() => { /* page torn down mid-inject; safe to ignore */ });
}

// ─── System Tray ───────────────────────────────────────────────

function createTray() {
  tray = new Tray(getTrayIconPath(false));

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show NERDS Messenger',
      click: () => {
        mainWindow.show();
        mainWindow.focus();
      },
    },
    { type: 'separator' },
    {
      label: 'Notifications',
      type: 'checkbox',
      checked: store.get('showNotifications'),
      click: (item) => store.set('showNotifications', item.checked),
    },
    {
      label: 'Notification Sound',
      type: 'checkbox',
      checked: store.get('notificationSound'),
      click: (item) => store.set('notificationSound', item.checked),
    },
    { type: 'separator' },
    {
      label: 'Start Minimized',
      type: 'checkbox',
      checked: store.get('startMinimized'),
      click: (item) => store.set('startMinimized', item.checked),
    },
    {
      label: 'Close to Tray',
      type: 'checkbox',
      checked: store.get('closeToTray'),
      click: (item) => store.set('closeToTray', item.checked),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setToolTip('NERDS Messenger');
  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    if (mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  tray.on('double-click', () => {
    mainWindow.show();
    mainWindow.focus();
  });
}

function updateTrayBadge(count) {
  if (!tray) return;

  const tooltip = count > 0
    ? `NERDS Messenger - ${count} unread message${count === 1 ? '' : 's'}`
    : 'NERDS Messenger';

  tray.setToolTip(tooltip);
  tray.setImage(getTrayIconPath(count > 0));

  if (process.platform === 'win32' && mainWindow) {
    mainWindow.flashFrame(count > 0);
  }
}

// ─── Helpers ───────────────────────────────────────────────────

function getIconPath() {
  return path.join(__dirname, 'static', 'icon.png');
}

function getTrayIconPath(hasUnread) {
  const icon = hasUnread ? 'tray-unread.png' : 'tray.png';
  return path.join(__dirname, 'static', icon);
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized()) return;

  const bounds = mainWindow.getBounds();
  store.set('windowBounds', { width: bounds.width, height: bounds.height });
  store.set('windowPosition', { x: bounds.x, y: bounds.y });
}

// ─── App Lifecycle ─────────────────────────────────────────────

app.whenReady().then(() => {
  configureSessions();
  createWindow();
  createTray();
});

app.on('before-quit', () => {
  isQuitting = true;
  saveWindowState();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
  }
});
