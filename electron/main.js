'use strict';
/*
 * MacCleaner — Electron main process.
 *
 * Turns the Express web app into a native desktop window. The full backend
 * (scanner, trash, scheduler, system info) runs in-process exactly as it
 * does on the web, listening on a random localhost port; the window simply
 * loads it. On top of that, the desktop build adds:
 *  - a menu-bar/tray icon with live free-disk stats and quick actions
 *  - folder drag-and-drop (onto the window or the dock icon) → instant scan
 *  - native notifications when a scheduled scan crosses its growth threshold
 *  - auto-updates from GitHub Releases (electron-updater), asking before
 *    restarting; updates require a code-signed build on macOS, so failures
 *    there are logged and otherwise ignored.
 */
const { app, BrowserWindow, Tray, Menu, Notification, shell, ipcMain, dialog, nativeImage, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Built backend lives in dist/. `npm run build` (tsc) must run before packaging.
const { startServer } = require(path.join(__dirname, '..', 'dist', 'server.js'));
const { onGrowthAlert } = require(path.join(__dirname, '..', 'dist', 'services', 'scheduler.js'));
const { diskUsage } = require(path.join(__dirname, '..', 'dist', 'services', 'diskUsage.js'));
const { formatBytes } = require(path.join(__dirname, '..', 'dist', 'utils', 'formatBytes.js'));

let running = null; // { server, port, shutdown }
let mainWindow = null;
let tray = null;
let trayTimer = null;
/** Last successful fan/temp status, or null while unavailable. Drives the
 *  tray title suffix and the live menu section; cleared on a failed fetch. */
let fanStatus = null;
/** Consecutive fan-status fetch failures — used to back the poll off to 60s. */
let fanFailures = 0;
/** Set once we log the first successful fetch, to keep the log quiet after. */
let fanStatusLogged = false;
/** Current tray poll cadence in ms (15s normally, 60s after repeated fails). */
let trayIntervalMs = 0;
/** True while refreshTray is in flight — its awaits (slow disk walk, 3s fan
 *  timeout) can outlive the next poll tick, and overlapping runs would race
 *  on fanStatus and double-schedule the poll. */
let trayRefreshBusy = false;
/** Paths handed to us before the window was ready (dock drops, CLI args). */
const pendingScanPaths = [];

/** True while the "update downloaded" dialog is on screen. electron-updater
 *  re-checks every 6h and can re-emit update-downloaded; without this guard
 *  identical dialogs stack (each one's OK could trigger quitAndInstall). */
let updateDialogOpen = false;

const TRAY_POLL_OK_MS = 15_000;
const TRAY_POLL_BACKOFF_MS = 60_000;
const FAN_FETCH_TIMEOUT_MS = 3_000;
/** After this many consecutive failures, slow the poll to conserve resources. */
const FAN_BACKOFF_AFTER = 3;

/* ─────────────────────────── Scan-path plumbing ─────────────────────────── */

/** Folder for any path: directories pass through, files resolve to their parent. */
function toScannableDir(p) {
  try {
    const stat = fs.statSync(p);
    return stat.isDirectory() ? p : path.dirname(p);
  } catch {
    return null;
  }
}

function requestScan(rawPath) {
  const dir = toScannableDir(rawPath);
  if (!dir) return;
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    showMainWindow();
    mainWindow.webContents.send('treemap:scan-path', dir);
  } else {
    pendingScanPaths.push(dir);
  }
}

function flushPendingScans() {
  while (pendingScanPaths.length > 0 && mainWindow) {
    mainWindow.webContents.send('treemap:scan-path', pendingScanPaths.shift());
  }
}

/** Directory args from a launch/second launch (Windows/Linux drag-onto-icon). */
function scanPathsFromArgv(argv) {
  // In dev (`electron .`), argv[1] is the app directory itself — skip it.
  const start = app.isPackaged ? 1 : 2;
  return argv.slice(start).filter((arg) => {
    if (arg.startsWith('-')) return false;
    try {
      return fs.statSync(arg).isDirectory();
    } catch {
      return false;
    }
  });
}

