import fs from 'fs';
import path from 'path';

import { Pool } from 'pg';

import { readEnvFile } from './env.js';
import {
  CHANNEL_PG_PRIMARY_ENV,
  CHANNEL_READ_PG_ENV,
  DUAL_WRITE_ENV,
  PG_URL_ENV,
  resolvePgMode,
} from './roosync-inbox-pg-mode.js';
import { PG_POLL_DEADLINE_MS, PG_POOL_END_GRACE_MS, pgPoolOptions, raceDeadline } from './roosync-inbox-pg-timeout.js';

const env = readEnvFile([
  'ROOSYNC_SHARED_PATH',
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE',
  'ROOSYNC_INBOX_POLL_INTERVAL',
  'ROOSYNC_INBOX_EXTRA_TARGETS',
  'ROOSYNC_RSM_ENV_DIR',
]);

const SHARED = process.env.ROOSYNC_SHARED_PATH || env.ROOSYNC_SHARED_PATH || '';
const MACHINE = process.env.ROOSYNC_MACHINE_ID || env.ROOSYNC_MACHINE_ID || '';
const WORKSPACE = process.env.ROOSYNC_WORKSPACE || env.ROOSYNC_WORKSPACE || '';
const EXTRA_TARGETS_RAW = process.env.ROOSYNC_INBOX_EXTRA_TARGETS || env.ROOSYNC_INBOX_EXTRA_TARGETS || '';
// Directory holding the shared RSM .env (the one the roo-state-manager MCP
// server loads). The PG-unified-store flags live THERE — the fleet flips them
// per machine (pilot #4131), not in this repo's .env. Empty = file-only mode.
const RSM_ENV_DIR = process.env.ROOSYNC_RSM_ENV_DIR || env.ROOSYNC_RSM_ENV_DIR || '';
const POLL_MS = Math.max(
  1000,
  parseInt(process.env.ROOSYNC_INBOX_POLL_INTERVAL || env.ROOSYNC_INBOX_POLL_INTERVAL || '15000', 10) || 15000,
);
const MAIN_GROUP_FOLDER = process.env.ROOSYNC_INBOX_IPC_GROUP_FOLDER || 'telegram_main';
const DATA_DIR = path.resolve(process.cwd(), 'data');

const CUTOFF_DAYS = 3;
const PROCESSED_MAX = 500;
// The PG cutover grace: the watcher starts reading PG from an instant. A row
// created a few milliseconds before it — a send transaction still in flight at
// that instant — must not fall in the gap between "not replayed" and "read".
const CUTOVER_GRACE_MS = 10_000;

const INBOX_DIR = path.join(SHARED, 'messages', 'inbox');
const CORRUPT_ARCHIVE_DIR = path.join(SHARED, 'messages', 'inbox', '.archive', 'corrupt');
// The host machine's RooSync identity (e.g. "nanoclaw-cluster:nanoclaw") is the
// primary target. But the bot inside the agent container signs its dashboard
// posts with a *different* identity (e.g. "nanoclaw:agent") — see the
// `lastModifiedBy` of workspace-nanoclaw.md. Mentions addressed to that
// in-container identity must also wake the bot, otherwise dashboard
// `mentions:` aimed at the bot's own user-id are silently dropped.
//
// ROOSYNC_INBOX_EXTRA_TARGETS is a comma-separated list of additional
// "machineId:workspace" pairs the watcher will also accept.
const EXPECTED_TARGETS = new Set<string>(
  [`${MACHINE}:${WORKSPACE}`, ...EXTRA_TARGETS_RAW.split(',').map((s) => s.trim())].filter(
    (t) => t.length > 0 && t.includes(':'),
  ),
);

// PG read path. Since the unified-store cutover the channel is written
// PG-primary BY DEFAULT on a seat that holds a PostgreSQL URL (RSM
// `roosync-channel-write.ts`: a committed PG-primary insert SKIPS the GDrive
// file writes) — DMs from flipped seats land only in PG `roosync_messages`,
// never as inbox files. The file scan stays on as the fallback for a seat that
// writes to GDrive only, and `processedIds` dedups the overlap (a message
// present in both places is injected once).
//
// The gate itself lives in `roosync-inbox-pg-mode.ts`: the watcher follows the
// WRITE side — it must see what RSM wrote (see that module's header).
const RSM_ENV_KEYS = [CHANNEL_READ_PG_ENV, CHANNEL_PG_PRIMARY_ENV, DUAL_WRITE_ENV, PG_URL_ENV] as const;

