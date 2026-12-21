import { promises as fsp, Dirent } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { FileNode, ScanResult, LargeFolder, EmptyFoldersResult, CompareEntry } from '../models/types';
import { saveSnapshot } from './snapshots';
import { getIgnoreMatchers } from './settings';
import { CompiledIgnore, matchesAny } from '../utils/glob';
import { PathRejectedError, isBlocked, sanitizePath } from '../utils/pathSanitizer';
import { AppError } from '../middleware/errorHandler';

/**
 * DiskScanner — asynchronous recursive directory walker.
 *
 * Design:
 *  - A queue of directory nodes is drained by up to CONCURRENCY workers.
 *  - Each worker readdir()s one directory, lstat()s its file entries in
 *    small parallel batches, and pushes child directories back on the queue.
 *  - Everything is promise-based, so the event loop is never blocked; the
 *    batch size keeps the number of in-flight fs operations bounded
 *    (back-pressure) instead of fanning out the whole tree at once.
 *  - Directory sizes are summed bottom-up in a single pass at the end.
 */

const CONCURRENCY = 8;
const STAT_BATCH = 32;
/** Yield to the event loop after this many entries so SSE stays responsive. */
const YIELD_EVERY = 2000;

const SCAN_TTL_MS = 30 * 60 * 1000; // 30 minutes
const EVICT_INTERVAL_MS = 60 * 1000;
const MAX_CONCURRENT_SCANS = 8;

/** In-memory store of all scans, auto-evicted after 30 minutes. */
const scans = new Map<string, ScanResult>();

let evictTimer: NodeJS.Timeout | null = null;

/**
 * Optional eviction hook. diskScanner must not import duplicateFinder (the
 * dependency would be cyclic and the scanner should stay policy-free), so the
 * owner of scan-scoped background work registers a cleanup callback here and
 * the evictor fires it with the evicted scanId just before dropping the
 * record. duplicateFinder self-registers it at module load (wired to
 * `cancelDuplicateJobsForScan`) — server.ts deliberately stays out.
 */
let onScanEvicted: ((scanId: string) => void) | null = null;

/** Register (or clear with null) the callback fired when a scan is evicted. */
export function setOnScanEvicted(fn: ((scanId: string) => void) | null): void {
  onScanEvicted = fn;
}

function ensureEvictor(): void {
  if (evictTimer) return;
  evictTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, scan] of scans) {
      // RUNNING scans are never evicted: dropping (or cancelling) a live
      // scan's record zombifies it — the walker stops cooperatively without
      // ever setting a terminal status, so the SSE progress stream polls a
      // forever-'running' closure and never terminates. The TTL exists to
      // reclaim memory from finished scans; a stuck running scan is stopped
      // explicitly via DELETE /api/scan/:id or shutdown instead.
      if (scan.status === 'running') continue;
      if (now - (scan.finishedAt ?? scan.createdAt) > SCAN_TTL_MS) {
        scans.delete(id);
        // Notify scan-scoped background work (duplicate hashing) before the
        // id is forgotten; a throwing hook must never break the evictor.
        try {
          onScanEvicted?.(id);
        } catch {
          /* cleanup is best-effort */
        }
      }
    }
  }, EVICT_INTERVAL_MS);
  // Don't let the evictor keep the process alive on shutdown.
  evictTimer.unref();
}

export function getScan(scanId: string): ScanResult | undefined {
  return scans.get(scanId);
}

export function allScans(): ScanResult[] {
  return [...scans.values()];
}

export function cancelAllScans(): void {
  for (const scan of scans.values()) scan.cancelled = true;
}

/**
 * Reject roots so broad that a scan would authorize deletion over the whole
 * disk: the filesystem root itself (and Windows drive roots like C:\), plus
 * the macOS firmlinked data volume, which is the whole disk by another name.
 * The home directory stays allowed — scanning ~ is an advertised feature.
 */
