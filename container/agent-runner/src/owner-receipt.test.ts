/**
 * [PATCH-myia #55] Deterministic owner receipt: the runner, not the model, tells
 * a waiting human "received" once a message has no answer after a short delay,
 * and "still working" after a long one. The model's own reply is untouched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { markProcessing } from './db/messages-in.js';
import { extractRouting } from './formatter.js';
import { __ownerReceiptTestHooks, processQuery } from './poll-loop.js';
import {
  buildLongTurnText,
  buildReceiptText,
  claimLongTurnNotice,
  claimReceipt,
  isReceiptContent,
  isReceiptWorthy,
  RECEIPT_FIELD,
  resolveLongTurnMs,
  resolveProgressIntervalMs,
  resolveReceiptAfterMs,
  TURN_PROGRESS_KEY,
} from './owner-receipt.js';
import { getAgentMailbox } from './mailbox/index.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

const KNOBS = [
  'NANOCLAW_OWNER_RECEIPT',
  'NANOCLAW_OWNER_RECEIPT_AFTER_MS',
  'NANOCLAW_OWNER_LONG_TURN_MS',
  'NANOCLAW_TURN_PROGRESS_MS',
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KNOBS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  // The wait clock is back-dated by the test seam, never by shrinking the
  // thresholds: a shrunken long-turn budget would silently turn a 3-minute
  // receipt into a long-turn notice and make the assertions meaningless.
  process.env.NANOCLAW_OWNER_RECEIPT_AFTER_MS = '120000';
  process.env.NANOCLAW_OWNER_LONG_TURN_MS = '2700000';
  process.env.NANOCLAW_TURN_PROGRESS_MS = '10000';
  initTestSessionDb();
});

afterEach(() => {
  for (const k of KNOBS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  closeSessionDb();
});

function insertMessage(
  id: string,
  kind: string,
  content: object,
  opts?: { trigger?: 0 | 1; platformId?: string; channelType?: string },
) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, trigger, on_wake, platform_id, channel_type, content)
       VALUES (?, ?, datetime('now'), 'pending', NULL, ?, 0, ?, ?, ?)`,
    )
    .run(
      id,
      kind,
      opts?.trigger ?? 1,
      opts?.platformId ?? 'chan-1',
      opts?.channelType ?? 'telegram',
      JSON.stringify(content),
    );
}

function rows() {
  return getInboundDb().prepare("SELECT * FROM messages_in ORDER BY timestamp").all() as any[];
}

function routing() {
  return extractRouting(rows());
}

function outboundTexts(): string[] {
  return (getOutboundDb().prepare("SELECT content FROM messages_out WHERE kind='chat' ORDER BY seq").all() as any[]).map(
    (r) => JSON.parse(r.content).text,
  );
}

function outboundReceipts(): any[] {
  return (getOutboundDb().prepare("SELECT * FROM messages_out WHERE kind='chat' ORDER BY seq").all() as any[]).filter(
    (r) => isReceiptContent(JSON.parse(r.content)),
  );
}

/** A query that stays silent until told to finish — the "long turn" shape. */
function hangingQuery(): { query: AgentQuery; finish: () => void } {
  let release: (() => void) | null = null;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const finish = () => release?.();
  const events: AsyncIterable<ProviderEvent> = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'init', continuation: 'sess-receipt' };
      await done;
      yield { type: 'result', text: null };
    },
  };
  return { query: { push: () => {}, end: finish, events, abort: finish }, finish };
}

describe('owner receipt knobs', () => {
  it('defaults: receipt after 2 min, long-turn line after 45 min, stamp each minute', () => {
    delete process.env.NANOCLAW_OWNER_RECEIPT_AFTER_MS;
    delete process.env.NANOCLAW_OWNER_LONG_TURN_MS;
    delete process.env.NANOCLAW_TURN_PROGRESS_MS;
    expect(resolveReceiptAfterMs()).toBe(120_000);
    expect(resolveLongTurnMs()).toBe(45 * 60_000);
    expect(resolveProgressIntervalMs()).toBe(60_000);
  });

  it('clamps nonsense and honours the off switch', () => {
    expect(resolveReceiptAfterMs('-1')).toBe(120_000);
    expect(resolveReceiptAfterMs('NaN')).toBe(120_000);
    expect(resolveReceiptAfterMs('1000')).toBe(5_000);
    expect(resolveReceiptAfterMs('0')).toBe(0);
    expect(resolveLongTurnMs('0')).toBe(0);
    expect(resolveLongTurnMs('1000')).toBe(60_000);
    expect(claimReceipt('x')).toBe(true);
    process.env.NANOCLAW_OWNER_RECEIPT = 'off';
    expect(claimReceipt('y')).toBe(false);
    expect(claimLongTurnNotice('y')).toBe(false);
  });

  it('only real human rows are receipt-worthy', () => {
    expect(isReceiptWorthy({ kind: 'chat-sdk', trigger: 1 })).toBe(true);
    expect(isReceiptWorthy({ kind: 'chat', trigger: 1 })).toBe(true);
    expect(isReceiptWorthy({ kind: 'task', trigger: 1 })).toBe(false);
    expect(isReceiptWorthy({ kind: 'system', trigger: 1 })).toBe(false);
    expect(isReceiptWorthy({ kind: 'chat-sdk', trigger: 0 })).toBe(false);
  });

  it('texts are marked as automatic, never as the answer', () => {
    expect(buildReceiptText(2)).toContain('accusé automatique');
    expect(buildLongTurnText(46, 71)).toContain('71');
    expect(isReceiptContent({ text: 'x', [RECEIPT_FIELD]: true })).toBe(true);
    expect(isReceiptContent({ text: 'x' })).toBe(false);
  });
});

