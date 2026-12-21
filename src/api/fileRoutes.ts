import { Router, Request, Response } from 'express';
import { promises as fsp } from 'fs';
import { moveToTrash, openPath } from '../services/cleaner';
import { guardBodyPath, guardBodyPaths, insideAnyScanRoot, requireInsideScanRoot } from '../middleware/pathGuard';
import { sanitizePath } from '../utils/pathSanitizer';
import { AppError } from '../middleware/errorHandler';

export const fileRouter = Router();

/**
 * DELETE /api/files  { paths: string[] }
 * Moves every path to the system trash (never hard-deletes).
 * -> { deleted: string[], failed: { path, reason }[] }
 */
fileRouter.delete('/files', guardBodyPaths, requireInsideScanRoot, async (req: Request, res: Response) => {
  const { paths } = req.body as { paths: string[] };
  const result = await moveToTrash(paths);
  res.json(result);
});

/**
 * POST /api/files/open  { path: string, reveal?: boolean }
 * Opens the path with the OS default app; reveal=true highlights it in
 * Finder / Explorer / the file manager instead.
 */
fileRouter.post('/files/open', guardBodyPath, requireInsideScanRoot, async (req: Request, res: Response) => {
  const { path: target, reveal } = req.body as { path: string; reveal?: boolean };
  let effectiveTarget = target;
  if (reveal !== true) {
    // Opening follows symlinks, so verify the fully resolved leaf target is
    // also allowed and inside a completed scan root.
    const real = sanitizePath(await fsp.realpath(target));
    if (!insideAnyScanRoot(real)) {
      throw new AppError(
        403,
        'OUTSIDE_SCAN_ROOT',
        `"${target}" resolves outside every completed scan root — refusing to open`
      );
    }
    effectiveTarget = real;
  }
  await openPath(effectiveTarget, reveal === true);
  res.json({ opened: target });
});