function assertScanRootAllowed(rootPath: string): void {
  if (path.parse(rootPath).root === rootPath) {
    throw new PathRejectedError(
      `Scanning the filesystem root "${rootPath}" is not allowed — pick a folder inside it`,
      'ROOT_TOO_BROAD'
    );
  }
  if (rootPath.toLowerCase() === '/system/volumes/data') {
    throw new PathRejectedError(
      'Scanning "/System/Volumes/Data" (the entire data volume) is not allowed — pick a folder inside it',
      'ROOT_TOO_BROAD'
    );
  }
}

/** Optional startScan flags — every field optional, defaults = old behavior. */
export interface StartScanOptions {
  /**
   * false skips the automatic end-of-scan Trends snapshot. WHY: internal
   * probing scans (app-leftover discovery, privacy cache sizing, …) walk
   * directories the user never asked to track; saving snapshots for them
   * would pollute Trends history with noise. Default true.
   */
  snapshot?: boolean;
}

/**
 * Kick off a scan of `rootPath`. Returns the scan record immediately;
 * the walk continues in the background and mutates the record as it goes.
 */
export async function startScan(rootPath: string, opts?: StartScanOptions): Promise<ScanResult> {
  ensureEvictor();

  let runningCount = 0;
  for (const s of scans.values()) {
    if (s.status === 'running') runningCount++;
  }
  if (runningCount >= MAX_CONCURRENT_SCANS) {
    throw new AppError(429, 'SCAN_LIMIT', 'Too many scans running concurrently — wait for one to finish');
  }

  assertScanRootAllowed(rootPath);

  // Resolve symlinks in the root itself: the registered root grants deletion
  // authorization over everything beneath it, so it must name the real
  // location — a symlinked root must not alias past assertScanRootAllowed or
  // the blocklist (e.g. ~/link -> /System/Volumes/Data).
  const realRoot = await fsp.realpath(rootPath);
  assertScanRootAllowed(realRoot);
  sanitizePath(realRoot); // blocklist check on the resolved location
  rootPath = realRoot;

  // Fail fast on unreadable/nonexistent roots so the API can 4xx properly.
  const rootStat = await fsp.lstat(rootPath);

  // User-configured "don't scan" patterns; a settings problem never blocks a scan.
  const ignore = await getIgnoreMatchers('scan').catch(() => [] as CompiledIgnore[]);

  const scan: ScanResult = {
    scanId: crypto.randomUUID(),
    rootPath,
    status: 'running',
    scanned: 0,
    fileCount: 0,
    dirCount: 0,
    currentPath: rootPath,
    startedAt: Date.now(),
    createdAt: Date.now(),
    cancelled: false,
  };
  scans.set(scan.scanId, scan);

  // Fire and forget — errors land on the record, never as unhandled rejections.
  void walk(scan, rootStat.isDirectory(), ignore, opts?.snapshot !== false).catch((err: unknown) => {
    scan.status = 'error';
    scan.error = err instanceof Error ? err.message : String(err);
    scan.finishedAt = Date.now();
  });

  return scan;
}

function makeNode(
  fullPath: string,
  name: string,
  isDir: boolean,
  size: number,
  mtimeMs: number,
  ino?: number,
  dev?: number
): FileNode {
  const node: FileNode = {
    name,
    path: fullPath,
    size: isDir ? 0 : size,
    type: isDir ? 'dir' : 'file',
    modifiedAt: Math.round(mtimeMs),
    isHidden: name.startsWith('.'),
  };
  // Inode + device identity (when lstat provides a positive inode; FAT/exFAT
  // and some virtual mounts report ino=0 for every file) lets consumers like
  // the duplicate finder tell hardlinks apart from distinct copies.
  if (typeof ino === 'number' && ino > 0) {
    node.ino = ino;
    if (typeof dev === 'number') node.dev = dev;
  }
  if (isDir) {
    node.children = [];
  } else {
    const ext = path.extname(name).toLowerCase().replace(/^\./, '');
    if (ext) node.extension = ext;
  }
  return node;
}

