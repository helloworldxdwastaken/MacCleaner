import { Router, Request, Response } from 'express';
import { requireScan } from './scanRoutes';
import { getSettings, updateSettings, patchUiPreferences, getIgnoreMatchers } from '../services/settings';
import { collectCleanupSuggestions } from '../services/cleanupRules';
import { listNotifications } from '../services/scheduler';
import { sanitizePath } from '../utils/pathSanitizer';
import { AppError } from '../middleware/errorHandler';
import { ScheduleConfig } from '../models/types';

/**
 * settingsRoutes — user settings (ignore list + scheduled scans + UI prefs),
 * smart cleanup suggestions, and growth notifications from the scheduler.
 */

export const settingsRouter = Router();

/** GET /api/settings -> { ignore, schedules, ui } */
settingsRouter.get('/settings', async (_req: Request, res: Response) => {
  res.json(await getSettings());
});

/**
 * PUT /api/settings  { ignore?, schedules?, ui? }
 * Replaces whichever lists are present; schedule paths are sanitized with
 * the same rules as scan paths.
 */
settingsRouter.put('/settings', async (req: Request, res: Response) => {
  // Express 5 leaves req.body undefined when nothing was parsed → 400, not a 500.
  const body = (req.body ?? {}) as { ignore?: unknown; schedules?: unknown; ui?: unknown };
  if (body.ignore === undefined && body.schedules === undefined && body.ui === undefined) {
    throw new AppError(400, 'NOTHING_TO_UPDATE', 'Body must include "ignore", "schedules", and/or "ui"');
  }
  if (body.ignore !== undefined && !Array.isArray(body.ignore)) {
    throw new AppError(400, 'BAD_IGNORE', '"ignore" must be an array of pattern strings');
  }
  if (body.ui !== undefined && (!body.ui || typeof body.ui !== 'object' || Array.isArray(body.ui))) {
    throw new AppError(400, 'BAD_UI', '"ui" must be an object');
  }
  if (body.schedules !== undefined) {
    if (!Array.isArray(body.schedules)) {
      throw new AppError(400, 'BAD_SCHEDULES', '"schedules" must be an array');
    }
    for (const sched of body.schedules as Partial<ScheduleConfig>[]) {
      if (typeof sched?.path !== 'string') {
        throw new AppError(400, 'BAD_SCHEDULES', 'Every schedule needs a "path"');
      }
      sched.path = sanitizePath(sched.path); // throws PathRejectedError -> errorHandler
    }
  }
  res.json(await updateSettings(body));
});

/**
 * PATCH /api/settings/ui  { onboarded?, perms?, lang?, fanhelperDismissed? }
 * Merges UI & onboarding state into settings.json so desktop launches on
 * random localhost ports never lose permission/onboarding/language state.
 */
settingsRouter.patch('/settings/ui', async (req: Request, res: Response) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'BAD_UI', 'Body must be a JSON object');
  }
  res.json({ ui: await patchUiPreferences(body) });
});

/** GET /api/cleanup/suggestions?scanId= — smart suggestions for a scan. */
settingsRouter.get('/cleanup/suggestions', async (req: Request, res: Response) => {
  const scan = requireScan(req, req.query.scanId);
  if (scan.status === 'running') {
    res.status(202).json({ status: 'running' });
    return;
  }
  if (!scan.root) throw new AppError(500, 'SCAN_FAILED', scan.error ?? 'Scan failed');
  const ignore = await getIgnoreMatchers('suggest');
  res.json({ scanId: scan.scanId, groups: collectCleanupSuggestions(scan.root, ignore) });
});

/** GET /api/notifications?since=<epoch ms> — scheduler growth alerts. */
settingsRouter.get('/notifications', (req: Request, res: Response) => {
  const since = Number(req.query.since) || 0;
  res.json({ now: Date.now(), notifications: listNotifications(since) });
});
