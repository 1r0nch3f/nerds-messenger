# NERDS Messenger

Standalone Facebook Messenger desktop client with system tray support.

## What This Does
- Opens Facebook Messenger in a standalone desktop window
- Minimizes to system tray (click X to hide, right-click tray for menu)
- Native Windows notifications with sound when you get a message
- Taskbar badge showing unread message count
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
- Loads `messenger.com` in an Electron BrowserWindow with a spoofed Chrome user agent
- Allows navigation to all Facebook/Meta domains so login and 2FA work properly
- Intercepts the browser Notification API and routes it through Electron's native notifications
- Watches the page title for unread count changes (Messenger sets it to "(3) Messenger")
- Uses `electron-store` to persist settings between launches

## Config Location
Settings are stored in:
```
%APPDATA%/nerds-messenger/config.json
```
