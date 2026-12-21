/**
 * updateUtils — pure, cross-platform helpers for MacCleaner self-updates.
 *
 * Shared by:
 *   - `electron/main.js` (auto-detection, GitHub Release asset selection,
 *     SHA-512 verification against `latest-mac.yml`, macOS bundle self-replace)
 *   - `src/api/systemRoutes.ts` (standalone web-mode update check)
 *   - `scripts/selfcheck.js` (unit tests on both macOS and Windows CI)
 */

export const GH_REPO = 'helloworldxdwastaken/MacCleaner';
export const APP_BUNDLE_ID = 'com.dronx.maccleaner';

const ALLOWED_ASSET_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

export interface GitHubReleaseAsset {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
}

export interface SelectedAsset {
  name: string;
  url: string;
  size: number;
}

/**
 * Compare two semver strings (`v2.4.7` vs `2.4.6`). Returns true iff `candidate`
 * is strictly newer than `current`. Release builds beat prereleases of the same
 * major.minor.patch triple.
 */
export function semverNewer(candidate: string, current: string): boolean {
  const parse = (raw: string) => {
    const clean = String(raw || '').trim().replace(/^v/i, '').split('+')[0];
    const dashIdx = clean.indexOf('-');
    const core = dashIdx === -1 ? clean : clean.slice(0, dashIdx);
    const pre = dashIdx === -1 ? '' : clean.slice(dashIdx + 1);
    const nums = core.split('.').map((n) => {
      const v = parseInt(n, 10);
      return Number.isFinite(v) && v >= 0 ? v : 0;
    });
    return { nums: [nums[0] || 0, nums[1] || 0, nums[2] || 0], pre };
  };
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
  }
  // Same numeric triple: stable beats prerelease.
  if (!a.pre && b.pre) return true;
  return false;
}

/** Validate a GitHub Release HTML page URL strictly against our repository. */
export function isAllowedReleaseUrl(raw: string, repo = GH_REPO): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    !parsed.port &&
    !parsed.username &&
    !parsed.password &&
    parsed.hostname === 'github.com' &&
    parsed.pathname.startsWith(`/${repo}/releases/`)
  );
}

/** Validate a GitHub Releases API URL strictly against our repository. */
export function isAllowedApiUrl(raw: string, repo = GH_REPO): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    !parsed.port &&
    !parsed.username &&
    !parsed.password &&
    parsed.hostname === 'api.github.com' &&
    parsed.pathname.startsWith(`/repos/${repo}/`)
  );
}

/**
 * Validate a release asset download URL (including GitHub's signed CDN redirect
 * hosts). Rejects non-HTTPS, non-default ports, credentials, and third-party hosts.
 */
export function isAllowedAssetUrl(raw: string, repo = GH_REPO): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) return false;
  if (parsed.hostname === 'github.com') {
    return parsed.pathname.startsWith(`/${repo}/releases/download/`);
  }
  return ALLOWED_ASSET_HOSTS.has(parsed.hostname);
}

function isSafeAssetFilename(name: string): boolean {
  return (
    !!name &&
    name.length <= 200 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    !/[\0-\x1f\x7f]/.test(name)
  );
}

/**
 * Select the macOS `.zip` update archive matching `arch` (`arm64` | `x64`) from
 * a GitHub Release's `assets` list. Never selects `.blockmap` or `.dmg`.
 */
