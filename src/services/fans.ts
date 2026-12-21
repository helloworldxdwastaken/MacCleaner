import { execFile } from 'child_process';
import net from 'net';
import path from 'path';
import fs from 'fs';
import { promises as fsp } from 'fs';
import { readJsonFile, writeJsonFile } from './storage';

/**
 * Fans — SMC fan monitoring + boost control via the native helper.
 *
 * Three capability tiers, degrading gracefully:
 *  1. READ (always, unprivileged): spawn the bundled `maccleaner-fanhelperd
 *     status` binary — fan RPMs + temperature domains with no daemon and no
 *     root. Cached ~2s to tolerate UI polling.
 *  2. BOOST (daemon installed): persistent unix-socket session to the root
 *     LaunchDaemon — `{"op":"boost",fan,rpm}` + `{"op":"heartbeat"}` every 3s.
 *     The daemon enforces boost-only clamping to [F(i)Mn, F(i)Mx] and owns a
 *     10-second watchdog that restores auto if our heartbeats stop, so a boost
 *     can never outlive an app crash. Every heartbeat/status reply carries the
 *     daemon's `active` boost set: when the watchdog has silently restored auto
 *     (suspend, hiccup) but our demand still exists, we re-assert instead of
 *     phantom-boosting, and the UI's helper state is derived from the daemon's
 *     answer, never from local belief.
 *  3. RULES (auto-boost engine): user-defined temperature rules persisted in
 *     the app-data dir; while enabled + daemon installed, poll temps and boost
 *     when a rule's domain exceeds its threshold, releasing with 5°C
 *     hysteresis. The engine only ever escalates — it never lowers a HIGHER
 *     boost the user set manually.
 *
 * The UI speaks percent (0–100); this module maps percent → RPM as
 *   rpm = minRpm + (maxRpm − minRpm) × percent/100
 * per fan, using the live min/max read from the hardware — BUT percent is a
 * demand, not a hardware value: percent 0 releases the fan to auto (a no-op),
 * and the effective request is floored at the fan's CURRENT automatic target
 * (boost is additive-only relative to what the firmware is doing now, never
 * merely relative to the hardware minimum).
 *
 * Test overrides (dev only, see native/fanhelper/README.md):
 *   MACCLEANER_FANHELPER_BIN     path to the helper binary
 *   MACCLEANER_FANHELPER_DIR     dir holding binary+scripts+plist (install kit)
 *   MACCLEANER_FANHELPER_SOCKET  daemon socket path (pairs with the daemon's
 *                                own FANHELPER_SOCKET env var)
 */

/* ────────────────────────────── Types ────────────────────────────── */
// Defined locally (not in models/types.ts) — that file is owned by another
// concurrent workstream.

export type FanMode = 'auto' | 'manual' | 'thermal';

export interface FanInfo {
  id: number;
  label: string;
  actualRpm: number;
  minRpm: number;
  maxRpm: number;
  targetRpm: number;
  mode: FanMode;
}

export interface FanTemps {
  cpuPerf?: number;
  cpuEff?: number;
  gpu?: number;
  battery?: number;
  ssd?: number;
  ambient?: number;
  hottest?: { key: string; value: number };
}

export interface FanStatus {
  ok: boolean;
  fans: FanInfo[];
  temps: FanTemps;
}

export type HelperState = 'not-installed' | 'installed' | 'active-boost';

export type FanRuleDomain = 'cpuPerf' | 'cpuEff' | 'gpu' | 'ssd' | 'battery' | 'hottest';

export interface FanRule {
  domain: FanRuleDomain;
  /** Trigger when the domain average reaches this °C. Released at −5°C. */
  threshold: number;
  /** Boost target as percent of each fan's [min,max] span. */
  targetPercent: number;
}

export interface FanRulesConfig {
  enabled: boolean;
  rules: FanRule[];
  /** Engine poll cadence in seconds (5–120). */
  pollSeconds: number;
}

export type HelperActionStatus =
  | 'installed'
  | 'uninstalled'
  | 'user-cancelled'
  | 'failed'
  | 'dry-run';

export interface HelperActionResult {
  status: HelperActionStatus;
  message?: string;
  /** dry-run only: the exact shell command osascript would run as root. */
  command?: string;
}

export interface BoostRequest {
  fan: number | 'all';
  percent: number;
}

export interface BoostResult {
  ok: boolean;
  /** Per-fan outcome; `rpm` echoes the daemon's actually-applied value
   *  (appliedRpm), which may clamp further than the backend did. */
  applied: Array<{ fan: number; rpm: number; ok: boolean; error?: string }>;
}

/* ─────────────────────────── Constants ─────────────────────────── */

const HELPER_LABEL = 'com.dronx.maccleaner.fanhelper';
const SOCKET_PATH =
  process.env.MACCLEANER_FANHELPER_SOCKET || `/var/run/${HELPER_LABEL}.sock`;
/** Installed-daemon marker: present iff install.sh has run (its own file). */
const PLIST_PATH = `/Library/LaunchDaemons/${HELPER_LABEL}.plist`;
const RULES_FILE = 'fans.json';
const HEARTBEAT_MS = 3_000;
/** First re-assert after a socket loss is immediate; failures back off from here. */
const RECONNECT_BASE_MS = 2_000;
/** Backoff ceiling for applyDesired retry loops. */
const RECONNECT_MAX_MS = 30_000;
const STATUS_CACHE_MS = 2_000;
const HYSTERESIS_C = 5;
/** After an explicit user "auto", the rules engine holds off this long. */
const ENGINE_SUPPRESS_MS = 60_000;

