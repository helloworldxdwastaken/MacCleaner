import { execFile } from 'child_process';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { CleanResult } from '../models/types';
import { isInside } from '../utils/pathSanitizer';

/** Remove duplicate paths and children already covered by an ancestor in `paths`. */
function dedupeOverlappingPaths(paths: string[]): string[] {
  const unique = [...new Set(paths)];
  // Sort shortest first so ancestors are kept ahead of their descendants.
  unique.sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const p of unique) {
    if (!kept.some((ancestor) => isInside(ancestor, p))) {
      kept.push(p);
    }
  }
  return kept;
}

/**
 * Cleaner — moves files to the system trash and opens paths in the OS.
 * Nothing here ever hard-deletes: every removal goes through the platform's
 * native trash so the user can undo from Finder/Files/Explorer.
 *
 * All commands run through execFile (argv arrays, no shell) so paths with
 * quotes, spaces or $(...) can never be interpreted as shell syntax.
 */

function run(cmd: string, args: string[], timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) {
        const detail = (stderr || err.message || 'command failed').trim();
        reject(new Error(detail));
      } else {
        resolve();
      }
    });
  });
}

/**
 * Logical size of a path in bytes: the file's own size, or (for a directory)
 * the recursive sum of its contents. Symlinks are counted as their own link
 * size and never followed — mirrors diskScanner's lstat-based, no-follow policy
 * so we never double-count or loop. Unreadable entries contribute 0. Used to
 * report authoritative freed bytes: we measure BEFORE trashing.
 */
async function measureSize(p: string): Promise<number> {
  let stat;
  try {
    stat = await fsp.lstat(p);
  } catch {
    return 0; // vanished / unreadable
  }
  if (!stat.isDirectory()) return stat.size; // files + symlinks: own size, no follow
  let total = 0;
  let entries: string[];
  try {
    entries = await fsp.readdir(p);
  } catch {
    return total; // permission-denied dir — count nothing beneath it
  }
  for (const name of entries) {
    total += await measureSize(path.join(p, name));
  }
  return total;
}

/**
 * JXA script using Foundation's native NSFileManager.trashItemAtURL:
 * reads a JSON array of paths from stdin (avoiding ARG_MAX/envp limits) and
 * moves each to the real macOS Trash (~/.Trash with Finder "Put Back" support)
 * WITHOUT invoking Finder's interactive UI — eliminating blocking permission
 * alerts and repeated Touch ID prompts on read-only cache files.
 *
 * IMPORTANT: In JXA's Objective-C bridge, out-pointer (`^@`) parameters such as
 * `resultingItemURL:(NSURL **)` MUST receive `Ref()`, NOT JS `null` (which
 * throws `Error: Can't convert types.`).
 */
const MAC_JXA_TRASH_SCRIPT = [
  "ObjC.import('Foundation');",
  'const fm = $.NSFileManager.defaultManager;',
  'const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;',
  'const raw = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)) || "[]";',
  'const paths = JSON.parse(raw);',
  'const out = [];',
  'for (let i = 0; i < paths.length; i++) {',
  '  const p = paths[i];',
  '  try {',
  '    const url = $.NSURL.fileURLWithPath(p);',
  '    const outUrl = Ref();',
  '    const err = Ref();',
  '    const ok = fm.trashItemAtURLResultingItemURLError(url, outUrl, err);',
  '    if (ok) {',
  '      out.push({ path: p, ok: true });',
  '    } else {',
  '      let reason = "Could not move to Trash";',
  '      try {',
  '        if (err[0] && err[0].localizedDescription) reason = String(ObjC.unwrap(err[0].localizedDescription));',
  '      } catch (e) {}',
  '      out.push({ path: p, ok: false, reason });',
  '    }',
  '  } catch (e) {',
  '    out.push({ path: p, ok: false, reason: String(e) });',
  '  }',
  '}',
  'JSON.stringify(out);',
].join('\n');

function runMacJxaTrash(batch: string[], timeoutMs = 60000): Promise<Array<{ path: string; ok: boolean; reason?: string }>> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', MAC_JXA_TRASH_SCRIPT],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || 'osascript failed').trim()));
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          if (!Array.isArray(parsed)) throw new Error('Unexpected JXA trash output');
          resolve(parsed as Array<{ path: string; ok: boolean; reason?: string }>);
        } catch (parseErr) {
          reject(new Error(parseErr instanceof Error ? parseErr.message : 'Invalid JXA trash output'));
        }
      }
    );
    child.stdin?.on('error', () => { /* child may exit early on error */ });
    child.stdin?.end(JSON.stringify(batch));
  });
}

