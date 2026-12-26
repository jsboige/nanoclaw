import { describe, expect, test } from 'bun:test';

import { missingEnvRefs, parseMcpRemoteBridge, resolveRuntimeMcpServers, toNativeHttp } from './mcp-transport.js';
import type { ParsedMcpRemote } from './mcp-health.js';
import type { McpServerConfig } from './providers/types.js';

const SECRET = 'tok-value-0123456789';
const ENV = { MCP_PROXY_BEARER: SECRET };

/** container.json shape of the two bot-group servers (template, never a value). */
function bridge(url: string, extra: string[] = [], extraFields: Record<string, unknown> = {}): McpServerConfig {
  return {
    command: 'npx',
    args: ['-y', 'mcp-remote', url, '--allow-http', '--header', 'Authorization:Bearer ${MCP_PROXY_BEARER}', ...extra],
    env: { MCP_PROXY_BEARER: '${MCP_PROXY_BEARER}' },
    ...extraFields,
  } as McpServerConfig;
}

describe('parseMcpRemoteBridge', () => {
  test('canonical container.json form → url + header template as written', () => {
    expect(parseMcpRemoteBridge(bridge('http://host.docker.internal:9090/roo-state-manager/mcp'))).toEqual({
      url: 'http://host.docker.internal:9090/roo-state-manager/mcp',
      headers: { Authorization: 'Bearer ${MCP_PROXY_BEARER}' },
    });
  });

  test('accepts npx without -y, several headers, --transport http-first|http-only', () => {
    const cfg = {
      command: 'npx',
      args: [
        'mcp-remote',
        'https://x.test/mcp',
        '--transport',
        'http-only',
        '--allow-http',
        '--header',
        'Authorization: Bearer abc',
        '--header',
        'X-Trace: on',
      ],
    } as McpServerConfig;
    expect(parseMcpRemoteBridge(cfg)).toEqual({
      url: 'https://x.test/mcp',
      headers: { Authorization: 'Bearer abc', 'X-Trace': 'on' },
    });
  });

  test('keeps any other bridge option on the bridge (OAuth, SSE fallback, ports, logging)', () => {
    for (const extra of [
      ['--transport', 'sse-only'],
      ['--transport', 'sse-first'],
      ['--ignore-tool', 'foo'],
      ['--callback-port', '3334'],
      ['--static-oauth-client-info', '{}'],
      ['--debug'],
      ['--header', 'no-colon-here'],
    ]) {
      const withExtra = {
        command: 'npx',
        args: ['-y', 'mcp-remote', 'https://x.test/mcp', ...extra],
      } as McpServerConfig;
      expect(parseMcpRemoteBridge(withExtra)).toBeNull();
    }
  });

  test('not a bridge: local stdio, node script path with flags, non-http url', () => {
    expect(
      parseMcpRemoteBridge({ command: 'bun', args: ['run', '/app/mcp-tools/index.ts'] } as McpServerConfig),
    ).toBeNull();
    expect(
      parseMcpRemoteBridge({
        command: 'node',
        args: ['/opt/mcp-remote/dist/cli.js', 'https://x.test/mcp'],
      } as McpServerConfig),
    ).toBeNull();
    expect(
      parseMcpRemoteBridge({ command: 'npx', args: ['-y', 'mcp-remote', 'not-a-url'] } as McpServerConfig),
    ).toBeNull();
    expect(
      parseMcpRemoteBridge({ command: 'npx', args: ['--yes', 'mcp-remote', 'https://x.test/mcp'] } as McpServerConfig),
    ).toBeNull();
  });

  test('a declared http server is already native', () => {
    const cfg = {
      type: 'http',
      url: 'https://x.test/mcp',
      headers: { Authorization: 'Bearer ${MCP_PROXY_BEARER}' },
    } as McpServerConfig;
    expect(parseMcpRemoteBridge(cfg)).toBeNull();
  });
});

describe('toNativeHttp', () => {
  test('carries url, headers, timeout and required over; drops the bridge args/env', () => {
    const cfg = bridge('http://host.docker.internal:9090/sk-agent/mcp', [], { timeout: 300000, required: false });
    const native = toNativeHttp(cfg, parseMcpRemoteBridge(cfg)!) as McpServerConfig & { required?: boolean };
    expect(native).toEqual({
      type: 'http',
      url: 'http://host.docker.internal:9090/sk-agent/mcp',
      headers: { Authorization: 'Bearer ${MCP_PROXY_BEARER}' },
      timeout: 300000,
      required: false,
    });
    expect('args' in native).toBe(false);
    expect('command' in native).toBe(false);
  });
});