const RULE_DOMAINS: FanRuleDomain[] = ['cpuPerf', 'cpuEff', 'gpu', 'ssd', 'battery', 'hottest'];

const DEFAULT_RULES: FanRulesConfig = { enabled: false, rules: [], pollSeconds: 15 };

/* ──────────────────────── Helper binary discovery ──────────────────────── */

interface ExecResult {
  stdout: string;
  stderr: string;
}

function execFileP(cmd: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          (err as NodeJS.ErrnoException & ExecResult).stdout = stdout;
          (err as NodeJS.ErrnoException & ExecResult).stderr = stderr;
          reject(err);
        } else {
          resolve({ stdout, stderr });
        }
      }
    );
  });
}

/**
 * Directory holding the helper install kit (binary, install.sh, uninstall.sh,
 * plist). Packaged: Contents/Resources/fanhelper (via build.extraResources).
 * Dev: native/fanhelper in the repo (binary under build/).
 */
function helperKitDir(): { dir: string; binary: string } | null {
  if (process.env.MACCLEANER_FANHELPER_DIR) {
    const dir = process.env.MACCLEANER_FANHELPER_DIR;
    return { dir, binary: process.env.MACCLEANER_FANHELPER_BIN || path.join(dir, 'maccleaner-fanhelperd') };
  }
  // Packaged Electron app: extraResources land in process.resourcesPath.
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const dir = path.join(resourcesPath, 'fanhelper');
    if (fs.existsSync(path.join(dir, 'maccleaner-fanhelperd'))) {
      return { dir, binary: path.join(dir, 'maccleaner-fanhelperd') };
    }
  }
  // Dev checkout: dist/services/fans.js → ../../native/fanhelper
  const devDir = path.join(__dirname, '..', '..', 'native', 'fanhelper');
  const devBin =
    process.env.MACCLEANER_FANHELPER_BIN || path.join(devDir, 'build', 'maccleaner-fanhelperd');
  if (fs.existsSync(devBin)) return { dir: devDir, binary: devBin };
  return null;
}

/** Path of the helper binary used for unprivileged `status` reads. */
export function helperBinaryPath(): string | null {
  return helperKitDir()?.binary ?? null;
}

/* ───────────────────────── readStatus (tier 1) ───────────────────────── */

let statusCache: { at: number; value: Promise<FanStatus> } | null = null;

/** Unprivileged fan+temp snapshot via the bundled binary. Cached ~2s. */
export function readStatus(): Promise<FanStatus> {
  if (process.platform !== 'darwin') {
    return Promise.reject(new Error('Fan control is only available on macOS'));
  }
  const now = Date.now();
  if (statusCache && now - statusCache.at < STATUS_CACHE_MS) return statusCache.value;

  const bin = helperBinaryPath();
  if (!bin) return Promise.reject(new Error('fan helper binary not found'));

  const value = execFileP(bin, ['status'], 8_000).then(({ stdout }) => {
    const parsed = JSON.parse(stdout) as FanStatus;
    if (!parsed || !Array.isArray(parsed.fans)) throw new Error('malformed helper status output');
    return parsed;
  });
  // Cache the in-flight promise so a poll burst spawns one process; drop a
  // failed read from the cache so the next call retries immediately.
  statusCache = { at: now, value };
  value.catch(() => {
    if (statusCache?.value === value) statusCache = null;
  });
  return value;
}

/* ───────────────────── Daemon session (tier 2) ───────────────────── */

interface DaemonReply {
  ok: boolean;
  error?: string;
  fans?: FanInfo[];
  temps?: FanTemps;
  appliedRpm?: number;
  mode?: string;
  /**
   * Daemon-side active boosts ([{fan,rpm},...]) on status/heartbeat/auto
   * replies. The daemon's watchdog can silently restore auto (suspend,
   * heartbeat hiccup) while our local demand still says "boosting" — this
   * field is the ground truth that lets us detect and repair that desync
   * instead of phantom-boosting.
   */
  active?: Array<{ fan: number; rpm: number }>;
}

interface PendingReq {
  resolve: (r: DaemonReply) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * One persistent control connection to the daemon. Requests are
 * newline-delimited JSON answered in order, so a FIFO of resolvers pairs
 * replies with requests.
 */
class DaemonSession {
  private socket: net.Socket | null = null;
  private buffer = '';
  private pending: PendingReq[] = [];
  private connecting: Promise<void> | null = null;
  /** Aborts an in-flight connect(); set while `connecting` is non-null. */
  private cancelConnect: (() => void) | null = null;

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  get hasInFlight(): boolean {
    return this.pending.length > 0;
  }

  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;