async function walk(
  scan: ScanResult,
  rootIsDir: boolean,
  ignore: CompiledIgnore[],
  saveSnapshotAtEnd: boolean
): Promise<void> {
  const rootStat = await fsp.lstat(scan.rootPath);
  const root = makeNode(
    scan.rootPath,
    path.basename(scan.rootPath) || scan.rootPath,
    rootIsDir,
    rootStat.size,
    rootStat.mtimeMs,
    rootStat.ino,
    rootStat.dev
  );
  scan.scanned = 1;
  if (rootIsDir) scan.dirCount = 1;
  else scan.fileCount = 1;

  if (rootIsDir) {
    await drainQueue(scan, [root], ignore);
  }
  if (scan.cancelled) return;

  sumDirSizes(root);
  pruneTree(root);
  scan.root = root;
  scan.status = 'complete';
  scan.finishedAt = Date.now();
  scan.currentPath = scan.rootPath;
  // A newer tree of the same folder supersedes the old ones: each kept tree
  // can be 100+ MB, and every trash-then-rescan used to add another until the
  // 30-minute TTL — the app's main memory leak.
  for (const [id, other] of scans) {
    if (id !== scan.scanId && other.status === 'complete' && other.rootPath === scan.rootPath) {
      scans.delete(id);
      try {
        onScanEvicted?.(id);
      } catch {
        /* cleanup is best-effort */
      }
    }
  }

  // Record a history snapshot so Trends works without any user action.
  // Opted out for internal scans (see StartScanOptions.snapshot) so probing
  // a directory doesn't fabricate user-visible size history. Failures here
  // must never fail the scan itself.
  if (saveSnapshotAtEnd) {
    void saveSnapshot(scan).catch((err: unknown) => {
      console.error('[treemap] snapshot save failed:', err);
    });
  }
}

/**
 * Worker pool: up to CONCURRENCY directories are listed at the same time.
 * Resolves when the queue is empty and every worker has finished.
 */
function drainQueue(scan: ScanResult, initial: FileNode[], ignore: CompiledIgnore[]): Promise<void> {
  const queue: FileNode[] = [...initial];
  // Head-index cursor instead of array.shift(): shift() is O(n) per dequeue
  // and a wide tree enqueues hundreds of thousands of dirs, turning the walk
  // into O(n²) shuffling. The drained prefix is reclaimed when the scan ends.
  let head = 0;
  let active = 0;

  return new Promise<void>((resolve, reject) => {
    const pump = (): void => {
      if (scan.cancelled) {
        if (active === 0) resolve();
        return;
      }
      while (active < CONCURRENCY && head < queue.length) {
        const dirNode = queue[head++];
        active++;
        processDirectory(scan, dirNode, queue, ignore)
          .catch((err: unknown) => reject(err))
          .finally(() => {
            active--;
            if (head >= queue.length && active === 0) resolve();
            else pump();
          });
      }
      if (head >= queue.length && active === 0) resolve();
    };
    pump();
  });
}

/**
 * List one directory, stat its entries, attach children, enqueue subdirs.
 * Permission errors are swallowed per-directory: the dir simply stays empty
 * rather than failing the whole scan.
 */
