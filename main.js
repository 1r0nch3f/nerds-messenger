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
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
      // Use a standard Chrome user agent so Meta doesn't block us
      // Electron's default UA includes "Electron" which Meta detects and blocks
    },
  });

  // Spoof user agent to standard Chrome — this is the #1 fix for the login issue.
  // Meta blocks anything with "Electron" in the UA string.
  const chromeVersion = process.versions.chrome;
  const userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  mainWindow.webContents.setUserAgent(userAgent);

  // Load Messenger
  mainWindow.loadURL('https://www.messenger.com/');

  // Restore maximized state
  if (store.get('isMaximized')) {
    mainWindow.maximize();
  }

  // ─── Navigation Handling ──────────────────────────────────────
  // This is where Caprine broke. We need to allow ALL facebook/messenger domains
  // for the login flow, not just messenger.com + checkpoint.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = isAllowedUrl(url);
    if (!allowed) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  // Handle new window requests (links that open in new tabs)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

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

    // Save window state before closing
    saveWindowState();
  });

  mainWindow.on('resize', () => saveWindowState());
  mainWindow.on('move', () => saveWindowState());
  mainWindow.on('maximize', () => store.set('isMaximized', true));
  mainWindow.on('unmaximize', () => store.set('isMaximized', false));

  // ─── Page Ready ───────────────────────────────────────────────

  mainWindow.webContents.on('did-finish-load', () => {
    // Inject the notification watcher after every page load
    injectNotificationWatcher();
  });

  // ─── Right-Click Context Menu with Spellcheck ─────────────────

  mainWindow.webContents.on('context-menu', (event, params) => {
    const menu = new Menu();

    // Spellcheck suggestions
    if (params.misspelledWord) {
      if (params.dictionarySuggestions.length > 0) {
        for (const suggestion of params.dictionarySuggestions) {
          menu.append(new MenuItem({
            label: suggestion,
            click: () => mainWindow.webContents.replaceMisspelling(suggestion),
          }));
        }
      } else {
        menu.append(new MenuItem({
          label: 'No suggestions',
          enabled: false,
        }));
      }

      menu.append(new MenuItem({ type: 'separator' }));

      menu.append(new MenuItem({
        label: 'Add to Dictionary',
        click: () => mainWindow.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      }));

      menu.append(new MenuItem({ type: 'separator' }));
    }

    // Standard edit actions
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

    // Link handling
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

    // Image handling
    if (params.mediaType === 'image') {
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({
        label: 'Copy Image',
        click: () => mainWindow.webContents.copyImageAt(params.x, params.y),
      }));
      menu.append(new MenuItem({
        label: 'Save Image',
        click: () => mainWindow.webContents.downloadURL(params.srcURL),
      }));
    }

    if (menu.items.length > 0) {
      menu.popup();
    }
  });

  // ─── IPC Handlers ─────────────────────────────────────────────

  ipcMain.on('unread-count', (_event, count) => {
    updateTrayBadge(count);
  });

  ipcMain.on('new-notification', (_event, { title, body }) => {
    if (!store.get('showNotifications')) return;
    if (mainWindow.isFocused()) return;

    const notification = new Notification({
      title: title || 'New Message',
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

// ─── URL Allowlist ─────────────────────────────────────────────
// Allow all Facebook/Messenger/Meta domains for auth flow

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
      'instagram.com',       // Meta SSO can route through Instagram
      'microsoftonline.com', // Workplace uses Microsoft SSO
    ];

    return allowedDomains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    );
  } catch {
    return false;
  }
}

// ─── Notification Watcher Injection ────────────────────────────
// Instead of relying on fragile CSS selectors like Caprine did,
// we intercept the native Notification API and watch the page title.

function injectNotificationWatcher() {
  mainWindow.webContents.executeJavaScript(`
    (function() {
      // Avoid double-injection
      if (window.__nerdsMessengerInjected) return;
      window.__nerdsMessengerInjected = true;

      // ── Title watcher (unread count) ──
      // Messenger updates the document title to "(3) Messenger" when there are unreads.
      let lastCount = 0;
      const titleObserver = new MutationObserver(() => {
        const match = document.title.match(/^\\((\\d+)\\)/);
        const count = match ? parseInt(match[1], 10) : 0;
        if (count !== lastCount) {
          lastCount = count;
          window.__nerdsIPC.sendUnreadCount(count);
        }
      });

      const titleEl = document.querySelector('title');
      if (titleEl) {
        titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      }

      // Also poll title in case MutationObserver misses it
      setInterval(() => {
        const match = document.title.match(/^\\((\\d+)\\)/);
        const count = match ? parseInt(match[1], 10) : 0;
        if (count !== lastCount) {
          lastCount = count;
          window.__nerdsIPC.sendUnreadCount(count);
        }
      }, 2000);

      // ── Notification interceptor ──
      // Override the browser Notification API so we can route notifications
      // through Electron's native notification system (which supports sounds + tray popups)
      const OriginalNotification = window.Notification;
      
      window.Notification = class NerdsNotification {
        constructor(title, options = {}) {
          // Send to main process for native notification
          window.__nerdsIPC.sendNotification({
            title: typeof title === 'string' ? title : 'New Message',
            body: typeof options.body === 'string' ? options.body : '',
          });

          // Still create the original so Messenger's internal tracking works
          try {
            this._original = new OriginalNotification(title, { ...options, silent: true });
          } catch(e) {
            // Fallback if native notification is blocked
          }
        }

        close() {
          if (this._original) this._original.close();
        }

        // Mirror static properties Messenger checks for
        static get permission() { return 'granted'; }
        static requestPermission(cb) {
          if (cb) cb('granted');
          return Promise.resolve('granted');
        }
      };

      // Copy over any static properties
      Object.defineProperty(window.Notification, 'permission', {
        get: () => 'granted',
      });

      console.log('[NERDS Messenger] Notification watcher initialized');
    })();
  `);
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

  // Swap tray icon between normal and unread (red dot) versions
  tray.setImage(getTrayIconPath(count > 0));

  // Flash taskbar on Windows when there are unread messages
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
  if (mainWindow.isMaximized()) return; // Don't save maximized dimensions

  const bounds = mainWindow.getBounds();
  store.set('windowBounds', { width: bounds.width, height: bounds.height });
  store.set('windowPosition', { x: bounds.x, y: bounds.y });
}

// ─── App Lifecycle ─────────────────────────────────────────────

app.whenReady().then(() => {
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
