import { describe, expect, it } from 'bun:test';

import { collectEnvRefs, expandEnvRefs, runnerConfigFromRaw } from './config.js';

// [PATCH-myia #2 — revised 2026-12-26] `${VAR}` references stay as written in
// the config handed to the runtime (it expands them itself); expansion exists
// only for in-process readers such as the MCP health probe.
describe('[PATCH-myia #2] ${VAR} references in mcpServers', () => {
  const raw = {
    mcpServers: {
      rsm: {
        command: 'npx',
        args: ['-y', 'mcp-remote', 'http://h.test/mcp', '--header', 'Authorization:Bearer ${MCP_PROXY_BEARER}'],
        env: { MCP_PROXY_BEARER: '${MCP_PROXY_BEARER}' },
      },
    },
  };

  it('runnerConfigFromRaw keeps the reference as written, even when the variable is set', () => {
    const prev = process.env.MCP_PROXY_BEARER;
    process.env.MCP_PROXY_BEARER = 'tok-value-0123456789';
    try {
      const cfg = runnerConfigFromRaw(raw);
      expect(JSON.stringify(cfg.mcpServers)).not.toContain('tok-value-0123456789');
      expect(cfg.mcpServers.rsm).toEqual(raw.mcpServers.rsm as never);
    } finally {
      if (prev === undefined) delete process.env.MCP_PROXY_BEARER;
      else process.env.MCP_PROXY_BEARER = prev;
    }
  });

  it('expandEnvRefs substitutes against the given env (raw, base64 untouched), unset → empty string', () => {
    const out = expandEnvRefs(raw.mcpServers, { MCP_PROXY_BEARER: 'abc123' });
    expect(out.rsm).toEqual({
      command: 'npx',
      args: ['-y', 'mcp-remote', 'http://h.test/mcp', '--header', 'Authorization:Bearer abc123'],
      env: { MCP_PROXY_BEARER: 'abc123' },
    } as never);
    const missing = expandEnvRefs(raw.mcpServers, {});
    expect((missing.rsm as { args: string[] }).args[4]).toBe('Authorization:Bearer ');
  });

  it('collectEnvRefs lists referenced names once, in order of appearance', () => {
    expect(collectEnvRefs(raw.mcpServers)).toEqual(['MCP_PROXY_BEARER']);
    expect(collectEnvRefs(['${A}', { k: '${B} ${A}' }, 3, null])).toEqual(['A', 'B']);
  });
});

describe('runner config speed', () => {
  it('reads speed from a host that writes it', () => {
    expect(runnerConfigFromRaw({ speed: 'fast' }).speed).toBe('fast');
    expect(runnerConfigFromRaw({ speed: 'standard' }).speed).toBe('standard');
  });

  it('reads the legacy fastMode key from a host older than speed', () => {
    expect(runnerConfigFromRaw({ fastMode: true }).speed).toBe('fast');
    expect(runnerConfigFromRaw({ fastMode: false }).speed).toBeUndefined();
    expect(runnerConfigFromRaw({}).speed).toBeUndefined();
  });

  it('lets speed win over the legacy mirror and passes provider-declared tiers through', () => {
    expect(runnerConfigFromRaw({ speed: 'standard', fastMode: true }).speed).toBe('standard');
    // The vocabulary is the provider's; the host validated the name at write time.
    expect(runnerConfigFromRaw({ speed: 'turbo' }).speed).toBe('turbo');
    expect(runnerConfigFromRaw({ speed: '' }).speed).toBeUndefined();
    expect(runnerConfigFromRaw({ speed: 7 }).speed).toBeUndefined();
  });
});
