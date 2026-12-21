import { execFile } from 'child_process';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { withFileLock } from './storage';
import { sanitizePath, isInside } from '../utils/pathSanitizer';
import { readPlistObject, parsePlistXmlTopLevel } from '../utils/plist';
import { AppError } from '../middleware/errorHandler';
import { LaunchAgent, LaunchAgentScope, MacOsUpdatesStatus } from '../models/types';

/**
 * maintenance — small, safe, no-sudo macOS upkeep actions for the "Maintenance"
 * tool. Nothing here is destructive or needs elevated privileges; commands that
 * *would* need root are reported as "skipped", never faked as success.
 *
 * Commands run through execFile (argv arrays, no shell), mirroring cleaner.ts.
 */

/**
 * A command hit its execFile timeout (Node killed the child with SIGTERM).
 * A distinct type so the API layer can answer with an honest code
 * (e.g. AUTOMATION_TIMEOUT) instead of a lying generic 500.
 */
export class CommandTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandTimeoutError';
  }
}

/**
 * Run a command via execFile (argv arrays, no shell). Rejects with
 * CommandTimeoutError when the `timeout` option fired (Node reports the kill
 * as killed+SIGTERM, or code ETIMEDOUT on some platforms) so callers can map
 * timeouts distinctly from ordinary command failures.
 */
function run(cmd: string, args: string[], timeoutMs = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    // 16 MB: `sfltool dumpbtm` / `launchctl print` can exceed Node's 1 MB default,
    // which would surface as a bogus command failure.
    // LC_ALL=C: `ps` prints "3,1" under comma-decimal locales, which the parsers here reject.
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout, stderr) => {
      if (err) {
        if ((err.killed && err.signal === 'SIGTERM') || err.code === 'ETIMEDOUT') {
          reject(new CommandTimeoutError(`${cmd} did not finish within ${timeoutMs}ms`));
        } else {
          // Keep the errno code (ENOENT = binary missing) — callers branch on it.
          reject(Object.assign(new Error((stderr || err.message || 'command failed').trim()), { code: err.code }));
        }
      } else {
        resolve(stdout);
      }
    });
  });
}

/** Escape a string for embedding inside an AppleScript double-quoted literal. */
function appleScriptString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

export interface MaintenanceResult {
  id: string;
  ok: boolean;
  message: string;
  /**
   * true = the action ran but could only do part of the work (e.g. DNS: the
   * resolver cache was cleared, but reloading mDNSResponder needs root and was
   * NOT done). The UI should show this honestly, not as a full success.
   */
  partial?: boolean;
  /**
   * When set, the action can be COMPLETED with elevated privileges by running
   * this in Terminal (mirrors the cask updater's Terminal-elevation path). The
   * UI can offer a "Finish in Terminal" button that POSTs to the elevate route.
   */
  elevate?: { action: string; hint: string };
}

/**
 * Flush the DNS cache honestly.
 *
 * On modern macOS the effective flush is `sudo killall -HUP mDNSResponder` —
 * `dscacheutil -flushcache` alone is largely a no-op, and `killall` without
 * root fails with "Operation not permitted". The background server is not root,
 * so we do NOT claim a full flush unless we actually reloaded mDNSResponder.
 *
 * If we can't reload it, we return `partial: true` with an honest message and
 * an `elevate` descriptor so the UI can offer to finish the real flush in
 * Terminal (same interactive-sudo pattern the cask updater uses). We never fake
 * success.
 */
export async function flushDns(): Promise<MaintenanceResult> {
  if (process.platform !== 'darwin') return { id: 'flush-dns', ok: false, message: 'macOS only' };
  const elevate = {
    action: 'flush-dns',
    hint: 'sudo killall -HUP mDNSResponder && sudo dscacheutil -flushcache',
  };
  try {
    // The unprivileged half — clears the directory-service resolver cache.
    await run('dscacheutil', ['-flushcache']);
  } catch (e) {
    // Even the resolver-cache clear failed — report it, offer the Terminal path.
    return {
      id: 'flush-dns',
      ok: false,
      message: e instanceof Error ? e.message : String(e),
      elevate,
    };
  }
  // Reloading mDNSResponder is the part that actually flushes the cache, and it
  // needs root. Attempt it; if we're not privileged it fails — say so honestly.
  try {
    await run('killall', ['-HUP', 'mDNSResponder']);
    return { id: 'flush-dns', ok: true, message: 'DNS cache flushed.' };
  } catch {
    return {
      id: 'flush-dns',
      ok: true,
      partial: true,
      message:
        'Resolver cache cleared, but fully flushing DNS needs administrator rights. ' +
        'Click "Finish in Terminal" to reload mDNSResponder with sudo.',
      elevate,
    };
  }
}

/**
 * Open Terminal and run a maintenance action that needs interactive sudo, so
 * the user can type their admin password. Mirrors updater.upgradeCaskInTerminal.
 * Only a fixed allowlist of commands is ever run — the `action` is validated
 * here and never interpolated from arbitrary input.
 */
