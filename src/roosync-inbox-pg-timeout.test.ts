import { describe, expect, it } from 'vitest';

import {
  PG_CONNECT_TIMEOUT_MS,
  PG_POOL_END_GRACE_MS,
  PG_POLL_DEADLINE_MS,
  PG_QUERY_TIMEOUT_MS,
  pgPoolOptions,
  raceDeadline,
} from './roosync-inbox-pg-timeout.js';

const PG = 'postgres://user@127.0.0.1:5433/db';

/** A promise that settles after `ms`, like a timer the test controls. */
const settleAfter = <T>(ms: number, value: T): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

/** A promise that never settles — the measured hang. */
const never = new Promise<never>(() => {});

describe('pgPoolOptions', () => {
  it('carries a connect timeout (node-postgres defaults it to none)', () => {
    // The measured failure: Docker's port proxy accepts the TCP connection
    // before PostgreSQL does, the connect hangs, `pool.query` never returns.
    expect(pgPoolOptions(PG).connectionTimeoutMillis).toBe(PG_CONNECT_TIMEOUT_MS);
    expect(PG_CONNECT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('carries a query timeout (node-postgres defaults it to none)', () => {
    expect(pgPoolOptions(PG).query_timeout).toBe(PG_QUERY_TIMEOUT_MS);
    expect(PG_QUERY_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('keeps the single connection of a sidecar poller and the given URL', () => {
    const options = pgPoolOptions(PG);
    expect(options.max).toBe(1);
    expect(options.connectionString).toBe(PG);
  });

  it('orders the deadlines from the inside out (connect < query < poll cycle)', () => {
    // The pool-level timeouts must fire BEFORE the cycle deadline, so the
    // backstop only ever sees a path the client timeouts missed.
    expect(PG_CONNECT_TIMEOUT_MS).toBeLessThan(PG_QUERY_TIMEOUT_MS);
    expect(PG_QUERY_TIMEOUT_MS).toBeLessThan(PG_POLL_DEADLINE_MS);
    expect(PG_POOL_END_GRACE_MS).toBeLessThan(PG_POLL_DEADLINE_MS);
  });
});

describe('raceDeadline', () => {
  it('returns the value when the work settles before the deadline', async () => {
    const outcome = await raceDeadline(settleAfter(5, 'done'), 1_000);
    expect(outcome).toEqual({ timedOut: false, value: 'done' });
  });

  it('returns the error, without throwing, when the work rejects', async () => {
    const failure = new Error('connect ECONNREFUSED 127.0.0.1:5433');
    const outcome = await raceDeadline(Promise.reject(failure), 1_000);
    expect(outcome.timedOut).toBe(false);
    if (outcome.timedOut) throw new Error('the work settled before the deadline');
    expect(outcome.error).toBe(failure);
  });

  it('gives up on work that never settles (the hang measured on 2026-12-29)', async () => {
    const started = Date.now();
    const outcome = await raceDeadline(never, 20);
    expect(outcome).toEqual({ timedOut: true });
    // It returned on the deadline, not before and not long after.
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  it('does not turn a late rejection of abandoned work into an unhandled rejection', async () => {
    const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('late')), 20));
    const outcome = await raceDeadline(late, 5);
    expect(outcome.timedOut).toBe(true);
    // Give the abandoned promise time to reject; vitest fails a test on an
    // unhandled rejection, so reaching the next line is the assertion.
    await settleAfter(60, undefined);
    expect(true).toBe(true);
  });
});
