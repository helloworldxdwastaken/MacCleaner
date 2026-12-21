import { Request, Response, NextFunction } from 'express';
import { promises as fsp } from 'fs';
import path from 'path';
import { sanitizePath, isInside, isBlockedOrAncestor } from '../utils/pathSanitizer';
import { allScans } from '../services/diskScanner';
import { AppError } from './errorHandler';

/**
 * pathGuard — validates every user-supplied path before it reaches a route.
 *
 * Two flavors:
 *  - `guardBodyPaths` / `guardQueryPath`: sanitize (resolve, de-traverse,
 *    blocklist) and rewrite the value in place so handlers only ever see
 *    clean absolute paths.
 *  - `requireInsideScanRoot`: for destructive/OS-touching endpoints — the
 *    path must additionally live inside the root of a scan this server
 *    actually COMPLETED. A still-running scan authorizes nothing (its root is
 *    registered before the walk finishes), and a failed or cancelled scan is
 *    invalidated immediately rather than lingering until TTL eviction. The
 *    server never trashes or opens anything it hasn't fully looked at first.
 */

/** Sanitize req.body.path (single path field). */
export function guardBodyPath(req: Request, _res: Response, next: NextFunction): void {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || body.path === undefined) {
    next(new AppError(400, 'PATH_REQUIRED', 'Request body must include "path"'));
    return;
  }
  body.path = sanitizePath(body.path); // throws PathRejectedError -> errorHandler
  next();
}

/** Sanitize req.body.paths (array of paths). */
export function guardBodyPaths(req: Request, _res: Response, next: NextFunction): void {
  const body = req.body as Record<string, unknown> | undefined;
  const paths = body?.paths;
  if (!Array.isArray(paths) || paths.length === 0) {
    next(new AppError(400, 'PATHS_REQUIRED', 'Request body must include a non-empty "paths" array'));
    return;
  }
  if (paths.length > 500) {
    next(new AppError(400, 'TOO_MANY_PATHS', 'At most 500 paths per request'));
    return;
  }
  (req.body as Record<string, unknown>).paths = paths.map((p) => sanitizePath(p));
  next();
}

/** Sanitize an optional ?path= / ?root= query parameter. */
export function guardQueryPath(...params: string[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const clean: Record<string, unknown> = { ...req.query };
    for (const name of params) {
      if (clean[name] !== undefined) clean[name] = sanitizePath(clean[name]);
    }
    // Express 5 `req.query` is a re-parsing getter — assigning into it is
    // silently lost, so shadow it with the sanitized copy.
    Object.defineProperty(req, 'query', { value: clean, writable: true, configurable: true, enumerable: true });
    next();
  };
}

/** Is `p` inside the root of any COMPLETED scan this server has run (and not evicted)? */
export function insideAnyScanRoot(p: string): boolean {
  return allScans().some((scan) => scan.status === 'complete' && isInside(scan.rootPath, p));
}

/** Reject body paths that fall outside every completed scan root. */
export async function requireInsideScanRoot(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const body = (req.body ?? {}) as { path?: unknown; paths?: unknown };
  if (body.paths !== undefined && !Array.isArray(body.paths)) {
    next(new AppError(400, 'PATHS_INVALID', '"paths" must be an array of strings'));
    return;
  }
  if (body.path !== undefined && typeof body.path !== 'string') {
    next(new AppError(400, 'PATH_INVALID', '"path" must be a string'));
    return;
  }
  const bodyPaths = (body.paths ?? []) as unknown[];
  if (bodyPaths.some((item) => typeof item !== 'string')) {
    next(new AppError(400, 'PATHS_INVALID', 'Every entry in "paths" must be a string'));
    return;
  }
  // Check BOTH fields: a request carrying `path` plus an empty `paths` must
  // not skip validation of `path`.
  const candidates = [
    ...(bodyPaths as string[]),
    ...(typeof body.path === 'string' ? [body.path] : []),
  ];
  if (candidates.length === 0) {
    next(new AppError(400, 'PATH_REQUIRED', 'Request body must include "path" or "paths"'));
    return;
  }
  const isDelete = req.method === 'DELETE';
  for (const p of candidates) {
    // Resolve symlinks in the parent chain: lexical containment alone lets a
    // link planted inside a scanned tree make a path OUTSIDE it look
    // contained. The final component stays lexical on purpose — trashing a
    // symlink removes the link, not its target, so that case is safe.
    let real = p;
    try {
      real = path.join(await fsp.realpath(path.dirname(p)), path.basename(p));
    } catch {
      // Vanished parent — keep the lexical path; the delete itself reports it.
    }
    const cleanReal = sanitizePath(real); // blocklist applies to the real location too (throws -> errorHandler)
    if (isDelete && isBlockedOrAncestor(cleanReal)) {
      next(new AppError(400, 'PATH_BLOCKED', `Deleting "${p}" is not allowed because it contains protected system or credential folders`));
      return;
    }
    if (!insideAnyScanRoot(cleanReal)) {
      next(
        new AppError(
          403,
          'OUTSIDE_SCAN_ROOT',
          `"${p}" is outside every completed scan root — scan its folder first and wait for the scan to finish`
        )
      );
      return;
    }
  }
  next();
}