ipcMain.handle('treemap:resolve-scan-path', (event, p) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  if (typeof p !== 'string' || !p) return null;
  return toScannableDir(p);
});

/* Update-preference IPC (Preferences → General → Software updates). */
ipcMain.handle('updates:get', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  return autoUpdatesEnabled();
});
ipcMain.on('updates:set', (event, on) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  writeUpdatePrefs({ autoFetch: on === true });
  if (on === true) {
    fallbackMode = false; // a rebuild may now be signed — try the real channel
    ghCheckedAt = 0;
    setupAutoUpdates(); // re-arms the 6h cadence (guarded against re-entry)
  } else {
    if (updateTimer) {
      clearInterval(updateTimer);
      updateTimer = null;
    }
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.autoInstallOnAppQuit = false;
    } catch {
      /* electron-updater optional */
    }
  }
});

/* ─────────────────────────────── Window ─────────────────────────────── */

async function boot() {
  const publicDir = path.join(__dirname, '..', 'public');
  // Port 0 → OS assigns a free port, so two machines never collide.
  running = await startServer({ host: '127.0.0.1', port: 0, publicDir });
  console.log(`[treemap] desktop server ready on 127.0.0.1:${running.port}`);
  createWindow(running.port);
  createTray();
  wireGrowthNotifications();
  setupAutoUpdates();
}

function createWindow(port) {
  const isMac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1024,
    minHeight: 700,
    // macOS: a transparent backdrop lets the "under-window" vibrancy material
    // (the Liquid-Glass look) show the desktop/wallpaper through the app. On
    // win/linux we keep the opaque solid background so nothing changes there.
    backgroundColor: isMac ? '#00000000' : '#f5f6f8',
    ...(isMac
      ? {
          vibrancy: 'under-window',
          visualEffectState: 'active', // keep the material lively even when unfocused
          // Frameless native style: traffic lights overlay the app chrome and the
          // renderer provides the drag region (see .titlebar-drag in index.html).
          titleBarStyle: 'hiddenInset',
          // Top-left of the flush sidebar rail;
          // .side-logo leaves this row free (html.vibrant .side-logo in index.html).
          trafficLightPosition: { x: 20, y: 20 },
        }
      : {}),
    show: false,
    title: 'MacCleaner',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}/`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  // .on, not .once: a reload (Cmd+R) re-fires did-finish-load and paths can
  // arrive at any moment (dock drop while minimized). The flush is a no-op on
  // an empty queue, so firing it after every load costs nothing.
  mainWindow.webContents.on('did-finish-load', flushPendingScans);

  // Never let the window navigate away from the local app — a compromised
  // renderer must not be able to load a remote page with the bridge attached.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}/`)) event.preventDefault();
  });

  // Never allow child BrowserWindows (which would inherit preload.js without
  // our navigation guards). External https links open in the OS browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { action: 'deny' };
    }
    if (parsed.protocol === 'https:') shell.openExternal(parsed.toString());
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showMainWindow() {
  if (!mainWindow) {
    if (running) createWindow(running.port);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Reveal the window and switch the renderer to a named view (e.g. 'fans').
 *  If the window is still loading, the request is delivered once it finishes. */
function showView(view) {
  const wasReady = mainWindow && !mainWindow.webContents.isLoading();
  showMainWindow();
  if (!mainWindow) return;
  if (wasReady) {
    mainWindow.webContents.send('treemap:navigate-view', view);
  } else {
    mainWindow.webContents.once('did-finish-load', () => {
      mainWindow.webContents.send('treemap:navigate-view', view);
    });
  }
}

/* ─────────────────────────────── Tray ─────────────────────────────── */

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true); // macOS recolors it for light/dark menu bars
  tray = new Tray(icon);
  tray.setToolTip('MacCleaner — macOS Cleaner Suite');
  tray.on('click', () => {
    // macOS: left-click toggles the live-stats panel (right-click = menu).
    // Windows/Linux convention: left-click opens the app.
    if (process.platform !== 'darwin') return void showMainWindow();
    // A panel failure must never become an "Uncaught Exception" dialog — fall
    // back to simply opening the app.
    try {
      togglePanel();
    } catch (err) {
      console.error('[treemap] menu-bar panel failed:', err);
      showMainWindow();
    }
  });
  tray.on('right-click', () => {
    if (trayMenu) tray.popUpContextMenu(trayMenu);
  });
  refreshTray();
  scheduleTrayPoll(TRAY_POLL_OK_MS);
}

