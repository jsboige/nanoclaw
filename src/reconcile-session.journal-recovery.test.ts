/**
 * [PATCH-myia #54] Orphaned hot-journal recovery in the host sweep.
 *
 * A session container killed mid-transaction (SIGKILL, absolute-ceiling kill)
 * can leave a hot rollback journal in outbound.db. With journal_mode=DELETE
 * the host's read-only reader then throws SQLITE_READONLY_ROLLBACK on every
 * pass, so the sweep fails forever and the session is never woken again
 * (measured 2026-12-07: one session wedged 5 h 41). The writer is provably gone
 * only when the registry is negative, no surviving container awaits adoption,
 * the heartbeat is stale AND the failure persisted past a 90 s grace; the sweep
 * then opens outbound.db read-write once so SQLite rolls the journal back
 * itself, then retries the pass. Controls:
 *   - pure decision boundary-exact: registry positive or adoption pending,
 *     fresh heartbeat, a future mtime, and a failure still within the grace
 *     (a live writer's commit) all defer;
 *   - the real failure is reproduced with a killed writer process: the
 *     read-only read fails with the production error, one replay fixes it and
 *     keeps every committed row;
 *   - sweep: a persisted failure with stale/absent heartbeat → journal replayed
 *     and the due message wakes the container; fresh heartbeat, a failure
 *     still within the grace, or a live (including unadopted) container →
 *     untouched. The persistence fence is driven through its test seam, not a
 *     mocked clock (SQLite due-times and retry backoffs read the real clock).
 */
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Override DATA_DIR for tests. Pin the sweep-timer overrides to unset so a
// developer's .env or shell cannot change the default windows asserted below.
const TEST_DIR = vi.hoisted(
  () => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/nanoclaw-test-journal-recovery-${process.pid}`,
);

vi.mock('./config.js', async () => {
  const actual = await vi.importActual('./config.js');
  return {
    ...actual,
    DATA_DIR: TEST_DIR,
    ABSOLUTE_CEILING_MS_RAW: '',
    CLAIM_STUCK_MS_RAW: '',
  };
});

// Mock container runner to prevent actual Docker spawning.
vi.mock('./container-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./container-runner.js')>();
  return {
    ...actual,
    isContainerRunning: vi.fn().mockReturnValue(false),
    wakeContainer: vi.fn().mockResolvedValue(true),
    killContainer: vi.fn(),
    stopOrphanedSessions: vi.fn().mockResolvedValue(undefined),
    retryPendingAdoptions: vi.fn().mockResolvedValue(undefined),
  };
});

import { initTestDb, closeDb, runMigrations, createAgentGroup } from './db/index.js';
import { createSession } from './db/sessions.js';
import {
  _resetAdoptionRetryStateForTesting,
  _setUnadoptedRunningContainerForTesting,
  isContainerRunning,
  wakeContainer,
} from './container-runner.js';
import { startHostSweep, stopHostSweep } from './host-sweep.js';
import { log } from './log.js';
import {
  JOURNAL_RECOVERY_GRACE_MS,
  _readonlyFailureSinceForTesting,
  _resetJournalRecoveryTrackingForTesting,
  _setReadonlyFailureSinceForTesting,
  decideJournalRecovery,
} from './reconcile-session.js';
import { heartbeatPath, initSessionFolder, writeSessionMessage } from './session-manager.js';
import { outboundDbPath } from './mailbox/sqlite/paths.js';
import { isTransientSqliteReadonlyError, replayOrphanedOutboundJournal } from './mailbox/sqlite/session-db.js';

const AG = 'ag-test';
const SESS = 'sess-test';
// Mirrors SWEEP_INTERVAL_MS in host-sweep.ts — identifies the sweep's
// self-reschedule among other setTimeout calls (e.g. vi.waitFor's polling).
const SWEEP_INTERVAL_MS = 60_000;
const requireFromHere = createRequire(import.meta.url);

const COMMITTED_ID = 'committed-1';

function now(): string {
  return new Date().toISOString();
}

/**
 * A writer that dies mid-transaction, exactly like a killed container: rows
 * are inserted in one transaction until SQLite has synced the real journal
 * header ahead of a page spill (before that the header is zeroed and the
 * journal is not hot), then the parent kills the process — no cleanup runs,
 * the journal stays on disk.
 */
const CRASHED_WRITER_SOURCE = `
const Database = require(process.argv[2]);
const fs = require('fs');
const dbPath = process.argv[3];
const db = new Database(dbPath);
db.pragma('journal_mode = DELETE');
db.pragma('cache_size = 10');
db.exec('BEGIN IMMEDIATE');
const ins = db.prepare(
  "INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', ?)",
);
let hot = false;
for (let i = 0; i < 20000 && !hot; i++) {
  ins.run('uncommitted-' + i, 900000 + 2 * i, new Date().toISOString(), 'x'.repeat(4000));
  const journal = dbPath + '-journal';
  if (fs.existsSync(journal) && fs.statSync(journal).size > 512 && fs.readFileSync(journal)[0] !== 0) hot = true;
}
process.stdout.write(hot ? 'HOT\\n' : 'NOHOT\\n');
setInterval(() => {}, 1000);
`;

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

async function plantHotJournal(dbPath: string): Promise<void> {
  const scriptPath = path.join(TEST_DIR, 'crashed-writer.cjs');
  fs.writeFileSync(scriptPath, CRASHED_WRITER_SOURCE);
  const child = spawn(process.execPath, [scriptPath, requireFromHere.resolve('better-sqlite3'), dbPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
  const ready = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`crashed writer never reported: ${out} ${err}`)), 20_000);
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('\n')) {
        clearTimeout(timer);
        resolve(out.trim());
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(`EXIT ${out.trim()} ${err}`);
    });
  });
  child.kill('SIGKILL');
  await waitForExit(child);
  if (ready !== 'HOT') throw new Error(`hot journal fixture failed: ${ready}`);
}

/** A committed row that every reader must still see after the rollback. */
function seedCommittedOutboundRow(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.prepare("INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, 2, ?, 'chat', 'kept')").run(
      COMMITTED_ID,
      now(),
    );
  } finally {
    db.close();
  }
}

function outboundIds(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare('SELECT id FROM messages_out ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
  } finally {
    db.close();
  }
}

/** null when the host's read-only reader can serve the file, else the error it throws. */
function readOnlyOutboundError(dbPath: string): unknown {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    return null;
  } catch (err) {
    // The thrown error is this helper's return value.
    return err;
  } finally {
    db.close();
  }
}

describe('decideJournalRecovery', () => {
  const NOW = Date.parse('2026-12-22T12:00:00.000Z');
  const STALE = JOURNAL_RECOVERY_GRACE_MS + 1;
  const PERSISTED = NOW - STALE;
  /** The orphaned-writer shape: no container, stale heartbeat, failure past the grace. */
  const ORPHANED = {
    now: NOW,
    containerRunning: false,
    heartbeatAgeMs: STALE,
    firstFailureAtMs: PERSISTED,
  };

  it('recovers when the registry says down, the heartbeat is stale and the failure persisted', () => {
    expect(decideJournalRecovery(ORPHANED)).toBe('recover');
  });

  it('recovers when no heartbeat file exists at all', () => {
    expect(decideJournalRecovery({ ...ORPHANED, heartbeatAgeMs: null })).toBe('recover');
  });

  it('defers while the registry reports the container running', () => {
    expect(decideJournalRecovery({ ...ORPHANED, containerRunning: true })).toBe('defer-container-running');
    expect(decideJournalRecovery({ ...ORPHANED, containerRunning: true, heartbeatAgeMs: null })).toBe(
      'defer-container-running',
    );
  });

  it('defers on the registry false-negative shape: down per registry but heartbeat fresh', () => {
    expect(decideJournalRecovery({ ...ORPHANED, heartbeatAgeMs: 1_000 })).toBe('defer-fresh-heartbeat');
  });

  it('boundary: a heartbeat exactly at the guard still defers — the age must exceed it', () => {
    expect(decideJournalRecovery({ ...ORPHANED, heartbeatAgeMs: JOURNAL_RECOVERY_GRACE_MS })).toBe(
      'defer-fresh-heartbeat',
    );
    // Stale, by any margin: JOURNAL_RECOVERY_GRACE_MS + 1.
    expect(decideJournalRecovery(ORPHANED)).toBe('recover');
  });

  it('defers on a negative heartbeat age (container clock ahead of the host)', () => {
    expect(decideJournalRecovery({ ...ORPHANED, heartbeatAgeMs: -5_000 })).toBe('defer-fresh-heartbeat');
  });

  it('defers on the first observed failure, however stale the heartbeat', () => {
    // A first failure is the PATCH #15 race against a live writer until proven
    // otherwise: a commit looks exactly like an orphaned journal to the reader.
    expect(decideJournalRecovery({ ...ORPHANED, firstFailureAtMs: null })).toBe('defer-failure-not-persistent');
    expect(decideJournalRecovery({ ...ORPHANED, heartbeatAgeMs: null, firstFailureAtMs: null })).toBe(
      'defer-failure-not-persistent',
    );
  });

  it('defers while the failure is still within the persistence grace', () => {
    expect(decideJournalRecovery({ ...ORPHANED, firstFailureAtMs: NOW - (JOURNAL_RECOVERY_GRACE_MS - 1) })).toBe(
      'defer-failure-not-persistent',
    );
  });

  it('boundary: a failure exactly at the grace still defers — persistence must exceed it', () => {
    expect(decideJournalRecovery({ ...ORPHANED, firstFailureAtMs: NOW - JOURNAL_RECOVERY_GRACE_MS })).toBe(
      'defer-failure-not-persistent',
    );
    // PERSISTED = NOW - (JOURNAL_RECOVERY_GRACE_MS + 1).
    expect(decideJournalRecovery(ORPHANED)).toBe('recover');
  });

  it('defers on a first-failure stamp in the future (host clock moved back)', () => {
    expect(decideJournalRecovery({ ...ORPHANED, firstFailureAtMs: NOW + 5_000 })).toBe('defer-failure-not-persistent');
  });

  it('a live container defers even after a long-lasting failure (never replay its journal)', () => {
    expect(decideJournalRecovery({ ...ORPHANED, containerRunning: true })).toBe('defer-container-running');
  });
});

describe('replayOrphanedOutboundJournal', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('returns clean and creates nothing when there is no journal on disk', () => {
    const dbPath = path.join(TEST_DIR, 'no-journal.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE t (id TEXT)');
    db.close();

    expect(replayOrphanedOutboundJournal(dbPath)).toEqual({ outcome: 'clean' });
    expect(fs.existsSync(`${dbPath}-journal`)).toBe(false);
  });

  it('reports clean for a leftover journal that is not hot, and leaves it alone', () => {
    // A zeroed journal header is what SQLite leaves when the writer died
    // before touching the database file: nothing to roll back, and the
    // read-only reader is not blocked. It must not be reported as a recovery.
    const dbPath = path.join(TEST_DIR, 'cold-journal.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = DELETE');
    db.exec('CREATE TABLE t (id TEXT)');
    db.close();
    fs.writeFileSync(`${dbPath}-journal`, Buffer.alloc(512));
    expect(readOnlyOutboundError(dbPath)).toBeNull();

    expect(replayOrphanedOutboundJournal(dbPath)).toEqual({ outcome: 'clean' });
    expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
  });

  it('rolls back a hot journal left by a killed writer, keeping committed rows', async () => {
    const dbPath = path.join(TEST_DIR, 'hot.db');
    const seed = new Database(dbPath);
    seed.pragma('journal_mode = DELETE');
    seed.exec(
      'CREATE TABLE messages_out (id TEXT PRIMARY KEY, seq INTEGER UNIQUE, timestamp TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL)',
    );
    seed.close();
    seedCommittedOutboundRow(dbPath);
    await plantHotJournal(dbPath);

    // Precondition: the exact production failure (read-only reader → readonly error).
    const before = readOnlyOutboundError(dbPath);
    expect(before).not.toBeNull();
    expect(isTransientSqliteReadonlyError(before)).toBe(true);
    const journalBytes = fs.statSync(`${dbPath}-journal`).size;
    expect(journalBytes).toBeGreaterThan(512);

    expect(replayOrphanedOutboundJournal(dbPath)).toEqual({ outcome: 'recovered', journalBytes });

    expect(fs.existsSync(`${dbPath}-journal`)).toBe(false);
    expect(readOnlyOutboundError(dbPath)).toBeNull();
    // Only the committed row survives: the killed transaction was rolled back.
    expect(outboundIds(dbPath)).toEqual([COMMITTED_ID]);
    // Idempotent: nothing left to replay.
    expect(replayOrphanedOutboundJournal(dbPath)).toEqual({ outcome: 'clean' });
  });
});

describe('sweep recovery of an orphaned outbound hot journal', () => {
  const realSetTimeout = global.setTimeout;
  const sweepCallbacks: Array<() => void> = [];
  let setTimeoutSpy: ReturnType<typeof vi.spyOn>;

  /** Run exactly one sweep tick and wait for it to complete. */
  async function runSweepTick(): Promise<void> {
    const before = sweepCallbacks.length;
    if (before === 0) {
      startHostSweep();
    } else {
      sweepCallbacks[before - 1]();
    }
    await vi.waitFor(() => {
      expect(sweepCallbacks.length).toBe(before + 1);
    }, 10_000);
  }

  beforeEach(async () => {
    vi.mocked(isContainerRunning).mockReset().mockReturnValue(false);
    vi.mocked(wakeContainer).mockReset().mockResolvedValue(true);
    sweepCallbacks.length = 0;
    setTimeoutSpy = vi.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === SWEEP_INTERVAL_MS) {
        sweepCallbacks.push(fn);
        return 0 as unknown as NodeJS.Timeout;
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    _resetAdoptionRetryStateForTesting();
    _resetJournalRecoveryTrackingForTesting();

    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const db = await initTestDb();
    await runMigrations(db);
    await createAgentGroup({
      id: AG,
      name: 'Test Agent',
      folder: 'test-agent',
      agent_provider: null,
      created_at: now(),
    });
    await createSession({
      id: SESS,
      agent_group_id: AG,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    initSessionFolder(AG, SESS);
    // One committed outbound row (must survive), one due inbound message (the wake driver).
    seedCommittedOutboundRow(outboundDbPath(AG, SESS));
    await writeSessionMessage(AG, SESS, { id: 'm-1', kind: 'chat', timestamp: now(), content: '{"text":"hi"}' });
  });

  afterEach(async () => {
    stopHostSweep();
    setTimeoutSpy.mockRestore();
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('defers the first observed failure, then replays the persisted one and wakes the due message', async () => {
    const dbPath = outboundDbPath(AG, SESS);
    await plantHotJournal(dbPath);
    expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
    // No live heartbeat: a stale mtime stands for the already-dead container
    // (the session scaffold creates a fresh heartbeat file).
    const stale = new Date(Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 5_000));
    fs.writeFileSync(heartbeatPath(AG, SESS), '');
    fs.utimesSync(heartbeatPath(AG, SESS), stale, stale);

    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');
    try {
      await runSweepTick();

      // First failure of the streak: this may still be a live writer's commit
      // (PATCH #15's transient race) — the grace must elapse before any replay.
      expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
      expect(wakeContainer).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Session mailbox readonly — transient or recovery deferred',
        expect.objectContaining({ decision: 'defer-failure-not-persistent' }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        'Replayed orphaned outbound journal left by a dead container',
        expect.anything(),
      );

      // The persistence fence itself: place the first failure just past the
      // grace (the sweep's own tick interval is 60 s, so this is tick N+2).
      // The clock is NOT mocked — SQL due-times and retry backoffs keep it.
      _setReadonlyFailureSinceForTesting(SESS, Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 1));
      await runSweepTick();

      expect(fs.existsSync(`${dbPath}-journal`)).toBe(false);
      expect(wakeContainer).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Replayed orphaned outbound journal left by a dead container',
        expect.objectContaining({ agentGroupId: AG, sessionId: SESS, journalBytes: expect.any(Number) }),
      );
      expect(error).not.toHaveBeenCalledWith('Session mailbox sweep failed', expect.anything());
      expect(error).not.toHaveBeenCalledWith(
        'Session mailbox sweep failed after orphaned journal replay',
        expect.anything(),
      );
      expect(outboundIds(dbPath)).toEqual([COMMITTED_ID]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('defers while the container heartbeat is fresh, then replays once it goes stale', async () => {
    const dbPath = outboundDbPath(AG, SESS);
    await plantHotJournal(dbPath);
    fs.writeFileSync(heartbeatPath(AG, SESS), String(Date.now()));

    const warn = vi.spyOn(log, 'warn');
    try {
      await runSweepTick();

      // Fresh heartbeat = a container may be alive even though the registry says no.
      expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
      expect(wakeContainer).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Outbound DB readonly — container heartbeat still fresh, orphaned journal replay deferred',
        expect.objectContaining({ agentGroupId: AG, sessionId: SESS }),
      );

      // The heartbeat going stale alone is not enough: the failure must have
      // persisted past the grace too (an idle container that just started
      // writing has not tickled its heartbeat yet).
      const stale = new Date(Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 5_000));
      fs.utimesSync(heartbeatPath(AG, SESS), stale, stale);
      await runSweepTick();
      expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
      expect(wakeContainer).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Session mailbox readonly — transient or recovery deferred',
        expect.objectContaining({ agentGroupId: AG, sessionId: SESS, decision: 'defer-failure-not-persistent' }),
      );

      _setReadonlyFailureSinceForTesting(SESS, Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 1));
      await runSweepTick();

      expect(fs.existsSync(`${dbPath}-journal`)).toBe(false);
      expect(wakeContainer).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Replayed orphaned outbound journal left by a dead container',
        expect.objectContaining({ agentGroupId: AG, sessionId: SESS }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves the journal alone while the registry reports the container running', async () => {
    const dbPath = outboundDbPath(AG, SESS);
    await plantHotJournal(dbPath);
    // Neither a stale heartbeat nor a long-lasting failure licenses a replay:
    // the registry is the first fence.
    fs.writeFileSync(heartbeatPath(AG, SESS), '');
    const stale = new Date(Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 5_000));
    fs.utimesSync(heartbeatPath(AG, SESS), stale, stale);
    _setReadonlyFailureSinceForTesting(SESS, Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 1));
    vi.mocked(isContainerRunning).mockReturnValue(true);

    const warn = vi.spyOn(log, 'warn');
    try {
      await runSweepTick();

      expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
      expect(wakeContainer).not.toHaveBeenCalled();
      // A live writer keeps the transient posture: skip the tick, never write
      // into its outbound mailbox (PATCH #15's contract).
      expect(warn).toHaveBeenCalledWith('Session mailbox readonly — transient or recovery deferred', {
        agentGroupId: AG,
        sessionId: SESS,
        decision: 'defer-container-running',
        err: expect.anything(),
      });
      expect(warn).not.toHaveBeenCalledWith(
        'Replayed orphaned outbound journal left by a dead container',
        expect.anything(),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves the journal alone while a surviving container awaits adoption', async () => {
    const dbPath = outboundDbPath(AG, SESS);
    await plantHotJournal(dbPath);
    // The registry is negative BY DESIGN here: the host could not claim-fence
    // the surviving container, so it is alive yet unsupervised. No heartbeat
    // file and a long-lasting failure leave this fence as the only thing
    // standing between the sweep and a live writer's journal.
    _setUnadoptedRunningContainerForTesting(SESS, true);
    _setReadonlyFailureSinceForTesting(SESS, Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 1));

    const warn = vi.spyOn(log, 'warn');
    try {
      await runSweepTick();

      expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
      expect(wakeContainer).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Session mailbox readonly — transient or recovery deferred',
        expect.objectContaining({ sessionId: SESS, decision: 'defer-container-running' }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        'Replayed orphaned outbound journal left by a dead container',
        expect.anything(),
      );
    } finally {
      warn.mockRestore();
      _setUnadoptedRunningContainerForTesting(SESS, false);
    }
  });

  it('forgets a failure streak once a pass succeeds, so a later failure needs its own grace', async () => {
    const dbPath = outboundDbPath(AG, SESS);
    await plantHotJournal(dbPath);
    const warn = vi.spyOn(log, 'warn');
    try {
      await runSweepTick();
      expect(_readonlyFailureSinceForTesting(SESS)).toEqual(expect.any(Number));
      // Had the failure lasted, the next tick would have replayed.
      _setReadonlyFailureSinceForTesting(SESS, Date.now() - (JOURNAL_RECOVERY_GRACE_MS + 1));

      // Instead the live writer's commit completes and its journal goes away:
      // the pass succeeds (and serves the due message, as any healthy pass).
      fs.rmSync(`${dbPath}-journal`);
      await runSweepTick();
      expect(wakeContainer).toHaveBeenCalledTimes(1);
      expect(_readonlyFailureSinceForTesting(SESS)).toBeNull();

      // A NEW failure — the same writer's next commit — starts a new streak.
      await plantHotJournal(dbPath);
      await runSweepTick();
      expect(fs.existsSync(`${dbPath}-journal`)).toBe(true);
      expect(wakeContainer).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Session mailbox readonly — transient or recovery deferred',
        expect.objectContaining({ sessionId: SESS, decision: 'defer-failure-not-persistent' }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
