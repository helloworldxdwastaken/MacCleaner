import { Router, Request, Response } from 'express';
import {
  runMaintenance, runMaintenanceInTerminal, listLoginItems, setLoginItemEnabled, getAppIconPng, systemHealth,
  listLaunchAgents, setLaunchAgentEnabled, getMacOsUpdatesStatus, setMacOsUpdatesEnabled, CommandTimeoutError,
} from '../services/maintenance';
import { guardQueryPath, guardBodyPath } from '../middleware/pathGuard';
import { AppError } from '../middleware/errorHandler';

/**
 * maintenanceRoutes — the macOS "Maintenance" (Speed) tool: a few safe, no-sudo
 * upkeep actions plus user login-item management. No new delete path; nothing
 * destructive. macOS only.
 */

export const maintenanceRouter = Router();

const RUN_ACTIONS = new Set(['flush-dns', 'rebuild-launchservices', 'refresh-ui', 'relaunch-finder', 'purge-memory']);
/** Maintenance actions that can be finished with interactive sudo in Terminal. */
const ELEVATE_ACTIONS = new Set(['flush-dns', 'purge-memory']);

function requireMac(): void {
  if (process.platform !== 'darwin') {
    throw new AppError(409, 'NOT_MACOS', 'Maintenance is only available on macOS');
  }
}

function isAutomationDenied(msg: string): boolean {
  return /-1743|not authori|not allowed to send/i.test(msg);
}

/** GET /api/maintenance/health → uptime, memory pressure, swap, heaviest apps. */
maintenanceRouter.get('/maintenance/health', async (_req: Request, res: Response) => {
  requireMac();
  res.json(await systemHealth());
});

/** POST /api/maintenance/run { action } → { id, ok, message } */
maintenanceRouter.post('/maintenance/run', async (req: Request, res: Response) => {
  requireMac();
  const action = String((req.body as { action?: unknown })?.action ?? '');
  if (!RUN_ACTIONS.has(action)) {
    throw new AppError(400, 'UNKNOWN_ACTION', `Unknown maintenance action "${action}"`);
  }
  res.json(await runMaintenance(action));
});

/**
 * POST /api/maintenance/elevate { action } → { opened: true }
 * Finish a maintenance action that needs root by opening Terminal and running
 * the (fixed, allowlisted) sudo command there, so the user can type their admin
 * password. Same interactive-elevation pattern as the cask updater.
 */
maintenanceRouter.post('/maintenance/elevate', async (req: Request, res: Response) => {
  requireMac();
  const action = String((req.body as { action?: unknown })?.action ?? '');
  if (!ELEVATE_ACTIONS.has(action)) {
    throw new AppError(400, 'UNKNOWN_ACTION', `No Terminal action for "${action}"`);
  }
  await runMaintenanceInTerminal(action);
  res.json({ opened: true });
});

/** GET /api/maintenance/app-icon?path=<app.app> → image/png (404 if none). */
maintenanceRouter.get('/maintenance/app-icon', guardQueryPath('path'), async (req: Request, res: Response) => {
  const appPath = req.query.path as string | undefined;
  if (!appPath) { res.status(400).end(); return; }
  try {
    const png = await getAppIconPng(appPath);
    res.type('png').set('Cache-Control', 'private, no-store').send(png);
  } catch {
    res.status(404).end(); // frontend falls back to a letter tile
  }
});

/**
 * GET /api/maintenance/login-items → { items, classic, classicError }
 * Default (`classic` absent) returns nothing and spawns nothing, so simply
 * opening the tab never triggers a macOS prompt (both sources prompt now). `?classic=1` additionally queries System
 * Events "Open at Login" apps — the only call that can prompt for Automation
 * consent (or fail with -1743). A classic-source failure does NOT fail the
 * request: the consent-free BTM items are returned regardless and the reason
 * is reported in `classicError` (null = classic succeeded or wasn't
 * requested), so a denied/hung System Events can no longer hide the whole list.
 */
