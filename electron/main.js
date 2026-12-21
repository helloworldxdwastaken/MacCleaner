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
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Built backend lives in dist/. `npm run build` (tsc) must run before packaging.
const { startServer } = require(path.join(__dirname, '..', 'dist', 'server.js'));
const { onGrowthAlert } = require(path.join(__dirname, '..', 'dist', 'services', 'scheduler.js'));
const { diskUsage } = require(path.join(__dirname, '..', 'dist', 'services', 'diskUsage.js'));
const { formatBytes } = require(path.join(__dirname, '..', 'dist', 'utils', 'formatBytes.js'));
const {
  GH_REPO,
  APP_BUNDLE_ID,
  semverNewer,
  isAllowedReleaseUrl,
  isAllowedApiUrl,
  isAllowedAssetUrl,
  pickMacZipAsset,
  pickLatestMacYmlAsset,
  parseLatestMacYmlSha512,
  extractReleaseHighlights,
  detectMacAppBundle,
  buildMacReplaceScript,
} = require(path.join(__dirname, '..', 'dist', 'utils', 'updateUtils.js'));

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

/* Update-preference & in-app update popup IPC. */
ipcMain.handle('updates:get', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  return autoUpdatesEnabled();
});
ipcMain.on('updates:set', (event, on) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  writeUpdatePrefs({ autoFetch: on === true });
  pushUpdateState({ autoFetch: on === true, manual: false });
  if (on === true) {
    fallbackMode = false; // a rebuild may now be signed — try the real channel
    ghCheckedAt = 0;
    setupAutoUpdates(); // re-arms the 4h cadence (guarded against re-entry)
  } else {
    if (updateBootTimer) {
      clearTimeout(updateBootTimer);
      updateBootTimer = null;
    }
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
ipcMain.handle('updates:status', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  return getPublicUpdateState();
});
ipcMain.handle('updates:check', async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  return await performUpdateCheck({ manual: true });
});
ipcMain.handle('updates:download', async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  return await downloadAvailableUpdate();
});
ipcMain.handle('updates:install', async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  return await installDownloadedUpdate();
});
ipcMain.handle('updates:skip', (event, version) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  const clean = typeof version === 'string' ? version.trim().slice(0, 32) : '';
  writeUpdatePrefs({ skippedVersion: clean || null });
  pushUpdateState({ skippedVersion: clean || null, manual: false });
  return getPublicUpdateState();
});
ipcMain.handle('updates:open-release', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  const url = updateState.releaseUrl || `https://github.com/${GH_REPO}/releases/latest`;
  if (!isAllowedReleaseUrl(url)) return false;
  shell.openExternal(url);
  return true;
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
  mainWindow.webContents.on('did-finish-load', () => {
    flushPendingScans();
    if (['available', 'downloading', 'ready', 'installing'].includes(updateState.status)) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updates:state', getPublicUpdateState());
      }
    }
  });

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

/** Retain live Notification instances until close/click so V8 GC never kills click callbacks. */
const activeNotifications = new Set();

function showRetainedNotification(opts, onClick) {
  if (!Notification.isSupported()) return false;
  const n = new Notification(opts);
  activeNotifications.add(n);
  const release = () => activeNotifications.delete(n);
  n.once('close', release);
  n.once('failed', release);
  n.once('click', () => {
    release();
    if (onClick) onClick();
  });
  n.show();
  return true;
}

function wireGrowthNotifications() {
  onGrowthAlert((alert) => {
    showRetainedNotification(
      {
        title: 'MacCleaner — folder growing fast',
        body: alert.message,
      },
      showMainWindow
    );
  });
}

/** Reveal the main window and force the in-app update modal open (even if previously dismissed). */
function openUpdateModalInRenderer() {
  const wasReady = mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading();
  showMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const deliver = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.send('updates:state', getPublicUpdateState());
      mainWindow.webContents.send('updates:open');
    } catch {
      /* window closing */
    }
  };
  if (wasReady) deliver();
  else mainWindow.webContents.once('did-finish-load', deliver);
}