async function processDirectory(
  scan: ScanResult,
  dirNode: FileNode,
  queue: FileNode[],
  ignore: CompiledIgnore[]
): Promise<void> {
  if (scan.cancelled) return;

  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dirNode.path, { withFileTypes: true });
  } catch {
    // EACCES / EPERM / ENOENT(race): contents unknown, NOT empty — flag it so
    // "empty folder" cleanup never offers a TCC-protected dir for the Trash.
    dirNode.truncated = true;
    return;
  }

  scan.currentPath = dirNode.path;
  const children = dirNode.children!;

  // Never walk into blocklisted system or credential directories (e.g. ~/.ssh,
  // ~/.gnupg, ~/.aws, ~/Library/Keychains) even when scanning `~`, and honor
  // the user's "don't scan" list before paying for any lstat calls.
  const before = entries.length;
  entries = entries.filter((ent) => {
    const fullPath = path.join(dirNode.path, ent.name);
    if (isBlocked(fullPath)) return false;
    if (ignore.length > 0 && matchesAny(ignore, fullPath, ent.name)) return false;
    return true;
  });
  if (entries.length < before) dirNode.truncated = true; // hidden/blocked children ≠ empty

  for (let i = 0; i < entries.length; i += STAT_BATCH) {
    if (scan.cancelled) return;
    const batch = entries.slice(i, i + STAT_BATCH);

    const settled = await Promise.allSettled(
      batch.map(async (ent) => {
        const fullPath = path.join(dirNode.path, ent.name);
        // Always lstat first and decide directory-ness from lstat: avoids both
        // DT_UNKNOWN mis-classification on NFS/FUSE/overlayfs and symlink-swap
        // TOCTOU (lstat always reports isDirectory() === false for symlinks).
        const stat = await fsp.lstat(fullPath);
        if (stat.isDirectory()) {
          return makeNode(fullPath, ent.name, true, 0, stat.mtimeMs, stat.ino, stat.dev);
        }
        return makeNode(fullPath, ent.name, false, stat.size, stat.mtimeMs, stat.ino, stat.dev);
      })
    );

    for (const result of settled) {
      if (result.status !== 'fulfilled') continue; // entry vanished mid-scan
      const child = result.value;
      children.push(child);
      scan.scanned++;
      if (child.type === 'dir') {
        scan.dirCount++;
        queue.push(child);
      } else {
        scan.fileCount++;
      }
    }

    if (scan.scanned % YIELD_EVERY < STAT_BATCH) {
      // Explicit yield so progress SSE and other requests get CPU time
      // even while crunching one enormous directory.
      await new Promise<void>((r) => setImmediate(r));
    }
  }
}

/** Bottom-up recursive sum: directory size = Σ children sizes. */
function sumDirSizes(node: FileNode): number {
  if (node.type === 'file' || !node.children) return node.size;
  let total = 0;
  for (const child of node.children) total += sumDirSizes(child);
  node.size = total;
  return total;
}

/**
 * Cap on nodes retained per completed scan. The full tree is held in memory
 * for the scan's TTL and JSON.stringify'd whole into the SSE 'complete'
 * frame; ~500k nodes keeps that serialized frame in the tens of MB.
 */
const MAX_TREE_NODES = 500_000;

/**
 * Bound a completed tree to ~MAX_TREE_NODES nodes by collapsing the deepest
 * directories into their parent: the parent keeps its aggregated size but
 * drops its children and is marked `truncated` so renderers can tell detail
 * was hidden. A single post-processing pass at completion — the walker is
 * unchanged, and leaf-dir handling elsewhere already tolerates a dir with
 * no children.
 */
function pruneTree(root: FileNode): void {
  // One DFS to count nodes, index every directory with its depth, and
  // precompute each directory's subtree node count — so the collapse pass
  // never has to re-walk subtrees (O(n) total instead of O(n × depth)).
  let count = 0;
  const dirs: { node: FileNode; depth: number; subtree: number }[] = [];
  const index = (node: FileNode, depth: number): number => {
    count++;
    if (node.type !== 'dir' || !node.children) return 1;
    const entry = { node, depth, subtree: 1 };
    dirs.push(entry);
    for (const c of node.children) entry.subtree += index(c, depth + 1);
    return entry.subtree;
  };
  index(root, 0);
  if (count <= MAX_TREE_NODES) return;
  const subtreeOf = new Map<FileNode, number>();
  for (const d of dirs) subtreeOf.set(d.node, d.subtree);

  // Collapse deepest first. Descendants are processed before their ancestors,
  // so a dir is never detached by an earlier collapse. When an ancestor
  // collapses, each of its direct children that was ALREADY collapsed has its
  // whole subtree detached except the truncated child node itself — credit the
  // child's full `subtree - 1`, not a per-collapse delta: deeper collapses
  // beneath that child detached their own subtrees, and collapsing the child
  // detached what remained. Crediting deltas undercounts and lets the tree
  // finish several-fold over the cap (caught by the Wave F3 review harness).

  dirs.sort((a, b) => b.depth - a.depth);
  for (const { node, subtree } of dirs) {
    if (count <= MAX_TREE_NODES) break;
    if (node === root || !node.children || node.children.length === 0) continue;
    let below = 0;
    for (const c of node.children) {
      if (c.type === 'dir' && !c.children) below += (subtreeOf.get(c) ?? 1) - 1;
    }
    const removed = subtree - 1 - below;
    count -= removed;
    node.children = undefined;
    node.truncated = true;
  }
}

