import { describe, expect, it } from 'vitest';

import {
  CHANNEL_PG_PRIMARY_ENV,
  CHANNEL_READ_PG_ENV,
  DUAL_WRITE_ENV,
  PG_URL_ENV,
  pgFlagState,
  resolvePgMode,
} from './roosync-inbox-pg-mode.js';

const PG = 'postgres://user@host:5432/db';

describe('resolvePgMode', () => {
  it('is ON by default when the seat holds a PostgreSQL URL', () => {
    // The stale-flag regression: the absence of UNIFIED_STORE_CHANNEL_READ_PG
    // no longer means "off" — since the unified-store cutover the channel is
    // written PG-primary by default, so the rows are only in PostgreSQL.
    const decision = resolvePgMode({ [PG_URL_ENV]: PG });
    expect(decision.enabled).toBe(true);
    expect(decision.url).toBe(PG);
  });

  it('is ON on the state measured on ai-01 (28/12): URL set, dual-write on, channel flags default', () => {
    // The seat whose bot went seven weeks without a DM: RSM wrote PG-primary
    // and skipped the inbox files, while the watcher — on the old rule —
    // reported `pgMode: off` because CHANNEL_READ_PG was unset.
    const decision = resolvePgMode({ [PG_URL_ENV]: PG, [DUAL_WRITE_ENV]: '1' });
    expect(decision.enabled).toBe(true);
    expect(decision.url).toBe(PG);
    expect(decision.reason).toContain('write surface');
  });

  it('accepts a URL with surrounding whitespace and a postgresql:// scheme', () => {
    expect(resolvePgMode({ [PG_URL_ENV]: `  ${PG}  ` }).enabled).toBe(true);
    expect(resolvePgMode({ [PG_URL_ENV]: 'postgresql://user@host/db' }).enabled).toBe(true);
  });

  it('is OFF when the seat holds no usable URL', () => {
    expect(resolvePgMode({}).enabled).toBe(false);
    expect(resolvePgMode({ [PG_URL_ENV]: '' }).enabled).toBe(false);
    expect(resolvePgMode({ [PG_URL_ENV]: 'none' }).enabled).toBe(false);
    expect(resolvePgMode({ [PG_URL_ENV]: 'changeme' }).enabled).toBe(false);
  });

  it('is OFF when the dual-write kill-switch is explicitly off', () => {
    for (const value of ['0', 'false', 'off', 'no', 'n', 'disable', 'disabled', 'OFF', 'False']) {
      const decision = resolvePgMode({ [PG_URL_ENV]: PG, [DUAL_WRITE_ENV]: value });
      expect(decision.enabled, `dual-write=${value}`).toBe(false);
      expect(decision.reason).toContain(DUAL_WRITE_ENV);
    }
  });

  it('keeps the default for an unrecognised dual-write value', () => {
    // An unknown value must not fail-closed (RSM `pg-flags.ts`).
    expect(resolvePgMode({ [PG_URL_ENV]: PG, [DUAL_WRITE_ENV]: 'maybe' }).enabled).toBe(true);
  });

  it('is ON with the dual-write explicitly on', () => {
    for (const value of ['1', 'true', 'TRUE']) {
      expect(resolvePgMode({ [PG_URL_ENV]: PG, [DUAL_WRITE_ENV]: value }).enabled).toBe(true);
    }
  });

  it('follows the WRITE side, not RSM read-side flags', () => {
    // RSM's read kill-switch does not stop RSM from writing to PG. A watcher
    // that stopped reading PG there would go blind again on a seat whose
    // writes are PG-only. The primary flag decides the PRIMARY surface only:
    // with dual-write on, PostgreSQL holds the row either way.
    expect(resolvePgMode({ [PG_URL_ENV]: PG, [CHANNEL_READ_PG_ENV]: '0' }).enabled).toBe(true);
    expect(resolvePgMode({ [PG_URL_ENV]: PG, [CHANNEL_PG_PRIMARY_ENV]: '0' }).enabled).toBe(true);
    expect(resolvePgMode({ [PG_URL_ENV]: PG, [CHANNEL_READ_PG_ENV]: '1' }).enabled).toBe(true);
    expect(resolvePgMode({ [PG_URL_ENV]: PG, [CHANNEL_PG_PRIMARY_ENV]: '1' }).enabled).toBe(true);
    // The seat-wide kill-switch alone closes it, whatever the channel says.
    expect(
      resolvePgMode({
        [PG_URL_ENV]: PG,
        [DUAL_WRITE_ENV]: '0',
        [CHANNEL_PG_PRIMARY_ENV]: '1',
      }).enabled,
    ).toBe(false);
  });

  it('names the decisive condition in the reason', () => {
    expect(resolvePgMode({ [PG_URL_ENV]: PG }).reason).toContain(DUAL_WRITE_ENV);
    expect(resolvePgMode({ [PG_URL_ENV]: PG }).reason).toContain(CHANNEL_READ_PG_ENV);
    expect(resolvePgMode({}).reason).toContain(PG_URL_ENV);
  });
});

describe('pgFlagState', () => {
  it('reads the three unified-store flag states', () => {
    expect(pgFlagState('1')).toBe('on');
    expect(pgFlagState('true')).toBe('on');
    expect(pgFlagState('0')).toBe('off');
    expect(pgFlagState('disabled')).toBe('off');
    expect(pgFlagState(undefined)).toBe('default');
    expect(pgFlagState('maybe')).toBe('default');
  });
});