export function pickMacZipAsset(
  assets: unknown,
  arch: string = process.arch,
  repo = GH_REPO
): SelectedAsset | null {
  if (!Array.isArray(assets)) return null;
  const zips: SelectedAsset[] = [];
  for (const a of assets as GitHubReleaseAsset[]) {
    const name = typeof a?.name === 'string' ? a.name : '';
    const url = typeof a?.browser_download_url === 'string' ? a.browser_download_url : '';
    const size = typeof a?.size === 'number' && Number.isFinite(a.size) ? a.size : 0;
    if (!isSafeAssetFilename(name)) continue;
    if (!name.toLowerCase().endsWith('.zip')) continue;
    if (!/mac/i.test(name)) continue;
    if (!isAllowedAssetUrl(url, repo)) continue;
    zips.push({ name, url, size });
  }
  if (!zips.length) return null;

  if (arch === 'arm64') {
    return (
      zips.find((z) => /arm64/i.test(z.name)) ||
      zips.find((z) => /universal/i.test(z.name)) ||
      null
    );
  }
  if (arch === 'x64') {
    return (
      zips.find((z) => /x64/i.test(z.name)) ||
      zips.find((z) => /universal/i.test(z.name)) ||
      zips.find((z) => !/arm64/i.test(z.name)) ||
      null
    );
  }
  return zips.find((z) => /universal/i.test(z.name)) || null;
}

/** Locate the `latest-mac.yml` manifest asset in a GitHub Release for SHA-512 verification. */
export function pickLatestMacYmlAsset(assets: unknown, repo = GH_REPO): SelectedAsset | null {
  if (!Array.isArray(assets)) return null;
  for (const a of assets as GitHubReleaseAsset[]) {
    const name = typeof a?.name === 'string' ? a.name : '';
    const url = typeof a?.browser_download_url === 'string' ? a.browser_download_url : '';
    const size = typeof a?.size === 'number' && Number.isFinite(a.size) ? a.size : 0;
    if (name === 'latest-mac.yml' && isAllowedAssetUrl(url, repo)) {
      return { name, url, size };
    }
  }
  return null;
}

/**
 * Extract the expected Base64 SHA-512 hash for `zipFilename` from an
 * electron-builder `latest-mac.yml` manifest without needing a YAML parser.
 */