/* ───────────────────────────── Auto-update ─────────────────────────────
   Update channel: GitHub Releases (open source).
   - Auto-checks shortly after boot + every 4 hours when enabled in Preferences,
     and pushes reactive `updates:state` updates to the renderer popup modal.
   - On Windows and Developer-ID signed macOS builds, downloads and installs via
     `electron-updater` (with live download progress + Quit & Install).
   - On ad-hoc / unsigned macOS builds (where Squirrel.Mac refuses to install),
     downloads the matching `-mac.zip` from GitHub Releases, cryptographically
     verifies its SHA-512 hash against `latest-mac.yml`, verifies the extracted
     `MacCleaner.app` bundle ID & version, then asks to quit, atomically swaps
     the `.app` bundle, clears `com.apple.quarantine`, and relaunches! */

const UPDATE_PREFS_FILE = 'updates.json';
const UPDATE_CHECK_INTERVAL_MS = 4 * 3600_000;
const UPDATE_MAX_ZIP_BYTES = 512 * 1024 * 1024;
const UPDATE_MAX_REDIRECTS = 5;

let updateBootTimer = null;
let updateTimer = null;          // 4h check cadence
let updateCheckInFlight = false;
let updateDownloading = false;
let ghCheckedAt = 0;
let fallbackMode = false;
let autoUpdaterWired = false;
let macHasTeamIdCache = null;

/** Internal download artifacts for the mac-zip self-replace path. */
let pendingReleaseAssets = { zip: null, yml: null };
let stagedInstall = null;        // { stagedApp, targetApp, stagingDir, version }

/** Reactive update state mirrored to the renderer popup via `updates:state`. */
const updateState = {
  status: 'idle',               // 'idle'|'checking'|'available'|'downloading'|'ready'|'installing'|'up-to-date'|'error'
  currentVersion: app.getVersion(),
  version: null,
  releaseName: null,
  releaseUrl: null,
  highlights: [],
  publishedAt: null,
  mode: 'external',             // 'electron-updater' | 'mac-zip' | 'external'
  bundleNote: null,
  progress: null,               // { percent, transferred, total, bytesPerSecond, stage }
  error: null,
  skippedVersion: null,
  autoFetch: true,
  manual: false,
  checkedAt: 0,
};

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
function skippedUpdateVersion() {
  const v = readUpdatePrefs().skippedVersion;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function getPublicUpdateState() {
  return {
    ...updateState,
    currentVersion: app.getVersion(),
    autoFetch: autoUpdatesEnabled(),
    skippedVersion: skippedUpdateVersion(),
  };
}

function pushUpdateState(patch) {
  if (patch && typeof patch === 'object') Object.assign(updateState, patch);
  const snap = getPublicUpdateState();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('updates:state', snap);
    } catch {
      /* window closing */
    }
  }
  return snap;
}

function cleanupStagedInstall() {
  if (!stagedInstall) return;
  const dir = stagedInstall.stagingDir;
  stagedInstall = null;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function notifyUpdate(body, onClick) {
  if (!autoUpdatesEnabled()) return;
  const shown = showRetainedNotification(
    { title: 'MacCleaner — update available', body },
    () => {
      openUpdateModalInRenderer();
      if (onClick) onClick();
    }
  );
  if (!shown) {
    console.log('[treemap] update notice:', body);
  }
}

function execFileAsync(cmd, args, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || `${cmd} failed`).trim()));
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Probe whether the running macOS `.app` bundle has a real Developer ID
 * TeamIdentifier (required by Squirrel.Mac). Ad-hoc signed builds report
 * `Signature=adhoc` / `TeamIdentifier=not set` and use the verified `mac-zip` pipeline instead.
 */
async function hasMacDeveloperTeamId(appPath) {
  if (process.platform !== 'darwin' || !appPath) return false;
  if (macHasTeamIdCache !== null) return macHasTeamIdCache;
  try {
    // codesign -dv writes signature details to stderr.
    const ok = await new Promise((resolve) => {
      execFile('/usr/bin/codesign', ['-dv', appPath], { timeout: 6_000 }, (err, stdout, stderr) => {
        if (err) return resolve(false);
        const out = `${stdout || ''}\n${stderr || ''}`;
        if (/^Signature=adhoc$/m.test(out)) return resolve(false);
        const m = out.match(/^TeamIdentifier=(.+)$/m);
        resolve(!!(m && m[1].trim() && m[1].trim().toLowerCase() !== 'not set'));
      });
    });
    macHasTeamIdCache = ok;
  } catch {
    macHasTeamIdCache = false;
  }
  return macHasTeamIdCache;
}

