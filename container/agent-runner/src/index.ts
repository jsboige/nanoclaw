/**
 * NanoClaw Agent Runner v2
 *
 * Runs inside a container. All message IO goes through the registered mailbox.
 *
 * Config is read from /workspace/agent/container.json (mounted RO).
 * Only TZ and gateway networking vars come from env.
 *
 * Mount structure:
 *   /workspace/
 *     mailbox state     ← selected implementation
 *     .heartbeat        ← container touches for liveness detection
 *     outbox/           ← outbound files
 *     agent/            ← agent group folder (CLAUDE.md, container.json, working files)
 *       CLAUDE.md       ← composed project document (RO nested mount)
 *       container.json  ← per-group config (RO nested mount)
 *   /app/src/           ← shared agent-runner source (RO)
 *   /app/skills/        ← shared skills (RO)
 *   /home/node/.claude/ ← Claude SDK state + skill symlinks (RW)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { trustGatewayCaForChromium } from './browser-trust.js';
import { loadConfig } from './config.js';
import { clearStaleProcessingAcks } from './db/container-state.js';
import { touchHeartbeat } from './heartbeat.js';
import {
  clearHealthAlertState,
  decideHealthAlert,
  failureSignature,
  readHealthAlertState,
  writeHealthAlertState,
} from './health-alert.js';
import { writeMessageOut } from './db/messages-out.js';
import { getTaskSeriesId } from './db/session-routing.js';
import { buildSystemPromptAddendum, getAllDestinations } from './destinations.js';
import { formatFailures } from './mcp-health.js';
import { missingEnvRefs, resolveRuntimeMcpServers } from './mcp-transport.js';
import { ensureMemoryScaffold } from './memory/scaffold.js';
import { MEMORY_SESSION_HOOK } from './memory/session-hook.js';
// Module barrel — loads registration modules, including the singular mailbox slot.
import './modules/index.js';
import { getAgentMailbox, readMailboxContext } from './mailbox/index.js';
// Providers barrel — each enabled provider self-registers on import.
// Provider skills append imports to providers/index.ts.
import './providers/index.js';
// Provider-contracts barrel — each provider's runtime contract attaches to its
// registration on import. Provider skills append imports to
// provider-contracts/index.ts alongside the providers barrel line.
import './provider-contracts/index.js';
import { createProvider } from './providers/factory.js';
import { getProviderRuntimeContract, requireProviderName } from './providers/provider-registry.js';
import { resolvePluginServer } from './plugin-mcp.js';
import { registerProviderMemorySessionHook } from './provider-contracts/realize.js';
import type { McpServerConfig } from './providers/types.js';
import { runPollLoop } from './poll-loop.js';

function log(msg: string): void {
  console.error(`[agent-runner] ${msg}`);
}

const CWD = '/workspace/agent';

async function main(): Promise<void> {
  // Signal liveness + clear orphan claims BEFORE anything that can block (MCP
  // health probes, config IO). The host sweep kills containers whose claim
  // age exceeds tolerance with no fresher heartbeat — if we delay these two
  // calls, a pre-existing stale `processing_ack` row from a previously
  // crashed container can race the boot path and the host kills us before
  // we ever clean it. Symptom: tight kill/respawn loop, claimAge grows
  // monotonically across boots. Both calls are cheap and idempotent.
  touchHeartbeat();
  try {
    clearStaleProcessingAcks();
  } catch (err) {
    log(`Failed to clear stale processing acks at boot: ${err instanceof Error ? err.message : String(err)}`);
  }

  const config = loadConfig();
  const providerName = requireProviderName(config.provider);
  const mailbox = getAgentMailbox();
  await mailbox.start(await readMailboxContext());

  log(`Starting v2 agent-runner (provider: ${providerName})`);

  // Every provider shares one persistent memory tree. Legacy imports are an
  // operator-run migration and never happen in this normal startup path.
  ensureMemoryScaffold();

  // The agent browser trusts only NSS, not the gateway CA env vars.
  trustGatewayCaForChromium({ log });

  // Runtime-generated system-prompt addendum: agent identity (name) plus
  // the live destinations map. Everything else (capabilities, per-module
  // instructions, per-channel formatting) is loaded by Claude Code from
  // /workspace/agent/CLAUDE.md — one flat file the host composes per spawn
  // with every instruction source inlined, no imports. Memory is supplied
  // separately by each provider's native lifecycle hook.
  const taskId = getTaskSeriesId();
  const instructions = buildSystemPromptAddendum(
    config.assistantName || undefined,
    taskId ? { kind: 'task', taskId } : { kind: 'chat' },
  );

  // Discover additional directories mounted at /workspace/extra/*
  const additionalDirectories: string[] = [];
  const extraBase = '/workspace/extra';
  if (fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        additionalDirectories.push(fullPath);
      }
    }
    if (additionalDirectories.length > 0) {
      log(`Additional directories: ${additionalDirectories.join(', ')}`);
    }
  }

  // MCP server path — bun runs TS directly; no tsc build step in-image.
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerPath = path.join(__dirname, 'mcp-tools', 'index.ts');

  // Build MCP servers config: nanoclaw built-in + any from container.json.
  // [PATCH-myia #57] Server definitions reach the runtime with their `${VAR}`
  // references as written — the runtime expands them from its own environment,
  // so no credential is serialised into a process argument. A canonical
  // `mcp-remote` bridge whose endpoint answers the Streamable-HTTP probe is
  // handed over as a native HTTP server (no bridge process, no header on any
  // command line). See mcp-transport.ts.
  const mcpServers: Record<string, McpServerConfig> = {
    nanoclaw: {
      command: 'bun',
      args: ['run', mcpServerPath],
      env: {},
    },
  };

  const declaredServers: Record<string, McpServerConfig> = {};
  for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
    // Plugin-shipped servers get ${PLUGIN_ROOT}/${PLUGIN_DATA} expansion and
    // the two injected env vars; everything else passes through untouched.
    declaredServers[name] = resolvePluginServer(serverConfig);
    log(
      serverConfig.type === 'http'
        ? `Additional MCP server: ${name} (HTTP)`
        : `Additional MCP server: ${name} (${serverConfig.command})`,
    );
  }
  for (const w of missingEnvRefs(declaredServers)) {
    log(`WARN: MCP server "${w.name}" references ${w.refs.map((r) => '${' + r + '}').join(', ')} — unset or empty in the container environment`);
  }

  // Boot-time fail-fast: probe each required MCP remote (and each canonical
  // bridge, whose transport depends on the answer). If anything required is
  // unreachable, exit 1 — the host will spawn a fresh container, which
  // re-checks. Once the chain recovers (the watchdog auto-repairs at
  // D:\roo-extensions\scripts\mcp-watchdog\) the next boot succeeds. Surface
  // an explicit message to the first configured destination so a human sees
  // the halt instead of a silent loop.
  const resolvedMcp = await resolveRuntimeMcpServers(declaredServers);
  for (const note of resolvedMcp.notes) log(note);
  Object.assign(mcpServers, resolvedMcp.servers);
  const requiredRemotes = resolvedMcp.requiredRemotes;
  if (requiredRemotes.length > 0) {
    log(`Health-checking ${requiredRemotes.length} required MCP remote(s): ${requiredRemotes.map((r) => r.name).join(', ')}`);
    const failed = resolvedMcp.failures;
    if (failed.length > 0) {
      const failList = formatFailures(failed);
      log(`FATAL: required MCP server(s) unreachable: ${failList}`);
      // [PATCH-myia #60] One notice per incident. Each failing boot is a fresh
      // process, so the in-memory throttle of the per-turn notice
      // (poll-loop.ts) cannot see the boots before it: a chain still down at
      // host start produced one 🛑 per respawn — seven owner conversations in
      // 35 s (2026-12-28 23:01Z, ai-01). The decision is persisted next to the
      // heartbeat; a still-failing chain re-alerts after the reminder window.
      const decision = decideHealthAlert(readHealthAlertState(), failureSignature(failed), Date.now());
      writeHealthAlertState(decision.state);
      if (decision.action === 'suppress') {
        log(
          `Health alert suppressed — same incident, failing boot ${decision.state.count}; ` +
            `first notice sent ${new Date(decision.state.at).toISOString()}`,
        );
      } else {
        try {
          const dests = getAllDestinations();
          const dest = dests[0];
          if (dest) {
            const platformId = dest.type === 'channel' ? dest.platformId! : dest.agentGroupId!;
            const channelType = dest.type === 'channel' ? dest.channelType! : 'agent';
            const reminder =
              decision.suppressed > 0
                ? `\n\nReminder: ${decision.suppressed} further restart(s) since the first notice at ${new Date(
                    decision.previousAt!,
                  ).toISOString()}.`
                : '';
            writeMessageOut({
              id: `health-alert-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              kind: 'chat',
              platform_id: platformId,
              channel_type: channelType,
              content: JSON.stringify({
                text: `🛑 Agent halted: required MCP server(s) unreachable.\n\n${failList}${reminder}\n\nThe container will exit and the host will retry. If the chain stays down, manual repair is required (see watchdog log on the host).`,
              }),
            });
          }
        } catch (err) {
          log(`Failed to write health alert: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      process.exit(1);
    }
    // The chain is healthy: the incident (if any) is over — the next one
    // notifies at once.
    clearHealthAlertState();
    log('All required MCP remotes healthy.');
  }

  const provider = createProvider(providerName, {
    assistantName: config.assistantName || undefined,
    mcpServers,
    env: { ...process.env },
    additionalDirectories: additionalDirectories.length > 0 ? additionalDirectories : undefined,
    model: config.model,
    effort: config.effort,
    speed: config.speed,
  });
  registerProviderMemorySessionHook(providerName, provider, MEMORY_SESSION_HOOK);

  try {
    await runPollLoop({
      provider,
      providerContract: getProviderRuntimeContract(providerName),
      providerName,
      cwd: CWD,
      systemContext: { instructions },
      requiredRemotes,
    });
  } finally {
    await mailbox.stop();
  }
}

main().catch((err) => {
  log(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