    this.connecting = new Promise<void>((resolve, reject) => {
      // Created ref'd (default) so the in-flight connect holds the event loop;
      // unref'd once established and idle (see onData) so an idle session
      // never keeps the process alive on its own.
      const sock = net.createConnection(SOCKET_PATH);
      sock.setEncoding('utf8');

      // A daemon that is installed but wedged (or a socket path owned by
      // something else) must not leave a request hanging forever — bound the
      // connect phase like requests are bounded.
      const connectTimer = setTimeout(() => {
        fail(new Error('daemon connect timed out'));
      }, 5_000);
      connectTimer.unref();

      const fail = (err: Error) => {
        clearTimeout(connectTimer);
        this.cancelConnect = null;
        this.connecting = null;
        sock.removeAllListeners();
        sock.on('error', () => {});
        sock.destroy();
        reject(err);
      };
      this.cancelConnect = () => fail(new Error('connect cancelled'));

      const onConnectError = (err: Error) => fail(err);
      sock.once('error', onConnectError);
      sock.once('connect', () => {
        clearTimeout(connectTimer);
        sock.removeListener('error', onConnectError);
        this.socket = sock;
        this.cancelConnect = null;
        this.connecting = null;

        sock.on('data', (chunk: string) => this.onData(chunk));
        const onGone = () => this.teardown(sock, new Error('daemon connection lost'));
        sock.once('error', onGone);
        sock.once('close', onGone);
        if (this.pending.length === 0) sock.unref();
        resolve();
      });
    });
    return this.connecting;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      const req = this.pending.shift();
      if (!req) continue; // unsolicited line — ignore
      clearTimeout(req.timer);
      try {
        req.resolve(JSON.parse(line) as DaemonReply);
      } catch {
        req.reject(new Error('malformed daemon reply'));
      }
    }
    // Idle again: stop holding the event loop open.
    if (this.pending.length === 0 && this.socket) this.socket.unref();
  }

  private teardown(target: net.Socket | null, err: Error): void {
    // Ignore deferred close/error events from an older socket after a newer
    // socket has already replaced it.
    if (target && this.socket !== target) return;
    const sock = this.socket;
    this.socket = null;
    this.buffer = '';
    if (sock) {
      sock.removeAllListeners('close');
      sock.removeAllListeners('error');
      sock.on('error', () => {});
      if (!sock.destroyed) sock.destroy();
    }
    for (const req of this.pending.splice(0)) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    onSessionLost();
  }

  async send(op: Record<string, unknown>, timeoutMs = 5_000): Promise<DaemonReply> {
    await this.connect();
    const sock = this.socket;
    if (!sock || sock.destroyed) throw new Error('daemon not connected');
    return new Promise<DaemonReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A missed reply desynchronizes the FIFO — drop the connection so the
        // reconnect path re-establishes clean state.
        this.teardown(sock, new Error('daemon request timed out'));
      }, timeoutMs);
      timer.unref();
      this.pending.push({ resolve, reject, timer });
      // Hold the event loop open while a reply is outstanding — the socket is
      // otherwise unref'd so an idle session never keeps the process alive.
      sock.ref();
      sock.write(JSON.stringify(op) + '\n');
    });
  }

  close(): void {
    // Cancel a pending connect first: close() must leave NOTHING in flight,
    // or a rejected request could resurrect a socket after teardown.
    this.cancelConnect?.();
    this.cancelConnect = null;
    const sock = this.socket;
    this.socket = null;
    for (const req of this.pending.splice(0)) {
      clearTimeout(req.timer);
      req.reject(new Error('session closed'));
    }
    if (sock && !sock.destroyed) {
      sock.removeAllListeners('close');
      sock.removeAllListeners('error');
      sock.on('error', () => {});
      sock.end();
      sock.destroy();
    }
  }
}

const session = new DaemonSession();

/* ─────────────────── Desired-boost state + application ─────────────────── */

/** User-requested all-fan boost percent (>0), or null. */
let userBoostAll: number | null = null;
/** User-requested per-fan boost percents (>0) for Custom mode on multi-fan Macs. */
const userBoostFans = new Map<number, number>();
/** Rules-engine boost percent (applies to all fans), or null when released. */
let engineBoostPercent: number | null = null;
/** Fans we most recently commanded, to detect shrinking sets. */
let lastCommandedFans = new Set<number>();
/** Last known fan snapshot — lets reconnect re-asserts skip the status spawn. */
let lastFans: FanInfo[] | null = null;
/** Failed re-assert attempts since the last successful apply (backoff exponent). */
let reconnectAttempts = 0;
let heartbeatTimer: NodeJS.Timeout | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let engineSuppressedUntil = 0;

function hasUserBoost(): boolean {
  return (userBoostAll !== null && userBoostAll > 0) || userBoostFans.size > 0;
}

function clearUserBoost(): void {
  userBoostAll = null;
  userBoostFans.clear();
}

/**
 * Percent is RELATIVE TO EACH FAN'S [min,max] SPAN — it is not an absolute
 * RPM. Two extra rules keep it honest (see applyDesired for the enforcement):
 *   * percent 0 means "no boost": it maps to minRpm, which can only ever hold
 *     a fan at (or below) what the firmware already does, so it releases the
 *     fan to auto instead of pinning it.
 *   * the effective RPM is clamped to never fall below the fan's CURRENT
 *     automatic target — boost is additive-only relative to what the firmware
 *     is doing right now, not merely relative to the hardware minimum.
 */
function percentToRpm(fan: FanInfo, percent: number): number {
  const p = Math.min(100, Math.max(0, percent));
  const span = Math.max(0, fan.maxRpm - fan.minRpm);
  return Math.round(fan.minRpm + (span * p) / 100);
}

/** Effective per-fan percent: max of user and engine demands (boost-only). */
/** While a fan is pinned the system's own target is invisible to us, so a low
 *  boost set at idle could hold the fan down under a later heavy load. When the
 *  hottest sensor passes 90 °C every pinned fan goes to 100% until it is back
 *  under 80 °C (hysteresis) — a boost may only ever help cooling. */
