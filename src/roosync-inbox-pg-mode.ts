/**
 * PG read gate of the inbox watcher (`src/roosync-inbox-standalone.ts`).
 *
 * WHY this module exists — the watcher used to resolve its PG read path with
 * `UNIFIED_STORE_CHANNEL_READ_PG === '1' || UNIFIED_STORE_CHANNEL_PG_PRIMARY === '1'`.
 * That rule went STALE when the unified store turned the channel read ON BY
 * DEFAULT (RSM #4131): a seat that holds a PostgreSQL URL and whose channel
 * backfill is complete reads from PG, and — same state — writes PG-primary,
 * so RSM no longer writes an inbox FILE for a message sent from another seat.
 * The watcher, left on the old rule, read a file inbox that no longer carries
 * the bot's DMs.
 *
 * MEASURED on ai-01, 28/12 (the defect this module fixes):
 * - the watcher's last `ipc file written` was 2026-10-11T16:43:07Z — no
 *   file-based DM had reached the bot in seven weeks;
 * - the shared inbox held 14 files, 0 of them addressed to the watcher's
 *   three targets (`nanoclaw-cluster:nanoclaw`, `nanoclaw:agent`,
 *   `nanoclaw:nanoclaw`) — the file scan was alive and finding nothing;
 * - PostgreSQL held 19 rows for those targets, 4 of them recent
 *   (30/11, 14/12, 17/12, 28/12 06:10:07Z) and none of them injected.
 *
 * THE CONTRACT — the watcher reads PostgreSQL exactly when the seat WRITES to
 * PostgreSQL. That is RSM's own write-side condition:
 * `isChannelPgWritable()` = `isPgFlagOn(UNIFIED_STORE_DUAL_WRITE) && hasPgUrl()`
 * (roo-extensions `roosync-channel-write.ts:47-55`), which resolves to
 * "a usable PG URL and the dual-write kill-switch not explicitly off"
 * (`pg-flags.ts:180-185`: an unset flag defaults ON when the host holds a PG
 * URL). Below that condition the writer is the Null writer: no row is written
 * anywhere and the file is the only surface.
 *
 * WHY NOT RSM's READ-SIDE FLAGS — `UNIFIED_STORE_CHANNEL_READ_PG` and
 * `..._CHANNEL_PG_PRIMARY` govern what RSM's own tools SERVE, not what it
 * writes. The write side is decided by `isChannelPgPrimary()`
 * (`roosync-channel-write.ts:70-76`): when the PG-primary insert commits, the
 * caller SKIPS the GDrive file writes (`roosync-channel-write.ts:107-131`) —
 * the message exists only in PostgreSQL. Closing the watcher's PG read on
 * RSM's read kill-switch would therefore blind it exactly where the file
 * stopped being written (a seat with `CHANNEL_READ_PG=0` and the primary at
 * its default is still PG-primary). Conversely the primary flag governs the
 * PRIMARY surface, not the existence of the rows: with dual-write on, RSM
 * mirrors to PostgreSQL whatever the primary is, so reading PG is always
 * complete.
 *
 * The file scan stays on as the fallback (a seat that writes to GDrive only),
 * and `processedIds` dedups the overlap — a message present in both places is
 * injected once.
 *
 * The kill-switch spelling matches RSM's `pg-flags.ts:120-150`: every
 * recognised "no" spelling is an explicit OFF (`0`, `false`, `off`, `no`, `n`,
 * `disable`, `disabled`); an unrecognised value keeps the default, because an
 * unknown value must not fail-closed.
 */

/** Env var holding the PostgreSQL connection string. */
export const PG_URL_ENV = 'UNIFIED_STORE_PG_URL';
/** Env var holding the seat-wide dual-write kill-switch. */
export const DUAL_WRITE_ENV = 'UNIFIED_STORE_DUAL_WRITE';
/** Env var holding RSM's channel read gate (RSM's own read side). */
export const CHANNEL_READ_PG_ENV = 'UNIFIED_STORE_CHANNEL_READ_PG';
/** Env var holding RSM's channel write-primary gate (RSM's write side). */
export const CHANNEL_PG_PRIMARY_ENV = 'UNIFIED_STORE_CHANNEL_PG_PRIMARY';

/** The three states a unified-store flag can be in (RSM's vocabulary). */
export type PgFlagState = 'on' | 'off' | 'default';

/** Every spelling an operator writes when they mean "off" (RSM `pg-flags.ts`). */
const EXPLICIT_OFF_VALUES: ReadonlySet<string> = new Set([
  '0',
  'false',
  'off',
  'no',
  'n',
  'disable',
  'disabled',
]);

/**
 * Resolve one unified-store flag VALUE to its three states (RSM's
 * `pg-flags.ts` reads the process env by name; the watcher resolves the value
 * itself because the flags live in the shared RSM `.env`, not in its own).
 *
 * - `'on'` — an explicit ON value (`'1'` / `'true'`).
 * - `'off'` — an explicit OFF spelling (the emergency kill-switch).
 * - `'default'` — unset, or an unrecognised value (the default applies).
 */
export function pgFlagState(raw: string | undefined): PgFlagState {
  if (raw === undefined) return 'default';
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return 'on';
  if (EXPLICIT_OFF_VALUES.has(normalized)) return 'off';
  return 'default';
}

/**
 * A PG URL must carry a real PostgreSQL scheme — same test as RSM's
 * `hasPgUrl()`: a placeholder (`none`, `changeme`, …) is not a store, and
 * arming the read on one would pay a connect timeout on every poll.
 */
export function isPgUrl(raw: string | undefined): boolean {
  return /^postgres(?:ql)?:\/\//i.test(String(raw ?? '').trim());
}

/** The unified-store flags, as the watcher sees them. */
export type PgGateInput = Record<string, string | undefined>;

/** The decision the watcher acts on. */
export interface PgModeDecision {
  /** True when the watcher must read `roosync_messages` from PostgreSQL. */
  enabled: boolean;
  /** The connection string to use (empty when there is no usable URL). */
  url: string;
  /** One line naming the condition that decided it. */
  reason: string;
}

/**
 * Resolve the watcher's PG read gate.
 *
 * ON  — the seat holds a usable PG URL and `UNIFIED_STORE_DUAL_WRITE` is not
 *       explicitly off (the seat writes to PostgreSQL, so the rows are there).
 * OFF — no usable PG URL, or the dual-write kill-switch is set.
 */
export function resolvePgMode(input: PgGateInput): PgModeDecision {
  const url = (input[PG_URL_ENV] ?? '').trim();
  if (!isPgUrl(url)) {
    return {
      enabled: false,
      url: '',
      reason: `${PG_URL_ENV} absent or not a postgres:// scheme — file-only mode`,
    };
  }
  if (pgFlagState(input[DUAL_WRITE_ENV]) === 'off') {
    return {
      enabled: false,
      url,
      reason: `${DUAL_WRITE_ENV} explicitly off — seat-wide kill-switch (GDrive-only)`,
    };
  }
  const dualWrite = pgFlagState(input[DUAL_WRITE_ENV]);
  const channelRead = pgFlagState(input[CHANNEL_READ_PG_ENV]);
  const channelPrimary = pgFlagState(input[CHANNEL_PG_PRIMARY_ENV]);
  return {
    enabled: true,
    url,
    reason: `PostgreSQL is the write surface (${DUAL_WRITE_ENV}=${dualWrite}, ${CHANNEL_READ_PG_ENV}=${channelRead}, ${CHANNEL_PG_PRIMARY_ENV}=${channelPrimary})`,
  };
}