/* Menu-bar panel: a small frameless popover under the tray icon showing live
   stats (public/panel.html, served at /panel). Hidden on blur, like a menu. */
let panelWin = null;
let trayMenu = null;
let panelHiddenAt = 0;
function togglePanel() {
  if (!running || !tray) return;
  if (panelWin && panelWin.isVisible()) return void panelWin.hide();
  // Clicking the tray icon to CLOSE the panel blurs it first (hide), then
  // delivers the click — without this it would flicker shut and reopen.
  if (Date.now() - panelHiddenAt < 250) return;
  if (!panelWin) {
    panelWin = new BrowserWindow({
      width: 340, height: 452, show: false, frame: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      alwaysOnTop: true, roundedCorners: true, backgroundColor: '#14223f',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.js') },
    });
    const origin = `http://127.0.0.1:${running.port}/`;
    panelWin.loadURL(`${origin}panel`);
    panelWin.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(origin)) event.preventDefault();
    });
    panelWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Show in place over full-screen apps instead of switching Spaces.
    panelWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    panelWin.on('blur', () => {
      if (!panelWin) return;
      panelHiddenAt = Date.now();
      panelWin.hide();
    });
    panelWin.on('closed', () => { panelWin = null; });
  }
  const b = tray.getBounds();
  const [w] = panelWin.getSize();
  // Clamp inside the display that holds the menu-bar icon (it may sit left of
  // the primary screen, or the icon may be near the right edge).
  const area = require('electron').screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
  const x = Math.min(Math.max(area.x + 8, Math.round(b.x + b.width / 2 - w / 2)), area.x + area.width - w - 8);
  panelWin.setPosition(x, Math.max(area.y, Math.round(b.y + b.height + 6)), false);
  panelWin.show();
  panelWin.focus();
}
ipcMain.on('panel:action', (event, name) => {
  // Only the panel window may drive these.
  if (!panelWin || event.sender !== panelWin.webContents) return;
  panelWin.hide();
  if (name === 'quit') app.quit();
  else if (name === 'open') showMainWindow();
  else if (['fastclean', 'maintenance', 'fans'].includes(name)) showView(name);
});

/** (Re)arm the tray poll at the given cadence, replacing any existing timer.
 *  Called on startup and whenever we cross the failure threshold either way,
 *  so a recovered API snaps back to the fast 15s cadence. */
function scheduleTrayPoll(intervalMs) {
  if (intervalMs === trayIntervalMs && trayTimer) return;
  trayIntervalMs = intervalMs;
  if (trayTimer) clearInterval(trayTimer);
  trayTimer = setInterval(refreshTray, intervalMs);
  trayTimer.unref();
}

/**
 * Fetch GET /api/fans/status from the in-process server with a short timeout.
 * Reads are unprivileged and normally succeed; on any error (server not up,
 * timeout, non-200, bad JSON) it resolves to null so callers can fall back to
 * the disk-only tray. Never rejects — the tray must never be blocked by this.
 */