/**
 * The unified-store flags as the watcher sees them: the process environment
 * first, then the shared RSM .env (the fleet flips them per machine, not in
 * this repo's .env). Read at every call, so a config reload flips the gate
 * without a restart — the invariant RSM's own gates carry.
 */
function pgGateInput(): Record<string, string | undefined> {
  const rsm: Record<string, string | undefined> = RSM_ENV_DIR ? readEnvFile([...RSM_ENV_KEYS], RSM_ENV_DIR) : {};
  const input: Record<string, string | undefined> = {};
  for (const key of RSM_ENV_KEYS) input[key] = process.env[key] || rsm[key];
  return input;
}

let pgPool: Pool | null = null;
let pgPoolUrl = '';

async function getPgPool(url: string): Promise<Pool> {
  if (pgPool && pgPoolUrl === url) return pgPool;
  if (pgPool) await pgPool.end().catch(() => {});
  // max:1 — a sidecar poller needs one connection; a bigger pool just holds
  // slots the RSM server may need (B11b keeps a reserve for G: reads).
  // [PATCH-myia #62] The two timeouts are not optional: node-postgres defaults
  // them to none, and on 2026-12-29 13:34Z a connect that never completed left
  // this watcher alive, `Running`, and silent for two hours and a half.
  pgPool = new Pool(pgPoolOptions(url));
  // [PATCH-myia #59] An idle client whose connection drops (PostgreSQL
  // restart, network blip) emits 'error' on the pool. Without a listener that
  // event is unhandled and kills the process (measured 2026-12-29 against the
  // real PG: "terminating connection due to administrator command" ended the
  // node process), and the task has no supervisor: the watcher would stay down
  // until its next logon start. Log it; the next poll reconnects (a failed
  // query already drops and rebuilds the pool).
  pgPool.on('error', (err: unknown) => {
    log('error', {
      msg: 'pg idle client error; the next poll reconnects',
      err: err instanceof Error ? err.message : String(err),
    });
  });
  pgPoolUrl = url;
  return pgPool;
}

async function dropPgPool(only?: Pool | null): Promise<void> {
  // [PATCH-myia #62] A poll that was abandoned by the deadline reports its own
  // failure later; it must not take down the pool the next cycle built.
  if (only !== undefined && pgPool !== only) return;
  const pool = pgPool;
  pgPool = null;
  pgPoolUrl = '';
  if (!pool) return;
  // [PATCH-myia #62] `end()` waits for a checked-out client, and a client stuck
  // in a connect or a query keeps it waiting forever — the same silent stop,
  // one call later. The client timeouts tear that connection down; this only
  // decides how long the poll loop waits for it.
  await Promise.race([
    pool.end().catch(() => {}),
    new Promise<void>((resolve) => setTimeout(() => resolve(), PG_POOL_END_GRACE_MS).unref?.()),
  ]);
}
const IPC_MESSAGES_DIR = path.join(DATA_DIR, 'ipc', MAIN_GROUP_FOLDER, 'messages');
const STATE_FILE = path.join(DATA_DIR, 'roosync-inbox-processed.json');

function log(level: 'info' | 'warn' | 'error', data: Record<string, unknown>) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    component: 'roosync-inbox-standalone',
    ...data,
  });
  if (level === 'error') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

if (!SHARED || !MACHINE || !WORKSPACE) {
  log('error', {
    msg: 'missing config, exiting',
    hasShared: Boolean(SHARED),
    hasMachine: Boolean(MACHINE),
    hasWorkspace: Boolean(WORKSPACE),
  });
  process.exit(1);
}