/* ---------- Aggregations over a completed scan ---------- */

export function collectLargestFiles(root: FileNode, limit: number, minSize: number) {
  const top: FileNode[] = [];
  // Simple bounded insertion keeps memory flat even for huge trees.
  const visit = (node: FileNode): void => {
    if (node.type === 'file') {
      if (node.size < minSize) return;
      if (top.length < limit) {
        top.push(node);
        if (top.length === limit) top.sort((a, b) => b.size - a.size);
      } else if (node.size > top[top.length - 1].size) {
        top[top.length - 1] = node;
        top.sort((a, b) => b.size - a.size);
      }
      return;
    }
    if (node.children) for (const c of node.children) visit(c);
  };
  visit(root);
  top.sort((a, b) => b.size - a.size);
  return top.map((f) => ({
    name: f.name,
    path: f.path,
    size: f.size,
    extension: f.extension,
    modifiedAt: f.modifiedAt,
  }));
}

export function collectLargestFolders(root: FileNode, limit: number, minSize: number): LargeFolder[] {
  const found: LargeFolder[] = [];
  // Recursive visit returns the subtree's file count plus whether any dir
  // below was truncated, so each folder's recursive count is computed in the
  // same single pass as the walk AND flagged when it is only a lower bound.
  const visit = (node: FileNode): { count: number; truncated: boolean } => {
    if (node.type === 'file') return { count: 1, truncated: false };
    let count = 0;
    let truncated = node.truncated === true;
    if (node.children) {
      for (const c of node.children) {
        const sub = visit(c);
        count += sub.count;
        if (sub.truncated) truncated = true;
      }
    }
    // A truncated dir's children were dropped by the tree cap, so the
    // retained count is 0 even though the dir is known to hold content.
    // Report ≥1 and flag the entry so the UI can render "≥" instead of a
    // lying zero — truncated dirs must never look empty.
    if (truncated && count === 0) count = 1;
    if (node !== root && node.size >= minSize) {
      const entry: LargeFolder = {
        name: node.name,
        path: node.path,
        size: node.size,
        fileCount: count,
        modifiedAt: node.modifiedAt,
      };
      if (truncated) entry.truncated = true;
      found.push(entry);
    }
    return { count, truncated };
  };
  visit(root);
  return found.sort((a, b) => b.size - a.size).slice(0, limit);
}

/** Junk files that don't stop a folder from counting as empty. */
const JUNK_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.localized']);
const EMPTY_FOLDERS_CAP = 1000;

/**
 * Find recursively-empty directories: no files anywhere below (only other
 * empty dirs). With `ignoreJunk`, OS metadata files like .DS_Store don't
 * count as content. Returns only the topmost empty dirs — trashing those
 * removes everything beneath them anyway.
 */