let thermalMax = false;
function desiredPercents(fans: FanInfo[]): Map<number, number> {
  const desired = new Map<number, number>();
  for (const f of fans) {
    let p = -1;
    if (userBoostAll !== null && userBoostAll > 0) p = Math.max(p, userBoostAll);
    const perFan = userBoostFans.get(f.id);
    if (perFan !== undefined && perFan > 0) p = Math.max(p, perFan);
    if (engineBoostPercent !== null && engineBoostPercent > 0) p = Math.max(p, engineBoostPercent);
    // Percent 0 is a no-op by contract: drop it so the fan is released to
    // auto rather than pinned at its hardware floor.
    if (p > 0) desired.set(f.id, thermalMax ? 100 : p);
  }
  return desired;
}

function anyBoostDesired(): boolean {
  return hasUserBoost() || (engineBoostPercent !== null && engineBoostPercent > 0);
}

/**
 * Push the current desired state to the daemon: boost every desired fan, or
 * restore auto when nothing is desired. Also (re)arms the heartbeat.
 */
async function applyDesired(): Promise<BoostResult> {
  let fans: FanInfo[];
  try {
    const status = await readStatus();
    fans = status.fans;
    const hot = status.temps?.hottest?.value;
    if (typeof hot === 'number' && Number.isFinite(hot)) {
      if (hot >= 90) thermalMax = true;
      else if (hot <= 80) thermalMax = false;
    }
  } catch (err) {
    // Transient status-read failure: while a boost is in demand, fall back to
    // the last known min/max table instead of leaving the daemon unpinned —
    // otherwise a reconnect flap with a failing helper spawn would repeatedly
    // drop the boost between attempts.
    if (!lastFans || !anyBoostDesired()) throw err;
    fans = lastFans;
  }
  lastFans = fans;
  const desired = desiredPercents(fans);

  if (desired.size === 0) {
    stopHeartbeat();
    reconnectAttempts = 0;
    lastCommandedFans = new Set();
    if (session.connected) {
      try {
        await session.send({ op: 'auto' });
      } catch {
        /* daemon gone — its own failsafe restores auto */
      }
      session.close();
    }
    return { ok: true, applied: [] };
  }

  // If the desired set shrank (e.g. per-fan boost replaced an all-fan one),
  // reset to auto first so no fan is left pinned by a stale target.
  const shrank = [...lastCommandedFans].some((id) => !desired.has(id));
  if (shrank && session.connected) {
    try {
      await session.send({ op: 'auto' });
    } catch {
      /* handled below by the per-fan sends */
    }
  }

  const applied: BoostResult['applied'] = [];
  let allOk = true;
  for (const fan of fans) {
    const percent = desired.get(fan.id);
    if (percent === undefined) continue;
    // Mode 'thermal' (SMC mode 3) is the NORMAL system-managed state on Apple
    // Silicon — fans parked at 0 rpm when idle. Skipping it made every boost
    // and auto-rule a silent no-op on those Macs. Safety is the additive-only
    // floor below: we never command less than the system's own target.
    const requested = percentToRpm(fan, percent);
    // Additive-only floor: never command below the fan's CURRENT automatic
    // target (readStatus provides the live auto target as targetRpm while the
    // fan is in auto mode). A manual pin below it would SLOW the fan down —
    // the opposite of a boost. The daemon's [min,max] clamp still applies.
    const floorRpm =
      fan.mode !== 'manual' && fan.targetRpm > 0 ? Math.round(fan.targetRpm) : 0;
    const rpm = Math.max(requested, floorRpm);
    try {
      // Allow up to 8s so M3/M4 Ftst thermal-manager unlock polling (~5s) finishes before socket timeout.
      const reply = await session.send({ op: 'boost', fan: fan.id, rpm }, 8000);
      // Echo the daemon's actually-applied value when it reports one (it may
      // have clamped further than we did).
      applied.push({
        fan: fan.id,
        rpm: typeof reply.appliedRpm === 'number' ? reply.appliedRpm : rpm,
        ok: reply.ok,
        // Helpers installed before 2.4.7 refuse mode-3 fans or report "SMC returned result 0x...".
        error: /thermal management|SMC returned result 0x[0-9a-f]+/i.test(reply.error || '')
          ? 'The installed fan helper is outdated — in Fans, uninstall the helper and install it again.'
          : reply.error,
      });
      if (!reply.ok) allOk = false;
    } catch (err) {
      applied.push({ fan: fan.id, rpm, ok: false, error: err instanceof Error ? err.message : String(err) });
      allOk = false;
    }
  }
  lastCommandedFans = new Set(applied.filter((a) => a.ok).map((a) => a.fan));
  if (applied.some((a) => a.ok)) {
    reconnectAttempts = 0; // flap healed — restart the backoff ladder next time
    startHeartbeat();
  }
  return { ok: allOk, applied };
}

let applyQueue: Promise<unknown> = Promise.resolve();

/**
 * Serialize state pushes. applyDesired is not re-entrant (it computes desired
 * state, then sends per-fan boosts): the heartbeat desync guard, the reconnect
 * loop, the rules engine, and user actions can all trigger one, and
 * interleaved runs on one socket could land an 'auto' from a stale run after
 * a fresh run's boosts. Every caller gets its own run's result.
 */