/** Fetch a small HTTPS text/JSON payload via Electron `net.request` with strict host + redirect validation. */
function fetchHttpsText(url, { maxBytes = 256 * 1024, timeoutMs = 15_000, validateUrl = null } = {}) {
  return new Promise((resolve, reject) => {
    if (validateUrl && !validateUrl(url)) {
      return reject(new Error('Disallowed update URL'));
    }
    let settled = false;
    let hops = 0;
    let timer = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    let req;
    try {
      req = net.request({
        method: 'GET',
        url,
        redirect: 'manual',
        cache: 'no-store',
        headers: { 'User-Agent': 'MacCleaner-Updater', Accept: 'application/vnd.github+json, */*' },
      });
    } catch (err) {
      return finish(err);
    }
    const bumpTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try { req.abort(); } catch {}
        finish(new Error('Update request timed out'));
      }, timeoutMs);
      timer.unref?.();
    };
    bumpTimer();

    req.on('redirect', (_statusCode, _method, redirectUrl) => {
      hops += 1;
      if (hops > UPDATE_MAX_REDIRECTS || !redirectUrl || (validateUrl && !validateUrl(redirectUrl))) {
        try { req.abort(); } catch {}
        return finish(new Error('Blocked redirect to unexpected update host'));
      }
      bumpTimer();
      try {
        req.followRedirect();
      } catch (err) {
        finish(err);
      }
    });

    req.on('response', (res) => {
      bumpTimer();
      if (res.statusCode !== 200) {
        res.on('data', () => {});
        res.on('end', () => {});
        return finish(new Error(`GitHub returned HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        bumpTimer();
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { req.abort(); } catch {}
          return finish(new Error('Update response exceeded size limit'));
        }
        chunks.push(buf);
      });
      res.on('aborted', () => finish(new Error('Update response aborted')));
      res.on('error', (err) => finish(err));
      res.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', (err) => finish(err));
    req.end();
  });
}

/** Stream-download an allowlisted release asset to disk while computing Base64 SHA-512. */
function downloadAssetToFile(url, destPath, expectedSize, onProgress) {
  return new Promise((resolve, reject) => {
    if (!isAllowedAssetUrl(url)) {
      return reject(new Error('Disallowed download URL'));
    }
    let settled = false;
    let outStream = null;
    let hops = 0;
    const hash = crypto.createHash('sha512');
    let transferred = 0;
    let total = expectedSize > 0 ? expectedSize : 0;
    let lastTickAt = 0;
    let lastTickBytes = 0;
    let idleTimer = null;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (err) {
        if (outStream) {
          try { outStream.destroy(); } catch {}
        }
        reject(err);
      } else {
        resolve(val);
      }
    };

    let req;
    try {
      req = net.request({
        method: 'GET',
        url,
        redirect: 'manual',
        cache: 'no-store',
        headers: { 'User-Agent': 'MacCleaner-Updater', Accept: 'application/octet-stream' },
      });
    } catch (err) {
      return finish(err);
    }

    const bumpIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try { req.abort(); } catch {}
        finish(new Error('Update download timed out'));
      }, 30_000);
      idleTimer.unref?.();
    };
    bumpIdle();

    req.on('redirect', (_code, _method, redirectUrl) => {
      hops += 1;
      if (hops > UPDATE_MAX_REDIRECTS || !redirectUrl || !isAllowedAssetUrl(redirectUrl)) {
        try { req.abort(); } catch {}
        return finish(new Error('Blocked redirect to unexpected download host'));
      }
      bumpIdle();
      try {
        req.followRedirect();
      } catch (err) {
        finish(err);
      }
    });

    req.on('response', (res) => {
      bumpIdle();
      if (res.statusCode !== 200) {
        res.on('data', () => {});
        res.on('end', () => {});
        return finish(new Error(`Download failed with HTTP ${res.statusCode}`));
      }
      const cl = res.headers['content-length'];
      const parsedCl = parseInt(Array.isArray(cl) ? cl[0] : cl, 10);
      if (Number.isFinite(parsedCl) && parsedCl > 0) total = parsedCl;
      if (total > UPDATE_MAX_ZIP_BYTES) {
        try { req.abort(); } catch {}
        return finish(new Error('Update archive exceeds maximum allowed size'));
      }

      outStream = fs.createWriteStream(destPath, { mode: 0o600 });
      outStream.on('error', (err) => {
        try { req.abort(); } catch {}
        finish(err);
      });

      let streamPaused = false;
      res.on('data', (chunk) => {
        if (settled) return;
        bumpIdle();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        transferred += buf.byteLength;
        if (transferred > UPDATE_MAX_ZIP_BYTES) {
          try { req.abort(); } catch {}
          return finish(new Error('Update archive exceeds maximum allowed size'));
        }
        hash.update(buf);
        if (!outStream.write(buf) && !streamPaused && typeof res.pause === 'function') {
          streamPaused = true;
          res.pause();
          outStream.once('drain', () => {
            streamPaused = false;
            if (!settled && typeof res.resume === 'function') res.resume();
          });
        }
        const now = Date.now();
        if (now - lastTickAt >= 180) {
          const dt = Math.max(0.05, (now - lastTickAt) / 1000);
          const bps = Math.round((transferred - lastTickBytes) / dt);
          lastTickAt = now;
          lastTickBytes = transferred;
          const percent = total > 0 ? Math.min(99, Math.round((transferred / total) * 100)) : 0;
          if (onProgress) onProgress({ percent, transferred, total, bytesPerSecond: bps, stage: 'downloading' });
        }
      });

      res.on('aborted', () => finish(new Error('Update download interrupted')));
      res.on('error', (err) => finish(err));
      res.on('end', () => {
        if (settled) return;
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        // Wait for 'close' so the file descriptor is fully flushed and closed before ditto opens it.
        outStream.once('close', () => {
          finish(null, { sha512: hash.digest('base64'), bytes: transferred });
        });
        outStream.end();
      });
    });

    req.on('error', (err) => finish(err));
    req.end();
  });
}

function resolveInstallableMacBundle() {
  const bundle = detectMacAppBundle(process.execPath);
  if (!bundle.appPath) return bundle;
  try {
    const st = fs.lstatSync(bundle.appPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { appPath: null, reason: 'Installed app bundle cannot be replaced because it is a symlink.' };
    }
  } catch {
    return { appPath: null, reason: 'Could not verify installed app bundle on disk.' };
  }
  return bundle;
}

function canUseVerifiedMacZip() {
  if (process.platform !== 'darwin') return false;
  if (!pendingReleaseAssets.zip || !pendingReleaseAssets.yml) return false;
  return !!resolveInstallableMacBundle().appPath;
}

function getAutoUpdater() {
  try {
    return require('electron-updater').autoUpdater;
  } catch {
    return null;
  }
}

function wireAutoUpdaterEvents(autoUpdater) {
  if (!autoUpdater || autoUpdaterWired) return;
  autoUpdaterWired = true;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false; // explicit Quit & Install via popup

  for (const ev of ['update-available', 'download-progress', 'update-downloaded', 'error']) {
    autoUpdater.removeAllListeners(ev);
  }

  autoUpdater.on('download-progress', (p) => {
    if (updateState.mode !== 'electron-updater') return;
    pushUpdateState({
      status: 'downloading',
      progress: {
        percent: Math.min(99, Math.round(p.percent || 0)),
        transferred: p.transferred || 0,
        total: p.total || 0,
        bytesPerSecond: p.bytesPerSecond || 0,
        stage: 'downloading',
      },
      error: null,
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    if (updateState.mode !== 'electron-updater') return;
    updateDownloading = false;
    const version = (info && info.version) || updateState.version;
    pushUpdateState({
      status: 'ready',
      version,
      progress: { percent: 100, transferred: 0, total: 0, bytesPerSecond: 0, stage: 'ready' },
      error: null,
    });
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused()) {
      notifyUpdate(`Version ${version} is ready — click to quit and install.`);
    }
  });

  autoUpdater.on('error', (err) => {
    const msg = (err && (err.message || String(err))) || 'Update failed';
    if (updateState.mode !== 'electron-updater') return;
    const wasActive = updateDownloading || updateState.status === 'installing';
    if (/sign|signature|unsigned|staging|checksum/i.test(msg)) {
      fallbackMode = true;
      // On macOS, seamlessly degrade to verified mac-zip ONLY when both .zip and latest-mac.yml exist.
      if (canUseVerifiedMacZip()) {
        updateDownloading = false;
        pushUpdateState({ status: 'available', mode: 'mac-zip', bundleNote: null, progress: null, error: null });
        if (wasActive) {
          downloadAvailableUpdate().catch(() => {});
        }
        return;
      }
      updateDownloading = false;
      pushUpdateState({ status: 'available', mode: 'external', progress: null, error: null });
      return;
    }
    if (wasActive) {
      updateDownloading = false;
      pushUpdateState({ status: 'error', progress: null, error: msg });
    } else {
      console.error('[treemap] auto-update error:', msg);
    }
  });
}

async function performUpdateCheck({ manual = false } = {}) {
  if (!manual && !autoUpdatesEnabled()) return getPublicUpdateState();
  // Never interrupt an active download or ready-to-install update.
  if (['downloading', 'ready', 'installing'].includes(updateState.status)) {
    return getPublicUpdateState();
  }
  if (updateCheckInFlight) return getPublicUpdateState();
  if (!manual && Date.now() - ghCheckedAt < UPDATE_CHECK_INTERVAL_MS - 60_000) {
    return getPublicUpdateState();
  }

  updateCheckInFlight = true;
  if (manual) pushUpdateState({ status: 'checking', error: null, manual: true });

  try {
    const rawJson = await fetchHttpsText(`https://api.github.com/repos/${GH_REPO}/releases/latest`, {
      maxBytes: 256 * 1024,
      timeoutMs: 15_000,
      validateUrl: (u) => isAllowedApiUrl(u),
    });
    ghCheckedAt = Date.now();

    const rel = JSON.parse(rawJson);
    const version = String(rel.tag_name || '').replace(/^v/i, '').trim();
    const releaseUrl = typeof rel.html_url === 'string' && isAllowedReleaseUrl(rel.html_url)
      ? rel.html_url
      : `https://github.com/${GH_REPO}/releases/latest`;
    const releaseName = typeof rel.name === 'string' && rel.name.trim() ? rel.name.trim() : `MacCleaner v${version}`;
    const highlights = extractReleaseHighlights(typeof rel.body === 'string' ? rel.body : '');
    const publishedAt = typeof rel.published_at === 'string' ? rel.published_at : null;

    if (!version || !semverNewer(version, app.getVersion())) {
      pendingReleaseAssets = { zip: null, yml: null };
      return pushUpdateState({
        status: manual ? 'up-to-date' : 'idle',
        version: null,
        releaseName: null,
        releaseUrl: null,
        highlights: [],
        publishedAt: null,
        progress: null,
        error: null,
        manual,
        checkedAt: Date.now(),
      });
    }

    const zipAsset = process.platform === 'darwin' ? pickMacZipAsset(rel.assets, process.arch) : null;
    const ymlAsset = process.platform === 'darwin' ? pickLatestMacYmlAsset(rel.assets) : null;
    pendingReleaseAssets = { zip: zipAsset, yml: ymlAsset };

    // Choose the cleanest working install path for this platform/build.
    let mode = 'external';
    let bundleNote = null;
    const autoUpdater = app.isPackaged ? getAutoUpdater() : null;

    if (process.platform === 'darwin') {
      const bundle = resolveInstallableMacBundle();
      const signed = bundle.appPath ? await hasMacDeveloperTeamId(bundle.appPath) : false;
      if (autoUpdater && signed && !fallbackMode) {
        wireAutoUpdaterEvents(autoUpdater);
        try {
          const checkRes = await autoUpdater.checkForUpdates();
          const euVer = checkRes && checkRes.updateInfo && checkRes.updateInfo.version;
          if (euVer && semverNewer(euVer, app.getVersion())) {
            mode = 'electron-updater';
          }
        } catch {
          fallbackMode = true;
        }
      }
      if (mode !== 'electron-updater') {
        if (bundle.appPath && zipAsset && ymlAsset) {
          mode = 'mac-zip';
        } else {
          mode = 'external';
          if (bundle.reason) {
            bundleNote = bundle.reason;
          } else if (!zipAsset && process.arch !== 'arm64') {
            bundleNote = 'Automatic in-app updates currently support Apple Silicon Macs. Open the release page to download manually.';
          } else if (!ymlAsset && zipAsset) {
            bundleNote = 'Release checksum manifest (latest-mac.yml) is not yet published.';
          }
        }
      }
    } else if (process.platform === 'win32' && autoUpdater && !fallbackMode) {
      wireAutoUpdaterEvents(autoUpdater);
      try {
        const checkRes = await autoUpdater.checkForUpdates();
        const euVer = checkRes && checkRes.updateInfo && checkRes.updateInfo.version;
        if (euVer && semverNewer(euVer, app.getVersion())) {
          mode = 'electron-updater';
        }
      } catch {
        mode = 'external';
      }
    }

    const snap = pushUpdateState({
      status: 'available',
      version,
      releaseName,
      releaseUrl,
      highlights,
      publishedAt,
      mode,
      bundleNote,
      progress: null,
      error: null,
      manual,
      checkedAt: Date.now(),
    });

    // If the window isn't visible/focused and user hasn't skipped this version,
    // send an OS notification whose click brings the update popup to front.
    const isSkipped = !manual && snap.skippedVersion === version;
    if (!isSkipped && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused())) {
      notifyUpdate(`Version ${version} is available — click to download and install.`);
    }
    return snap;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (manual) {
      return pushUpdateState({
        status: 'error',
        error: `Could not check for updates: ${msg}`,
        manual: true,
        checkedAt: Date.now(),
      });
    }
    return getPublicUpdateState();
  } finally {
    updateCheckInFlight = false;
  }
}