describe('owner receipt in processQuery', () => {
  it('a human message in the leading batch gets a receipt on its own route', async () => {
    insertMessage('owner-lead', 'chat-sdk', { text: 'bonjour' });
    markProcessing(['owner-lead']);
    const { query, finish } = hangingQuery();
    const running = processQuery(query, extractRouting(rows()), ['owner-lead'], 'claude', undefined, 'prompt', undefined);
    __ownerReceiptTestHooks().backdate('owner-lead', Date.now() - 3 * 60_000);
    await __ownerReceiptTestHooks().tick();
    await __ownerReceiptTestHooks().tick();
    finish();
    await running;
    const receipts = outboundReceipts();
    expect(receipts.length).toBe(1);
    expect(receipts[0].in_reply_to).toBe('owner-lead');
    expect(receipts[0].platform_id).toBe('chan-1');
    expect(receipts[0].channel_type).toBe('telegram');
  }, 20_000);

  it('an unanswered human follow-up gets one receipt, then nothing more', async () => {
    insertMessage('lead', 'task', { prompt: 'long work' });
    markProcessing(['lead']);
    const { query, finish } = hangingQuery();
    const running = processQuery(query, extractRouting([{ ...rows()[0], platform_id: null, channel_type: null }]), ['lead'], 'claude', undefined, 'prompt', undefined);
    // The follow-up poller runs every 500 ms; the owner message arrives after
    // the query has started, exactly like 19:03Z on 2026-12-23.
    await new Promise((r) => setTimeout(r, 700));
    insertMessage('owner-2', 'chat-sdk', { text: 'bonjour' });
    await new Promise((r) => setTimeout(r, 1_200));
    __ownerReceiptTestHooks().backdate('owner-2', Date.now() - 3 * 60_000);
    await __ownerReceiptTestHooks().tick();
    await __ownerReceiptTestHooks().tick();
    finish();
    await running;
    const receipts = outboundReceipts();
    expect(receipts.length).toBe(1);
    const payload = JSON.parse(receipts[0].content);
    expect(payload.text).toContain('accusé automatique');
    expect(receipts[0].in_reply_to).toBe('owner-2');
    expect(receipts[0].platform_id).toBe('chan-1');
    expect(receipts[0].channel_type).toBe('telegram');
    // The progress stamp is cleared when the stream ends.
    expect(getAgentMailbox().operations.getState(TURN_PROGRESS_KEY)).toBeUndefined();
  }, 20_000);

  it('does not send a second receipt when the same message is replayed', async () => {
    expect(claimReceipt('dup')).toBe(true);
    expect(claimReceipt('dup')).toBe(false);
  });

  it('the receipt does not cancel the long-turn status line, and a real answer stops both', async () => {
    insertMessage('lead-lt', 'task', { prompt: 'long work' });
    markProcessing(['lead-lt']);
    process.env.NANOCLAW_OWNER_LONG_TURN_MS = '2700000';
    const { query, finish } = hangingQuery();
    const running = processQuery(query, extractRouting([{ ...rows()[0], platform_id: null, channel_type: null }]), ['lead-lt'], 'claude', undefined, 'prompt', undefined);
    await new Promise((r) => setTimeout(r, 700));
    insertMessage('owner-lt', 'chat-sdk', { text: 'bonjour' });
    await new Promise((r) => setTimeout(r, 1_200));
    __ownerReceiptTestHooks().backdate('owner-lt', Date.now() - 3 * 60_000);
    await __ownerReceiptTestHooks().tick();
    __ownerReceiptTestHooks().backdate('owner-lt', Date.now() - 46 * 60_000);
    await __ownerReceiptTestHooks().tick();
    await __ownerReceiptTestHooks().tick();
    finish();
    await running;
    const texts = outboundReceipts().map((r) => JSON.parse(r.content).text as string);
    expect(texts.some((t) => t.includes('accusé automatique'))).toBe(true);
    expect(texts.some((t) => t.includes('suivi automatique'))).toBe(true);
    expect(texts.filter((t) => t.includes('accusé automatique'))).toHaveLength(1);
    expect(texts.filter((t) => t.includes('suivi automatique'))).toHaveLength(1);
  }, 20_000);

  it('the off switch silences the follow-up receipt too', async () => {
    process.env.NANOCLAW_OWNER_RECEIPT = 'off';
    insertMessage('lead-off', 'task', { prompt: 'long work' });
    markProcessing(['lead-off']);
    const { query, finish } = hangingQuery();
    const running = processQuery(query, extractRouting([{ ...rows()[0], platform_id: null, channel_type: null }]), ['lead-off'], 'claude', undefined, 'prompt', undefined);
    await new Promise((r) => setTimeout(r, 700));
    insertMessage('owner-off', 'chat-sdk', { text: 'bonjour' });
    await new Promise((r) => setTimeout(r, 1_200));
    await __ownerReceiptTestHooks().tick();
    finish();
    await running;
    expect(outboundReceipts()).toHaveLength(0);
  }, 20_000);
});