fs.mkdirSync(IPC_MESSAGES_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

function computeCutoffPrefix(now: Date, days: number): string {
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const y = cutoff.getUTCFullYear();
  const m = String(cutoff.getUTCMonth() + 1).padStart(2, '0');
  const d = String(cutoff.getUTCDate()).padStart(2, '0');
  return `msg-${y}${m}${d}`;
}

/**
 * The watcher's durable state: the ids it already injected, and the instant
 * from which it reads PostgreSQL.
 */
type WatcherState = {
  ids?: string[];
  /**
   * The PG cutover instant — the first time this watcher saw PG enabled.
   * Rows created before it are NOT replayed: they were addressed to the bot
   * while the watcher ran file-only, and replaying them now would re-run work
   * that is already done. The instant is persisted, so a restart does not
   * replay them either.
   */
  pgSince?: string;
};

function loadState(): WatcherState {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as WatcherState;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    log('warn', {
      msg: 'failed to load state',
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return {};
}

function saveState(state: WatcherState): void {
  try {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    log('error', {
      msg: 'failed to save state',
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

const state = loadState();
let processedIds = new Set(Array.isArray(state.ids) ? state.ids.slice(-PROCESSED_MAX) : []);
let pgSince: string | null = typeof state.pgSince === 'string' && state.pgSince.length > 0 ? state.pgSince : null;
let stateDirty = false;

/**
 * Remember one id the watcher has already handled — injected, or dismissed
 * because it was not addressed to a target this watcher serves — and mark the
 * state for saving.
 */
function noteProcessed(id: string): void {
  processedIds.add(id);
  stateDirty = true;
}

/**
 * Persist the injected ids (capped) and the PG cutover instant — but only
 * when something changed.
 *
 * Called from BOTH paths: the file scan and the PG read inject messages, and
 * an id that is not persisted comes back after a restart — the PG path is the
 * primary one now, so its ids must reach the state file even when the inbox
 * directory is unreachable (the file scan then returns early).
 */
function persistState(): void {
  if (!stateDirty) return;
  stateDirty = false;
  if (processedIds.size > PROCESSED_MAX) {
    const sorted = [...processedIds].sort();
    processedIds = new Set(sorted.slice(-PROCESSED_MAX));
  }
  saveState({ ids: [...processedIds], ...(pgSince ? { pgSince } : {}) });
}
let missingDirLogged = false;
let stopped = false;

type InboxMessage = {
  id?: string;
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  tags?: string[];
  timestamp?: string;
  priority?: string;
  status?: string;
};

/** Write the synthetic-message IPC file for one accepted inbox message. */
function deliverToIpc(msg: InboxMessage, source: string): boolean {
  const ipcPayload = {
    type: 'inject_synthetic_message',
    inboxMsg: msg,
    enqueued_at: new Date().toISOString(),
  };
  const ipcFile = path.join(IPC_MESSAGES_DIR, `roosync-${msg.id}.json`);
  try {
    const tmp = `${ipcFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ipcPayload, null, 2));
    fs.renameSync(tmp, ipcFile);
    log('info', {
      msg: 'ipc file written',
      msgId: msg.id,
      from: msg.from,
      subject: msg.subject,
      source,
      ipcFile,
    });
    return true;
  } catch (err) {
    log('error', {
      msg: 'ipc write failed',
      source,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** True between the cutover and the first poll that lists the rows left behind. */
let pgCutoverPending = false;

/**
 * The PG cutover instant — set once, the first time this watcher sees PG
 * enabled, and persisted. Rows created before it are NOT replayed: they were
 * addressed to the bot while this watcher ran file-only, and replaying them
 * now would re-run work that is already done (a restart does not replay them
 * either — the instant is persisted). The one-time listing of what was left
 * behind is raised by `pgCutoverPending`.
 */
function ensurePgSince(): string {
  if (pgSince) return pgSince;
  pgSince = new Date(Date.now() - CUTOVER_GRACE_MS).toISOString();
  pgCutoverPending = true;
  stateDirty = true;
  log('info', {
    msg: 'pg cutover',
    pgSince,
    note: 'rows addressed to the watcher created before this instant are not replayed',
  });
  return pgSince;
}

/**
 * Log the rows the cutover leaves behind: the messages addressed to the
 * machines this watcher serves that were written to PG while it ran
 * file-only. They are NOT replayed; this line is the trace of what was left
 * out, so a sender can be told and can resend.
 *
 * A failed listing throws to the caller's handler: the poll is retried, the
 * cutover stays pending, and the listing happens on a later cycle.
 */
async function logCutoverSkipped(pool: Pool, machines: string[], from: string, to: string): Promise<void> {
  const result = await pool.query(
    `SELECT id, from_machine, from_workspace, to_machine, to_workspace, created_at
       FROM roosync_messages
      WHERE to_machine = ANY($1::text[])
        AND created_at > $2 AND created_at <= $3
        AND status <> 'destroyed'
      ORDER BY created_at ASC
      LIMIT 50`,
    [machines, from, to],
  );
  log('info', {
    msg: 'pg cutover — rows not replayed',
    count: result.rows.length,
    rows: result.rows.map((row) => ({
      id: row.id,
      from: row.from_workspace ? `${row.from_machine}:${row.from_workspace}` : row.from_machine,
      to: row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine,
      createdAt: row.created_at,
    })),
  });
}

/**
 * One PG poll cycle. Reads recent `roosync_messages` rows addressed to any
 * machine this watcher serves, filters by the same EXPECTED_TARGETS set as the
 * file path, and injects unseen ones through the same IPC write. The gate is
 * the seat's WRITE side (`roosync-inbox-pg-mode.ts`), not RSM's read gate. A
 * PG failure logs and waits for the next cycle (the file scan below still
 * runs as the fallback).
 */
async function pollPgOnce(): Promise<void> {
  const { enabled, url } = resolvePgMode(pgGateInput());
  if (!enabled) return;

  const machines = [...new Set([...EXPECTED_TARGETS].map((t) => t.split(':')[0]))];
  if (machines.length === 0) return;

  const horizon = new Date(Date.now() - CUTOFF_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const since = ensurePgSince();
  // The LATER of the two bounds wins: the file-scan horizon (3 days), and the
  // PG cutover instant — nothing older than either is ever replayed. The
  // horizon keeps moving, so the bound stops mattering three days after the
  // cutover and the read window never grows past the file scan's own.
  const cutoff = new Date(since).getTime() > new Date(horizon).getTime() ? since : horizon;

  let rows: Array<{
    id: string;
    from_machine: string;
    from_workspace: string | null;
    to_machine: string;
    to_workspace: string | null;
    subject: string | null;
    body: string | null;
    priority: string | null;
    status: string | null;
    created_at: string;
    tags: string[] | null;
  }>;
  let usedPool: Pool | null = null;
  try {
    const pool = await getPgPool(url);
    usedPool = pool;
    const result = await pool.query(
      `SELECT id, from_machine, from_workspace, to_machine, to_workspace,
              subject, body, priority, status, created_at, tags
       FROM roosync_messages
       WHERE to_machine = ANY($1::text[])
         AND created_at > $2
         AND status <> 'destroyed'
       ORDER BY created_at ASC
       LIMIT 500`,
      [machines, cutoff],
    );
    rows = result.rows;
    // Once, after the cutover and only once PG answers: the trace of what the
    // cutover leaves out. A poll that fails keeps it pending.
    if (pgCutoverPending) {
      await logCutoverSkipped(pool, machines, horizon, since);
      pgCutoverPending = false;
    }
  } catch (err) {
    log('error', {
      msg: 'pg inbox query failed; will retry next cycle',
      err: err instanceof Error ? err.message : String(err),
    });
    await dropPgPool(usedPool ?? undefined);
    return;
  }

  for (const row of rows) {
    const id = row.id;
    if (processedIds.has(id)) continue;

    const msg: InboxMessage = {
      id: row.id,
      from: row.from_workspace ? `${row.from_machine}:${row.from_workspace}` : row.from_machine,
      to: row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine,
      subject: row.subject ?? undefined,
      body: row.body ?? undefined,
      priority: row.priority ?? undefined,
      status: row.status ?? undefined,
      timestamp: row.created_at,
      ...(row.tags && row.tags.length > 0 ? { tags: row.tags } : {}),
    };

    if (!msg.to || !EXPECTED_TARGETS.has(msg.to)) {
      noteProcessed(id);
      continue;
    }
    // A failed IPC write leaves the id unprocessed: the row is retried on the
    // next cycle, for as long as it stays inside the read window.
    if (deliverToIpc(msg, 'pg')) noteProcessed(id);
  }
  persistState();
}

function pollOnce(): void {
  if (!fs.existsSync(INBOX_DIR)) {
    if (!missingDirLogged) {
      log('warn', {
        msg: 'inbox directory not accessible',
        inboxDir: INBOX_DIR,
      });
      missingDirLogged = true;
    }
    return;
  }
  missingDirLogged = false;

  let files: string[];
  try {
    files = fs.readdirSync(INBOX_DIR);
  } catch (err) {
    log('error', {
      msg: 'readdir failed',
      inboxDir: INBOX_DIR,
      err: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const cutoff = computeCutoffPrefix(new Date(), CUTOFF_DAYS);

  for (const f of files) {
    if (!f.startsWith('msg-') || !f.endsWith('.json')) continue;
    if (f < cutoff) continue;
    const id = f.slice(0, -5);
    if (processedIds.has(id)) continue;

    const full = path.join(INBOX_DIR, f);
    let raw: string;
    try {
      raw = fs.readFileSync(full, 'utf-8');
    } catch (err) {
      log('warn', {
        msg: 'read failed',
        file: f,
        err: err instanceof Error ? err.message : String(err),
      });
      noteProcessed(id);
      continue;
    }

    let msg: InboxMessage;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      // Corrupt JSON: move out of the inbox so the watcher doesn't re-read
      // it forever (parse-fail is deterministic, retrying is wasted IO and
      // log noise). Archive preserves the file for offline inspection.
      archiveCorrupt(full, f, err);
      noteProcessed(id);
      continue;
    }

    if (!msg || !msg.id || !msg.to || !msg.from) {
      noteProcessed(id);
      continue;
    }
    if (!EXPECTED_TARGETS.has(msg.to)) {
      noteProcessed(id);
      continue;
    }

    if (deliverToIpc(msg, f)) noteProcessed(id);
  }

  persistState();
}

function archiveCorrupt(fullPath: string, filename: string, err: unknown): void {
  try {
    fs.mkdirSync(CORRUPT_ARCHIVE_DIR, { recursive: true });
  } catch (mkdirErr) {
    log('error', {
      msg: 'corrupt-archive mkdir failed; leaving file in inbox',
      file: filename,
      err: mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr),
    });
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(CORRUPT_ARCHIVE_DIR, `${stamp}-${filename}`);
  try {
    fs.renameSync(fullPath, target);
    log('warn', {
      msg: 'archived corrupt inbox file',
      file: filename,
      target,
      parseErr: err instanceof Error ? err.message : String(err),
    });
  } catch (renameErr) {
    log('error', {
      msg: 'corrupt-archive rename failed; leaving file in inbox',
      file: filename,
      target,
      err: renameErr instanceof Error ? renameErr.message : String(renameErr),
    });
  }
}

async function loop(): Promise<void> {
  if (stopped) return;
  // [PATCH-myia #62] Backstop for a PG poll that never comes back: the pool's
  // own timeouts normally reject first (same catch, same continuation). If a
  // path slips past them, the deadline drops the pool and the cycle goes on —
  // the watcher may deliver late, it must not stop.
  const pgOutcome = await raceDeadline(pollPgOnce(), PG_POLL_DEADLINE_MS);
  if (pgOutcome.timedOut) {
    log('error', {
      msg: 'pg poll exceeded its deadline; dropping the pool, the cycle continues',
      deadlineMs: PG_POLL_DEADLINE_MS,
    });
    await dropPgPool();
  } else if (pgOutcome.error !== undefined) {
    log('error', {
      msg: 'pg poll loop error',
      err: pgOutcome.error instanceof Error ? pgOutcome.error.message : String(pgOutcome.error),
    });
  }
  try {
    pollOnce();
  } catch (err) {
    log('error', {
      msg: 'poll loop error',
      err: err instanceof Error ? err.message : String(err),
    });
  }
  setTimeout(() => void loop(), POLL_MS);
}

const pgMode = resolvePgMode(pgGateInput());
log('info', {
  msg: 'started',
  inboxDir: INBOX_DIR,
  expectedTargets: [...EXPECTED_TARGETS],
  pollMs: POLL_MS,
  cutoffDays: CUTOFF_DAYS,
  ipcDir: IPC_MESSAGES_DIR,
  processedLoaded: processedIds.size,
  rsmEnvDir: RSM_ENV_DIR || '(none — file-only mode)',
  pgMode: pgMode.enabled ? 'on' : 'off',
  pgModeReason: pgMode.reason,
  pgSince: pgSince ?? '(not yet — set at the first PG poll)',
});

process.on('SIGINT', () => {
  log('info', { msg: 'SIGINT received, stopping' });
  stopped = true;
  process.exit(0);
});
process.on('SIGTERM', () => {
  log('info', { msg: 'SIGTERM received, stopping' });
  stopped = true;
  process.exit(0);
});

void loop();