function enqueueApply(): Promise<BoostResult> {
  const run = applyQueue.then(
    () => applyDesired(),
    () => applyDesired()
  );
  applyQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function startHeartbeat(): void {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    // Do not pile heartbeats behind an in-flight boost/reassert (an M3/M4 Ftst
    // unlock can take ~5s per fan, and an overlapping heartbeat timeout would
    // tear down the socket and drop the active boost).
    if (session.hasInFlight) return;
    void session
      .send({ op: 'heartbeat' }, 12_000)
      .then((reply) => {
        // Watchdog-desync repair: the daemon's failsafe restores auto by
        // itself (suspend, hiccup >10s, daemon restart) while our demand
        // still says "boosting". When its heartbeat reply reports NO active
        // boosts, re-run applyDesired so the pin is re-established (or the
        // stale local demand is at least reconciled with reality) instead of
        // letting the UI report a phantom boost.
        if (
          anyBoostDesired() &&
          Array.isArray(reply.active) &&
          reply.active.length === 0
        ) {
          enqueueApply().catch(() => {});
        }
        return readStatus().then((st) => {
          const hot = st.temps?.hottest?.value;
          // Never treat a missing/unreadable sensor as 0 °C (which would
          // falsely clear thermalMax while the Mac may still be hot).
          if (typeof hot !== 'number' || !Number.isFinite(hot)) return;
          const want = hot >= 90 ? true : hot <= 80 ? false : thermalMax;
          if (want !== thermalMax) {
            thermalMax = want;
            enqueueApply().catch(() => {});
          }
        });
      })
      .catch(() => {
        /* onSessionLost handles reconnect */
      });
  }, HEARTBEAT_MS);
  heartbeatTimer.unref();
}

function stopHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

/**
 * Socket dropped: if a boost should be active, reconnect and re-assert.
 * The first retry is IMMEDIATE — the daemon has lost the pin either way and
 * cached percents make the re-assert cheap. Further failures back off
 * exponentially (capped at 30s) so an unreachable daemon can't busy-loop the
 * server while demand is pending.
 */
function onSessionLost(): void {
  stopHeartbeat();
  if (!anyBoostDesired() || reconnectTimer) return;
  const delay =
    reconnectAttempts === 0
      ? 0
      : Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempts);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!anyBoostDesired()) {
      reconnectAttempts = 0;
      return;
    }
    reconnectAttempts += 1;
    enqueueApply()
      .then((result) => {
        // applyDesired resolves (not rejects) on per-fan send failures — a
        // failed attempt must schedule the next backoff run or the retry
        // loop dies silently after one unreachable daemon.
        if (!result.ok) onSessionLost();
      })
      .catch(() => onSessionLost()); // keep retrying with backoff while desired
  }, delay);
  reconnectTimer.unref();
}

/* ───────────────────────── Public boost API ───────────────────────── */

export type BoostSource = 'user' | 'rules' | 'both' | 'external' | null;

/**
 * Who is currently demanding a boost: the explicit user boost, the auto-rules
 * engine, both, an external tool, or nobody. The UI uses this to keep "Auto"
 * selected when the boost came from rules — rules-driven boosting is part of
 * Auto mode, not a switch to manual Boost.
 *
 * 'external' marks fans pinned to manual by something OTHER than MacCleaner
 * (third-party fan tools): manual mode with no local demand AND no
 * daemon-confirmed active boost. The daemon pins fans exclusively on
 * MacCleaner's behalf, so a daemon-confirmed `active` set still means "ours"
 * (e.g. re-asserted across a server restart) — anything else is foreign and
 * must not be claimed as a 'user' boost.
 */
export async function boostSource(fans?: FanInfo[]): Promise<BoostSource> {
  const user = hasUserBoost();
  const rules = engineBoostPercent !== null && engineBoostPercent > 0;
  if (user && rules) return 'both';
  if (user) return 'user';
  if (rules) return 'rules';
  if (fans && fans.some((f) => f.mode === 'manual')) {
    const reply = session.connected
      ? await session.send({ op: 'status' }, 2_500).catch(() => null)
      : await daemonProbe({ op: 'status' });
    const active = reply && reply.ok === true ? reply.active : undefined;
    return Array.isArray(active) && active.length > 0 ? 'user' : 'external';
  }
  return null;
}

/**
 * Start (or retarget) a user boost. Percent 0–100 maps into [min,max], with
 * two corrections applied at apply time (see percentToRpm / applyDesired):
 * percent 0 is a no-op that releases the affected fan(s) to auto, and the
 * effective RPM is floored at the fan's CURRENT automatic target.
 */
