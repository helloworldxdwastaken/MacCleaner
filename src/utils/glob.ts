import os from 'os';

/**
 * Tiny glob matcher for the ignore list — zero dependencies.
 *
 * Pattern forms:
 *  - bare name (no separator), e.g. "node_modules" or "*.iso"
 *      → matched against the *basename* of every entry
 *  - absolute path or path glob, e.g. "/Users/me/Library" or "~/projects/** /dist"
 *      → matched against the full path; a match also covers everything beneath
 *
 * `*` never crosses a path separator, `**` does, `?` is one character.
 * Matching is case-insensitive except on Linux.
 */

export interface CompiledIgnore {
  raw: string;
  test: (fullPath: string, name: string) => boolean;
}

/**
 * Two-pointer wildcard match for a single path segment (`*` and `?`).
 * Guaranteed polynomial O(N*M) worst-case (linear typical) — immune to ReDoS.
 */
function matchSegment(pat: string, str: string): boolean {
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < str.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === str[si])) {
      pi++;
      si++;
    } else if (pi < pat.length && pat[pi] === '*') {
      // Collapse adjacent '*' to avoid redundant passes.
      while (pi < pat.length && pat[pi] === '*') pi++;
      starIdx = pi - 1;
      matchIdx = si;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      si = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === '*') pi++;
  return pi === pat.length;
}

/**
 * Segment-based DP matcher for path globs. Each `**` segment matches zero or
 * more path segments (gitignore zero-dir semantics, including mixed multi-`**`
 * patterns). Returns true when `patSegs` matches `pathSegs` itself OR any
 * ancestor directory prefix (so matching a dir covers everything beneath it).
 */
function matchPathSegments(patSegs: string[], pathSegs: string[]): boolean {
  const m = patSegs.length;
  let dp = new Uint8Array(m + 1);
  dp[0] = 1;
  // Leading `**` segments can match 0 segments before reading any path segment.
  for (let i = 0; i < m && patSegs[i] === '**'; i++) {
    dp[i + 1] = 1;
  }
  if (dp[m]) return true;

  for (let j = 0; j < pathSegs.length; j++) {
    const seg = pathSegs[j];
    const next = new Uint8Array(m + 1);
    for (let i = 0; i < m; i++) {
      if (!dp[i]) continue;
      const p = patSegs[i];
      if (p === '**') {
        // Consume one segment with `**` and stay at i+1.
        next[i + 1] = 1;
      } else if (matchSegment(p, seg)) {
        next[i + 1] = 1;
      }
    }
    // `**` can also keep consuming subsequent segments (dp[i+1] -> next[i+1]).
    for (let i = 0; i < m; i++) {
      if (patSegs[i] === '**' && dp[i + 1]) next[i + 1] = 1;
    }
    // Zero-dir propagation: any `**` immediately following a newly matched
    // pattern position can match 0 segments.
    for (let i = 0; i < m; i++) {
      if (next[i] && patSegs[i] === '**') next[i + 1] = 1;
    }
    dp = next;
    // Matched the full pattern at depth j+1 (either exact path or an ancestor).
    if (dp[m]) return true;
  }
  return false;
}

export function compileIgnore(pattern: string): CompiledIgnore {
  const ci = process.platform !== 'linux';
  let p = pattern.trim();
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    p = os.homedir() + p.slice(1);
  }

  const norm = (s: string): string => (ci ? s.toLowerCase() : s);

  if (/[/\\]/.test(p)) {
    const unified = norm(p).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    // Collapse consecutive `**` segments; treat inline `**` within a segment as `*`.
    const rawSegs = unified.split('/');
    const patSegs: string[] = [];
    for (const seg of rawSegs) {
      const normalizedSeg = seg === '**' ? '**' : seg.replace(/\*{2,}/g, '*');
      if (normalizedSeg === '**' && patSegs[patSegs.length - 1] === '**') continue;
      patSegs.push(normalizedSeg);
    }
    return {
      raw: pattern,
      test: (fullPath) => {
        const pathNorm = norm(fullPath).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
        return matchPathSegments(patSegs, pathNorm.split('/'));
      },
    };
  }

  const namePat = norm(p).replace(/\*{2,}/g, '*');
  return { raw: pattern, test: (_fullPath, name) => matchSegment(namePat, norm(name)) };
}

export function compileIgnoreList(patterns: string[]): CompiledIgnore[] {
  const out: CompiledIgnore[] = [];
  for (const p of patterns) {
    if (typeof p !== 'string' || !p.trim()) continue;
    try {
      out.push(compileIgnore(p));
    } catch {
      /* a malformed pattern must never break scanning */
    }
  }
  return out;
}

export function matchesAny(matchers: CompiledIgnore[], fullPath: string, name: string): boolean {
  for (const m of matchers) {
    if (m.test(fullPath, name)) return true;
  }
  return false;
}
