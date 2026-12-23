/**
 * [PATCH-myia #55] A deterministic receipt when a HUMAN message has no answer.
 *
 * Why: the standing instruction "never send an ack first" (group instruction
 * prepend, 2026-08-30) exists so the bot does not replace work by a courtesy
 * message. On 2026-12-23 that rule, combined with push-mode follow-ups, left two
 * owner messages without any channel output for 2h+ while the bot worked: the
 * runner pushed them into the active query, and nothing was ever written to the
 * channel until the model chose to write something. Measured on the live
 * transcript: 0 text blocks and 70 tool calls between 18:28Z and 20:30Z, 0 chat
 * rows in messages_out, both owner messages still `processing`.
 *
 * The receipt is the RUNNER's answer, not the model's — it cannot be skipped,
 * paraphrased, or double-sent by a prompt rule:
 *   - written straight to outbound.db when a human message has waited longer
 *     than NANOCLAW_OWNER_RECEIPT_AFTER_MS (default 2 min) without any real
 *     chat content on its own route;
 *   - deduped per inbound id in session_state, so a reset-to-pending replay or
 *     a container restart never re-sends it;
 *   - suppressed entirely when the turn already delivered something on that
 *     route (fast turns never see it);
 *   - one further "still working" line after NANOCLAW_OWNER_LONG_TURN_MS
 *     (default 45 min), so a multi-hour turn never goes dark;
 *   - opt-out by env: NANOCLAW_OWNER_RECEIPT=off.
 *
 * Marker: `systemReceipt: true` on the outbound row. Every host-side pairing
 * probe must treat such a row as NOT being the answer — the answer is the
 * agent's; a receipt only proves the runner saw the message.
 */
import type { MessageInRow } from './db/messages-in.js';
import type { RoutingContext } from './formatter.js';
import { getAgentMailbox } from './mailbox/index.js';

/** A turn already needs receipts when it carries a human message: the caller
 * passes the human rows themselves (extractRouting does not expose kinds), so
 * there is no second read of the inbound DB on the hot path. */

export const RECEIPT_FIELD = 'systemReceipt';
const RECEIPT_KEY_PREFIX = 'receipt:sent:';
const LONG_TURN_KEY_PREFIX = 'receipt:longturn:';
export const TURN_PROGRESS_KEY = 'turn_progress';

export function receiptsEnabled(raw: string | undefined = process.env.NANOCLAW_OWNER_RECEIPT): boolean {
  return (raw ?? 'on').trim().toLowerCase() !== 'off';
}

/** 0 disables the receipt entirely. Default 2 minutes. */
export function resolveReceiptAfterMs(raw: string | undefined = process.env.NANOCLAW_OWNER_RECEIPT_AFTER_MS): number {
  if (raw === undefined || raw.trim() === '') return 2 * 60_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 3_600_000) return 2 * 60_000;
  if (parsed === 0) return 0;
  return Math.max(5_000, parsed);
}

/** 0 disables the follow-up status line, not the receipt. Default 45 minutes. */
export function resolveLongTurnMs(raw: string | undefined = process.env.NANOCLAW_OWNER_LONG_TURN_MS): number {
  if (raw === undefined || raw.trim() === '') return 45 * 60_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 12 * 3_600_000) return 0;
  if (parsed === 0) return 0;
  return Math.max(60_000, parsed);
}

/** How often the durable progress stamp is rewritten. */
export function resolveProgressIntervalMs(raw: string | undefined = process.env.NANOCLAW_TURN_PROGRESS_MS): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 10_000 || parsed > 10 * 60_000) return 60_000;
  return parsed;
}

/** A real human message: chat/chat-sdk that woke the turn (trigger != 0). */
export function isReceiptWorthy(msg: Pick<MessageInRow, 'kind' | 'trigger'>): boolean {
  return (msg.kind === 'chat' || msg.kind === 'chat-sdk') && msg.trigger !== 0;
}

export function buildReceiptText(waitMin: number): string {
  return (
    `⏳ Reçu ton message (en attente ${waitMin} min) — je le traite dans le tour en cours et je reviens ` +
    `avec la réponse complète. (accusé automatique)`
  );
}

export function buildLongTurnText(waitMin: number, activitySignals: number): string {
  return (
    `⏳ Toujours en cours (${waitMin} min, ${activitySignals} signaux d'activité) — ` +
    `je reviens avec la réponse complète. (suivi automatique)`
  );
}

function getState(key: string): string | undefined {
  return getAgentMailbox().operations.getState(key)?.value;
}

/** Persist a stamp only if it is absent — the dedup primitive. */
function stampOnce(key: string, value: string): boolean {
  if (getState(key) !== undefined) return false;
  getAgentMailbox().operations.setState(key, value);
  return true;
}

/** Returns true once per inbound id, the first time the receipt is due. */
export function claimReceipt(inboundId: string): boolean {
  if (!receiptsEnabled()) return false;
  return stampOnce(RECEIPT_KEY_PREFIX + inboundId, new Date().toISOString());
}

/** Returns true once per inbound id, the first time the status line is due. */
export function claimLongTurnNotice(inboundId: string): boolean {
  if (!receiptsEnabled()) return false;
  return stampOnce(LONG_TURN_KEY_PREFIX + inboundId, new Date().toISOString());
}

/** Durable progress stamp, read by the host watchdog and the operator probe. */
export interface TurnProgress {
  pendingIds: string[];
  activitySignals: number;
  lastSdkEventAt: number;
  phase: string;
}

export function publishTurnProgress(progress: TurnProgress): void {
  try {
    getAgentMailbox().operations.setState(
      TURN_PROGRESS_KEY,
      JSON.stringify({ ...progress, updatedAt: new Date().toISOString() }),
    );
  } catch {
    // A stamp must never break the turn: on a DB error the watchdog falls back
    // to processing_ack + transcript age, which is what it did before.
  }
}

export function clearTurnProgress(): void {
  try {
    getAgentMailbox().operations.deleteState(TURN_PROGRESS_KEY);
  } catch {
    /* best effort */
  }
}

/** Route of the receipt = the route of the human message it acknowledges.
 *  Returns the snake_case keys `writeMessageOut` actually reads: a camelCase
 *  spread was silently dropped, leaving platform_id/channel_type NULL. */
export function receiptRoute(routing: RoutingContext): {
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
} {
  return {
    platform_id: routing.platformId,
    channel_type: routing.channelType,
    thread_id: routing.threadId,
  };
}

/** Does this outbound payload acknowledge rather than answer? Host probes use it. */
export function isReceiptContent(content: unknown): boolean {
  return (
    typeof content === 'object' &&
    content !== null &&
    (content as Record<string, unknown>)[RECEIPT_FIELD] === true
  );
}