export async function runMaintenanceInTerminal(action: string): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('macOS only');
  const COMMANDS: Record<string, string> = {
    'flush-dns': 'sudo killall -HUP mDNSResponder; sudo dscacheutil -flushcache; echo "DNS cache flushed."',
    'purge-memory': 'sudo purge; echo "Cached memory released."',
  };
  const cmd = Object.prototype.hasOwnProperty.call(COMMANDS, action) ? COMMANDS[action] : undefined;
  if (!cmd) throw new Error(`No Terminal action for "${action}"`);
  const esc = cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  try {
    // 60s: the first run shows macOS's "allow MacCleaner to control Terminal"
    // prompt — 10s expired while the user was still reading it (→ 500).
    await run('osascript', [
      '-e', 'tell application "Terminal"',
      '-e', 'activate',
      '-e', `do script "${esc}"`,
      '-e', 'end tell',
    ], 60000);
  } catch (e) {
    throw new AppError(
      409,
      'TERMINAL_UNAVAILABLE',
      `Could not open Terminal (allow MacCleaner to control Terminal in System Settings → Privacy & Security → Automation), or run this yourself: ${cmd.split(';')[0]}`
    );
  }
}

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export async function rebuildLaunchServices(): Promise<MaintenanceResult> {
  if (process.platform !== 'darwin') return { id: 'rebuild-launchservices', ok: false, message: 'macOS only' };
  try {
    // user + local domains → no sudo. Fixes duplicate / wrong "Open With" entries.
    // (`-kill` was removed on recent macOS — `-r` alone re-registers.)
    await run(LSREGISTER, ['-r', '-domain', 'local', '-domain', 'user'], 60000);
    return { id: 'rebuild-launchservices', ok: true, message: 'Launch Services rebuilt — "Open With" menus refreshed.' };
  } catch (e) {
    return { id: 'rebuild-launchservices', ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/* ---------- No-restart tune-up (long-uptime remedies) ----------
 * After a week or two without a restart the usual culprits are user-level UI
 * agents that have leaked or wedged (Dock, menu bar, Control Center, Finder)
 * and memory pinned by long-running apps. Each of these agents is relaunched
 * by launchd the instant it exits, so a `killall` is a clean in-place restart:
 * no logout, no lost windows. (WindowServer is deliberately NOT touched —
 * restarting it logs the user out.) */

/** `killall <name>`; "no matching processes" just means it wasn't running. */
async function relaunchAgent(name: string): Promise<boolean> {
  try {
    await run('/usr/bin/killall', [name], 30000); // killall alone took ~5s on a loaded Mac; 8s timed out
    return true;
  } catch {
    return false;
  }
}

async function refreshUi(): Promise<MaintenanceResult> {
  const names = ['Dock', 'SystemUIServer', 'ControlCenter', 'NotificationCenter'];
  const done: string[] = [];
  for (const n of names) if (await relaunchAgent(n)) done.push(n);
  await run('qlmanage', ['-r', 'cache'], 15000).catch(() => undefined); // Quick Look thumbnails
  return done.length
    ? { id: 'refresh-ui', ok: true, message: `Restarted ${done.join(', ')} — windows and apps untouched.` }
    : { id: 'refresh-ui', ok: false, message: 'None of the UI agents could be restarted.' };
}

async function relaunchFinder(): Promise<MaintenanceResult> {
  return (await relaunchAgent('Finder'))
    ? { id: 'relaunch-finder', ok: true, message: 'Finder relaunched.' }
    : { id: 'relaunch-finder', ok: false, message: 'Finder could not be relaunched.' };
}

/** `purge` needs root on current macOS — report honestly and offer Terminal. */
async function purgeMemory(): Promise<MaintenanceResult> {
  try {
    await run('purge', [], 30000);
    return { id: 'purge-memory', ok: true, message: 'Cached memory released.' };
  } catch {
    return {
      id: 'purge-memory',
      ok: false,
      partial: true,
      message: 'Releasing cached memory needs administrator rights.',
      elevate: { action: 'purge-memory', hint: 'sudo purge' },
    };
  }
}

export interface SystemHealth {
  uptimeSeconds: number;
  /** 1-minute load average divided by core count (≈1 = fully busy). */
  loadPerCore: number;
  swapUsedBytes: number | null;
  /** Kernel memory-pressure level. */
  pressure: 'normal' | 'warning' | 'critical' | null;
  /** Heaviest apps by resident memory (helper processes folded into their app). */
  topApps: Array<{ name: string; memBytes: number; cpuPercent: number }>;
}

/** Fold `ps` rows into apps: "/Applications/X.app/…/X Helper" counts toward X. */
export function groupProcesses(psOut: string): SystemHealth['topApps'] {
  const byApp = new Map<string, { memBytes: number; cpuPercent: number }>();
  for (const line of psOut.split('\n')) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const comm = m[3].trim();
    const app = /\/([^/]+)\.app\//.exec(comm);
    if (!app || comm.startsWith('/System/')) continue; // daemons and system UI (Finder, Dock) aren't the user's to quit
    const name = app[1];
    const cur = byApp.get(name) ?? { memBytes: 0, cpuPercent: 0 };
    cur.memBytes += Number(m[1]) * 1024;
    cur.cpuPercent += Number(m[2]);
    byApp.set(name, cur);
  }
  return [...byApp.entries()]
    .map(([name, v]) => ({ name, memBytes: v.memBytes, cpuPercent: Math.round(v.cpuPercent) }))
    .sort((a, b) => b.memBytes - a.memBytes)
    .slice(0, 6);
}

export async function systemHealth(): Promise<SystemHealth> {
  const [swap, level, ps] = await Promise.all([
    run('sysctl', ['-n', 'vm.swapusage'], 5000).catch(() => ''),
    run('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], 5000).catch(() => ''),
    run('ps', ['-axo', 'rss=,pcpu=,comm='], 10000).catch(() => ''),
  ]);
  const used = /used\s*=\s*([\d.]+)([MG])/.exec(swap);
  const lvl = parseInt(level, 10);
  return {
    uptimeSeconds: Math.floor(os.uptime()),
    loadPerCore: os.loadavg()[0] / Math.max(1, os.cpus().length),
    swapUsedBytes: used ? Math.round(parseFloat(used[1]) * (used[2] === 'G' ? 1024 ** 3 : 1024 ** 2)) : null,
    pressure: lvl === 1 ? 'normal' : lvl === 2 ? 'warning' : lvl === 4 ? 'critical' : null,
    topApps: groupProcesses(ps),
  };
}

export async function runMaintenance(id: string): Promise<MaintenanceResult> {
  switch (id) {
    case 'refresh-ui':
      return refreshUi();
    case 'relaunch-finder':
      return relaunchFinder();
    case 'purge-memory':
      return purgeMemory();
    case 'flush-dns':
      return flushDns();
    case 'rebuild-launchservices':
      return rebuildLaunchServices();
    default:
      return { id, ok: false, message: 'Unknown action' };
  }
}

/* ---------- Login items (user "Open at Login" apps) ---------- */

export interface LoginItem {
  name: string;
  path: string;
  /** true = launches hidden. */
  hidden: boolean;
  /** Present in the login-items list = will open at login. */
  enabled: boolean;
  /**
   * 'login' = classic System Events "Open at Login" entry (toggleable here).
   * 'background' = modern Background Task Management item (SMAppService,
   * LaunchAgent/Daemon registered by the app) — macOS owns the switch, so
   * the UI shows these read-only. This is where Adobe & co. live.
   */
  kind: 'login' | 'background';
  /** Short provenance line, e.g. the developer name or item type. */
  detail?: string;
  /**
   * Raw BTM Disposition string (e.g. "[enabled, disallowed]") — background
   * items only. Surfaced so the UI (and humans) can see WHY an item is
   * considered blocked without re-deriving it from `enabled`.
   */
  dispositionRaw?: string;
}

/** Render a macOS .app bundle's icon as a small PNG buffer (for the UI). */
export async function getAppIconPng(appPath: string): Promise<Buffer> {
  if (process.platform !== 'darwin') throw new Error('macOS only');
  if (!appPath.toLowerCase().endsWith('.app')) throw new Error('Not an app bundle');

  const realAppPath = await fsp.realpath(appPath).catch(() => null);
  const resDir = path.join(appPath, 'Contents', 'Resources');
  const realResDir = await fsp.realpath(resDir).catch(() => null);
  if (!realAppPath || !realResDir || !isInside(realAppPath, realResDir)) throw new Error('No icon');
  let icns = '';
  // Prefer the icon named in Info.plist, else the first .icns in Resources.
  try {
    const named = (await run('defaults', ['read', path.join(appPath, 'Contents', 'Info'), 'CFBundleIconFile'])).trim();
    if (named) {
      const candidate = path.resolve(resDir, named.endsWith('.icns') ? named : `${named}.icns`);
      if (isInside(resDir, candidate) && (await pathExists(candidate))) {
        const realCandidate = await fsp.realpath(candidate).catch(() => null);
        if (realCandidate && isInside(realResDir, realCandidate)) icns = realCandidate;
      }
    }
  } catch {
    /* no explicit icon name */
  }
  if (!icns) {
    const entries = await fsp.readdir(resDir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.icns')) continue;
      const realCandidate = await fsp.realpath(path.join(resDir, entry)).catch(() => null);
      if (realCandidate && isInside(realResDir, realCandidate)) {
        icns = realCandidate;
        break;
      }
    }
    if (!icns) throw new Error('No icon');
  }

  const out = path.join(os.tmpdir(), `tm-icon-${crypto.randomUUID()}.png`);
  try {
    await run('sips', ['-s', 'format', 'png', '-Z', '64', icns, '--out', out]);
    return await fsp.readFile(out);
  } finally {
    fsp.unlink(out).catch(() => {});
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Apple/system items we never show or touch — only user apps are managed. */
function isUserLoginItem(name: string, path: string): boolean {
  // Case-insensitive on purpose: default APFS is case-insensitive, so a
  // "/SYSTEM/…" spelling would slip past an exact-match check.
  if (path.toLowerCase().startsWith('/system/')) return false;
  if (/^com\.apple\./i.test(name)) return false;
  return true;
}

/**
 * macOS "Open at Login" items have no native disabled state — an item is either
 * in the list or not. To keep a turned-off app *visible as disabled* (instead of
 * vanishing), we remember the ones the user disabled in a small JSON file and
 * merge them back into the list as `enabled:false`.
 */
const MAINT_FILE = 'maintenance.json';
interface MaintStore {
  disabledLoginItems: { name: string; path: string }[];
}
type DisabledEntry = MaintStore['disabledLoginItems'][number];
const EMPTY_MAINT_STORE: MaintStore = { disabledLoginItems: [] };

/**
 * Read→mutate→write the disabled-login-items store under the per-file lock
 * (storage.ts `withFileLock` convention) so concurrent toggles/listings can't
 * lose each other's changes. withFileLock performs the write itself — never
 * call writeJsonFile inside the callback (it would queue behind this very
 * lock and deadlock). When the on-disk file is unreadable the lock
 * quarantines it (bytes preserved) and flags `skipWrite`; like
 * settings.persistLocked we retry once — the file is gone after quarantine,
 * so the retry legitimately starts fresh — and throw only if the data dir is
 * truly unwritable. Corrupt-file content is never "read" as a fallback and
 * then overwritten.
 */
async function mutateDisabled(mutate: (list: DisabledEntry[]) => DisabledEntry[]): Promise<MaintStore> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let quarantined = false;
    const next = await withFileLock<MaintStore>(MAINT_FILE, EMPTY_MAINT_STORE, (store, ctx) => {
      // Snapshot the lock-set flag BEFORE mutating (mirrors settings.ts).
      quarantined = ctx.skipWrite;
      if (quarantined) return store; // unreadable — change nothing this cycle
      // Corrupt/legacy shapes may hold a non-array value — start from []
      // rather than crashing every login-item call.
      const list = Array.isArray(store.disabledLoginItems) ? store.disabledLoginItems : [];
      return { disabledLoginItems: mutate(list) };
    });
    if (!quarantined) return next;
  }
  throw new Error('maintenance.json was unreadable and could not be rewritten');
}

/**
 * System Events osascripts get a long leash: the FIRST call after install can
 * sit behind the macOS TCC Automation consent dialog until the user clicks
 * "Allow" (or "Don't Allow"), and a busy System Events can take seconds per
 * item. 120s covers both; a hit is surfaced as CommandTimeoutError, not a
 * generic failure.
 */
const SYSTEM_EVENTS_TIMEOUT_MS = 120_000;

/**
 * Login-items listing result. `classicError` is null when the classic
 * (System Events) source succeeded or wasn't requested; a message string
 * means the classic query failed (TCC denial, timeout, …) while the
 * consent-free BTM items were still delivered.
 */
export interface LoginItemsResult {
  items: LoginItem[];
  classicError: string | null;
}

const LOGIN_ITEMS_TTL_MS = 60_000;
let loginItemsCache: { at: number; classic: boolean; items: LoginItem[]; classicError: string | null } | null = null;
let loginItemsCacheGen = 0;

/** Drop the cached list (called after any enable/disable change). */
export function invalidateLoginItemsCache(): void {
  loginItemsCacheGen++;
  loginItemsCache = null;
}

/**
 * List login/background items. Two sources:
 *  - classic "Open at Login" apps via System Events (osascript) — this needs
 *    Automation consent from macOS (prompts / -1743 if denied), so it is
 *    OPT-IN (includeClassic) and only fetched when the user asks for it;
 *  - modern BTM background items via `sfltool dumpbtm` — raises an
 *    administrator prompt on current macOS, so it is opt-in with the classic list.
 * A classic-source failure does NOT fail the listing: the BTM items are
 * returned regardless and the reason is reported as `classicError`. Results
 * are cached for 60s so tab-hopping doesn't re-run the osascript prompt
 * (classic failures are never cached, so a retry right after the user grants
 * Automation consent takes effect immediately); the cache is invalidated by
 * setLoginItemEnabled.
 */
export async function listLoginItems(opts: { includeClassic?: boolean } = {}): Promise<LoginItemsResult> {
  const includeClassic = opts.includeClassic !== false;
  if (process.platform !== 'darwin') return { items: [], classicError: null };
  if (
    loginItemsCache &&
    loginItemsCache.classic === includeClassic &&
    Date.now() - loginItemsCache.at < LOGIN_ITEMS_TTL_MS
  ) {
    return { items: loginItemsCache.items, classicError: loginItemsCache.classicError };
  }
  const gen = loginItemsCacheGen;

  const items: LoginItem[] = [];
  const activePaths = new Set<string>();
  let classicError: string | null = null;

  if (includeClassic) {
    try {
      const out = await run('osascript', [
        '-e', 'tell application "System Events"',
        '-e', 'set acc to ""',
        '-e', 'repeat with li in login items',
        '-e', 'set acc to acc & (name of li) & tab & (path of li) & tab & (hidden of li) & linefeed',
        '-e', 'end repeat',
        '-e', 'return acc',
        '-e', 'end tell',
      ], SYSTEM_EVENTS_TIMEOUT_MS);
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        const [name, path, hidden] = line.split('\t');
        if (!name || !path) continue;
        if (!isUserLoginItem(name, path)) continue;
        items.push({ name, path, hidden: hidden === 'true', enabled: true, kind: 'login' });
        activePaths.add(path);
      }
    } catch (e) {
      // The classic list is best-effort: a System Events failure (missing
      // Automation consent, timeout) must not sink the whole response — the
      // BTM items below are still valid. Report the reason instead.
      classicError = e instanceof Error ? e.message : String(e);
    }
  }

  if (includeClassic && classicError === null) {
    // Merge the remembered-disabled apps back in and prune the ones that came
    // back active — one locked read→mutate→write cycle so a concurrent toggle
    // can't be lost. (Only on classic success: without the live active list a
    // prune could wrongly delete remembered entries.)
    await mutateDisabled((disabled) => {
      const stillDisabled = disabled.filter((d) => !activePaths.has(d.path));
      for (const d of stillDisabled) {
        if (!isUserLoginItem(d.name, d.path)) continue;
        items.push({ name: d.name, path: d.path, hidden: false, enabled: false, kind: 'login' });
      }
      return stillDisabled;
    });
  }

  // Modern background items (SMAppService / BTM — Adobe Creative Cloud & co.)
  // don't appear in System Events at all; merge them in read-only. On current
  // macOS `sfltool dumpbtm` raises an ADMINISTRATOR prompt for non-root callers
  // (and hangs until answered), so it is opt-in exactly like the classic list —
  // never run it on a plain page load.
  if (includeClassic) {
    const bg = await backgroundItems();
    for (const b of bg.items) {
      if (activePaths.has(b.path)) continue;
      if (items.some((i) => i.name === b.name && i.path === b.path)) continue;
      items.push(b);
    }
    // A failed read must not look like "no background items" (nor be cached).
    if (bg.error) classicError = classicError ? `${classicError} ${bg.error}` : bg.error;
  }

  items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  if (classicError === null && gen === loginItemsCacheGen) {
    loginItemsCache = { at: Date.now(), classic: includeClassic, items, classicError };
  }
  return { items, classicError };
}

/* ---------- Background Task Management items (sfltool dumpbtm) ---------- */

interface BtmRecord {
  name: string;
  developer: string;
  type: string;
  disposition: string;
  identifier: string;
  url: string;
  executablePath: string;
  /** "Generation" field — bumped each time an app re-registers the item. */
  generation: number;
  /** UID section the record was printed under (null when the dump has none). */
  uid: number | null;
}

/**
 * Parse `sfltool dumpbtm` output. The dump is organized in per-user sections
 * and numbered records (real header shape: " Records for UID -2 : <uuid>",
 * UIDs may be negative):
 *    Records for UID 501 : …
 *     #3:
 *         UUID: …
 *         Name: DisplayLink Manager
 *         Type: app (0x2)
 *         Disposition: [enabled, allowed, notified] (0xb)
 *         URL: file:///Applications/DisplayLink%20Manager.app/
 * Each record remembers its section UID (so duplicates can be resolved in
 * favor of the current user) and its Generation (bumped on re-registration —
 * tie-breaker for duplicates). The literal "(null)" that dumps emit for
 * absent values is treated as an empty string for the text fields.
 */
function parseBtmDump(out: string): BtmRecord[] {
  const records: BtmRecord[] = [];
  let sectionUid: number | null = null;
  let current: BtmRecord | null = null;
  const flush = (): void => {
    if (current) records.push(current);
    current = null;
  };
  const clean = (v: string): string => (v === '(null)' ? '' : v);

  for (const line of out.split('\n')) {
    // Section headers look like " Records for UID -2 : <UUID>" — UIDs can be
    // negative (e.g. -2 = shared/system records) and the line carries a
    // leading space and a trailing dump UUID, so match only the prefix.
    const uidHeader = line.match(/^\s*Records for UID (-?\d+)/);
    if (uidHeader) {
      flush();
      sectionUid = Number(uidHeader[1]);
      continue;
    }
    const recordHeader = line.match(/^\s*#\d+:\s*$/);
    if (recordHeader) {
      flush();
      current = {
        name: '', developer: '', type: '', disposition: '', identifier: '',
        url: '', executablePath: '', generation: -1, uid: sectionUid,
      };
      continue;
    }
    if (!current) continue;
    const field = line.match(/^\s+([A-Za-z][A-Za-z0-9 ]*):\s*(.*)$/);
    if (!field) continue;
    const value = field[2].trim();
    switch (field[1]) {
      case 'Name': current.name = clean(value); break;
      case 'Developer Name': current.developer = clean(value); break;
      case 'Type': current.type = value; break;
      case 'Disposition': current.disposition = value; break;
      case 'Identifier': current.identifier = clean(value); break;
      case 'URL': current.url = clean(value); break;
      case 'Executable Path': current.executablePath = clean(value); break;
      case 'Generation': {
        const n = parseInt(value, 10);
        current.generation = Number.isFinite(n) ? n : -1;
        break;
      }
      default:
        break; // fields we don't use (UUID, …)
    }
  }
  flush();
  return records;
}

/**
 * Derive the on-disk path from a BTM record: the payload URL when it is a
 * proper file:// URL (percent-decoded; an optional localhost host is
 * stripped), else the record's Executable Path. Bundle-relative or
 * foreign-scheme URLs are not usable paths, so they fall back too. A trailing
 * slash is stripped so e.g. the BTM bundle URL "/Applications/Foo.app/"
 * matches the classic System Events path "/Applications/Foo.app" and the two
 * sources dedupe into one entry (DisplayLink case).
 */
function btmRecordPath(r: BtmRecord): string {
  let p = '';
  if (/^file:\/\//i.test(r.url)) {
    try {
      let rest = r.url.slice('file://'.length);
      if (/^localhost(?=\/)/i.test(rest)) rest = rest.slice('localhost'.length);
      p = decodeURIComponent(rest);
    } catch {
      p = ''; // malformed percent-encoding — fall through to the executable path
    }
  }
  if (!p) p = r.executablePath;
  if (p.length > 1 && p.endsWith('/')) p = p.replace(/\/+$/, '');
  return p;
}

/**
 * Whether a BTM record actually runs. Its disposition must say "enabled" AND
 * NOT "disallowed" — live dumps contain "[enabled, disallowed]" to mean the
 * app registered itself but the item is blocked, so a naive enabled-substring
 * check would misreport it as on.
 */
function btmEnabled(disposition: string): boolean {
  const d = disposition.toLowerCase();
  return d.includes('enabled') && !d.includes('disallowed');
}

/**
 * Whether record `a` beats incumbent `b` when a dump contains duplicate BTM
 * records (same identifier): records from the CURRENT user's UID section beat
 * other users'; a higher Generation (bumped on re-registration) beats older
 * ones; still tied → the incumbent (first seen) wins.
 */
function preferBtmRecord(a: BtmRecord, b: BtmRecord, myUid: number): boolean {
  const aMine = a.uid === myUid;
  const bMine = b.uid === myUid;
  if (aMine !== bMine) return aMine;
  return a.generation > b.generation;
}

/**
 * List non-Apple Background Task Management items (System Settings → General
 * → Login Items & Extensions). Modern apps register here via SMAppService —
 * they never show up in System Events "login items", which is why the
 * classic list alone misses things like Adobe Creative Cloud. macOS owns
 * the on/off switch for these; they are reported read-only.
 */
export async function listBackgroundItems(): Promise<LoginItem[]> {
  return (await backgroundItems()).items;
}

async function backgroundItems(): Promise<{ items: LoginItem[]; error: string | null }> {
  if (process.platform !== 'darwin') return { items: [], error: null };
  let out: string;
  try {
    // 60s: the user may need to answer the macOS administrator prompt.
    out = await run('sfltool', ['dumpbtm'], 60000);
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === 'ENOENT'; // older macOS without sfltool
    return {
      items: [],
      error: missing ? null : 'Background items could not be read (macOS needs an administrator approval for that list).',
    };
  }
  // dumpbtm repeats records per UID section (console user + other local
  // users). Dedupe preferring THIS process's uid, then the highest
  // Generation, then first-seen — see preferBtmRecord.
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const best = new Map<string, { r: BtmRecord; p: string }>();

  for (const r of parseBtmDump(out)) {
    if (!r.name) continue;
    if (/^apple(\s+inc\.?)?$/i.test(r.developer.trim()) || /^com\.apple\./i.test(r.identifier)) continue;
    // Records without a payload URL/executable are containers — skip them.
    const p = btmRecordPath(r);
    if (!p) continue;
    const key = r.identifier || `${r.name}|${p}`;
    const prev = best.get(key);
    if (!prev || preferBtmRecord(r, prev.r, myUid)) best.set(key, { r, p });
  }

  const items: LoginItem[] = [];
  for (const { r, p } of best.values()) {
    // developer was already "(null)"-cleaned by the parser.
    const dev = r.developer && r.developer !== r.name ? r.developer : '';
    items.push({
      name: r.name,
      path: p,
      hidden: false,
      enabled: btmEnabled(r.disposition),
      kind: 'background',
      detail: dev ? `${dev} — ${btmTypeLabel(r.type)}` : btmTypeLabel(r.type),
      dispositionRaw: r.disposition || undefined,
    });
  }
  return { items, error: null };
}

/** Human label for the BTM "Type:" field. */
function btmTypeLabel(type: string): string {
  if (type.startsWith('app')) return 'App background item';
  if (type.includes('daemon')) return 'Background daemon';
  if (type.includes('agent')) return 'Background agent';
  if (type.startsWith('developer')) return 'Background item';
  if (type.startsWith('login')) return 'Login item';
  return 'Background item';
}

/**
 * Enable or disable a login item. Disabling removes it from System Events but
 * *remembers* it so it stays listed as off; enabling re-adds it by path and
 * forgets it. macOS only; refuses Apple/system paths and macOS-owned BTM
 * items with typed errors (409) so the route never has to guess.
 */
export async function setLoginItemEnabled(name: string, path: string, enabled: boolean): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('Login items are managed on macOS only');
  // The route's guardBodyPath already sanitized, but this service is exported
  // and callable directly — apply the shared sanitizer here too so traversal
  // and blocklist rules always hold (PathRejectedError → 400 upstream), and
  // work on the resolved absolute path (also expands a leading ~).
  const cleanPath = sanitizePath(path);
  if (!isUserLoginItem(name, cleanPath)) {
    throw new AppError(409, 'LOGIN_ITEM_SYSTEM', 'Refusing to modify a system login item');
  }
  // Only classic .app login items are toggleable through System Events.
  // Background (BTM) items point at executables/plists and are owned by macOS.
  if (!cleanPath.toLowerCase().endsWith('.app')) {
    throw new AppError(
      409,
      'LOGIN_ITEM_BTM',
      'Background items are managed by macOS — toggle them in System Settings → General → Login Items & Extensions'
    );
  }

  if (enabled) {
    const esc = appleScriptString(cleanPath);
    await run('osascript', [
      '-e', 'tell application "System Events"',
      '-e', `if (count of (every login item whose path is "${esc}")) is 0 then`,
      '-e', `make new login item at end with properties {path:"${esc}", hidden:false}`,
      '-e', 'end if',
      '-e', 'end tell',
    ], SYSTEM_EVENTS_TIMEOUT_MS);
    // Re-enabled → forget the remembered entry (one locked cycle).
    await mutateDisabled((disabled) => disabled.filter((d) => d.path !== cleanPath));
  } else {
    // Delete by EXACT path, not by name: `whose name is X` removed EVERY
    // same-named item (different apps can share a display name) while only
    // the toggled path was remembered afterwards. Enumerate the matches
    // first so EVERY deleted entry lands in the disabled store, then delete
    // them all.
    const esc = appleScriptString(cleanPath);
    const out = await run('osascript', [
      '-e', 'tell application "System Events"',
      '-e', 'set acc to ""',
      '-e', `repeat with li in (every login item whose path is "${esc}")`,
      '-e', 'set acc to acc & (name of li) & tab & (path of li) & linefeed',
      '-e', 'end repeat',
      '-e', `delete (every login item whose path is "${esc}")`,
      '-e', 'return acc',
      '-e', 'end tell',
    ], SYSTEM_EVENTS_TIMEOUT_MS);

    const removed: DisabledEntry[] = [];
    for (const line of out.split('\n')) {
      if (!line.trim()) continue;
      const [n, p] = line.split('\t');
      if (!p) continue;
      removed.push({ name: n || name, path: p });
    }
    // Guarantee the toggled entry is remembered even when the enumeration
    // came back empty (System Events may return nothing for the specifier).
    if (!removed.some((r) => r.path === cleanPath)) removed.push({ name, path: cleanPath });
    await mutateDisabled((disabled) => {
      // Drop any remembered entries for the deleted paths, then append —
      // deduped by path so deleting duplicates of one app can't double-book
      // the store.
      const keep = disabled.filter((d) => !removed.some((r) => r.path === d.path));
      const merged: DisabledEntry[] = [];
      const seen = new Set<string>();
      for (const e of [...keep, ...removed]) {
        if (seen.has(e.path)) continue;
        seen.add(e.path);
        merged.push(e);
      }
      return merged;
    });
  }
  invalidateLoginItemsCache();
}

/* ---------- Background items (LaunchAgents + third-party LaunchDaemons) ---------- */

const LAUNCH_LABEL_RE = /^[A-Za-z0-9._@+-]+$/;
const PROTECTED_LAUNCH_LABEL_RE = /^(?:com\.apple\.|com\.dronx\.maccleaner\.)/i;
const ADMIN_CANCELLED_RE = /user cancell?ed|-128/i;

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

async function runAsAdmin(command: string): Promise<{ cancelled: boolean; error?: string }> {
  const script = `do shell script "${appleScriptString(command)}" with administrator privileges`;
  try {
    await run('/usr/bin/osascript', ['-e', script], 180_000);
    return { cancelled: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (ADMIN_CANCELLED_RE.test(msg)) return { cancelled: true };
    return { cancelled: false, error: msg.trim() || 'osascript failed' };
  }
}

/**
 * Parse a .plist (binary or XML) into a plain object (JSON with XML1 fallback
 * for plists containing <data>/<date>). Returns {} on any failure so a single
 * unreadable agent can't sink the listing.
 */
async function readPlistJson(plistPath: string): Promise<Record<string, unknown>> {
  try {
    return await readPlistObject(plistPath, 5000);
  } catch {
    return {};
  }
}

function launchDomainForScope(scope: LaunchAgentScope, uid: number): string {
  return scope === 'system-daemon' ? 'system' : `gui/${uid}`;
}

/**
 * Parse `launchctl print-disabled <domain>` into a label → disabled map.
 * Returns an empty map if the command fails.
 */
async function readDisabledOverrides(domain: string): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  try {
    const out = await run('launchctl', ['print-disabled', domain], 5000);
    for (const line of out.split('\n')) {
      const m = /^\s*"([^"]+)"\s*=>\s*(enabled|disabled|true|false)/i.exec(line);
      if (!m) continue;
      const val = m[2].toLowerCase();
      map.set(m[1], val === 'disabled' || val === 'true');
    }
  } catch {
    /* best effort */
  }
  return map;
}