maintenanceRouter.get('/maintenance/login-items', async (req: Request, res: Response) => {
  requireMac();
  const includeClassic = req.query.classic === '1' || req.query.classic === 'true';
  const { items, classicError } = await listLoginItems({ includeClassic });
  res.json({ items, classic: includeClassic, classicError });
});

/**
 * POST /api/maintenance/login-items { name, path, enabled } → { ok }
 * guardBodyPath sanitizes the path before anything else (traversal/blocklist
 * → 400 via the shared error handler). The service raises typed refusals the
 * route passes through unchanged: 409 for Apple/system and macOS-owned BTM
 * items, plus 403 AUTOMATION_DENIED (missing Automation consent) and 504
 * AUTOMATION_TIMEOUT (System Events hung) instead of a generic 500.
 */
maintenanceRouter.post('/maintenance/login-items', guardBodyPath, async (req: Request, res: Response) => {
  requireMac();
  const { name, path, enabled } = (req.body ?? {}) as { name?: unknown; path?: unknown; enabled?: boolean };
  if (typeof name !== 'string' || !name.trim() || typeof path !== 'string' || !path) {
    throw new AppError(400, 'LOGIN_ITEM_INVALID', 'name and path are required');
  }
  try {
    await setLoginItemEnabled(name, path, enabled !== false);
    res.json({ ok: true });
  } catch (err) {
    // The service already classified its refusals (400/409) — pass them on.
    if (err instanceof AppError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (isAutomationDenied(msg)) {
      throw new AppError(
        403,
        'AUTOMATION_DENIED',
        'MacCleaner needs permission to control System Events. Allow it in System Settings → Privacy & Security → Automation.'
      );
    }
    if (err instanceof CommandTimeoutError) {
      throw new AppError(504, 'AUTOMATION_TIMEOUT', 'System Events did not respond in time — try again when the Mac is idle.');
    }
    throw new AppError(500, 'LOGIN_ITEM_FAILED', msg);
  }
});

/** GET /api/maintenance/launch-agents → { agents } (user + system third-party agents/daemons). */
maintenanceRouter.get('/maintenance/launch-agents', async (_req: Request, res: Response) => {
  requireMac();
  try {
    res.json({ agents: await listLaunchAgents() });
  } catch (err) {
    throw new AppError(500, 'LAUNCH_AGENTS_FAILED', err instanceof Error ? err.message : String(err));
  }
});

/**
 * POST /api/maintenance/launch-agents { path, enabled } → { ok, cancelled? }
 * Validated directly by setLaunchAgentEnabled against an exact 3-directory
 * realpath allowlist (~/Library/LaunchAgents, /Library/LaunchAgents,
 * /Library/LaunchDaemons) so global /Library blocklist stays intact elsewhere.
 */
maintenanceRouter.post('/maintenance/launch-agents', async (req: Request, res: Response) => {
  requireMac();
  const { path: agentPath, enabled } = (req.body ?? {}) as { path?: unknown; enabled?: boolean };
  if (typeof agentPath !== 'string' || !agentPath) {
    throw new AppError(400, 'LAUNCH_AGENT_INVALID', 'path is required');
  }
  try {
    res.json(await setLaunchAgentEnabled(agentPath, enabled !== false));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(500, 'LAUNCH_AGENT_FAILED', err instanceof Error ? err.message : String(err));
  }
});

/** GET /api/maintenance/macos-updates → MacOsUpdatesStatus (read-only). */
maintenanceRouter.get('/maintenance/macos-updates', async (_req: Request, res: Response) => {
  requireMac();
  res.json(await getMacOsUpdatesStatus());
});

/** POST /api/maintenance/macos-updates { enabled } → { ok, cancelled?, status }. */
maintenanceRouter.post('/maintenance/macos-updates', async (req: Request, res: Response) => {
  requireMac();
  const { enabled } = (req.body ?? {}) as { enabled?: unknown };
  if (typeof enabled !== 'boolean') {
    throw new AppError(400, 'BAD_ENABLED', 'enabled must be a boolean');
  }
  res.json(await setMacOsUpdatesEnabled(enabled));
});