async function downloadAvailableUpdate() {
  if (updateDownloading || updateState.status === 'installing') return getPublicUpdateState();
  if (!updateState.version) return getPublicUpdateState();
  if (updateState.status === 'ready') return getPublicUpdateState();

  if (updateState.mode === 'external') {
    const url = updateState.releaseUrl || `https://github.com/${GH_REPO}/releases/latest`;
    if (isAllowedReleaseUrl(url)) shell.openExternal(url);
    return getPublicUpdateState();
  }

  if (updateState.mode === 'electron-updater') {
    const autoUpdater = getAutoUpdater();
    if (!autoUpdater) {
      return pushUpdateState({ status: 'error', error: 'Auto-updater is not available.' });
    }
    wireAutoUpdaterEvents(autoUpdater);
    updateDownloading = true;
    pushUpdateState({
      status: 'downloading',
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0, stage: 'downloading' },
      error: null,
    });
    autoUpdater.downloadUpdate().catch((err) => {
      // If autoUpdater.on('error') already switched mode to mac-zip/external and started fallback, don't race.
      if (updateState.mode !== 'electron-updater') return;
      updateDownloading = false;
      const msg = (err && (err.message || String(err))) || 'Download failed';
      if (/sign|signature|unsigned|staging|checksum/i.test(msg) && canUseVerifiedMacZip()) {
        fallbackMode = true;
        pushUpdateState({ status: 'available', mode: 'mac-zip', bundleNote: null, progress: null, error: null });
        downloadAvailableUpdate().catch(() => {});
        return;
      }
      pushUpdateState({ status: 'error', progress: null, error: msg });
    });
    return getPublicUpdateState();
  }

  // Verified macOS `.zip` pipeline (fail closed if bundle, zip, or latest-mac.yml is missing).
  const bundle = resolveInstallableMacBundle();
  const zipAsset = pendingReleaseAssets.zip;
  const ymlAsset = pendingReleaseAssets.yml;
  if (!bundle.appPath || !zipAsset || !ymlAsset) {
    return pushUpdateState({
      status: 'error',
      mode: 'external',
      bundleNote: bundle.reason || null,
      error: bundle.reason || 'Verified macOS update files are unavailable for this release.',
    });
  }

  updateDownloading = true;
  cleanupStagedInstall();
  const targetVersion = updateState.version;
  let stagingDir = null;

  try {
    stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maccleaner-upd-'));
    // Always write to a fixed local filename — never join untrusted remote names into paths.
    const zipPath = path.join(stagingDir, 'update.zip');
    const extractDir = path.join(stagingDir, 'extracted');
    fs.mkdirSync(extractDir, { mode: 0o700 });

    pushUpdateState({
      status: 'downloading',
      progress: { percent: 0, transferred: 0, total: zipAsset.size, bytesPerSecond: 0, stage: 'downloading' },
      error: null,
    });

    const dl = await downloadAssetToFile(zipAsset.url, zipPath, zipAsset.size, (p) => {
      pushUpdateState({ status: 'downloading', progress: p, error: null });
    });

    // Step 1: Mandatory SHA-512 verification against latest-mac.yml (fail closed).
    pushUpdateState({
      status: 'downloading',
      progress: { percent: 99, transferred: dl.bytes, total: dl.bytes, bytesPerSecond: 0, stage: 'verifying' },
    });

    const ymlText = await fetchHttpsText(ymlAsset.url, {
      maxBytes: 64 * 1024,
      timeoutMs: 15_000,
      validateUrl: (u) => isAllowedAssetUrl(u),
    });
    const expectedSha = parseLatestMacYmlSha512(ymlText, zipAsset.name);
    if (!expectedSha) {
      throw new Error('Could not verify release checksum in latest-mac.yml');
    }
    if (dl.sha512 !== expectedSha) {
      throw new Error('Downloaded update checksum mismatch — please try again');
    }

    // Step 2: Extract preserving macOS bundle metadata via ditto.
    pushUpdateState({
      status: 'downloading',
      progress: { percent: 99, transferred: dl.bytes, total: dl.bytes, bytesPerSecond: 0, stage: 'extracting' },
    });
    await execFileAsync('/usr/bin/ditto', ['-xk', zipPath, extractDir], 120_000);

    // Step 3: Verify extracted MacCleaner.app (strict name, no symlinks, matching bundle ID & version).
    const stagedApp = path.join(extractDir, 'MacCleaner.app');
    const contentsDir = path.join(stagedApp, 'Contents');
    const plistPath = path.join(contentsDir, 'Info.plist');
    let appSt, contentsSt, plistSt;
    try {
      appSt = fs.lstatSync(stagedApp);
      contentsSt = fs.lstatSync(contentsDir);
      plistSt = fs.lstatSync(plistPath);
    } catch {
      throw new Error('Update archive does not contain a valid MacCleaner.app bundle');
    }
    if (appSt.isSymbolicLink() || !appSt.isDirectory() ||
        contentsSt.isSymbolicLink() || !contentsSt.isDirectory() ||
        plistSt.isSymbolicLink() || !plistSt.isFile()) {
      throw new Error('Update archive contains an invalid or symlinked app bundle');
    }

    // Use `plutil -extract ... raw` so plists with <data>/<date> entries never break JSON conversion.
    const [{ stdout: rawBundleId }, { stdout: rawShortVer }] = await Promise.all([
      execFileAsync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath], 10_000),
      execFileAsync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plistPath], 10_000),
    ]);
    const bundleId = rawBundleId.trim();
    const shortVer = rawShortVer.trim();
    if (bundleId !== APP_BUNDLE_ID) {
      throw new Error(`Unexpected bundle identifier: ${bundleId || 'missing'}`);
    }
    if (shortVer !== targetVersion) {
      throw new Error(`Downloaded version (${shortVer || 'missing'}) did not match expected (${targetVersion})`);
    }

    // Remove the zip now that the verified .app is extracted.
    try { fs.unlinkSync(zipPath); } catch {}

    stagedInstall = { stagedApp, targetApp: bundle.appPath, stagingDir, version: targetVersion };
    const readySnap = pushUpdateState({
      status: 'ready',
      version: targetVersion,
      progress: { percent: 100, transferred: dl.bytes, total: dl.bytes, bytesPerSecond: 0, stage: 'ready' },
      error: null,
    });
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused()) {
      notifyUpdate(`Version ${targetVersion} is ready — click to quit and install.`);
    }
    return readySnap;
  } catch (err) {
    if (stagingDir) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
    const msg = err instanceof Error ? err.message : String(err);
    return pushUpdateState({ status: 'error', progress: null, error: msg });
  } finally {
    updateDownloading = false;
  }
}