/**
 * Whether a LaunchAgent / LaunchDaemon is currently loaded/enabled in its
 * launchd domain. Falls back to `print-disabled` overrides and the plist's own
 * `Disabled` key when `launchctl print` can't answer.
 */
async function launchAgentEnabled(
  label: string,
  disabledKey: boolean,
  domain: string,
  disabledMap?: Map<string, boolean>
): Promise<boolean | null> {
  try {
    await run('launchctl', ['print', `${domain}/${label}`], 5000);
    return true; // present in the domain → loaded
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/could not find|no such|not find service|\b113\b|\b165\b/i.test(msg)) return false;
    if (disabledMap?.has(label)) return !disabledMap.get(label);
    return disabledKey ? false : null;
  }
}

/** Poll launchd briefly after bootout — exit 36 ("Operation now in progress") tears down asynchronously. */
async function waitUntilUnloaded(label: string, domain: string): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const still = await launchAgentEnabled(label, true, domain);
    if (still !== true) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return (await launchAgentEnabled(label, true, domain)) !== true;
}

/** Bounded-concurrency mapper so listing 100+ plists never spawns 100 processes at once. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

function launchDirs(): Array<{ dir: string; scope: LaunchAgentScope }> {
  return [
    { dir: path.join(os.homedir(), 'Library', 'LaunchAgents'), scope: 'user' },
    { dir: '/Library/LaunchAgents', scope: 'system-agent' },
    { dir: '/Library/LaunchDaemons', scope: 'system-daemon' },
  ];
}

/**
 * List third-party LaunchAgents (~/Library/LaunchAgents, /Library/LaunchAgents)
 * and LaunchDaemons (/Library/LaunchDaemons) — covering vendor auto-updaters
 * (Google, Adobe, Microsoft, etc.). Apple system labels and MacCleaner's own
 * fan helper are excluded. macOS only.
 */
