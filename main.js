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
  webContents,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const Store = require('electron-store');

const APP_ID = 'com.nerdsllc.messenger';

// Standard Chrome UA for every pane. Meta blocks anything with "Electron" in
// the UA string (the login fix). Set app-wide so each <webview> gets it
// without the shell having to pass it along.
app.userAgentFallback = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;

// Page-side watcher, injected into each pane on dom-ready
const INJECT_SOURCE = fs.readFileSync(path.join(__dirname, 'inject.js'), 'utf8');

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

// Per-pane unread counts read from the page title
const unread = { personal: 0, page: 0, telegram: 0 };
// Per-pane messages seen via notification/chime while the window was
// unfocused. Covers panes whose title never shows a count (Business Suite).
// Cleared when the window gets focus.
const pending = { personal: 0, page: 0, telegram: 0 };
const lastSignalAt = { personal: 0, page: 0, telegram: 0 };
const lastToastAt = { personal: 0, page: 0, telegram: 0 };
const lastChimeAt = { personal: 0, page: 0, telegram: 0 };
// A notification and a chime for the same message land within this window
const SIGNAL_DEDUPE_MS = 3000;

// The isolated logins. persist: prefix = cookies survive restarts.
// v1.4.0: Telegram (web.telegram.org, NERDS-number account) is the third pane.
const PARTITIONS = { personal: 'persist:personal', page: 'persist:page', telegram: 'persist:telegram' };

// v1.4.0 RAM cut: the GPU process held ~250 MB private for chat pages that don't need GPU drawing.
app.disableHardwareAcceleration();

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

app.setAppUserModelId(APP_ID);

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
    if (sender.session === session.fromPartition(PARTITIONS.telegram)) return 'telegram';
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
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
      webviewTag: true, // required for the two <webview> panes
      // v1.3.3: keep rendering while hidden in the tray, or the panes show a stale frame on restore
      backgroundThrottling: false,
    },
  });

  // Attach the guest preload to each pane here, in the main process. The
  // shell's own preload is sandboxed and can't build file paths, so the old
  // shell-preload.js approach silently left both panes with no watcher.
  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences) => {
    webPreferences.preload = path.join(__dirname, 'preload.js');
    webPreferences.contextIsolation = true;
    webPreferences.nodeIntegration = false;
    webPreferences.spellcheck = true;
    webPreferences.backgroundThrottling = false; // v1.3.3, see BrowserWindow above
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
    } else {
      sendToTray();
    }
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && store.get('closeToTray')) {
      event.preventDefault();
      sendToTray();
      return;
    }
    saveWindowState();
  });

  // v1.3.3: a pane that was hidden can come back showing the frame from before it was hidden (Mike got a new-message
  // alert, opened the app, and the message wasn't there; it was in the page's DOM the whole time). Repaint both
  // panes whenever the window comes back.
  ['show', 'restore'].forEach((ev) => mainWindow.on(ev, () => { mainWindow.setSkipTaskbar(false); repaintPanes(); }));

  // Looking at the app counts as having seen the new messages
  mainWindow.on('focus', () => {
    mainWindow.setSkipTaskbar(false);
    repaintPanes();
    pending.personal = 0;
    pending.page = 0;
    pending.telegram = 0;
    mainWindow.flashFrame(false);
    refreshBadge();
  });

  // v1.3.4: Windows restart/shutdown/sign-out. Electron does NOT emit before-quit here, so the close handler above
  // used to see isQuitting=false and preventDefault() the end-session close. Windows showed "Closing 1 app" and then
  // force-killed it, which crashed with "Breakpoint (0x80000003)" (Mike, 2026-11-26, AMD driver reboot).
  // query-session-end = Windows asking; flag the quit so nothing blocks it. session-end = it's happening; save and
  // exit right away instead of running Chromium's normal teardown while the session is ending.
  mainWindow.on('query-session-end', () => { isQuitting = true; });
  mainWindow.on('session-end', () => {
    isQuitting = true;
    try { saveWindowState(); } catch { /* never block shutdown */ }
    app.exit(0);
  });

  mainWindow.on('resize', () => saveWindowState());
  mainWindow.on('move', () => saveWindowState());
  mainWindow.on('maximize', () => store.set('isMaximized', true));
  mainWindow.on('unmaximize', () => store.set('isMaximized', false));

  // ─── IPC Handlers (fired by the guest preload in either pane) ──

  ipcMain.on('unread-count', (event, count) => {
    const pane = paneOf(event.sender);
    const next = Number(count) || 0;
    const rose = next > unread[pane];
    unread[pane] = next;
    refreshBadge();
    if (rose && !mainWindow.isFocused()) alertTaskbar();
  });

  ipcMain.on('new-notification', (event, { title, body }) => {
    const pane = paneOf(event.sender);
    if (!registerIncoming(pane)) return;
    showToast(pane, title, body);
  });

  // The page played its message chime. Toast only if the page doesn't send
  // its own notification for the same message shortly after.
  ipcMain.on('chime', (event) => {
    const pane = paneOf(event.sender);
    const chimeAt = Date.now();
    lastChimeAt[pane] = chimeAt;
    if (!registerIncoming(pane)) return;
    setTimeout(() => {
      if (lastToastAt[pane] < chimeAt) showToast(pane, 'New Message', 'You have a new message');
    }, 1500);
  });
}

