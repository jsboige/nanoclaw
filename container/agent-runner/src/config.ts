/**
 * Runner config — reads /workspace/agent/container.json at startup.
 *
 * This file is mounted read-only inside the container. The host writes it;
 * the runner only reads. All NanoClaw-specific configuration lives here
 * instead of environment variables.
 */
import fs from 'fs';

import type { McpServerConfig, ProviderSpeed } from './providers/types.js';

const CONFIG_PATH = '/workspace/agent/container.json';

export interface RunnerConfig {
  provider: string;
  assistantName: string;
  groupName: string;
  agentGroupId: string;
  maxMessagesPerPrompt: number;
  mcpServers: Record<string, McpServerConfig>;
  model?: string;
  effort?: string;
  speed?: ProviderSpeed;
}

const DEFAULT_MAX_MESSAGES = 10;

let _config: RunnerConfig | null = null;

/**
 * [PATCH-myia #2 — revised 2026-12-26] `${VAR}` references in container.json.
 *
 * container.json names a secret's variable (`"Authorization:Bearer ${MCP_PROXY_BEARER}"`)
 * so the per-group file the host writes never holds a value. The reference is
 * handed to the agent runtime AS WRITTEN: the Claude Code CLI expands `${VAR}`
 * itself (args, env values, HTTP headers — inline or file `--mcp-config`) from
 * the environment of the process it runs in.
 *
 * The runner used to expand first. The expanded values were then serialised
 * into the `--mcp-config` argument of the agent process, readable by any `ps`
 * in the container — the channel of the 2026-12-25 exposure incident (11 live
 * tokens in 21 session transcripts).
 *
 * `expandEnvRefs` is what remains, for readers that authenticate their own
 * request: the MCP health probe (mcp-transport.ts / mcp-health.ts). That copy
 * stays in this process. Exit condition: upstream grows native substitution
 * the runtime does not already provide.
 */
export function expandEnvRefs<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_m, name) => env[name] ?? '') as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => expandEnvRefs(v, env)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = expandEnvRefs(v, env);
    return out as unknown as T;
  }
  return value;
}

/** `${VAR}` names a config value references, in order of first appearance. */
export function collectEnvRefs(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    for (const m of value.matchAll(/\$\{([A-Z0-9_]+)\}/gi)) {
      if (!out.includes(m[1])) out.push(m[1]);
    }
  } else if (Array.isArray(value)) {
    for (const v of value) collectEnvRefs(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectEnvRefs(v, out);
  }
  return out;
}

/**
 * Load config from container.json. Called once at startup.
 * Falls back to sensible defaults for any missing field.
 */
export function loadConfig(): RunnerConfig {
  if (_config) return _config;

  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    console.error(`[config] Failed to read ${CONFIG_PATH}, using defaults`);
  }

  _config = runnerConfigFromRaw(raw);

  return _config;
}

/** Build the runner config from a parsed container.json; missing fields take their defaults. */
export function runnerConfigFromRaw(raw: Record<string, unknown>): RunnerConfig {
  // [PATCH-myia #2] `${VAR}` references stay as written — the agent runtime
  // expands them from its own environment (see expandEnvRefs above).
  const mcpServers = (raw.mcpServers as RunnerConfig['mcpServers']) || {};

  return {
    provider: (raw.provider as string) || 'claude',
    assistantName: (raw.assistantName as string) || '',
    groupName: (raw.groupName as string) || '',
    agentGroupId: (raw.agentGroupId as string) || '',
    maxMessagesPerPrompt: (raw.maxMessagesPerPrompt as number) || DEFAULT_MAX_MESSAGES,
    mcpServers, // [PATCH-myia #2] references as written, never pre-expanded
    model: (raw.model as string) || undefined,
    effort: (raw.effort as string) || undefined,
    speed: readSpeed(raw),
  };
}

/**
 * `speed` wins when present; the host already validated it against the
 * provider's declared tiers, so any non-empty name passes through. A host from
 * before `speed` existed wrote only `fastMode: true`, so that alone still
 * means `fast`.
 */
function readSpeed(raw: Record<string, unknown>): ProviderSpeed | undefined {
  if (typeof raw.speed === 'string' && raw.speed !== '') return raw.speed;
  return raw.fastMode === true ? 'fast' : undefined;
}

/** Get the loaded config. Throws if loadConfig() hasn't been called. */
export function getConfig(): RunnerConfig {
  if (!_config) throw new Error('Config not loaded — call loadConfig() first');
  return _config;
}
