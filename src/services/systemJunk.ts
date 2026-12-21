import { execFile } from 'child_process';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { SystemJunkCleanItemResult, SystemJunkId, SystemJunkItem } from '../models/types';
import { moveToTrash } from './cleaner';
import { diskUsage } from './diskUsage';
import { AppError } from '../middleware/errorHandler';

/**
 * systemJunk — macOS Update & System Data cleanup targets beyond ~/Library/Caches.
 *
 * Covers the highest-impact reclaimable macOS locations that Apple actually
 * permits removing (SIP-sealed /System/Library/AssetsV2 OTA payloads are NOT
 * touched because even root gets EPERM):
 *   - macos-installers:   /Applications/Install macOS*.app   (Trash, recoverable)
 *   - library-updates:    /Library/Updates/*                 (Admin, permanent)
 *   - tm-snapshots:       Time Machine local APFS snapshots  (Admin, tmutil thin)
 *   - user-logs:          ~/Library/Logs/*                   (Trash, recoverable)
 *   - xcode-derived-data: ~/Library/Developer/Xcode/DerivedData/* (Trash)
 *   - simulator-caches:   ~/Library/Developer/CoreSimulator/Caches/* (Trash)
 *
 * Zero client-supplied paths are ever accepted — callers pass allowlisted IDs.
 */

export const SYSTEM_JUNK_IDS: readonly SystemJunkId[] = [
  'macos-installers',
  'library-updates',
  'tm-snapshots',
  'user-logs',
  'xcode-derived-data',
  'simulator-caches',
] as const;

/** Categories whose cleanup is permanent (not moved to Trash) and requires explicit confirmation. */
export const PERMANENT_SYSTEM_JUNK_IDS: ReadonlySet<SystemJunkId> = new Set<SystemJunkId>([
  'library-updates',
  'tm-snapshots',
]);

const SYSTEM_JUNK_ID_SET = new Set<string>(SYSTEM_JUNK_IDS);
const MACOS_INSTALLER_RE = /^Install macOS.*\.app$/i;
const TM_SNAPSHOT_LINE_RE = /^com\.apple\.TimeMachine\.\d{4}-\d{2}-\d{2}-\d{6}\.local$/;
const ADMIN_CANCELLED_RE = /user cancell?ed|-128/i;

const WALK_MAX_NODES = 150_000;
const WALK_MAX_MS = 4_000;

let cleanInFlight = false;

interface ExecResult {
  stdout: string;
  stderr: string;
}