// Records a notification/chime signal. Returns false when it should be
// ignored (window focused). Signals within SIGNAL_DEDUPE_MS of each other are
// the same message, so they only count once.
function registerIncoming(pane) {
  if (!mainWindow || mainWindow.isFocused()) return false;

  const now = Date.now();
  const isNew = now - lastSignalAt[pane] > SIGNAL_DEDUPE_MS;
  lastSignalAt[pane] = now;

  if (isNew) {
    pending[pane] += 1;
    refreshBadge();
    alertTaskbar();
  }
  return true;
}

function showToast(pane, title, body) {
  if (!store.get('showNotifications')) return;
  // One toast per message: a notification and chime pair shares a window
  if (Date.now() - lastToastAt[pane] < SIGNAL_DEDUPE_MS) return;
  lastToastAt[pane] = Date.now();

  const prefix = pane === 'page' ? 'NERDS Page: ' : pane === 'telegram' ? 'NERDS Telegram: ' : '';
  const notification = new Notification({
    title: prefix + (title || 'New Message'),
    body: body || 'You have a new message',
    icon: getIconPath(),
    // The page already played its own chime; don't ding twice
    silent: !store.get('notificationSound') || Date.now() - lastChimeAt[pane] < SIGNAL_DEDUPE_MS,
  });

  notification.on('click', showMainWindow);

  notification.show();
}

// ─── Per-Pane Guest Wiring ──────────────────────────────────────
// Every <webview> guest gets the same treatment your single window
// used to get: nav allowlist, external-link handling, spellcheck
// context menu, and the notification/unread watcher.

app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'webview') return;

  contents.on('will-navigate', (event, url) => {
    if (!isAllowedUrl(url) || isMarketplaceUrl(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  contents.setWindowOpenHandler(({ url }) => {
    // Keep Meta auth/switch popups internal; everything else to the browser.
    if (isAllowedUrl(url) && !isMarketplaceUrl(url)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // dom-ready fires earlier than did-finish-load, so the watcher is in place
  // before Messenger's app code starts handling messages
  contents.on('dom-ready', () => injectNotificationWatcher(contents));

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
      'telegram.org', // v1.4.0: web.telegram.org pane (t.me links still open in the browser)
    ];

    return allowedDomains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    );
  } catch {
    return false;
  }
}

// Marketplace pages (buyer profiles, listings) need a full facebook.com login,
// which the messenger.com pane doesn't have, and the pane has no back button.
// Send them to the default browser instead.
function isMarketplaceUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return (hostname === 'facebook.com' || hostname.endsWith('.facebook.com')) &&
      /^\/marketplace(\/|$)/.test(pathname);
  } catch {
    return false;
  }
}

// ─── Notification Watcher Injection ────────────────────────────
// Injects inject.js into whichever guest just loaded (personal or page).

function injectNotificationWatcher(wc) {
  wc.executeJavaScript(INJECT_SOURCE)
    .catch(() => { /* page torn down mid-inject; safe to ignore */ });
}

// ─── System Tray ───────────────────────────────────────────────

function createTray() {
  tray = new Tray(getTrayIconPath(false));

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show NERDS Messenger',
      click: showMainWindow,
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
    // A minimized window (e.g. surfaced by a new-message alert) opens, not hides
    if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
      sendToTray();
    } else {
      showMainWindow();
    }
  });

  tray.on('double-click', showMainWindow);
}

// Unread per pane is whichever is higher: the title count or the messages
// caught by notification/chime since the window last had focus.
function totalUnread() {
  return Math.max(unread.personal, pending.personal) + Math.max(unread.page, pending.page) +
    Math.max(unread.telegram, pending.telegram);
}

