import os from 'os';
import { Router, Request, Response } from 'express';
import { getActivity, recordActivity, isActivityKind } from '../services/activity';
import { diskUsage } from '../services/diskUsage';
import { AppError } from '../middleware/errorHandler';

/**
 * activityRoutes — the Dashboard activity hub.
 *  GET  /api/activity         → the persisted summary (tiles + recent log)
 *  POST /api/activity {kind, label?, bytes?, items?} → record one completed
 *       action and return the updated summary. Called by the cleaner tools
 *       after a confirmed success (uninstall / update / fast-clean / …).
 */
export const activityRouter = Router();

activityRouter.get('/activity', async (_req: Request, res: Response) => {
  res.json(await getActivity());
});

activityRouter.post('/activity', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { kind?: unknown; label?: unknown; bytes?: unknown; items?: unknown };
  if (!isActivityKind(body.kind)) {
    throw new AppError(400, 'INVALID_KIND', 'Unknown activity kind');
  }
  const rawBytes = typeof body.bytes === 'number' && Number.isFinite(body.bytes) ? Math.max(0, Math.floor(body.bytes)) : undefined;
  if (rawBytes && rawBytes > 0) {
    const usage = await diskUsage(os.homedir());
    if (usage.total > 0 && rawBytes > usage.total) {
      throw new AppError(400, 'IMPLAUSIBLE_SIZE', '"bytes" exceeds the disk total — refusing to record it');
    }
  }
  const summary = await recordActivity({
    kind: body.kind,
    label: typeof body.label === 'string' ? body.label : undefined,
    bytes: rawBytes,
    items: typeof body.items === 'number' && Number.isFinite(body.items) ? Math.max(0, Math.floor(body.items)) : undefined,
  });
  res.json(summary);
});