function fetchFanStatus() {
  return new Promise((resolve) => {
    if (!running) return resolve(null);
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    let request;
    try {
      request = net.request({
        method: 'GET',
        url: `http://127.0.0.1:${running.port}/api/fans/status`,
      });
      request.setHeader('X-MacCleaner-Token', running.token);
    } catch {
      return done(null);
    }
    const timer = setTimeout(() => {
      try { request.abort(); } catch {}
      done(null);
    }, FAN_FETCH_TIMEOUT_MS);
    timer.unref?.();
    request.on('response', (response) => {
      if (response.statusCode !== 200) {
        response.on('data', () => {});
        response.on('end', () => {});
        clearTimeout(timer);
        return done(null);
      }
      const chunks = [];
      response.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      response.on('end', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          done(parsed && Array.isArray(parsed.fans) ? parsed : null);
        } catch {
          done(null);
        }
      });
      response.on('error', () => { clearTimeout(timer); done(null); });
    });
    request.on('error', () => { clearTimeout(timer); done(null); });
    request.end();
  });
}

/** Round a temp to a whole number; returns null for non-finite input. */
function roundTemp(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
}

/**
 * Build the disabled info rows shown between the disk line and Open MacCleaner.
 * Returns [] when the status is unavailable so the whole section is omitted.
 */
function fanMenuSection(status) {
  if (!status || !status.temps) return [];
  const rows = [];
  const temps = status.temps;
  const cpu = roundTemp(temps.cpuPerf);
  const gpu = roundTemp(temps.gpu);
  if (cpu !== null || gpu !== null) {
    const parts = [];
    if (cpu !== null) parts.push(`CPU ${cpu}°`);
    if (gpu !== null) parts.push(`GPU ${gpu}°`);
    rows.push({ label: parts.join(' · '), enabled: false });
  }

  const hottest = temps.hottest;
  const hot = hottest ? roundTemp(hottest.value) : null;
  if (hot !== null) {
    const key = hottest.key ? ` (${hottest.key})` : '';
    rows.push({ label: `Hottest: ${hot}°${key}`, enabled: false });
  }

  const fans = Array.isArray(status.fans) ? status.fans : [];
  if (fans.length > 0) {
    // All fans macOS-controlled (thermal mode) → collapse to a single note.
    const allThermal = fans.every((f) => f && f.mode === 'thermal');
    if (allThermal) {
      rows.push({ label: 'Fans — controlled by macOS', enabled: false });
    } else {
      for (const f of fans) {
        const label = f.label || `Fan ${(f.id ?? 0) + 1}`;
        const rpm = typeof f.actualRpm === 'number' && Number.isFinite(f.actualRpm)
          ? Math.round(f.actualRpm).toLocaleString()
          : '—';
        rows.push({ label: `${label} — ${rpm} RPM`, enabled: false });
      }
    }
  }

  if (rows.length === 0) return [];
  return [{ type: 'separator' }, ...rows, { type: 'separator' }];
}

