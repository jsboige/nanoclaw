import { afterEach, describe, expect, it } from 'vitest';

import { passthroughEnv } from './env-passthrough.js';

/**
 * [PATCH-myia #53] The stall-budget override must reach the agent container.
 * Without this forward the agent-runner falls back to its 240s default, which
 * was shorter than the model provider's time-to-first-byte during the
 * 2026-12-09 slow path — the watchdog then aborted healthy-but-slow turns
 * and replayed the same batch forever.
 */
describe('passthroughEnv', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
  });

  it('forwards NANOCLAW_STALL_TIMEOUT_MS when set', () => {
    process.env.NANOCLAW_STALL_TIMEOUT_MS = '900000';
    expect(passthroughEnv().NANOCLAW_STALL_TIMEOUT_MS).toBe('900000');
  });

  it('omits NANOCLAW_STALL_TIMEOUT_MS when unset', () => {
    delete process.env.NANOCLAW_STALL_TIMEOUT_MS;
    expect(passthroughEnv()).not.toHaveProperty('NANOCLAW_STALL_TIMEOUT_MS');
  });

  it('omits NANOCLAW_STALL_TIMEOUT_MS when empty', () => {
    process.env.NANOCLAW_STALL_TIMEOUT_MS = '';
    expect(passthroughEnv()).not.toHaveProperty('NANOCLAW_STALL_TIMEOUT_MS');
  });

  it('forwards the owner-receipt knobs when set and omits them otherwise', () => {
    process.env.NANOCLAW_OWNER_RECEIPT_AFTER_MS = '180000';
    process.env.NANOCLAW_OWNER_LONG_TURN_MS = '0';
    process.env.NANOCLAW_TURN_PROGRESS_MS = '30000';
    process.env.NANOCLAW_OWNER_RECEIPT = 'off';
    const env = passthroughEnv();
    expect(env.NANOCLAW_OWNER_RECEIPT_AFTER_MS).toBe('180000');
    expect(env.NANOCLAW_OWNER_LONG_TURN_MS).toBe('0');
    expect(env.NANOCLAW_TURN_PROGRESS_MS).toBe('30000');
    expect(env.NANOCLAW_OWNER_RECEIPT).toBe('off');
    delete process.env.NANOCLAW_OWNER_RECEIPT_AFTER_MS;
    delete process.env.NANOCLAW_OWNER_LONG_TURN_MS;
    delete process.env.NANOCLAW_TURN_PROGRESS_MS;
    delete process.env.NANOCLAW_OWNER_RECEIPT;
    const bare = passthroughEnv();
    expect(bare).not.toHaveProperty('NANOCLAW_OWNER_RECEIPT_AFTER_MS');
    expect(bare).not.toHaveProperty('NANOCLAW_OWNER_LONG_TURN_MS');
    expect(bare).not.toHaveProperty('NANOCLAW_TURN_PROGRESS_MS');
    expect(bare).not.toHaveProperty('NANOCLAW_OWNER_RECEIPT');
  });
});