describe('resolveRuntimeMcpServers', () => {
  const okProbe = async () => ({ ok: true, status: 200 });
  const downProbe = async () => ({ ok: false, error: 'HTTP 503: boom' });

  test('bridge answered the probe → native HTTP server, template kept, value never in the server map', async () => {
    const seen: ParsedMcpRemote[] = [];
    const res = await resolveRuntimeMcpServers(
      {
        'roo-state-manager': bridge('http://host.docker.internal:9090/roo-state-manager/mcp', [], { timeout: 900000 }),
      },
      { env: ENV, probe: async (p) => (seen.push(p), okProbe()) },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://host.docker.internal:9090/roo-state-manager/mcp');
    // The probe authenticates with the expanded value…
    expect(seen[0].bearer).toBe(SECRET);
    // …the server handed to the runtime keeps the reference as written.
    expect(res.servers['roo-state-manager']).toEqual({
      type: 'http',
      url: 'http://host.docker.internal:9090/roo-state-manager/mcp',
      headers: { Authorization: 'Bearer ${MCP_PROXY_BEARER}' },
      timeout: 900000,
    });
    expect(JSON.stringify(res.servers)).not.toContain(SECRET);
    expect(res.failures).toEqual([]);
    expect(res.requiredRemotes.map((r) => r.name)).toEqual(['roo-state-manager']);
    expect(res.requiredRemotes[0].parsed.bearer).toBe(SECRET);
    expect(res.notes.join('\n')).toMatch(/native HTTP transport/);
  });

  test('required bridge whose probe fails → kept as declared AND reported as a failure (boot halts)', async () => {
    const cfg = bridge('http://host.docker.internal:9090/roo-state-manager/mcp');
    const res = await resolveRuntimeMcpServers({ rsm: cfg }, { env: ENV, probe: downProbe });
    expect(res.servers.rsm).toBe(cfg);
    expect(res.failures.map((f) => f.name)).toEqual(['rsm']);
    expect(res.requiredRemotes.map((r) => r.name)).toEqual(['rsm']);
  });

  test('optional bridge whose probe fails → kept as declared, no failure, not gated', async () => {
    const cfg = bridge('http://host.docker.internal:9090/opt/mcp', [], { required: false });
    const res = await resolveRuntimeMcpServers({ opt: cfg }, { env: ENV, probe: downProbe });
    expect(res.servers.opt).toBe(cfg);
    expect(res.failures).toEqual([]);
    expect(res.requiredRemotes).toEqual([]);
  });

  test('declared native http server is probed as required and kept as declared', async () => {
    const cfg = {
      type: 'http',
      url: 'https://h.test/mcp',
      headers: { Authorization: 'Bearer ${MCP_PROXY_BEARER}' },
    } as McpServerConfig;
    const res = await resolveRuntimeMcpServers({ h: cfg }, { env: ENV, probe: okProbe });
    expect(res.servers.h).toBe(cfg);
    expect(res.requiredRemotes.map((r) => r.name)).toEqual(['h']);
    expect(res.requiredRemotes[0].parsed.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
  });

  test('local stdio servers are neither probed nor gated', async () => {
    let calls = 0;
    const res = await resolveRuntimeMcpServers(
      { nanoclaw: { command: 'bun', args: ['run', '/app/src/mcp-tools/index.ts'], env: {} } as McpServerConfig },
      { env: ENV, probe: async () => (calls++, okProbe()) },
    );
    expect(calls).toBe(0);
    expect(res.requiredRemotes).toEqual([]);
  });

  test('non-canonical bridge stays a bridge and is still probed/gated (unchanged behaviour)', async () => {
    const cfg = {
      command: 'npx',
      args: [
        '-y',
        'mcp-remote',
        'https://x.test/mcp',
        '--transport',
        'sse-only',
        '--header',
        'Authorization:Bearer ${MCP_PROXY_BEARER}',
      ],
    } as McpServerConfig;
    const res = await resolveRuntimeMcpServers({ odd: cfg }, { env: ENV, probe: downProbe });
    expect(res.servers.odd).toBe(cfg);
    expect(res.failures.map((f) => f.name)).toEqual(['odd']);
  });
});

describe('missingEnvRefs', () => {
  test('names only, unset or empty values', () => {
    const servers = {
      a: bridge('http://h.test/mcp'),
      b: { command: 'bun', args: ['run', 'x'] } as McpServerConfig,
    };
    expect(missingEnvRefs(servers, {})).toEqual([{ name: 'a', refs: ['MCP_PROXY_BEARER'] }]);
    expect(missingEnvRefs(servers, { MCP_PROXY_BEARER: '' })).toEqual([{ name: 'a', refs: ['MCP_PROXY_BEARER'] }]);
    expect(missingEnvRefs(servers, ENV)).toEqual([]);
  });
});