export async function listLaunchAgents(): Promise<LaunchAgent[]> {
  if (process.platform !== 'darwin') return [];
  const uid = os.userInfo().uid;
  const dirs = launchDirs();

  // Fetch launchd disabled-override maps once per domain (2 calls total).
  const [guiDisabled, sysDisabled] = await Promise.all([
    readDisabledOverrides(`gui/${uid}`),
    readDisabledOverrides('system'),
  ]);

  const candidates: Array<{ file: string; dir: string; scope: LaunchAgentScope; domain: string; disabledMap: Map<string, boolean> }> = [];
  for (const { dir, scope } of dirs) {
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      continue;
    }
    const domain = launchDomainForScope(scope, uid);
    const disabledMap = scope === 'system-daemon' ? sysDisabled : guiDisabled;
    for (const file of entries) {
      if (file.toLowerCase().endsWith('.plist')) {
        candidates.push({ file, dir, scope, domain, disabledMap });
      }
    }
  }

  const built = await mapLimit(candidates, 8, async ({ file, dir, scope, domain, disabledMap }): Promise<LaunchAgent | null> => {
    const stem = file.replace(/\.plist$/i, '');
    if (PROTECTED_LAUNCH_LABEL_RE.test(stem)) return null;
    const full = path.join(dir, file);
    const stat = await fsp.lstat(full).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    const j = await readPlistJson(full);
    const label = typeof j.Label === 'string' && j.Label.trim() ? j.Label.trim() : stem;
    if (!label || PROTECTED_LAUNCH_LABEL_RE.test(label) || !LAUNCH_LABEL_RE.test(label)) return null;

    let program: string | null = null;
    const args = j.ProgramArguments;
    if (Array.isArray(args) && typeof args[0] === 'string') program = args[0];
    else if (typeof j.Program === 'string') program = j.Program;

    const disabledKey = j.Disabled === true;
    return {
      label,
      path: full,
      program,
      runAtLoad: j.RunAtLoad === true,
      keepAlive: j.KeepAlive === true || (j.KeepAlive != null && typeof j.KeepAlive === 'object'),
      enabled: await launchAgentEnabled(label, disabledKey, domain, disabledMap),
      scope,
    };
  });

  const agents = built.filter((a): a is LaunchAgent => a !== null);
  agents.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  return agents;
}

