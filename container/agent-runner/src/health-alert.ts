/**
 * Boot-time health alert: one notice per incident.
 *
 * The boot-time MCP check halts the container when a required remote is down
 * and the host respawns it, which re-checks. Every boot is a fresh process, so
 * the in-memory throttle of the per-turn notice (poll-loop.ts) cannot see the
 * boots before it: a chain still down at host start produced one 🛑 per
 * respawn — seven owner conversations in 35 s (2026-12-28 23:01Z, ai-01).
 *
 * The decision is persisted in the session workspace, next to the heartbeat.
 * The first failing boot of an incident always notifies; later boots of the
 * SAME incident (same servers, same reasons) stay silent until a reminder
 * window has elapsed. A recovered chain clears the state, so the next incident
 * notifies at once. Any failure to read or write the state falls back to
 * today's behavior: notify.
 *
 * [PATCH-myia #60]
 */

import fs from 'fs';

const DEFAULT_STATE_PATH = '/workspace/.mcp-health-alert.json';

/**
 * A chain that is still down after this long re-alerts: the first notice is
 * never suppressed, and an outage of several hours is not reduced to a single
 * line sent before anyone was awake.
 */
export const DEFAULT_HEALTH_ALERT_REMINDER_MS = 6 * 60 * 60 * 1000;

export interface HealthAlertState {
  /** Fingerprint of the failure set this notice was sent for. */
  sig: string;
  /** Epoch ms of the notice that opened (or last renewed) the window. */
  at: number;
  /** Failing boots of this incident so far, the notifying one included. */
  count: number;
}

export interface HealthAlertFailure {
  name: string;
  result: { ok: boolean; status?: number; error?: string };
}

export type HealthAlertDecision =
  | {
      action: 'emit';
      state: HealthAlertState;
      /** Boots silently suppressed before this reminder (0 for a new incident). */
      suppressed: number;
      /** Epoch ms of the notice this one renews (null for a new incident). */
      previousAt: number | null;
    }
  | { action: 'suppress'; state: HealthAlertState; suppressed: number };

/**
 * Same servers failing for the same reasons = same incident. Order is not
 * part of it: the probes run in parallel and complete in any order.
 */
export function failureSignature(failed: HealthAlertFailure[]): string {
  return failed
    .map((f) => `${f.name}=${f.result.error || `HTTP ${f.result.status}`}`)
    .sort()
    .join('; ');
}

/**
 * @param current  state read from the workspace (null when absent or unreadable)
 * @param sig      fingerprint of this boot's failure set
 * @param now      epoch ms
 * @param reminderMs  how long a same-incident notice stays in force
 */
export function decideHealthAlert(
  current: HealthAlertState | null,
  sig: string,
  now: number,
  reminderMs: number = DEFAULT_HEALTH_ALERT_REMINDER_MS,
): HealthAlertDecision {
  const sameIncident = current !== null && current.sig === sig;
  if (sameIncident && now - current.at < reminderMs) {
    return { action: 'suppress', state: { sig, at: current.at, count: current.count + 1 }, suppressed: 0 };
  }
  // No state, a different failure set, or the window elapsed: notify.
  return {
    action: 'emit',
    state: { sig, at: now, count: 1 },
    suppressed: sameIncident ? current.count - 1 : 0,
    previousAt: sameIncident ? current.at : null,
  };
}

/** Deployment-configurable, like the heartbeat path. Read per call. */
export function healthAlertStatePath(): string {
  return process.env.NANOCLAW_HEALTH_ALERT_STATE_PATH || DEFAULT_STATE_PATH;
}

/** Null when absent or unreadable — the caller then notifies. */
export function readHealthAlertState(): HealthAlertState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(healthAlertStatePath(), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<HealthAlertState> | null;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      typeof parsed.sig !== 'string' ||
      typeof parsed.at !== 'number' ||
      !Number.isFinite(parsed.at) ||
      typeof parsed.count !== 'number'
    ) {
      return null;
    }
    return { sig: parsed.sig, at: parsed.at, count: parsed.count };
  } catch {
    return null;
  }
}

/** Never throws: an unwritable workspace only means the next boot notifies again. */
export function writeHealthAlertState(state: HealthAlertState): boolean {
  try {
    fs.writeFileSync(healthAlertStatePath(), JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/** The chain recovered: forget the incident so the next one notifies at once. */
export function clearHealthAlertState(): void {
  try {
    fs.unlinkSync(healthAlertStatePath());
  } catch {
    // Absent, or not ours to remove — either way nothing more to do.
  }
}