export function parseLatestMacYmlSha512(ymlText: string, zipFilename: string): string | null {
  if (!ymlText || !zipFilename) return null;
  const lines = ymlText.replace(/\r\n?/g, '\n').split('\n');
  let matchedFile = false;
  let topPath: string | null = null;
  let topSha: string | null = null;

  const unquote = (s: string) => s.trim().replace(/^['"]|['"]$/g, '');
  const isBase64Sha512 = (s: string) => /^[A-Za-z0-9+/]{86}==$/.test(s);

  for (const line of lines) {
    const urlMatch = line.match(/^\s*-\s*url:\s*(.+)$/);
    if (urlMatch) {
      matchedFile = unquote(urlMatch[1]) === zipFilename;
      continue;
    }
    if (matchedFile) {
      if (/^\s*-\s/.test(line) || /^\S/.test(line)) {
        matchedFile = false;
      } else {
        const shaMatch = line.match(/^\s+sha512:\s*(.+)$/);
        if (shaMatch) {
          const val = unquote(shaMatch[1]);
          if (isBase64Sha512(val)) return val;
        }
      }
    }
    const topPathMatch = line.match(/^path:\s*(.+)$/);
    if (topPathMatch) topPath = unquote(topPathMatch[1]);
    const topShaMatch = line.match(/^sha512:\s*(.+)$/);
    if (topShaMatch) topSha = unquote(topShaMatch[1]);
  }
  if (topPath === zipFilename && topSha && isBase64Sha512(topSha)) return topSha;
  return null;
}

/**
 * Turn GitHub Release markdown notes into clean plain-text bullet highlights for
 * the in-app update modal. Strips fenced code blocks, the unsigned macOS install
 * note preamble, HTML tags, and markdown formatting so nothing unsafe renders.
 */
export function extractReleaseHighlights(body: string, maxItems = 6): string[] {
  if (typeof body !== 'string' || !body.trim()) return [];

  // Drop fenced code blocks (like the xattr bash snippet) first.
  let cleaned = body.replace(/\r\n?/g, '\n').replace(/```[\s\S]*?```/g, '\n');

  // If the release notes start with our standard macOS install note followed by `---`,
  // keep only the actual release changelog after the divider.
  const dividerIdx = cleaned.indexOf('\n---');
  if (dividerIdx !== -1 && /macOS install note|xattr/i.test(cleaned.slice(0, dividerIdx))) {
    cleaned = cleaned.slice(dividerIdx + 4);
  }

  const stripInline = (line: string) =>
    line
      .replace(/<[^>]*>/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  const bullets: string[] = [];
  const fallback: string[] = [];

  for (const rawLine of cleaned.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue; // skip section headings
    if (/^-{3,}$/.test(trimmed)) continue;

    const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      const text = stripInline(bulletMatch[1]);
      if (text) bullets.push(text.length > 180 ? `${text.slice(0, 177)}…` : text);
    } else {
      const text = stripInline(trimmed);
      if (text) fallback.push(text.length > 180 ? `${text.slice(0, 177)}…` : text);
    }
    if (bullets.length >= maxItems) break;
  }

  return (bullets.length ? bullets : fallback).slice(0, maxItems);
}

/**
 * Determine whether the running macOS Electron executable lives inside a normal
 * replaceable `.app` bundle (rejecting read-only `/Volumes/` DMGs and macOS
 * App Translocation paths).
 */
export function detectMacAppBundle(execPath: string): { appPath: string | null; reason?: string } {
  if (typeof execPath !== 'string' || !execPath || /[\0\r\n]/.test(execPath)) {
    return { appPath: null, reason: 'Could not determine installed app location.' };
  }
  const m = execPath.match(/^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/);
  if (!m) {
    return { appPath: null, reason: 'Running outside an installed MacCleaner.app bundle.' };
  }
  const appPath = m[1];
  if (appPath.split('/').includes('..')) {
    return { appPath: null, reason: 'Invalid installed app bundle path.' };
  }
  if (appPath.startsWith('/Volumes/')) {
    return { appPath: null, reason: 'Move MacCleaner.app to /Applications to install updates automatically.' };
  }
  if (appPath.startsWith('/private/var/folders/') || appPath.startsWith('/var/folders/')) {
    return { appPath: null, reason: 'Move MacCleaner.app to /Applications to install updates automatically.' };
  }
  return { appPath };
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function asQuote(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

/**
 * Build a detached macOS shell script that:
 *   1. Waits up to 30s for the current PID to exit cleanly.
 *   2. Attempts an atomic swap of `targetApp` with `stagedApp` (with backup +
 *      rollback). If unprivileged swap fails (e.g. macOS 13+ App Management TCC
 *      EPERM on `/Applications`), automatically retries once via a single native
 *      macOS administrator prompt (`osascript ... with administrator privileges`).
 *   3. Treats post-swap backup deletion as best-effort so `xattr` quarantine
 *      clearing and `/usr/bin/open -n` relaunch ALWAYS run once the new bundle
 *      is in place.
 *   4. Always relaunches `targetApp` (new version on success, existing version
 *      if the user cancelled or swap failed) so MacCleaner never vanishes dead,
 *      writes a diagnostic trace to `logFile` when provided, and removes `stagingDir`.
 */
export function buildMacReplaceScript(opts: {
  pid: number;
  stagedApp: string;
  targetApp: string;
  stagingDir: string;
  needsAdmin: boolean;
  logFile?: string;
}): string {
  const { pid, stagedApp, targetApp, stagingDir, needsAdmin, logFile } = opts;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('Invalid PID for macOS update script');
  }
  for (const p of [stagedApp, targetApp, stagingDir]) {
    if (typeof p !== 'string' || !p.startsWith('/') || p === '/' || /[\0\r\n]/.test(p) || p.split('/').includes('..')) {
      throw new Error('Invalid path for macOS update script');
    }
  }
  if (logFile !== undefined) {
    if (
      typeof logFile !== 'string' ||
      !logFile.startsWith('/') ||
      logFile.endsWith('/') ||
      /[\0\r\n]/.test(logFile) ||
      logFile.split('/').includes('..')
    ) {
      throw new Error('Invalid logFile for macOS update script');
    }
  }
  const normStage = stagingDir.replace(/\/+$/, '');
  if (!normStage || !stagedApp.startsWith(`${normStage}/`)) {
    throw new Error('Staged app must reside inside stagingDir');
  }
  if (!stagedApp.endsWith('.app') || !targetApp.endsWith('.app')) {
    throw new Error('macOS update targets must be .app bundles');
  }

  const backupApp = `${targetApp}.prev-${pid}`;
  const qTarget = shQuote(targetApp);
  const qBackup = shQuote(backupApp);
  const qStaged = shQuote(stagedApp);
  // Core atomic swap: backup existing (only if targetApp is still present, so a
  // retry after a failed unprivileged rollback never deletes the only surviving
  // backup) -> move staged into place (rollback on error). Backup cleanup and
  // xattr clear are best-effort so a lingering handle can never block relaunch.
  const swapCmd = [
    `(if [ -e ${qTarget} ]; then /bin/rm -rf -- ${qBackup} && /bin/mv -- ${qTarget} ${qBackup}; fi)`,
    `(/bin/mv -- ${qStaged} ${qTarget} || { /bin/rm -rf -- ${qTarget}; if [ -e ${qBackup} ]; then /bin/mv -- ${qBackup} ${qTarget}; fi; exit 1; })`,
    `(/bin/rm -rf -- ${qBackup} 2>/dev/null || true)`,
    `(/usr/bin/xattr -dr com.apple.quarantine ${qTarget} 2>/dev/null || true)`,
  ].join(' && ');

  const adminCmd = `/usr/bin/osascript -e ${shQuote(`do shell script "${asQuote(swapCmd)}" with administrator privileges`)}`;

  // If POSIX check already detected admin is needed, go straight to admin prompt;
  // otherwise try unprivileged first and automatically fall back to admin prompt
  // if macOS 13+ App Management TCC rejects modifying /Applications with EPERM.
  const swapLines = needsAdmin
    ? [
        'log "running elevated swap"',
        `if ${adminCmd}; then`,
        '  SWAP_OK=1',
        'fi',
      ]
    : [
        'log "trying unprivileged swap"',
        `if (${swapCmd}); then`,
        '  SWAP_OK=1',
        'else',
        '  log "unprivileged swap failed (likely macOS App Management TCC) — retrying with admin prompt"',
        `  if ${adminCmd}; then`,
        '    SWAP_OK=1',
        '  fi',
        'fi',
      ];

  const logRedirect = logFile
    ? [
        `/bin/mkdir -p -- ${shQuote(logFile.slice(0, logFile.lastIndexOf('/')) || '/')} 2>/dev/null || true`,
        `if ( : >> ${shQuote(logFile)} ) 2>/dev/null; then`,
        `  exec >> ${shQuote(logFile)} 2>&1`,
        'fi',
      ]
    : [];

  return [
    '#!/bin/sh',
    'set -u',
    ...logRedirect,
    'log() { printf "[%s] %s\\n" "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$1"; }',
    `PID=${pid}`,
    `TARGET=${qTarget}`,
    'log "updater started for pid=$PID target=$TARGET"',
    'i=0',
    'while /bin/kill -0 "$PID" 2>/dev/null; do',
    '  /bin/sleep 0.2',
    '  i=$((i + 1))',
    '  if [ "$i" -ge 150 ]; then',
    '    log "timed out waiting for old process to exit"',
    `    /bin/rm -rf -- ${shQuote(normStage)}`,
    '    exit 1',
    '  fi',
    'done',
    '/bin/sleep 0.4',
    'SWAP_OK=0',
    ...swapLines,
    'if [ "$SWAP_OK" -eq 1 ]; then',
    '  log "swap succeeded — relaunching updated app"',
    `  (/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f ${qTarget} 2>/dev/null || true)`,
    'else',
    '  log "swap failed or cancelled — relaunching existing app"',
    'fi',
    `if [ -d ${qTarget} ]; then`,
    `  /usr/bin/open -n ${qTarget}`,
    'fi',
    `/bin/rm -rf -- ${shQuote(normStage)}`,
    'log "updater finished"',
    '',
  ].join('\n');
}
