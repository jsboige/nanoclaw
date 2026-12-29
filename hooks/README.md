# Tier-1 hooks — a turn starts with a read, never a send

The agent-level hooks of the `myia-ai-01` NanoClaw container (Telegram agent "ClusterManager"), versioned here because until now they lived only inside the container: `/workspace/agent/hooks/*.js` and the `hooks` section of `/home/node/.claude/settings.json`. Requested in jsboige/roo-extensions#5602 (2026-12-23).

## Files

| File | Lines | Wired on | Role |
| --- | ---: | --- | --- |
| `mark-read.js` | 40 | `PreToolUse` — read tools | writes the per-session marker `/tmp/ncl-tier1/<session_id>.read`. For `mcp__roo-state-manager__roosync_dashboard`, only read actions arm it: `read`, `read_archive`, `read_overview`, `list`, `census`, `user_questions`. |
| `rearm-per-turn.js` | 25 | `UserPromptSubmit`, `SessionStart` (`compact`) | deletes the marker, so the check applies per turn and again after a compaction. |
| `require-read-before-send.js` | 44 | `PreToolUse` — `mcp__nanoclaw__send_message`, `mcp__nanoclaw__(send_card\|send_file)`, `roosync_dashboard` | exits 2 (blocks) when no read marker exists this turn. For `roosync_dashboard`, only write actions are guarded (`append`, `write`, `update`, `delete`, `merge`, `scrub`); reads always pass. |
| `block-placeholder.js` | 24 | `PreToolUse` — `mcp__nanoclaw__send_message` | exits 2 on a punctuation-only message or the literal `placeholder` / `test` / `ping`. Same `settings.hooks.json` entry as `require-read-before-send.js`; included so the shipped settings point at a present file. |
| `settings.hooks.json` | — | — | the `hooks` section of `/home/node/.claude/settings.json`, verbatim, **without the `env` key** (tokens). |

The command paths are the container's: `node /workspace/agent/hooks/<file>.js`, `bun /app/src/memory/hook.ts`, `bun /app/src/compact-instructions.ts`.

## Behaviour

- **Per turn.** Each `UserPromptSubmit` and each `SessionStart` with matcher `compact` deletes the marker; the first read tool call of the turn re-creates it. The first write of a turn (a Telegram message or a dashboard write) is blocked until a read has happened.
- **Fail-open.** Any parse or filesystem error exits 0. A hook that blocks on its own failure would stop the lane; `require-read-before-send.js` is a second layer over `block-placeholder.js`, not a replacement.
- **Known limits** (kept as decided in jsboige/roo-extensions#5602):
  1. `Bash` counts as a read — any Bash call arms the marker.
  2. Any failure lets the call through (fail-open, above).
  3. The marker is a file under `/tmp/ncl-tier1/` keyed by the Claude Code `session_id`; it does not survive a container restart (no marker until the first read of the next session).

## Installing

1. Copy the four `*.js` files to `/workspace/agent/hooks/` inside the container (`chmod +x` them).
2. Merge the `hooks` object of `settings.hooks.json` into the agent's `~/.claude/settings.json` (keep that file's own `env` and other keys untouched).
3. Restart the container.

## Provenance

Extracted from the `myia-ai-01` container on 2026-12-23. The four scripts are byte-identical to the installed ones; the settings section is a `jq`-equivalent projection of the live file's `hooks` key, and nothing from `env` was carried over.
