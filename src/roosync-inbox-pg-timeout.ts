/**
 * Deadlines for the inbox watcher's PostgreSQL path
 * (`src/roosync-inbox-standalone.ts`).
 *
 * WHY this module exists — a watcher that stops moving is invisible from the
 * outside: the task still reads `Running`, the node process is alive, the log
 * simply stops, and the bot's DMs are never injected again. That is exactly
 * what was measured on ai-01 on 2026-12-29 13:32Z, after the reboot: the log
 * showed `pg inbox query failed; will retry next cycle err=connect
 * ECONNREFUSED 127.0.0.1:5433` every 15 s until 13:34:25Z, and then NOTHING
 * for two hours and a half, while PostgreSQL was up again and the watcher
 * could not deliver a single message.
 *
 * The cause is a promise that never settles. The pool was built with no
 * deadline at all — `new Pool({ connectionString: url, max: 1 })` — and
 * node-postgres defaults to NO timeout for both the connection attempt and
 * the query. Docker's port proxy accepts the TCP connection to
 * `127.0.0.1:5433` before PostgreSQL itself accepts it, so the connect hangs
 * instead of failing; `await pool.query(...)` then never returns, the poll
 * loop awaits it forever, and the watcher is dead while looking alive. The
 * `pool.on('error')` listener of PATCH #59 does not help: it covers an idle
 * client that ERRORS, not a connect or a query that never comes back.
 *
 * The fix is three deadlines, from the inside out:
 *
 * 1. `connectionTimeoutMillis` — a connection attempt that has not completed
 *    in 10 s is aborted; the pending query REJECTS, the existing catch logs
 *    "pg inbox query failed; will retry next cycle", and the loop continues.
 * 2. `query_timeout` — a query that the server never answers is cancelled
 *    after 30 s (same catch, same continuation).
 * 3. A deadline around the whole PG poll cycle — the backstop for a path that
 *    slips through the two above (a promise that never settles for another
 *    reason): the pool is dropped and the cycle continues. The pool is
 *    dropped rather than reused, because a pool whose client is stuck cannot
 *    be trusted for the next cycle, and `pool.end()` waits for a checked-out
 *    client — so that wait gets its own short deadline too.
 */

import type { PoolConfig } from 'pg';

/** A connect attempt that has not completed in this window is aborted. */
export const PG_CONNECT_TIMEOUT_MS = 10_000;

/** A query the server has not answered in this window is cancelled. */
export const PG_QUERY_TIMEOUT_MS = 30_000;

/** The whole PG poll cycle gets no more than this long before it is dropped. */
export const PG_POLL_DEADLINE_MS = 60_000;

/** How long `pool.end()` may wait for a stuck client before we walk away. */
export const PG_POOL_END_GRACE_MS = 2_000;

/**
 * The pool configuration the watcher uses.
 *
 * `max: 1` — a sidecar poller needs one connection; a bigger pool only holds
 * slots the RSM server may need (B11b keeps a reserve for G: reads).
 * The two timeouts are the point of this module: node-postgres defaults them
 * to 0 (no timeout), which is what let the poll hang forever.
 */
export function pgPoolOptions(connectionString: string): PoolConfig {
  return {
    connectionString,
    max: 1,
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
  };
}

/** The outcome of a race between a piece of work and its deadline. */
export type DeadlineOutcome<T> = { timedOut: false; value?: T; error?: unknown } | { timedOut: true };

/**
 * Run `work` with a deadline.
 *
 * When the deadline wins, `work` keeps running in the background — its result
 * is then dropped, but a later rejection is still caught, so it never becomes
 * an unhandled rejection. When the work wins, its value (or its error) is
 * returned as-is: the caller decides what an error means.
 */
export async function raceDeadline<T>(work: Promise<T>, ms: number): Promise<DeadlineOutcome<T>> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
    // The timer must not keep the process alive on its own.
    timer.unref?.();
  });
  const guarded = work.then(
    (value) => ({ timedOut: false as const, value }),
    (error: unknown) => ({ timedOut: false as const, error }),
  );
  try {
    return await Promise.race([guarded, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