/**
 * Enable or disable a third-party LaunchAgent or LaunchDaemon via launchctl.
 * Strictly confined to regular .plist files directly inside the realpath-verified
 * ~/Library/LaunchAgents, /Library/LaunchAgents, or /Library/LaunchDaemons dirs.
 * Symlinks, Apple system items (com.apple.*), and MacCleaner's own helper are
 * refused. System-wide items prompt for macOS administrator privileges.
 */
export async function setLaunchAgentEnabled(
  agentPath: string,
  enabled: boolean
): Promise<{ ok: boolean; cancelled?: boolean }> {
  if (process.platform !== 'darwin') throw new Error('LaunchAgents are managed on macOS only');
  if (
    typeof agentPath !== 'string' ||
    !agentPath ||
    agentPath.length > 4096 ||
    /[\0\r\n]/.test(agentPath) ||
    !path.isAbsolute(agentPath)
  ) {
    throw new AppError(400, 'LAUNCH_AGENT_INVALID', 'A valid absolute LaunchAgent path is required');
  }
  const cleanPath = path.resolve(agentPath);
  if (!cleanPath.toLowerCase().endsWith('.plist')) {
    throw new AppError(400, 'LAUNCH_AGENT_INVALID', 'LaunchAgent must be a .plist file');
  }

  const dirs = launchDirs();
  const matched = dirs.find((d) => path.dirname(cleanPath) === d.dir);
  if (!matched) {
    throw new AppError(
      400,
      'LAUNCH_AGENT_OUTSIDE_DIR',
      'Refusing to manage a background item outside ~/Library/LaunchAgents, /Library/LaunchAgents, or /Library/LaunchDaemons'
    );
  }

  let stat;
  try {
    stat = await fsp.lstat(cleanPath);
  } catch {
    throw new AppError(404, 'LAUNCH_AGENT_NOT_FOUND', 'Background item not found');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new AppError(400, 'LAUNCH_AGENT_INVALID', 'Background item must be a regular plist file, not a symlink');
  }
  const [realDir, realFile] = await Promise.all([
    fsp.realpath(matched.dir).catch(() => null),
    fsp.realpath(cleanPath).catch(() => null),
  ]);
  if (!realDir || !realFile || path.dirname(realFile) !== realDir) {
    throw new AppError(400, 'LAUNCH_AGENT_OUTSIDE_DIR', 'Refusing to manage a background item outside its allowed directory');
  }

  const stem = path.basename(cleanPath).replace(/\.plist$/i, '');
  if (PROTECTED_LAUNCH_LABEL_RE.test(stem)) {
    throw new AppError(409, 'LAUNCH_AGENT_SYSTEM', 'Refusing to modify an Apple or MacCleaner system background item');
  }

  const j = await readPlistJson(cleanPath);
  const label = typeof j.Label === 'string' && j.Label.trim() ? j.Label.trim() : stem;
  if (!label || PROTECTED_LAUNCH_LABEL_RE.test(label) || !LAUNCH_LABEL_RE.test(label)) {
    throw new AppError(409, 'LAUNCH_AGENT_SYSTEM', 'Refusing to modify an Apple, MacCleaner, or invalid system background item');
  }

  const uid = os.userInfo().uid;
  const domain = launchDomainForScope(matched.scope, uid);
  const target = `${domain}/${label}`;

  if (matched.scope === 'user') {
    if (enabled) {
      await run('launchctl', ['enable', target], 8000).catch(() => {});
      try {
        await run('launchctl', ['bootstrap', domain, cleanPath], 8000);
      } catch (err) {
        const alreadyLoaded = await launchAgentEnabled(label, false, domain);
        if (alreadyLoaded !== true) throw err;
      }
    } else {
      await run('launchctl', ['disable', target], 8000).catch(() => {});
      let bootoutErr: unknown = null;
      try {
        await run('launchctl', ['bootout', target], 8000);
      } catch {
        try {
          await run('launchctl', ['bootout', domain, cleanPath], 8000);
        } catch (err2) {
          bootoutErr = err2;
        }
      }
      // launchctl bootout often exits 36 ("Operation now in progress") while tearing down asynchronously.
      const unloaded = await waitUntilUnloaded(label, domain);
      if (!unloaded && bootoutErr) throw bootoutErr;
      if (!unloaded) {
        throw new AppError(500, 'LAUNCH_AGENT_FAILED', `${label} is still running (may be managed by macOS System Settings)`);
      }
    }
    return { ok: true };
  }

  // System-wide agent/daemon (/Library/LaunchAgents or /Library/LaunchDaemons)
  // requires administrator privileges via native macOS authorization dialog.
  // Require enable/disable to succeed, tolerate only idempotent bootstrap/bootout
  // errors (including exit 36 = EINPROGRESS), and verify post-toggle state.
  const qTarget = shellQuote(target);
  const qDomain = shellQuote(domain);
  const qPath = shellQuote(cleanPath);
  const cmd = enabled
    ? `/bin/launchctl enable ${qTarget} && (/bin/launchctl bootstrap ${qDomain} ${qPath} || /bin/launchctl print ${qTarget} >/dev/null 2>&1)`
    : `/bin/launchctl disable ${qTarget} && (rc=0; /bin/launchctl bootout ${qTarget} 2>/dev/null || rc=$?; if [ "$rc" -ne 0 ] && [ "$rc" -ne 36 ]; then rc=0; /bin/launchctl bootout ${qDomain} ${qPath} 2>/dev/null || rc=$?; fi; [ "$rc" -eq 0 ] || [ "$rc" -eq 36 ] || ! /bin/launchctl print ${qTarget} >/dev/null 2>&1)`;
  const res = await runAsAdmin(cmd);
  if (res.cancelled) return { ok: false, cancelled: true };
  if (res.error) throw new AppError(500, 'LAUNCH_AGENT_FAILED', res.error);
  if (enabled) {
    const after = await launchAgentEnabled(label, false, domain);
    if (after === false) {
      throw new AppError(500, 'LAUNCH_AGENT_FAILED', `Could not start ${label} in ${domain}`);
    }
  } else {
    const unloaded = await waitUntilUnloaded(label, domain);
    if (!unloaded) {
      throw new AppError(500, 'LAUNCH_AGENT_FAILED', `${label} is still running (may be managed by macOS System Settings)`);
    }
  }
  return { ok: true };
}

