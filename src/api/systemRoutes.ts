import { Router, Request, Response } from 'express';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import { guardQueryPath } from '../middleware/pathGuard';
import { sanitizePath } from '../utils/pathSanitizer';
import { AppError } from '../middleware/errorHandler';
import { diskUsage } from '../services/diskUsage';
import { getSystemStats } from '../services/systemStats';
import { SystemInfo } from '../models/types';
import {
  GH_REPO,
  extractReleaseHighlights,
  isAllowedReleaseUrl,
  semverNewer,
} from '../utils/updateUtils';

export const systemRouter = Router();

interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  available: boolean;
  releaseName: string | null;
  releaseUrl: string | null;
  highlights: string[];
  publishedAt: string | null;
  checkedAt: number;
}

const PKG_VERSION: string = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require(path.join(__dirname, '..', '..', 'package.json')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

let updateCache: UpdateCheckResult | null = null;
let updateInFlight: Promise<UpdateCheckResult> | null = null;
const UPDATE_CACHE_TTL_MS = 30 * 60 * 1000;
const UPDATE_MAX_JSON_BYTES = 256 * 1024;

async function fetchLatestReleaseSummary(): Promise<UpdateCheckResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  timer.unref?.();
  try {
    const resp = await fetch(`https://api.github.com/repos/${GH_REPO}/releases/latest`, {
      headers: { 'User-Agent': 'MacCleaner-Updater', Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      throw new AppError(502, 'UPDATE_CHECK_FAILED', `GitHub returned HTTP ${resp.status}`);
    }
    const reader = resp.body?.getReader();
    let text = '';
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > UPDATE_MAX_JSON_BYTES) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new AppError(502, 'UPDATE_CHECK_FAILED', 'Release response too large');
        }
        chunks.push(value);
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      text = await resp.text();
      if (Buffer.byteLength(text, 'utf8') > UPDATE_MAX_JSON_BYTES) {
        throw new AppError(502, 'UPDATE_CHECK_FAILED', 'Release response too large');
      }
    }
    const rel = JSON.parse(text) as {
      tag_name?: unknown;
      name?: unknown;
      html_url?: unknown;
      body?: unknown;
      published_at?: unknown;
    };
    const latestVersion = typeof rel.tag_name === 'string' ? rel.tag_name.replace(/^v/i, '').trim() : null;
    const rawUrl = typeof rel.html_url === 'string' ? rel.html_url : '';
    const releaseUrl = isAllowedReleaseUrl(rawUrl) ? rawUrl : null;
    const available = !!(latestVersion && releaseUrl && semverNewer(latestVersion, PKG_VERSION));
    const result: UpdateCheckResult = {
      currentVersion: PKG_VERSION,
      latestVersion,
      available,
      releaseName: typeof rel.name === 'string' && rel.name.trim() ? rel.name.trim() : null,
      releaseUrl,
      highlights: extractReleaseHighlights(typeof rel.body === 'string' ? rel.body : ''),
      publishedAt: typeof rel.published_at === 'string' ? rel.published_at : null,
      checkedAt: Date.now(),
    };
    updateCache = result;
    return result;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'UPDATE_CHECK_FAILED', 'Could not reach GitHub Releases');
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ Routes ------------------------------ */

/** GET /api/system -> platform, hostname, disk totals, suggested folders. */
systemRouter.get('/system', async (_req: Request, res: Response) => {
  const homeDir = os.homedir();
  const { total, free } = await diskUsage(homeDir);

  const candidates = [
    homeDir,
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Downloads'),
    path.join(homeDir, 'Pictures'),
    path.join(homeDir, 'Music'),
    path.join(homeDir, process.platform === 'darwin' ? 'Movies' : 'Videos'),
  ];
  const commonDirs: string[] = [];
  for (const dir of candidates) {
    try {
      const stat = await fsp.stat(dir);
      if (stat.isDirectory()) commonDirs.push(dir);
    } catch {
      /* missing on this machine — skip */
    }
  }

  const info: SystemInfo = {
    platform: process.platform,
    hostname: os.hostname(),
    totalDisk: total,
    freeDisk: free,
    homeDir,
    commonDirs,
  };
  res.json(info);
});

/**
 * GET /api/system/stats -> live OS/hardware snapshot (CPU %, memory, battery,
 * macOS version/build, model, chip, uptime) for the Performance gauges.
 * Cached ~2s inside the service; every field degrades to null on failure, so
 * this route never 500s.
 */
systemRouter.get('/system/stats', async (_req: Request, res: Response) => {
  res.json(await getSystemStats());
});

/**
 * GET /api/system/update-check?force=1 -> checks GitHub Releases for a newer
 * MacCleaner version (used in standalone web mode; Electron uses its native
 * IPC updater with in-app download & install). Cached 30 min unless force=1.
 */
systemRouter.get('/system/update-check', async (req: Request, res: Response) => {
  const force = req.query.force === '1';
  if (!force && updateCache && Date.now() - updateCache.checkedAt < UPDATE_CACHE_TTL_MS) {
    res.json(updateCache);
    return;
  }
  if (!updateInFlight) {
    updateInFlight = fetchLatestReleaseSummary().finally(() => {
      updateInFlight = null;
    });
  }
  res.json(await updateInFlight);
});

/**
 * GET /api/fs/list?path=<dir>
 * Subdirectories of a folder — powers the Browse picker in the UI.
 * Defaults to the home directory when no path is given.
 */
systemRouter.get('/fs/list', guardQueryPath('path'), async (req: Request, res: Response) => {
  const rawTarget = (req.query.path as string | undefined) ?? os.homedir();
  const target = sanitizePath(await fsp.realpath(rawTarget));

  const stat = await fsp.stat(target); // ENOENT/EACCES -> errorHandler
  if (!stat.isDirectory()) {
    throw new AppError(400, 'NOT_A_DIRECTORY', 'Path is not a directory');
  }

  const entries = await fsp.readdir(target, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink())
    .slice(0, 500)
    .map((e) => ({
      name: e.name,
      path: path.join(target, e.name),
      isHidden: e.name.startsWith('.'),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parent = path.dirname(target);
  res.json({
    path: target,
    parent: parent === target ? null : parent,
    dirs,
  });
});