// Syncs the tray icon/tooltip and the taskbar number badge to totalUnread()
function refreshBadge() {
  const count = totalUnread();

  if (tray) {
    tray.setToolTip(count > 0
      ? `NERDS Messenger - ${count} unread message${count === 1 ? '' : 's'}`
      : 'NERDS Messenger');
    tray.setImage(getTrayIconPath(count > 0));
  }

  if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
    if (count > 0) {
      mainWindow.setOverlayIcon(getBadgeIcon(count), `${count} unread`);
    } else {
      mainWindow.setOverlayIcon(null, '');
    }
  }
}

// New message while you're not looking: make sure there's a taskbar button
// (a window closed to tray has none), then flash it until you focus the app.
function alertTaskbar() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized() && mainWindow.isVisible()) {
    // v1.3.3: closed to tray = minimized with the taskbar button hidden. Bringing the button back doesn't activate
    // anything, and Electron tracks the window, so opening it is a normal restore and both panes repaint.
    mainWindow.setSkipTaskbar(false);
  } else if (!mainWindow.isVisible()) {
    // v1.3.2: mainWindow.minimize() on a hidden window is ShowWindow(SW_MINIMIZE), which ACTIVATES the next
    // window and pulled Mike out of fullscreen games (controller stopped working). SW_SHOWMINNOACTIVE gives the
    // same minimized taskbar button while the foreground app keeps focus. If that call is unavailable, stay in
    // the tray (red tray dot only) rather than ever stealing focus.
    if (!showMinimizedNoActivate()) return;
  }
  mainWindow.flashFrame(true);
  refreshBadge(); // overlay needs the taskbar button to exist first
}

const SW_SHOWMINNOACTIVE = 7;
let showWindowFn; // undefined = not loaded yet, null = unavailable
function showMinimizedNoActivate() {
  if (process.platform !== 'win32') return false;
  if (showWindowFn === undefined) {
    try {
      const koffi = require('koffi');
      showWindowFn = koffi.load('user32.dll').func('bool __stdcall ShowWindow(intptr_t hWnd, int nCmdShow)');
    } catch (err) {
      console.error('[NERDS Messenger] ShowWindow unavailable, staying in tray:', err);
      showWindowFn = null;
    }
  }
  if (!showWindowFn) return false;
  const buf = mainWindow.getNativeWindowHandle();
  const hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
  showWindowFn(hwnd, SW_SHOWMINNOACTIVE);
  return mainWindow.isVisible();
}

const badgeCache = new Map();
function getBadgeIcon(count) {
  const label = count > 9 ? '9plus' : String(count);
  if (!badgeCache.has(label)) {
    badgeCache.set(label, nativeImage.createFromPath(
      path.join(__dirname, 'static', 'badges', `badge-${label}.png`)
    ));
  }
  return badgeCache.get(label);
}

// Windows silently drops toasts unless a Start Menu shortcut carries the
// app's AppUserModelID. The NSIS installer makes one; the portable build
// doesn't, which is why toasts never showed. Make sure one exists and points
// at a real exe.
function ensureToastShortcut() {
  if (process.platform !== 'win32' || !app.isPackaged) return;

  const lnk = path.join(
    app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'NERDS Messenger.lnk'
  );
  const target = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;

  try {
    const current = shell.readShortcutLink(lnk);
    if (current.appUserModelId === APP_ID && fs.existsSync(current.target)) return;
  } catch {
    /* missing or unreadable shortcut; write a fresh one */
  }

  try {
    shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'replace' : 'create', {
      target,
      appUserModelId: APP_ID,
      icon: target,
      iconIndex: 0,
      description: 'NERDS Messenger',
    });
  } catch (err) {
    console.error('[NERDS Messenger] could not write Start Menu shortcut:', err);
  }
}

// ─── Helpers ───────────────────────────────────────────────────

function repaintPanes() {
  for (const wc of webContents.getAllWebContents()) {
    if (wc.getType() === 'webview' && !wc.isDestroyed()) {
      wc.invalidate();
      setTimeout(() => { if (!wc.isDestroyed()) wc.invalidate(); }, 250);
    }
  }
}

// v1.3.3: "close to tray" used to hide() the window. A hidden window brought back by the no-focus alert left both
// panes stuck on their pre-hide frame (Mike, 2026-11-05: alert flashed, opened it, Jason's message wasn't there).
// Minimizing is the user's own action (they just clicked X), so it can't pull focus out of a game.
function sendToTray() {
  mainWindow.setSkipTaskbar(true);
  mainWindow.minimize();
}

function showMainWindow() {
  mainWindow.setSkipTaskbar(false);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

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
  ensureToastShortcut();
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