/* ---------- macOS Automatic Updates control ---------- */

const SW_UPDATE_DOMAIN = '/Library/Preferences/com.apple.SoftwareUpdate';
const COMMERCE_DOMAIN = '/Library/Preferences/com.apple.commerce';
const SW_UPDATE_PLIST = `${SW_UPDATE_DOMAIN}.plist`;
const COMMERCE_PLIST = `${COMMERCE_DOMAIN}.plist`;

/** Interpret a plist boolean (native bool or legacy 0/1 integer) with fallback. */
export function parsePlistBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

/**
 * Read a macOS preference domain through `defaults export` so we see live
 * `cfprefsd` state immediately after `defaults write` (raw plist files on disk
 * can lag behind `cfprefsd` caching). Falls back to reading the plist directly.
 */
async function readDefaultsDomain(domain: string, fallbackPlist: string): Promise<Record<string, unknown>> {
  try {
    const xml = await run('/usr/bin/defaults', ['export', domain, '-'], 5000);
    if (xml && xml.includes('<dict')) return parsePlistXmlTopLevel(xml);
  } catch {
    /* domain may not exist yet or defaults export failed — fall back to plist */
  }
  return readPlistJson(fallbackPlist);
}

/** Read current macOS Software Update automation preferences (read-only, no sudo). */
export async function getMacOsUpdatesStatus(): Promise<MacOsUpdatesStatus> {
  if (process.platform !== 'darwin') {
    throw new AppError(409, 'NOT_MACOS', 'macOS update settings are only available on macOS');
  }
  const [sw, commerce] = await Promise.all([
    readDefaultsDomain(SW_UPDATE_DOMAIN, SW_UPDATE_PLIST),
    readDefaultsDomain(COMMERCE_DOMAIN, COMMERCE_PLIST),
  ]);
  return {
    automaticCheck: parsePlistBool(sw.AutomaticCheckEnabled, true),
    automaticDownload: parsePlistBool(sw.AutomaticDownload, true),
    autoInstallMacOS: parsePlistBool(sw.AutomaticallyInstallMacOSUpdates, false),
    autoInstallApps: parsePlistBool(commerce.AutoUpdate, false),
    securityUpdates:
      parsePlistBool(sw.CriticalUpdateInstall, true) && parsePlistBool(sw.ConfigDataInstall, true),
  };
}