async function refreshTray() {
  if (!tray || trayRefreshBusy) return;
  trayRefreshBusy = true;
  // try/finally: a throw mid-refresh (menu build, etc.) must not wedge the
  // guard or the tray would silently stop updating forever.
  try {
    // Disk stats: unchanged formatting; the source of truth for the title base.
    let statsLabel = 'Disk stats unavailable';
    let diskTitle = '';
    try {
      const { total, free } = await diskUsage(os.homedir());
      statsLabel = `${formatBytes(free)} free of ${formatBytes(total)} (${total > 0 ? Math.round(((total - free) / total) * 100) : 0}% used)`;
      diskTitle = ` ${formatBytes(free, 0)} free`;
    } catch (err) {
      console.error('[treemap] tray disk stats failed:', err);
    }

    // Fan/temp status: best-effort. Track failures to drive the poll backoff.
    const status = await fetchFanStatus();
    if (status) {
      fanStatus = status;
      fanFailures = 0;
      if (!fanStatusLogged) {
        console.log('[treemap] tray updater: fan/temp status live');
        fanStatusLogged = true;
      }
      scheduleTrayPoll(TRAY_POLL_OK_MS);
    } else {
      fanStatus = null;
      fanFailures += 1;
      if (fanFailures >= FAN_BACKOFF_AFTER) scheduleTrayPoll(TRAY_POLL_BACKOFF_MS);
    }

    // Title: the exact disk text as today, with " · 72°" appended when a hottest
    // temp is available. If fans are unavailable, the disk text is left untouched.
    let title = diskTitle;
    if (fanStatus && fanStatus.temps && fanStatus.temps.hottest && diskTitle) {
      const hot = roundTemp(fanStatus.temps.hottest.value);
      if (hot !== null) title = `${diskTitle} · ${hot}°`;
    }
    if (process.platform === 'darwin') tray.setTitle(title); // text next to the icon

    const menu = Menu.buildFromTemplate([
      { label: statsLabel, enabled: false },
      ...fanMenuSection(fanStatus),
      { type: 'separator' },
      { label: 'Open MacCleaner', click: showMainWindow },
      { label: 'Open Fans', click: () => showView('fans') },
      {
        label: 'Scan Home Folder',
        click: () => {
          showMainWindow();
          requestScan(os.homedir());
        },
      },
      { type: 'separator' },
      { label: 'Quit MacCleaner', click: () => app.quit() },
    ]);
    // macOS: a context menu would swallow the left click that opens the panel,
    // so it is popped up manually on right-click instead.
    trayMenu = menu;
    if (process.platform !== 'darwin') tray.setContextMenu(menu);
  } finally {
    trayRefreshBusy = false;
  }
}

/* ──────────────────────── Growth notifications ──────────────────────── */

function wireGrowthNotifications() {
  onGrowthAlert((alert) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: 'MacCleaner — folder growing fast',
      body: alert.message,
    });
    n.on('click', showMainWindow);
    n.show();
  });
}

/* ───────────────────────────── Auto-update ─────────────────────────────
   Update channel: GitHub Releases (the repo is open source). Signed builds
   get the full electron-updater flow — notification → "Download and install"
   → downloaded → "Restart to update" → quitAndInstall. Unsigned (ad-hoc)
   builds fall back to the GitHub Releases API: same notification, the click
   opens the release page for a browser download (Squirrel.Mac refuses
   unsigned updates, so a self-replace is impossible — fail closed). */

const GH_REPO = 'helloworldxdwastaken/MacCleaner';
const UPDATE_PREFS_FILE = 'updates.json';
let updateTimer = null;          // 6h check cadence
let updateDownloading = false;   // "Download and install" already clicked
let ghCheckedAt = 0;             // fallback rate-limit (1 check / 6h)

function readUpdatePrefs() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), UPDATE_PREFS_FILE), 'utf8'));
  } catch {
    return {};
  }
}
function writeUpdatePrefs(patch) {
  try {
    const file = path.join(app.getPath('userData'), UPDATE_PREFS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...readUpdatePrefs(), ...patch }, null, 2));
  } catch {
    /* prefs are best-effort */
  }
}
function autoUpdatesEnabled() {
  return readUpdatePrefs().autoFetch !== false; // default ON
}

function semverNewer(tag, current) {
  const a = String(tag).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const b = String(current).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}

function notifyUpdate(body, onClick) {
  if (!autoUpdatesEnabled()) return;
  if (!Notification.isSupported()) {
    // Never auto-invoke onClick (which downloads or opens a browser) without user consent.
    console.log('[treemap] update notice:', body);
    return;
  }
  const n = new Notification({ title: 'MacCleaner — update available', body });
  n.on('click', () => {
    showMainWindow();
    if (onClick) onClick();
  });
  n.show();
}

function isAllowedReleaseUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname === 'github.com' &&
    parsed.pathname.startsWith(`/${GH_REPO}/releases/`)
  );
}