export async function startBoost(req: BoostRequest): Promise<BoostResult> {
  if (typeof req.percent !== 'number' || !Number.isFinite(req.percent)) {
    throw new Error('percent must be a number');
  }
  const pct = Math.min(100, Math.max(0, req.percent));
  const prevAll = userBoostAll;
  const prevFans = new Map(userBoostFans);

  if (req.fan === 'all') {
    userBoostFans.clear();
    userBoostAll = pct > 0 ? pct : null;
  } else {
    // Switching from an all-fan boost to Custom per-fan control preserves the
    // existing percent for sibling fans until the user moves them.
    if (userBoostAll !== null && lastFans) {
      for (const f of lastFans) {
        if (f.id !== req.fan && !userBoostFans.has(f.id)) userBoostFans.set(f.id, userBoostAll);
      }
      userBoostAll = null;
    }
    if (pct > 0) userBoostFans.set(req.fan, pct);
    else userBoostFans.delete(req.fan);
  }

  try {
    const res = await enqueueApply();
    // If every attempted fan failed (or an out-of-range fan index matched zero
    // fans when pct > 0), roll back so phantom boost demand never lingers.
    const targetApplied =
      req.fan === 'all'
        ? res.applied.some((a) => a.ok)
        : res.applied.some((a) => a.fan === req.fan && a.ok);
    if (pct > 0 && !targetApplied) {
      userBoostAll = prevAll;
      userBoostFans.clear();
      for (const [k, v] of prevFans) userBoostFans.set(k, v);
    }
    return res;
  } catch (err) {
    userBoostAll = prevAll;
    userBoostFans.clear();
    for (const [k, v] of prevFans) userBoostFans.set(k, v);
    throw err;
  }
}

/**
 * User-requested restore of automatic control. Clears the user boost AND the
 * engine's current demand (with a short suppression window so the engine
 * doesn't immediately re-trigger against the user's explicit intent).
 */
export async function stopBoost(): Promise<void> {
  clearUserBoost();
  engineBoostPercent = null;
  thermalMax = false;
  engineLatched.clear();
  engineSuppressedUntil = Date.now() + ENGINE_SUPPRESS_MS;
  await enqueueApply();
}

/* ─────────────────────── Helper state detection ─────────────────────── */

let probeCache: { at: number; value: Promise<boolean> } | null = null;

/**
 * One-shot request/reply on a throwaway connection. Resolves null when the
 * socket doesn't answer within timeoutMs (connect error, timeout, malformed
 * reply) — never rejects. The first reply line is accumulated across chunks
 * before parsing: `data` events can split a reply, and parsing a partial
 * line would misreport a healthy daemon as absent.
 */
