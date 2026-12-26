/**
 * MCP transport normalization — keep credentials out of process arguments.
 *
 * [PATCH-myia #57] A stdio `mcp-remote` bridge puts every `--header` value on
 * the command line of a child process (`npx -y mcp-remote <url> --header
 * "Authorization:Bearer <token>"`), where `ps`, `/proc/<pid>/cmdline` and npx's own
 * debug log can read it. The Claude runtime speaks Streamable HTTP itself, so
 * a bridge whose endpoint answers the Streamable-HTTP handshake is handed to
 * it as a native HTTP server instead: `{ type: 'http', url, headers }`. No
 * bridge process is spawned and the credential lives in the runtime's memory.
 * `${VAR}` references are left as written — the runtime expands them from its
 * own environment.
 *
 * Only the canonical bridge form is rewritten: `npx [-y] mcp-remote <http(s)
 * url>` followed by nothing but `--allow-http`, `--transport http-first|http-only`
 * and `--header <Name: value>`. Anything else (OAuth, SSE fallback, fixed
 * ports, logging) keeps the bridge it declared. The rewrite itself is
 * evidence-based: it happens only after the boot probe got a JSON-RPC answer
 * from a plain POST `initialize` on that URL, i.e. the endpoint speaks the
 * Streamable-HTTP protocol the native transport uses. A required bridge that
 * fails that probe halts the boot, exactly as before.
 */
import { collectEnvRefs, expandEnvRefs } from './config.js';
import {
  parseMcpRemote,
  probeMcpRemoteWithRetry,
  selectRequiredRemotes,
  type HealthResult,
  type ParsedMcpRemote,
  type ProbeableMcpServer,
  type RequiredRemote,
} from './mcp-health.js';
import type { McpServerConfig } from './providers/types.js';