function checkGitHubReleases() {
  if (!autoUpdatesEnabled()) return;
  // Rate-limit: one API call per 6h cadence tick.
  if (Date.now() - ghCheckedAt < 5 * 3600_000) return;
  try {
    const req = net.request({
      method: 'GET',
      url: `https://api.github.com/repos/${GH_REPO}/releases/latest`,
      headers: { 'User-Agent': 'MacCleaner-Updater', Accept: 'application/vnd.github+json' },
    });
    const timer = setTimeout(() => {
      try { req.abort(); } catch {}
    }, 15_000);
    timer.unref?.();
    req.on('response', (res) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        res.on('data', () => {});
        res.on('end', () => {});
        return;
      }
      const chunks = [];
      let total = 0;
      const MAX_BYTES = 256 * 1024;
      res.on('data', (c) => {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += buf.byteLength;
        if (total <= MAX_BYTES) chunks.push(buf);
      });
      res.on('error', () => { clearTimeout(timer); });
      res.on('end', () => {
        clearTimeout(timer);
        if (total > MAX_BYTES) return;
        ghCheckedAt = Date.now();
        try {
          const rel = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const version = String(rel.tag_name || '').replace(/^v/, '');
          if (!semverNewer(version, app.getVersion())) return;
          const url = typeof rel.html_url === 'string' ? rel.html_url : '';
          if (!isAllowedReleaseUrl(url)) return;
          notifyUpdate(
            `Version ${version} is available — download and install from GitHub.`,
            () => { shell.openExternal(url); }
          );
        } catch {
          /* malformed release payload — wait for the next tick */
        }
      });
    });
    req.on('error', () => { clearTimeout(timer); });
    req.end();
  } catch {
    /* network unavailable — next tick */
  }
}

function setupAutoUpdates() {
  if (!app.isPackaged) return; // dev runs would just error
  if (!autoUpdatesEnabled()) return; // user turned auto-fetch off in Preferences
  if (updateTimer) return; // re-entry after the toggle flips back on

  let autoUpdater = null;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    /* fall through to the GitHub-API channel */
  }

  if (autoUpdater) {
    // Signed flow: notify FIRST, download on click, restart-to-update after.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    // Toggling auto-updates off→on re-enters here: drop the previous handlers
    // or every toggle adds another notification per update.
    for (const ev of ['update-available', 'update-downloaded', 'error']) autoUpdater.removeAllListeners(ev);

    autoUpdater.on('update-available', (info) => {
      if (!autoUpdatesEnabled()) return;
      notifyUpdate(`Version ${info.version} is available — download and install.`, () => {
        if (updateDownloading) return; // one download at a time
        updateDownloading = true;
        autoUpdater.downloadUpdate().catch(() => { updateDownloading = false; });
      });
    });
    autoUpdater.on('update-downloaded', (info) => {
      updateDownloading = false;
      if (!autoUpdatesEnabled()) return;
      notifyUpdate(`Version ${info.version} is ready — restart to update.`);
      if (updateDialogOpen) return; // already asking — never stack dialogs
      updateDialogOpen = true;
      dialog
        .showMessageBox({
          type: 'info',
          buttons: ['Restart Now', 'Later'],
          defaultId: 0,
          cancelId: 1,
          message: `MacCleaner ${info.version} is ready to install.`,
          detail: 'Restart to update — or it installs automatically the next time you quit.',
        })
        .then(({ response }) => {
          if (response === 0) autoUpdater.quitAndInstall();
        })
        .catch(() => {})
        .finally(() => {
          updateDialogOpen = false; // let the next downloaded update ask again
        });
    });
    autoUpdater.on('error', (err) => {
      // Unsigned/ad-hoc builds: Squirrel.Mac refuses the update. Switch to the
      // GitHub-Releases channel instead of dying silently.
      const msg = (err && (err.message || String(err))) || '';
      if (/sign|signature|unsigned|staging|checksum/i.test(msg)) {
        fallbackToGitHub();
        return;
      }
      console.error('[treemap] auto-update error:', msg);
    });
    // Transient offline/network rejections must not permanently flip fallbackMode;
    // signature errors are already routed to fallbackToGitHub() in the 'error' listener.
    autoUpdater.checkForUpdates().catch((err) => {
      const msg = (err && (err.message || String(err))) || '';
      if (/sign|signature|unsigned|staging|checksum/i.test(msg)) fallbackToGitHub();
    });
  } else {
    fallbackToGitHub();
  }

  updateTimer = setInterval(() => {
    if (!autoUpdatesEnabled()) return;
    if (!autoUpdater || fallbackMode) { checkGitHubReleases(); return; }
    autoUpdater.checkForUpdates().catch((err) => {
      const msg = (err && (err.message || String(err))) || '';
      if (/sign|signature|unsigned|staging|checksum/i.test(msg)) fallbackToGitHub();
    });
  }, 6 * 3600_000);
  updateTimer.unref();
}