async function trashOneNonDarwin(p: string): Promise<void> {
  // Confirm the path still exists (and learn file-vs-dir for Windows).
  const stat = await fsp.lstat(p); // throws ENOENT -> caught by caller

  if (process.platform === 'win32') {
    const method = stat.isDirectory() ? 'DeleteDirectory' : 'DeleteFile';
    // FileIO.FileSystem routes through the Recycle Bin natively.
    const ps = [
      'Add-Type -AssemblyName Microsoft.VisualBasic;',
      `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}(`,
      `[string]$env:TREEMAP_TRASH_TARGET,`,
      `'OnlyErrorDialogs', 'SendToRecycleBin')`,
    ].join(' ');
    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', ps],
        { timeout: 20000, windowsHide: true, env: { ...process.env, TREEMAP_TRASH_TARGET: p } },
        (err, _stdout, stderr) => {
          if (err) reject(new Error((stderr || err.message).trim()));
          else resolve();
        }
      );
    });
    return;
  }

  // Linux & friends: freedesktop trash via gio (GLib), present on all
  // mainstream desktop distros.
  await run('gio', ['trash', p]);
}

/** Move every path to the system trash; per-path failures don't abort the batch. */
export async function moveToTrash(paths: string[]): Promise<CleanResult> {
  const uniquePaths = dedupeOverlappingPaths(paths);
  if (process.platform === 'darwin') return moveToTrashDarwin(uniquePaths);

  const deleted: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  const freedBytes: Record<string, number> = {};

  // Sequential on purpose: parallel powershell/gio invocations are flaky.
  for (const p of uniquePaths) {
    // Measure BEFORE trashing so the number reflects what's actually removed.
    const size = await measureSize(p);
    try {
      await trashOneNonDarwin(p);
      deleted.push(p);
      freedBytes[p] = size;
    } catch (err) {
      failed.push({ path: p, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  const totalFreedBytes = Object.values(freedBytes).reduce((s, v) => s + v, 0);
  return { deleted, failed, freedBytes, totalFreedBytes };
}

/**
 * macOS batched trash via NSFileManager.trashItemAtURL (JXA).
 * Verifies existence and measures sizes up front, then trashes up to 200 paths
 * per JXA call without touching Finder — no blocking dialogs or per-file
 * Touch ID prompts, and one protected item never aborts the rest of the batch.
 */
async function moveToTrashDarwin(paths: string[]): Promise<CleanResult> {
  const deleted: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  const freedBytes: Record<string, number> = {};

  const present: string[] = [];
  const sizeOf = new Map<string, number>();
  for (const p of paths) {
    try {
      await fsp.lstat(p);
      present.push(p);
      sizeOf.set(p, await measureSize(p));
    } catch (err) {
      failed.push({ path: p, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const CHUNK = 200;
  for (let i = 0; i < present.length; i += CHUNK) {
    const batch = present.slice(i, i + CHUNK);
    try {
      const results = await runMacJxaTrash(batch);
      const byPath = new Map(results.map((r) => [r.path, r]));
      for (const p of batch) {
        const r = byPath.get(p);
        if (r && r.ok) {
          deleted.push(p);
          freedBytes[p] = sizeOf.get(p) ?? 0;
        } else {
          let gone = false;
          try {
            await fsp.lstat(p);
          } catch (statErr) {
            if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') gone = true;
          }
          if (gone) {
            deleted.push(p);
            freedBytes[p] = sizeOf.get(p) ?? 0;
          } else {
            failed.push({ path: p, reason: (r && r.reason) || 'Could not move to Trash' });
          }
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // Even on a batch timeout/error, verify which items actually moved before reporting failures.
      for (const p of batch) {
        let gone = false;
        try {
          await fsp.lstat(p);
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') gone = true;
        }
        if (gone) {
          deleted.push(p);
          freedBytes[p] = sizeOf.get(p) ?? 0;
        } else {
          failed.push({ path: p, reason });
        }
      }
    }
  }
  const totalFreedBytes = Object.values(freedBytes).reduce((s, v) => s + v, 0);
  return { deleted, failed, freedBytes, totalFreedBytes };
}

/**
 * Empty the system Trash. PERMANENT and irreversible — callers must confirm
 * with the user first. macOS only; the scripted Finder verb does not prompt and
 * empties every mounted volume's trash. Takes no path argument, so there is no
 * user input to sanitize and no scan-root guard applies.
 */
export interface EmptyTrashResult {
  removed: number;
  failed: number;
  /** Authoritative bytes freed: measured (recursively) BEFORE each rm. */
  freedBytes: number;
  /** Per-trash-directory breakdown (home Bin + each mounted volume's .Trashes). */
  trashes: { path: string; removed: number; failed: number; freedBytes: number }[];
}

/**
 * Empty ONE trash directory's contents: measure each child's size, then rm it.
 * Per-child errors are counted, never thrown, so one locked item can't abort
 * the rest. A missing directory yields an all-zero result.
 */
async function emptyOneTrashDir(
  trashDir: string
): Promise<{ path: string; removed: number; failed: number; freedBytes: number }> {
  let entries: string[];
  try {
    entries = await fsp.readdir(trashDir);
  } catch {
    // ENOENT (nothing to empty) or EACCES (unreadable volume trash) — skip.
    return { path: trashDir, removed: 0, failed: 0, freedBytes: 0 };
  }

  let removed = 0;
  let failed = 0;
  let freedBytes = 0;
  for (const name of entries) {
    const child = path.join(trashDir, name);
    const size = await measureSize(child); // BEFORE rm — the source is about to vanish
    try {
      await fsp.rm(child, { recursive: true, force: true });
      // `force` swallows ENOENT, so "no error" is not "gone": confirm the item
      // actually left the Bin before crediting it — anything still standing
      // (locked / immutable) counts as failed, never as removed.
      let gone = false;
      try {
        await fsp.lstat(child);
      } catch {
        gone = true;
      }
      if (gone) {
        removed++;
        freedBytes += size;
      } else {
        failed++;
      }
    } catch {
      failed++; // locked / SIP-protected items — skip, don't abort
    }
  }
  return { path: trashDir, removed, failed, freedBytes };
}

/**
 * Enumerate every trash directory we should empty: the home-volume Bin
 * (~/.Trash) plus each mounted volume's per-user trash (/Volumes/<vol>/.Trashes/<uid>).
 * External-disk and network-volume trashes are what make Finder's "Empty Bin"
 * free more than the home Bin alone. Unreadable/absent volumes are simply not
 * returned (they're guarded per-volume in emptyOneTrashDir anyway).
 */
async function trashDirs(): Promise<string[]> {
  const dirs = [path.join(os.homedir(), '.Trash')];
  const uid = String(os.userInfo().uid);
  let volumes: string[];
  try {
    volumes = await fsp.readdir('/Volumes');
  } catch {
    return dirs; // no /Volumes (unusual) — home Bin only
  }
  for (const vol of volumes) {
    if (vol.startsWith('.')) continue;
    const perUser = path.join('/Volumes', vol, '.Trashes', uid);
    try {
      // Only include a volume trash that actually exists and is a directory;
      // most mounted volumes won't have one until something is trashed there.
      const st = await fsp.lstat(perUser);
      if (st.isDirectory() && !st.isSymbolicLink()) dirs.push(perUser);
    } catch {
      /* no per-user trash on this volume — skip */
    }
  }
  return dirs;
}

export async function emptyTrash(): Promise<EmptyTrashResult> {
  if (process.platform !== 'darwin') {
    throw new Error('Emptying the Trash is only supported on macOS');
  }
  // "Empty the Bin" is the one PERMANENT, non-recoverable operation in the app,
  // and the caller has already confirmed it with the user. We delete each Bin's
  // contents directly: Finder's scripted `empty trash` is unreliable across
  // macOS versions (it pops a dialog a script can't answer, or the relevant
  // properties are removed), and there is no "move the Trash to the Trash".
  // This is the deliberate, sole exception to the trash-only delete rule.
  //
  // Scope: the home-volume Bin (~/.Trash) AND each mounted volume's per-user
  // trash (/Volumes/*/.Trashes/<uid>) so external-disk trash is emptied too,
  // matching Finder. If the home Bin itself is unreadable (no Full Disk Access),
  // surface that as an error the route maps to FULL_DISK_ACCESS_REQUIRED.
  const homeTrash = path.join(os.homedir(), '.Trash');
  try {
    await fsp.readdir(homeTrash);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; // EPERM/EACCES → route maps it
  }

  const dirs = await trashDirs();
  const trashes = [];
  let removed = 0;
  let failed = 0;
  let freedBytes = 0;
  for (const dir of dirs) {
    const r = await emptyOneTrashDir(dir);
    trashes.push(r);
    removed += r.removed;
    failed += r.failed;
    freedBytes += r.freedBytes;
  }
  return { removed, failed, freedBytes, trashes };
}

/** Open System Settings at the Full Disk Access pane (macOS). */
export async function openFullDiskAccessSettings(): Promise<void> {
  if (process.platform !== 'darwin') return;
  await run('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']);
}

/** True when this process can read the home-volume Bin (proxy for Full Disk Access). */
export async function canAccessTrash(): Promise<boolean> {
  try {
    await fsp.readdir(path.join(os.homedir(), '.Trash'));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true; // missing = nothing to empty
    return false; // EPERM/EACCES = no Full Disk Access
  }
}

/**
 * Open a file/folder with the OS default handler.
 * With `reveal`, highlights the item in Finder/Explorer instead of opening it.
 */
export async function openPath(p: string, reveal = false): Promise<void> {
  await fsp.lstat(p); // throws ENOENT for missing paths

  switch (process.platform) {
    case 'darwin':
      await run('open', reveal ? ['-R', p] : [p]);
      return;
    case 'win32':
      if (reveal) {
        await run('explorer.exe', ['/select,', p]).catch(() => {
          /* explorer returns nonzero exit codes even on success */
        });
      } else {
        // Never invoke cmd.exe /c start: filenames with &, ^, %, or () would
        // be parsed by cmd.exe as shell metacharacters. Passing the target via
        // an env var to PowerShell Start-Process avoids all shell parsing.
        await new Promise<void>((resolve) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath ([string]$env:TREEMAP_OPEN_TARGET)'],
            { timeout: 15000, windowsHide: true, env: { ...process.env, TREEMAP_OPEN_TARGET: p } },
            () => resolve()
          );
        });
      }
      return;
    default:
      await run('xdg-open', [p]);
      return;
  }
}