export function collectEmptyFolders(root: FileNode, ignoreJunk: boolean): EmptyFoldersResult {
  const isJunk = (n: FileNode): boolean => ignoreJunk && JUNK_FILES.has(n.name.toLowerCase());
  const emptyDirs = new Set<FileNode>();

  // Pass 1, bottom-up: a dir is empty when every child is junk or an empty dir.
  const compute = (node: FileNode): boolean => {
    if (node.type === 'file') return isJunk(node);
    // A truncated dir hides real content dropped by the tree cap — never
    // report it (or anything above it) as empty.
    if (node.truncated) return false;
    let empty = true;
    if (node.children) {
      for (const c of node.children) {
        if (!compute(c)) empty = false;
      }
    }
    if (empty) emptyDirs.add(node);
    return empty;
  };
  compute(root);
  emptyDirs.delete(root); // never offer to trash the scanned root itself

  // Pass 2, top-down: report only topmost empty dirs (their whole subtree is
  // empty, so trashing the top one is sufficient) and stop descending there.
  const topmost: { name: string; path: string }[] = [];
  let truncated = false;
  const walk = (node: FileNode): void => {
    if (!node.children) return;
    for (const c of node.children) {
      if (c.type !== 'dir') continue;
      if (emptyDirs.has(c)) {
        if (topmost.length < EMPTY_FOLDERS_CAP) topmost.push({ name: c.name, path: c.path });
        else truncated = true;
      } else {
        walk(c);
      }
    }
  };
  walk(root);

  return { folders: topmost, totalCount: emptyDirs.size, truncated };
}

const COMPARE_CAP = 1000;

/**
 * Structural diff of two scans of the same root. Subtrees present in only
 * one scan collapse to a single added/removed entry (a new node_modules is
 * one row, not ten thousand); files present in both are emitted when their
 * size changed. Directories present in both are never emitted themselves —
 * their change is fully explained by the child entries.
 */
export function compareTrees(rootA: FileNode, rootB: FileNode): { entries: CompareEntry[]; truncated: boolean } {
  const entries: CompareEntry[] = [];

  const emit = (node: FileNode, sizeA: number | null, sizeB: number | null): void => {
    const delta = (sizeB ?? 0) - (sizeA ?? 0);
    if (delta === 0 && sizeA !== null && sizeB !== null) return;
    entries.push({
      path: node.path,
      name: node.name,
      type: node.type,
      sizeA,
      sizeB,
      delta,
      change: sizeA === null ? 'added' : sizeB === null ? 'removed' : delta > 0 ? 'grew' : 'shrank',
    });
  };

  const recurse = (a: FileNode, b: FileNode): void => {
    const aChildren = new Map<string, FileNode>();
    for (const c of a.children ?? []) aChildren.set(c.name, c);

    for (const cb of b.children ?? []) {
      const ca = aChildren.get(cb.name);
      if (!ca) {
        emit(cb, null, cb.size); // appeared between scans
        continue;
      }
      aChildren.delete(cb.name);
      if (ca.type === 'dir' && cb.type === 'dir') {
        recurse(ca, cb);
      } else if (ca.size !== cb.size || ca.type !== cb.type) {
        emit(cb, ca.size, cb.size);
      }
    }
    for (const ca of aChildren.values()) {
      emit(ca, ca.size, null); // disappeared between scans
    }
  };

  recurse(rootA, rootB);
  entries.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  return { entries: entries.slice(0, COMPARE_CAP), truncated: entries.length > COMPARE_CAP };
}

export function collectFileTypes(root: FileNode) {
  const byExt = new Map<string, { count: number; totalSize: number }>();
  const visit = (node: FileNode): void => {
    if (node.type === 'file') {
      const ext = node.extension ?? '(none)';
      const entry = byExt.get(ext) ?? { count: 0, totalSize: 0 };
      entry.count++;
      entry.totalSize += node.size;
      byExt.set(ext, entry);
      return;
    }
    if (node.children) for (const c of node.children) visit(c);
  };
  visit(root);
  return [...byExt.entries()]
    .map(([ext, v]) => ({ ext, count: v.count, totalSize: v.totalSize }))
    .sort((a, b) => b.totalSize - a.totalSize);
}