let fallbackMode = false;
/** Unsigned builds: Squirrel.Mac refuses ad-hoc updates, so the update
 *  channel becomes the GitHub Releases page (browser download). */
function fallbackToGitHub() {
  if (fallbackMode) return;
  fallbackMode = true;
  checkGitHubReleases();
}

/* ───────────────────────────── App lifecycle ───────────────────────────── */

// A minimal app menu so standard shortcuts (Cmd+Q, Cmd+R, Copy/Paste) work.
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        // DevTools stay a dev aid — don't advertise the shortcut in packaged
        // builds (the renderer holds no secrets, but less surface is better).
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }]),
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// macOS: folder dropped onto the dock icon / "Open With" — may fire pre-ready.
app.on('open-file', (event, p) => {
  event.preventDefault();
  // Show/create the window first: without it a drop before boot (or after the
  // user closed the window) would queue the path with nothing to ever flush it.
  showMainWindow();
  requestScan(p);
});

// Single-instance lock: a second launch focuses the window and forwards its args.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    showMainWindow();
    for (const dir of scanPathsFromArgv(argv)) requestScan(dir);
  });

  app.whenReady().then(() => {
    // Deny browser-level permission prompts (camera/mic/geolocation/etc.).
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    buildMenu();
    boot()
      .then(() => {
        // Windows/Linux: a folder dragged onto the app icon arrives as an arg.
        for (const dir of scanPathsFromArgv(process.argv)) requestScan(dir);
      })
      .catch((err) => {
        console.error('[treemap] failed to start server:', err);
        app.quit();
      });

    // showMainWindow, not a window count: the hidden menu-bar panel is a
    // window too, so "no windows" was never true again once it had opened.
    app.on('activate', () => {
      if (running) showMainWindow();
    });
  });

  // The tray keeps MacCleaner alive when the window closes (scheduled scans keep
  // running); quit explicitly from the tray or app menu.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !tray) app.quit();
  });

  app.on('before-quit', () => {
    if (trayTimer) clearInterval(trayTimer);
    if (updateTimer) clearInterval(updateTimer);
    if (panelWin && !panelWin.isDestroyed()) panelWin.destroy();
    if (tray && !tray.isDestroyed()) tray.destroy();
    // Best-effort: drop any active fan boost so it never outlives the app.
    // shutdownFans() fires an `auto` at the root daemon without awaiting
    // (before-quit doesn't wait for async work); the daemon's own 10-second
    // heartbeat watchdog is the guaranteed backstop if this write is cut off.
    try {
      const { shutdownFans } = require(path.join(__dirname, '..', 'dist', 'services', 'fans.js'));
      shutdownFans();
    } catch (err) {
      console.error('[treemap] fan shutdown skipped:', err?.message || err);
    }
    if (running) running.shutdown();
  });
}