/**
 * Enable or pause macOS automatic OS & App Store updates via an administrator
 * prompt. Deliberately leaves XProtect / critical security data updates
 * (`CriticalUpdateInstall`, `ConfigDataInstall`) untouched.
 */
export async function setMacOsUpdatesEnabled(
  enabled: boolean
): Promise<{ ok: boolean; cancelled?: boolean; status: MacOsUpdatesStatus }> {
  if (process.platform !== 'darwin') {
    throw new AppError(409, 'NOT_MACOS', 'macOS update settings are only available on macOS');
  }
  const flag = enabled ? 'TRUE' : 'FALSE';
  const cmd = [
    `/usr/bin/defaults write ${SW_UPDATE_DOMAIN} AutomaticCheckEnabled -bool ${flag}`,
    `/usr/bin/defaults write ${SW_UPDATE_DOMAIN} AutomaticDownload -bool ${flag}`,
    `/usr/bin/defaults write ${SW_UPDATE_DOMAIN} AutomaticallyInstallMacOSUpdates -bool ${flag}`,
    `/usr/bin/defaults write ${COMMERCE_DOMAIN} AutoUpdate -bool ${flag}`,
  ].join(' && ');
  const res = await runAsAdmin(cmd);
  const status = await getMacOsUpdatesStatus();
  if (res.cancelled) return { ok: false, cancelled: true, status };
  if (res.error) throw new AppError(500, 'MACOS_UPDATES_FAILED', res.error);
  return { ok: true, status };
}
