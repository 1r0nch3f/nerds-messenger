# NERDS Messenger

Standalone Facebook Messenger desktop client with system tray support, with two
separate logins side by side: your personal Messenger and the NERDS Facebook Page inbox.

## What This Does
- Two panes, each with its own persistent login: **Me** (messenger.com) and **Page** (Meta Business Suite inbox). Switch with the left rail or split them side by side
- Minimizes to system tray (click X to hide, right-click tray for menu)
- Native Windows notifications when you get a message (Page messages are labeled "NERDS Page:")
- Red number badge on the taskbar icon and a red dot on the tray icon for unread messages
- If the window is closed to the tray when a message arrives, it comes back as a minimized, flashing taskbar button so you actually see it
- Remembers window position and size
- Single instance (clicking the exe again brings up the existing window)

## Why Caprine Stopped Working
Caprine's login broke because:
1. Its navigation handler only allowed `messenger.com` and `facebook.com/checkpoint` URLs, but Meta's login flow now routes through multiple `facebook.com` subdomains
2. Its user agent string contained "Electron" which Meta started blocking
3. All its CSS selectors were based on hashed class names that Meta regenerates constantly

This build fixes all three issues with a simpler, more resilient approach.

## Quick Start (Development)

```bash
# Install dependencies
npm install

# Run it
npm start
```

## Build Windows Installer

```bash
# Build .exe installer
npm run dist

# Build portable .exe (no install needed)
npm run dist:portable
```

Output goes to the `dist/` folder.

## Custom Icon
Replace `static/icon.png` with your own 256x256 or 512x512 PNG before building.
The icon is used for the window, taskbar, system tray, and notifications.

## Tray Menu Options
Right-click the system tray icon for:
- **Notifications** — toggle on/off
- **Notification Sound** — toggle on/off
- **Start Minimized** — launch hidden in tray
- **Close to Tray** — X button hides to tray instead of quitting
- **Quit** — actually exit the app

## How It Works
- `index.html` is a local shell holding two `<webview>` panes, each on its own `persist:` partition (separate cookies/logins)
- `main.js` attaches `preload.js` to each pane via `will-attach-webview` and sets a clean Chrome user agent app-wide (`app.userAgentFallback`). Don't move this back into a shell preload: preloads are sandboxed and can't `require('node:path')`, which is what silently broke all notifications in v1.2.0
- Allows navigation to all Facebook/Meta domains so login and 2FA work properly
- `inject.js` runs in each page and reports three independent "new message" signals, so one Meta change can't blind the app:
  1. unread count in the page title, e.g. "(3) Messenger" (Business Suite never shows one)
  2. web notifications the page tries to show (window and service worker)
  3. the page's own incoming-message chime (only counted while the window is unfocused)
- A notification and chime for the same message within 3 seconds count once. Focusing the window clears the counts caught this way; title counts stay until Messenger clears them
- On startup the packaged app makes sure a Start Menu shortcut with AppUserModelID `com.nerdsllc.messenger` exists, which Windows requires before it will show toasts
- Uses `electron-store` to persist settings between launches

## Troubleshooting
- **No toast pops up, but the badge works:** check Windows Do Not Disturb / Focus. It sends toasts straight to the notification center without showing them
- **Nothing at all on new messages:** launch with `--remote-debugging-port=9333`, open `http://127.0.0.1:9333/json/list`, and check that each webview has `window.__nerdsIPC` and `window.__nerdsMessengerInjected`. If either is missing, the guest preload isn't attaching

## Config Location
Settings and logins are stored in:
```
%APPDATA%/NERDS Messenger/
```