function daemonProbe(
  op: Record<string, unknown>,
  timeoutMs = 1_500
): Promise<DaemonReply | null> {
  return new Promise((resolve) => {
    const sock = net.createConnection(SOCKET_PATH);
    sock.setEncoding('utf8');
    let buf = '';
    let settled = false;
    const done = (result: DaemonReply | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners();
      sock.on('error', () => {});
      sock.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref();
    sock.once('error', () => done(null));
    sock.once('connect', () => {
      sock.write(JSON.stringify(op) + '\n');
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return; // keep accumulating — reply may span chunks
      try {
        done(JSON.parse(buf.slice(0, idx)) as DaemonReply);
      } catch {
        done(null);
      }
    });
  });
}

/** Can we reach a live daemon on the socket right now? Cached ~2s. */
function probeDaemon(): Promise<boolean> {
  const now = Date.now();
  if (probeCache && now - probeCache.at < STATUS_CACHE_MS) return probeCache.value;
  const value = daemonProbe({ op: 'status' }).then((r) => r?.ok === true);
  probeCache = { at: now, value };
  value.catch(() => {
    if (probeCache?.value === value) probeCache = null;
  });
  return value;
}

/**
 * Poll the daemon socket until it answers or `windowMs` elapses. launchctl
 * bootstrap returns BEFORE the daemon has bound its socket, so a single probe
 * right after install can false-negative and misreport a successful install
 * as failed.
 */
async function probeDaemonUntil(windowMs: number): Promise<boolean> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    probeCache = null; // force a live probe every round
    if (await probeDaemon()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * Helper capability state, derived from what the DAEMON confirms:
 *  - 'active-boost' only when the daemon itself reports active boosts. Local
 *    demand plus a watchdog expiry must never surface as a phantom
 *    'active-boost' (the backend's belief is not the hardware's state).
 *  - 'installed' when the socket answers, or when the LaunchDaemon plist is
 *    present and the socket merely isn't answering (daemon restarting) —
 *    "socket answers" and "installed" are different facts.
 *  - 'not-installed' otherwise.
 */
export async function helperState(): Promise<HelperState> {
  // Prefer the persistent session when we hold one (it's the connection our
  // heartbeats ride on); otherwise probe on a throwaway connection.
  let reply: DaemonReply | null = null;
  if (session.connected) {
    try {
      reply = await session.send({ op: 'status' }, 2_500);
    } catch {
      reply = null;
    }
  }
  if (!reply || reply.ok !== true) {
    probeCache = null; // don't let a stale reachability probe mask state
    reply = await daemonProbe({ op: 'status' });
  }
  if (reply && reply.ok === true) {
    if (Array.isArray(reply.active)) {
      return reply.active.length > 0 ? 'active-boost' : 'installed';
    }
    // Legacy daemon (pre-`active` protocol): fall back to the manual-mode
    // heuristic — a fan in true manual mode means some boost is pinned.
    try {
      const status = await readStatus();
      if (status.fans.some((f) => f.mode === 'manual')) return 'active-boost';
    } catch {
      /* status read failure shouldn't mask "installed" */
    }
    return 'installed';
  }
  // Socket not answering: the plist is install.sh's own artifact, so its
  // presence means installed-but-not-running (KeepAlive restart, bootout
  // pending) rather than not installed.
  return fs.existsSync(PLIST_PATH) ? 'installed' : 'not-installed';
}

/* ───────────────────────── Rules persistence ───────────────────────── */

function sanitizeRules(raw: unknown): FanRulesConfig {
  const cfg = (raw ?? {}) as Partial<FanRulesConfig>;
  const rules: FanRule[] = Array.isArray(cfg.rules)
    ? cfg.rules
        .filter(
          (r): r is FanRule =>
            !!r &&
            RULE_DOMAINS.includes((r as FanRule).domain) &&
            typeof (r as FanRule).threshold === 'number' &&
            typeof (r as FanRule).targetPercent === 'number'
        )
        .slice(0, 16)
        .map((r) => ({
          domain: r.domain,
          threshold: Math.min(110, Math.max(30, r.threshold)),
          targetPercent: Math.min(100, Math.max(0, r.targetPercent)),
        }))
    : [];
  const pollSeconds =
    typeof cfg.pollSeconds === 'number' && Number.isFinite(cfg.pollSeconds)
      ? Math.min(120, Math.max(5, Math.round(cfg.pollSeconds)))
      : DEFAULT_RULES.pollSeconds;
  return { enabled: cfg.enabled === true, rules, pollSeconds };
}

export async function getRules(): Promise<FanRulesConfig> {
  return sanitizeRules(await readJsonFile<unknown>(RULES_FILE, DEFAULT_RULES));
}

export async function saveRules(raw: unknown): Promise<FanRulesConfig> {
  const cfg = sanitizeRules(raw);
  await writeJsonFile(RULES_FILE, cfg);
  restartEngine(cfg);
  return cfg;
}

/* ─────────────────────── Auto-boost rules engine ─────────────────────── */

let engineTimer: NodeJS.Timeout | null = null;
let engineTickBusy = false;
/** Rule indexes currently latched (triggered and not yet released). */
const engineLatched = new Set<number>();

function domainTemp(temps: FanTemps, domain: FanRuleDomain): number | undefined {
  if (domain === 'hottest') return temps.hottest?.value;
  return temps[domain];
}

async function engineTick(cfg: FanRulesConfig): Promise<void> {
  if (engineTickBusy) return;
  if (!cfg.enabled || cfg.rules.length === 0) return;
  engineTickBusy = true;
  try {
    if (!(await probeDaemon())) return; // daemon not installed — engine is inert

    const status = await readStatus();
    const suppressed = Date.now() < engineSuppressedUntil;

    let demand: number | null = null;
    cfg.rules.forEach((rule, idx) => {
      const temp = domainTemp(status.temps, rule.domain);
      if (temp === undefined) {
        engineLatched.delete(idx);
        return;
      }
      if (engineLatched.has(idx)) {
        // Already boosting for this rule: release below threshold − hysteresis.
        if (temp <= rule.threshold - HYSTERESIS_C) engineLatched.delete(idx);
      } else if (!suppressed && temp >= rule.threshold) {
        engineLatched.add(idx);
      }
      if (engineLatched.has(idx) && rule.targetPercent > 0) {
        demand = demand === null ? rule.targetPercent : Math.max(demand, rule.targetPercent);
      }
    });

    if (demand !== engineBoostPercent) {
      engineBoostPercent = demand;
      // The apply-time clamp (never below the current auto target; 0% = no-op)
      // is enforced inside applyDesired, so the engine path gets the same
      // additive-only guarantees the manual path does.
      await enqueueApply();
    }
  } finally {
    engineTickBusy = false;
  }
}

function restartEngine(cfg: FanRulesConfig): void {
  if (engineTimer) clearInterval(engineTimer);
  engineTimer = null;
  // Latches are keyed by rule INDEX — after an edit index N is a different
  // rule, so clear stale latches AND release any prior engine boost immediately
  // (the next tick re-applies if a new rule still matches).
  engineLatched.clear();
  if (engineBoostPercent !== null) {
    engineBoostPercent = null;
    enqueueApply().catch(() => {});
  }
  if (process.platform !== 'darwin') return;
  if (!cfg.enabled || cfg.rules.length === 0) return;
  engineTimer = setInterval(() => {
    engineTick(cfg).catch((err) => {
      console.error('[maccleaner] fan rules engine tick failed:', err instanceof Error ? err.message : err);
    });
  }, cfg.pollSeconds * 1_000);
  engineTimer.unref();
}

/** Load persisted rules and start the engine. Called once at module load. */
async function initEngine(): Promise<void> {
  if (process.platform !== 'darwin') return;
  restartEngine(await getRules());
}
void initEngine().catch((err) => {
  console.error('[maccleaner] fan rules engine init failed:', err instanceof Error ? err.message : err);
});

/* ─────────────────── Install / uninstall (osascript) ─────────────────── */

function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

function appleScriptQuote(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const USER_CANCELLED_RE = /user cancell?ed|-128/i;
let helperOpInFlight = false;

/**
 * Stage the install kit into a fresh dir under /tmp and return its paths.
 * CRITICAL: osascript-elevated shells get "Operation not permitted" running
 * scripts from TCC-protected paths (Desktop/Documents/app translocation), so
 * everything is copied to /tmp first.
 */
async function stageKit(files: string[]): Promise<{ stagedDir: string; staged: Map<string, string> }> {
  const kit = helperKitDir();
  if (!kit) throw new Error('fan helper kit not found (build native/fanhelper first)');
  const stagedDir = await fsp.mkdtemp('/tmp/maccleaner-fanhelper-');
  const staged = new Map<string, string>();
  try {
    for (const name of files) {
      const src =
        name === 'maccleaner-fanhelperd'
          ? kit.binary
          : path.join(kit.dir, name);
      const dst = path.join(stagedDir, name);
      await fsp.copyFile(src, dst);
      await fsp.chmod(dst, name.endsWith('.plist') ? 0o644 : 0o755);
      staged.set(name, dst);
    }
    return { stagedDir, staged };
  } catch (err) {
    fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function runAsAdmin(command: string): Promise<{ cancelled: boolean; error?: string }> {
  const script = `do shell script "${appleScriptQuote(command)}" with administrator privileges`;
  try {
    await execFileP('/usr/bin/osascript', ['-e', script], 180_000);
    return { cancelled: false };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & ExecResult;
    const detail = `${e.stderr || ''} ${e.message || ''}`;
    if (USER_CANCELLED_RE.test(detail)) return { cancelled: true };
    return { cancelled: false, error: (e.stderr || e.message || 'osascript failed').trim() };
  }
}

/**
 * Install the LaunchDaemon via ONE admin prompt. `dryRun` performs the staging
 * and returns the exact command without prompting (used by tests/UI preview).
 */
export async function installHelper(opts: { dryRun?: boolean } = {}): Promise<HelperActionResult> {
  if (process.platform !== 'darwin') return { status: 'failed', message: 'macOS only' };
  if (!opts.dryRun && helperOpInFlight) {
    return { status: 'failed', message: 'A fan helper install or uninstall is already in progress' };
  }
  if (!opts.dryRun) helperOpInFlight = true;
  let stagedDir: string | null = null;
  try {
    const kitFiles = ['maccleaner-fanhelperd', 'install.sh', 'uninstall.sh', `${HELPER_LABEL}.plist`];
    const { stagedDir: dir, staged } = await stageKit(kitFiles);
    stagedDir = dir;
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const command = `${shellQuote(staged.get('install.sh')!)} ${shellQuote(staged.get('maccleaner-fanhelperd')!)} ${uid}`;

    // dry-run: staging + command construction were exercised; report the exact
    // command without prompting. (Staging is recreated on a real install, and
    // the finally block below removes this staging dir either way.)
    if (opts.dryRun) return { status: 'dry-run', command };

    const result = await runAsAdmin(command);
    if (result.cancelled) return { status: 'user-cancelled', message: 'Admin prompt was cancelled' };
    if (result.error) return { status: 'failed', message: result.error };

    // The daemon needs a moment to bind its socket after launchctl bootstrap
    // returns — retry the probe over ~8s before declaring failure.
    const live = await probeDaemonUntil(8_000);
    return live
      ? { status: 'installed' }
      : { status: 'failed', message: 'installer ran but the daemon socket is not answering' };
  } catch (err) {
    return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
  } finally {
    if (!opts.dryRun) helperOpInFlight = false;
    if (stagedDir) fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Uninstall via ONE admin prompt: restores auto, boots out, removes files. */
export async function uninstallHelper(opts: { dryRun?: boolean } = {}): Promise<HelperActionResult> {
  if (process.platform !== 'darwin') return { status: 'failed', message: 'macOS only' };
  if (!opts.dryRun && helperOpInFlight) {
    return { status: 'failed', message: 'A fan helper install or uninstall is already in progress' };
  }
  if (!opts.dryRun) helperOpInFlight = true;
  let stagedDir: string | null = null;
  try {
    const { stagedDir: dir, staged } = await stageKit(['uninstall.sh']);
    stagedDir = dir;
    const command = shellQuote(staged.get('uninstall.sh')!);

    if (opts.dryRun) return { status: 'dry-run', command };

    const result = await runAsAdmin(command);
    if (result.cancelled) return { status: 'user-cancelled', message: 'Admin prompt was cancelled' };
    if (result.error) return { status: 'failed', message: result.error };

    // The user CONFIRMED (admin prompt accepted) and the uninstall ran: only
    // now void the local boost state. Clearing before the prompt would leave
    // the app believing nothing is boosted while a cancelled prompt lets the
    // boosts keep running.
    clearUserBoost();
    engineBoostPercent = null;
    thermalMax = false;
    engineLatched.clear();
    stopHeartbeat();
    session.close();
    probeCache = null;
    return { status: 'uninstalled' };
  } catch (err) {
    return { status: 'failed', message: err instanceof Error ? err.message : String(err) };
  } finally {
    if (!opts.dryRun) helperOpInFlight = false;
    if (stagedDir) fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  }
}

/* ───────────────────────────── Shutdown ───────────────────────────── */

/**
 * Best-effort synchronous-ish teardown for app quit (Electron before-quit does
 * not await): fire an `auto` at the daemon and close everything. The daemon's
 * 10s watchdog is the backstop if this write never lands.
 */
export function shutdownFans(): void {
  if (engineTimer) clearInterval(engineTimer);
  engineTimer = null;
  stopHeartbeat();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const hadBoost = anyBoostDesired();
  clearUserBoost();
  engineBoostPercent = null;
  thermalMax = false;
  engineLatched.clear();
  if (hadBoost && session.connected) {
    // Fire-and-forget; do not wait for the reply.
    session.send({ op: 'auto' }, 1_000).catch(() => {});
    setTimeout(() => session.close(), 250).unref();
  } else {
    session.close();
  }
}