function execFileP(cmd: string, args: string[], timeoutMs = 15_000): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = Object.assign(new Error((stderr || err.message || `${cmd} failed`).trim()), {
          code: (err as NodeJS.ErrnoException).code,
          status: (err as { code?: number | string }).code,
          stderr: String(stderr || ''),
          stdout: String(stdout || ''),
        });
        reject(e);
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function appleScriptString(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

async function runAsAdmin(command: string): Promise<{ cancelled: boolean; stdout: string; error?: string }> {
  const script = `do shell script "${appleScriptString(command)}" with administrator privileges`;
  try {
    const { stdout } = await execFileP('/usr/bin/osascript', ['-e', script], 180_000);
    return { cancelled: false, stdout };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stdout = (err as { stdout?: string }).stdout ?? '';
    if (ADMIN_CANCELLED_RE.test(msg)) return { cancelled: true, stdout };
    return { cancelled: false, stdout, error: msg.trim() || 'osascript failed' };
  }
}

/** Parse the LAST `KEY=<exit-code>` marker emitted by the elevated admin shell. */
export function parseAdminExitMarker(stdout: string, key: string): number | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}=(\\d+)\\s*$`, 'gm');
  let last: number | null = null;
  for (const m of stdout.matchAll(re)) {
    last = Number(m[1]);
  }
  return last;
}

/**
 * Extract untruncated executable basenames from `ps -axo comm=` output.
 * Using `ps -axo comm=` instead of `pgrep -x` avoids macOS's 16-char kernel
 * `MAXCOMLEN` truncation (`osinstallersetupd` is 17 chars and never matches
 * `pgrep -x`).
 */
export function parseRunningProcessNames(psStdout: string): Set<string> {
  const names = new Set<string>();
  for (const raw of psStdout.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const base = path.posix.basename(trimmed);
    if (base) names.add(base);
  }
  return names;
}

/** Fail-closed running process snapshot (`null` means `ps` failed or returned empty → treat as busy). */
async function listRunningProcessNames(): Promise<Set<string> | null> {
  try {
    const { stdout } = await execFileP('/bin/ps', ['-axo', 'comm='], 6_000);
    if (!stdout.trim()) return null;
    return parseRunningProcessNames(stdout);
  } catch {
    return null;
  }
}

function hasAnyRunningProcess(running: Set<string> | null, names: string[]): boolean {
  if (running === null) return true; // fail closed when ps fails
  return names.some((n) => running.has(n));
}

/** Parse `tmutil listlocalsnapshots /` output into snapshot identifiers. */
export function parseLocalSnapshots(stdout: string): string[] {
  const out: string[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (TM_SNAPSHOT_LINE_RE.test(line)) out.push(line);
  }
  return out;
}

async function listLocalSnapshots(): Promise<string[]> {
  try {
    const { stdout } = await execFileP('/usr/bin/tmutil', ['listlocalsnapshots', '/'], 10_000);
    return parseLocalSnapshots(stdout);
  } catch {
    return [];
  }
}

/** Bounded no-follow directory walk returning size bytes + truncation flag. */
async function pathSizeCapped(
  target: string,
  budget: { nodes: number; deadline: number; truncated: boolean }
): Promise<number> {
  if (budget.nodes >= WALK_MAX_NODES || Date.now() >= budget.deadline) {
    budget.truncated = true;
    return 0;
  }
  budget.nodes++;
  let stat;
  try {
    stat = await fsp.lstat(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return stat.size;
  if (!stat.isDirectory()) return stat.size;
  let entries: string[];
  try {
    entries = await fsp.readdir(target);
  } catch {
    return 0;
  }
  let total = 0;
  for (const name of entries) {
    if (budget.nodes >= WALK_MAX_NODES || Date.now() >= budget.deadline) {
      budget.truncated = true;
      break;
    }
    total += await pathSizeCapped(path.join(target, name), budget);
  }
  return total;
}

/**
 * Enumerate direct, non-symlink children inside `dir` (verified via realpath
 * containment so symlinks can never escape).
 */
async function listSafeDirectChildren(
  dir: string,
  filter?: (name: string, isDir: boolean) => boolean
): Promise<string[]> {
  let realDir: string;
  try {
    const dirStat = await fsp.lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    realDir = await fsp.realpath(dir);
  } catch {
    return [];
  }
  let names: string[];
  try {
    names = await fsp.readdir(realDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (name === '.DS_Store') continue;
    const full = path.join(realDir, name);
    let stat;
    try {
      stat = await fsp.lstat(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (filter && !filter(name, stat.isDirectory())) continue;
    const realChild = await fsp.realpath(full).catch(() => null);
    if (!realChild || path.dirname(realChild) !== realDir) continue;
    out.push(realChild);
  }
  return out;
}

async function measureTargets(targets: string[]): Promise<{ sizeBytes: number; truncated: boolean }> {
  const budget = { nodes: 0, deadline: Date.now() + WALK_MAX_MS, truncated: false };
  let total = 0;
  for (const t of targets) {
    total += await pathSizeCapped(t, budget);
    if (budget.truncated) break;
  }
  return { sizeBytes: total, truncated: budget.truncated };
}

/**
 * Filter for `/Library/Updates` direct children: skip dotfiles and Apple's
 * root catalog plists (`index.plist`, `ProductMetadata.plist`, `PPDVersions.plist`)
 * that macOS keeps even on clean systems so we only target actual staged updates.
 */
export function isStagedUpdateEntry(name: string, isDir: boolean): boolean {
  if (name.startsWith('.')) return false;
  if (!isDir && /\.plist$/i.test(name)) return false;
  return true;
}

function targetDirFor(id: Exclude<SystemJunkId, 'tm-snapshots'>): {
  dir: string;
  filter?: (name: string, isDir: boolean) => boolean;
} {
  const home = os.homedir();
  switch (id) {
    case 'macos-installers':
      return { dir: '/Applications', filter: (name, isDir) => isDir && MACOS_INSTALLER_RE.test(name) };
    case 'library-updates':
      return { dir: '/Library/Updates', filter: isStagedUpdateEntry };
    case 'user-logs':
      return { dir: path.join(home, 'Library', 'Logs') };
    case 'xcode-derived-data':
      return { dir: path.join(home, 'Library', 'Developer', 'Xcode', 'DerivedData') };
    case 'simulator-caches':
      return { dir: path.join(home, 'Library', 'Developer', 'CoreSimulator', 'Caches') };
  }
}

/**
 * Scan macOS update payloads, Time Machine local APFS snapshots, user logs, and
 * developer build/simulator caches. Read-only, no admin prompt.
 */
export async function listSystemJunk(): Promise<SystemJunkItem[]> {
  if (process.platform !== 'darwin') {
    throw new AppError(409, 'NOT_MACOS', 'macOS update and system data cleanup is only available on macOS');
  }

  const [running, snapshots] = await Promise.all([
    listRunningProcessNames(),
    listLocalSnapshots(),
  ]);
  const installerBusy = hasAnyRunningProcess(running, ['InstallAssistant', 'osinstallersetupd', 'softwareupdate']);
  const xcodeBusy = hasAnyRunningProcess(running, ['Xcode', 'xcodebuild']);
  const simBusy = hasAnyRunningProcess(running, ['Xcode', 'Simulator']);

  const home = os.homedir();
  const defs: Array<{
    id: Exclude<SystemJunkId, 'tm-snapshots'>;
    title: string;
    description: string;
    location: string;
    requiresAdmin: boolean;
    permanent: boolean;
    blockedReason: string | null;
  }> = [
    {
      id: 'macos-installers',
      title: 'Downloaded macOS installers',
      description: 'Full "Install macOS …" apps left in /Applications after upgrading (often 12–16 GB). Moved to Trash.',
      location: '/Applications/Install macOS *.app',
      requiresAdmin: false,
      permanent: false,
      blockedReason: installerBusy ? 'A macOS installation is in progress' : null,
    },
    {
      id: 'library-updates',
      title: 'Staged macOS update files',
      description: 'Downloaded update packages staged in /Library/Updates. Permanent removal (asks for admin password).',
      location: '/Library/Updates',
      requiresAdmin: true,
      permanent: true,
      blockedReason: installerBusy ? 'macOS Software Update is currently running' : null,
    },
    {
      id: 'user-logs',
      title: 'User app logs & crash reports',
      description: 'Diagnostic logs and crash reports accumulated by apps. Moved to Trash.',
      location: path.join(home, 'Library', 'Logs'),
      requiresAdmin: false,
      permanent: false,
      blockedReason: null,
    },
    {
      id: 'xcode-derived-data',
      title: 'Xcode DerivedData',
      description: 'Re-buildable Xcode indexes and build intermediates. Moved to Trash.',
      location: path.join(home, 'Library', 'Developer', 'Xcode', 'DerivedData'),
      requiresAdmin: false,
      permanent: false,
      blockedReason: xcodeBusy ? 'Quit Xcode first' : null,
    },
    {
      id: 'simulator-caches',
      title: 'iOS Simulator caches',
      description: 'Cached Simulator runtime data that Xcode regenerates on demand. Moved to Trash.',
      location: path.join(home, 'Library', 'Developer', 'CoreSimulator', 'Caches'),
      requiresAdmin: false,
      permanent: false,
      blockedReason: simBusy ? 'Quit Xcode & Simulator first' : null,
    },
  ];

  const dirItems = await Promise.all(
    defs.map(async (def): Promise<SystemJunkItem> => {
      const { dir, filter } = targetDirFor(def.id);
      const targets = await listSafeDirectChildren(dir, filter);
      if (targets.length === 0) {
        return {
          ...def,
          sizeBytes: 0,
          truncated: false,
          itemCount: 0,
        };
      }
      const { sizeBytes, truncated } = await measureTargets(targets);
      return {
        ...def,
        sizeBytes,
        truncated,
        itemCount: targets.length,
      };
    })
  );

  const tmItem: SystemJunkItem = {
    id: 'tm-snapshots',
    title: 'Time Machine local snapshots',
    description: 'Local APFS snapshots held as Purgeable / "System Data". Thinned safely via Apple tmutil (asks for admin password).',
    location: 'tmutil thinlocalsnapshots /',
    sizeBytes: null,
    itemCount: snapshots.length,
    requiresAdmin: true,
    permanent: true,
    blockedReason: null,
  };

  // Order: macOS installers → staged /Library/Updates → Time Machine snapshots → logs → Xcode/Simulator.
  return [dirItems[0], dirItems[1], tmItem, dirItems[2], dirItems[3], dirItems[4]];
}

/** Validate and deduplicate requested SystemJunkIds. */
export function parseSystemJunkIds(raw: unknown): SystemJunkId[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AppError(400, 'BAD_IDS', 'ids must be a non-empty array');
  }
  const seen = new Set<SystemJunkId>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || !SYSTEM_JUNK_ID_SET.has(entry)) {
      throw new AppError(400, 'UNKNOWN_SYSTEM_JUNK_ID', `Unknown system junk id: ${String(entry)}`);
    }
    seen.add(entry as SystemJunkId);
  }
  return [...seen];
}

/**
 * Clean selected macOS update & system data categories.
 * Trash-bound categories go through OS Trash (`moveToTrash`); admin categories
 * (`/Library/Updates`, Time Machine local snapshots) execute in ONE combined
 * administrator prompt so the user only authenticates once.
 */
export async function cleanSystemJunk(ids: SystemJunkId[]): Promise<{
  results: SystemJunkCleanItemResult[];
  totalFreedBytes: number;
  cancelled: boolean;
}> {
  if (process.platform !== 'darwin') {
    throw new AppError(409, 'NOT_MACOS', 'macOS update and system data cleanup is only available on macOS');
  }
  if (cleanInFlight) {
    throw new AppError(409, 'CLEAN_IN_PROGRESS', 'A system data cleanup is already running.');
  }
  cleanInFlight = true;
  try {
    const results: SystemJunkCleanItemResult[] = [];
    let totalFreedBytes = 0;
    let cancelled = false;

    const running = await listRunningProcessNames();
    const installerBusy = hasAnyRunningProcess(running, ['InstallAssistant', 'osinstallersetupd', 'softwareupdate']);
    const xcodeBusy = hasAnyRunningProcess(running, ['Xcode', 'xcodebuild']);
    const simBusy = hasAnyRunningProcess(running, ['Xcode', 'Simulator']);

    // 1) Trash-bound categories (recoverable, no sudo).
    const trashIds = ids.filter(
      (id): id is 'macos-installers' | 'user-logs' | 'xcode-derived-data' | 'simulator-caches' =>
        !PERMANENT_SYSTEM_JUNK_IDS.has(id)
    );
    for (const id of trashIds) {
      if (id === 'macos-installers' && installerBusy) {
        results.push({ id, ok: false, freedBytes: 0, removedCount: 0, error: 'A macOS installation is in progress' });
        continue;
      }
      if (id === 'xcode-derived-data' && xcodeBusy) {
        results.push({ id, ok: false, freedBytes: 0, removedCount: 0, error: 'Quit Xcode first' });
        continue;
      }
      if (id === 'simulator-caches' && simBusy) {
        results.push({ id, ok: false, freedBytes: 0, removedCount: 0, error: 'Quit Xcode & Simulator first' });
        continue;
      }
      const { dir, filter } = targetDirFor(id);
      const targets = await listSafeDirectChildren(dir, filter);
      if (targets.length === 0) {
        results.push({ id, ok: true, freedBytes: 0, removedCount: 0 });
        continue;
      }
      const res = await moveToTrash(targets);
      totalFreedBytes += res.totalFreedBytes;
      const firstReason = res.failed[0]?.reason;
      results.push({
        id,
        ok: res.failed.length === 0,
        freedBytes: res.totalFreedBytes,
        removedCount: res.deleted.length,
        error:
          res.failed.length > 0
            ? `${res.failed.length} item(s) could not be moved to Trash${firstReason ? ` (${firstReason})` : ''}`
            : undefined,
      });
    }

    // 2) Admin-authorized categories combined into ONE password prompt, with
    //    independent exit-code capture so a partial rm failure does not abort
    //    tmutil or hide already-deleted files.
    const wantUpdates = ids.includes('library-updates');
    const wantTm = ids.includes('tm-snapshots');
    const adminCmds: string[] = [];
    let updateTargets: string[] = [];
    let updatesBeforeBytes = 0;
    let tmBeforeCount = 0;
    let freeBeforeBytes = 0;
    let runUpdates = false;
    let runTm = false;

    if (wantUpdates) {
      // Re-check installer processes after potentially slow Trash ops to narrow TOCTOU.
      const freshRunning = trashIds.length > 0 ? await listRunningProcessNames() : running;
      const updatesInstallerBusy = hasAnyRunningProcess(freshRunning, [
        'InstallAssistant',
        'osinstallersetupd',
        'softwareupdate',
      ]);
      if (updatesInstallerBusy) {
        results.push({
          id: 'library-updates',
          ok: false,
          freedBytes: 0,
          removedCount: 0,
          error: 'macOS Software Update is currently running',
        });
      } else {
        const { dir, filter } = targetDirFor('library-updates');
        updateTargets = await listSafeDirectChildren(dir, filter);
        if (updateTargets.length === 0) {
          results.push({ id: 'library-updates', ok: true, freedBytes: 0, removedCount: 0 });
        } else {
          updatesBeforeBytes = (await measureTargets(updateTargets)).sizeBytes;
          adminCmds.push(
            `rm_rc=0; /bin/rm -rf -- ${updateTargets.map(shellQuote).join(' ')} 2>&1 || rm_rc=$?; printf '\\n__MACCLEANER_RM_RC=%d\\n' "$rm_rc"`
          );
          runUpdates = true;
        }
      }
    }

    if (wantTm) {
      tmBeforeCount = (await listLocalSnapshots()).length;
      if (tmBeforeCount === 0) {
        results.push({ id: 'tm-snapshots', ok: true, freedBytes: 0, removedCount: 0 });
      } else {
        // Request macOS to thin up to ~10 TB at urgency 4 (highest safe level).
        adminCmds.push(
          `tm_rc=0; /usr/bin/tmutil thinlocalsnapshots / 10000000000000 4 2>&1 || tm_rc=$?; printf '\\n__MACCLEANER_TM_RC=%d\\n' "$tm_rc"`
        );
        runTm = true;
      }
    }

    if (adminCmds.length > 0) {
      if (runTm) {
        freeBeforeBytes = (await diskUsage('/').catch(() => ({ free: 0, total: 0 }))).free;
      }
      // End with `; true` so osascript always returns stdout containing per-step markers.
      const adminRes = await runAsAdmin(`${adminCmds.join('; ')}; true`);
      if (adminRes.cancelled) {
        cancelled = true;
        if (runUpdates) results.push({ id: 'library-updates', ok: false, freedBytes: 0, removedCount: 0, cancelled: true });
        if (runTm) results.push({ id: 'tm-snapshots', ok: false, freedBytes: 0, removedCount: 0, cancelled: true });
      } else {
        let updatesFreed = 0;
        if (runUpdates) {
          const rmRc = parseAdminExitMarker(adminRes.stdout, '__MACCLEANER_RM_RC');
          const { dir, filter } = targetDirFor('library-updates');
          const afterTargets = await listSafeDirectChildren(dir, filter);
          const afterBytes = afterTargets.length ? (await measureTargets(afterTargets)).sizeBytes : 0;
          updatesFreed = Math.max(0, updatesBeforeBytes - afterBytes);
          const removed = Math.max(0, updateTargets.length - afterTargets.length);
          totalFreedBytes += updatesFreed;
          const ok = !adminRes.error && rmRc === 0;
          const error = ok
            ? undefined
            : adminRes.error ||
              (removed > 0
                ? 'Some staged update files in /Library/Updates could not be removed'
                : 'Could not remove staged update files in /Library/Updates');
          results.push({ id: 'library-updates', ok, freedBytes: updatesFreed, removedCount: removed, error });
        }
        if (runTm) {
          const tmRc = parseAdminExitMarker(adminRes.stdout, '__MACCLEANER_TM_RC');
          const afterCount = (await listLocalSnapshots()).length;
          const freeAfterBytes = (await diskUsage('/').catch(() => ({ free: freeBeforeBytes, total: 0 }))).free;
          const removed = Math.max(0, tmBeforeCount - afterCount);
          // Avoid double-counting bytes freed by /Library/Updates, and never credit
          // unrelated disk churn when zero snapshots were actually thinned.
          const rawDelta = Math.max(0, freeAfterBytes - freeBeforeBytes);
          const freed = removed > 0 ? Math.max(0, rawDelta - updatesFreed) : 0;
          totalFreedBytes += freed;
          const ok = !adminRes.error && tmRc === 0;
          const error = ok
            ? undefined
            : adminRes.error || 'Time Machine local snapshot thinning reported an error';
          results.push({ id: 'tm-snapshots', ok, freedBytes: freed, removedCount: removed, error });
        }
      }
    }

    return { results, totalFreedBytes, cancelled };
  } finally {
    cleanInFlight = false;
  }
}