/** A canonical `mcp-remote` bridge: the endpoint it fronts and the headers it sends. */
export interface BridgeRemote {
  url: string;
  headers: Record<string, string>;
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * Parse the canonical `npx [-y] mcp-remote <url> [--allow-http] [--transport
 * http-first|http-only] [--header "Name: value"]…` form. Returns null for any
 * other stdio bridge (left to run as declared).
 */
export function parseMcpRemoteBridge(server: McpServerConfig): BridgeRemote | null {
  if (server.type === 'http') return null;
  const args = server.args ?? [];
  const at = args.findIndex((a) => a === 'mcp-remote' || a.endsWith('/mcp-remote'));
  if (at < 0) return null;
  // Ahead of the bridge name only npx's own `-y` may sit.
  if (args.slice(0, at).some((a) => a !== '-y')) return null;
  const url = args[at + 1];
  if (!url || !/^https?:\/\//.test(url)) return null;

  const headers: Record<string, string> = {};
  for (let i = at + 2; i < args.length; i++) {
    const a = args[i];
    if (a === '--allow-http') continue;
    if (a === '--transport') {
      const v = args[++i];
      if (v !== 'http-first' && v !== 'http-only') return null; // SSE fallback declared: keep the bridge
      continue;
    }
    if (a === '--header') {
      const v = args[++i];
      const colon = v ? v.indexOf(':') : -1;
      if (colon <= 0) return null;
      const name = v.slice(0, colon).trim();
      if (!HEADER_NAME.test(name)) return null;
      headers[name] = v.slice(colon + 1).trim();
      continue;
    }
    return null; // any other bridge option: keep the bridge
  }
  return { url, headers };
}

/** The native-HTTP form of a canonical bridge server. `timeout`/`required` carry over. */
export function toNativeHttp(server: McpServerConfig, bridge: BridgeRemote): McpServerConfig {
  const extra = server as McpServerConfig & { required?: boolean };
  const native = { type: 'http' as const, url: bridge.url, headers: { ...bridge.headers } } as McpServerConfig & {
    required?: boolean;
  };
  if (typeof extra.timeout === 'number') native.timeout = extra.timeout;
  if (extra.required === false) native.required = false;
  return native;
}

export interface RuntimeMcpResolution {
  /** What the provider receives — references as written, bridge servers proven native rewritten. */
  servers: Record<string, McpServerConfig>;
  /** Probed remotes the per-turn fail-fast gate watches (values expanded, in memory only). */
  requiredRemotes: RequiredRemote[];
  /** Required remotes whose boot probe failed — the caller halts the container on these. */
  failures: Array<{ name: string; result: HealthResult }>;
  /** One line per bridge decision, for the boot log. Never carries a value. */
  notes: string[];
}

export interface RuntimeMcpOptions {
  env?: NodeJS.ProcessEnv;
  probe?: (parsed: ParsedMcpRemote) => Promise<HealthResult>;
}

/**
 * Boot-time resolution of the group's declared MCP servers: probe, decide the
 * bridge rewrite, and return what the provider and the per-turn gate need.
 */
export async function resolveRuntimeMcpServers(
  declared: Record<string, McpServerConfig>,
  options: RuntimeMcpOptions = {},
): Promise<RuntimeMcpResolution> {
  const env = options.env ?? process.env;
  const probe = options.probe ?? probeMcpRemoteWithRetry;
  const servers: Record<string, McpServerConfig> = { ...declared };
  const notes: string[] = [];

  const bridges = Object.entries(declared)
    .map(([name, cfg]) => {
      const bridge = parseMcpRemoteBridge(cfg);
      return bridge ? { name, declared: cfg, native: toNativeHttp(cfg, bridge) } : null;
    })
    .filter((b): b is NonNullable<typeof b> => b !== null);

  // Probes: every canonical bridge (its fate depends on the answer) and every
  // required remote as declared. An optional declared remote is not probed at
  // boot — unchanged from before the bridge rewrite existed.
  const probes: Array<{ name: string; parsed: ParsedMcpRemote }> = [];
  for (const [name, cfg] of Object.entries(declared)) {
    const bridge = bridges.find((b) => b.name === name);
    const required = (cfg as { required?: boolean }).required !== false;
    if (!bridge && !required) continue;
    const target = bridge ? bridge.native : cfg;
    const parsed = parseMcpRemote(expandEnvRefs(target, env) as ProbeableMcpServer);
    if (parsed) probes.push({ name, parsed });
  }
  const probed = await Promise.all(probes.map(async (p) => ({ name: p.name, result: await probe(p.parsed) })));
  const answered = (name: string) => probed.some((p) => p.name === name && p.result.ok);

  for (const b of bridges) {
    if (answered(b.name)) {
      servers[b.name] = b.native;
      notes.push(`MCP server "${b.name}": native HTTP transport (mcp-remote bridge not spawned)`);
    } else {
      notes.push(`MCP server "${b.name}": mcp-remote bridge kept (no Streamable-HTTP answer to the boot probe)`);
    }
  }

  const requiredRemotes = selectRequiredRemotes(
    expandEnvRefs(servers, env) as Record<string, ProbeableMcpServer & { required?: boolean }>,
  );
  const requiredNames = new Set(requiredRemotes.map((r) => r.name));
  const failures = probed.filter((p) => !p.result.ok && requiredNames.has(p.name));
  return { servers, requiredRemotes, failures, notes };
}

/**
 * Declared servers that reference a `${VAR}` which is unset or empty in the
 * container environment — names only, for one boot log line. The runtime then
 * sends a broken header and the health probe fails with an HTTP 401; this line
 * says why.
 */
export function missingEnvRefs(
  declared: Record<string, McpServerConfig>,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ name: string; refs: string[] }> {
  const out: Array<{ name: string; refs: string[] }> = [];
  for (const [name, cfg] of Object.entries(declared)) {
    const refs = collectEnvRefs(cfg).filter((r) => !env[r]);
    if (refs.length > 0) out.push({ name, refs });
  }
  return out;
}