async function installDownloadedUpdate() {
  if (updateState.status !== 'ready') return getPublicUpdateState();

  if (updateState.mode === 'electron-updater') {
    const autoUpdater = getAutoUpdater();
    if (!autoUpdater) {
      return pushUpdateState({ status: 'error', error: 'Auto-updater is not available.' });
    }
    pushUpdateState({ status: 'installing', error: null });
    setImmediate(() => {
      try {
        autoUpdater.quitAndInstall(false, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushUpdateState({ status: 'error', error: msg });
      }
    });
    return getPublicUpdateState();
  }

  if (updateState.mode === 'mac-zip' && stagedInstall) {
    const { stagedApp, targetApp, stagingDir } = stagedInstall;
    if (!fs.existsSync(stagedApp)) {
      cleanupStagedInstall();
      return pushUpdateState({ status: 'available', progress: null, error: 'Staged update was cleared — please download again.' });
    }

    // Determine whether swapping targetApp inside its parent dir (usually /Applications) requires admin.
    let needsAdmin = false;
    try {
      fs.accessSync(path.dirname(targetApp), fs.constants.W_OK);
      fs.accessSync(targetApp, fs.constants.W_OK);
    } catch {
      needsAdmin = true;
    }

    try {
      const logFile = path.join(os.homedir(), 'Library', 'Logs', 'MacCleaner', 'update.log');
      const script = buildMacReplaceScript({
        pid: process.pid,
        stagedApp,
        targetApp,
        stagingDir,
        needsAdmin,
        logFile,
      });
      const scriptPath = path.join(stagingDir, 'apply-update.sh');
      fs.writeFileSync(scriptPath, script, { mode: 0o700 });

      pushUpdateState({ status: 'installing', error: null });
      const child = spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => {
        pushUpdateState({ status: 'error', error: `Could not launch updater: ${err.message}` });
      });
      child.unref();

      // Give IPC response a tick to deliver 'installing' state, then quit cleanly.
      // Add a 3.5s app.exit(0) backstop so an open socket/timer can never wedge
      // the quit while apply-update.sh is waiting for our PID to exit.
      setTimeout(() => {
        if (updateState.status === 'installing') {
          app.quit();
          setTimeout(() => app.exit(0), 3_500);
        }
      }, 150);
      return getPublicUpdateState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return pushUpdateState({ status: 'error', error: `Could not launch updater: ${msg}` });
    }
  }

  return getPublicUpdateState();
}

function setupAutoUpdates() {
  if (!app.isPackaged) return; // dev runs don't auto-check on launch (manual Check still works)
  if (!autoUpdatesEnabled()) return;
  if (updateTimer) return;

  // Give the renderer a few seconds to settle before popping any update modal.
  if (updateBootTimer) clearTimeout(updateBootTimer);
  updateBootTimer = setTimeout(() => {
    updateBootTimer = null;
    performUpdateCheck({ manual: false }).catch(() => {});
  }, 4_500);
  updateBootTimer.unref?.();

  updateTimer = setInterval(() => {
    performUpdateCheck({ manual: false }).catch(() => {});
  }, UPDATE_CHECK_INTERVAL_MS);
  updateTimer.unref();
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
    if (updateBootTimer) clearTimeout(updateBootTimer);
    if (updateTimer) clearInterval(updateTimer);
    if (updateState.status !== 'installing') cleanupStagedInstall();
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
