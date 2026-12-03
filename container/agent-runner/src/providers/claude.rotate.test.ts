import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import './index.js';
import '../provider-contracts/index.js';
import { createProvider } from './factory.js';
import { ClaudeProvider, detectAutocompactThrash } from './claude.js';

// maybeRotateContinuation guards the cold-resume failure mode: a long-lived
// session whose on-disk transcript has grown so large (or old) that the SDK
// can't reload it before the host's idle ceiling kills the container.

let tmp: string;
let prevHome: string | undefined;
let prevConv: string | undefined;
let prevBytes: string | undefined;
let prevDays: string | undefined;

const PROJECT_DIR = '-workspace-agent';
const CWD = '/workspace/agent';

function writeTranscript(sessionId: string, bytes: number, firstTs?: string): string {
  const dir = path.join(tmp, '.claude', 'projects', PROJECT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${sessionId}.jsonl`);
  const first =
    JSON.stringify({
      type: 'user',
      timestamp: firstTs ?? new Date().toISOString(),
      message: { role: 'user', content: 'hello' },
    }) + '\n';
  const filler = 'x'.repeat(Math.max(0, bytes - first.length));
  fs.writeFileSync(p, first + filler);
  return p;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-rotate-'));
  prevHome = process.env.HOME;
  prevConv = process.env.NANOCLAW_CONVERSATIONS_DIR;
  prevBytes = process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES;
  prevDays = process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS;
  process.env.HOME = tmp;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.NANOCLAW_CONVERSATIONS_DIR = path.join(tmp, 'conversations');
});

afterEach(() => {
  const restore = (k: string, v: string | undefined) =>
    v === undefined ? delete process.env[k] : (process.env[k] = v);
  restore('HOME', prevHome);
  restore('NANOCLAW_CONVERSATIONS_DIR', prevConv);
  restore('CLAUDE_TRANSCRIPT_ROTATE_BYTES', prevBytes);
  restore('CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS', prevDays);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('claude maybeRotateContinuation', () => {
  it('keeps a small, recent transcript (returns null, leaves file in place)', () => {
    process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES = String(1024 * 1024);
    const p = writeTranscript('sess-small', 4096);
    const provider = createProvider('claude');
    expect(provider.maybeRotateContinuation!('sess-small', CWD)).toBeNull();
    expect(fs.existsSync(p)).toBe(true);
  });

  it('rotates an oversized transcript (returns reason, moves the .jsonl aside)', () => {
    process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES = String(64 * 1024);
    const p = writeTranscript('sess-big', 200 * 1024);
    const provider = createProvider('claude');
    const reason = provider.maybeRotateContinuation!('sess-big', CWD);
    expect(reason).toContain('MB');
    expect(fs.existsSync(p)).toBe(false); // original moved out of the resume path
    const dir = path.dirname(p);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('sess-big.jsonl.rotated-'))).toBe(true);
  });

  it('rotates by size when the first line and archive read both fail', () => {
    process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES = String(64 * 1024);
    const p = writeTranscript('sess-unreadable', 200 * 1024);
    let firstLineReadAttempted = false;
    let archiveReadAttempted = false;
    let archiveFailureLogged = false;
    const openSpy = spyOn(fs, 'openSync').mockImplementation(() => {
      firstLineReadAttempted = true;
      throw new Error('first line unreadable');
    });
    const readSpy = spyOn(fs, 'readFileSync').mockImplementation(() => {
      archiveReadAttempted = true;
      throw new Error('archive unreadable');
    });
    const errorSpy = spyOn(console, 'error').mockImplementation((line) => {
      if (String(line).includes('Failed to archive transcript')) archiveFailureLogged = true;
    });
    const renameClock = 1_234_567_890;
    let clockReads = 0;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => {
      clockReads++;
      return renameClock;
    });
    let reason: string | null;
    try {
      reason = createProvider('claude').maybeRotateContinuation!('sess-unreadable', CWD);
    } finally {
      openSpy.mockRestore();
      readSpy.mockRestore();
      errorSpy.mockRestore();
      nowSpy.mockRestore();
    }

    expect(reason!).toContain('MB');
    expect(firstLineReadAttempted).toBe(true);
    expect(archiveReadAttempted).toBe(true);
    expect(archiveFailureLogged).toBe(true);
    expect(clockReads).toBe(1);
    expect(fs.existsSync(p)).toBe(false);
    expect(fs.readdirSync(path.dirname(p))).toContain(`sess-unreadable.jsonl.rotated-${renameClock}`);
  });

  it('rotates an aged transcript even when small', () => {
    process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES = String(1024 * 1024);
    process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS = '7';
    const old = new Date(Date.now() - 10 * 86400_000).toISOString();
    writeTranscript('sess-old', 2048, old);
    const provider = createProvider('claude');
    expect(provider.maybeRotateContinuation!('sess-old', CWD)).toContain('d');
  });

  it('rotates an aged transcript whose first line is a session-owner record with no timestamp', () => {
    process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES = String(1024 * 1024);
    process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS = '7';
    const old = new Date(Date.now() - 10 * 86400_000).toISOString();
    const p = writeTranscript('sess-owned', 2048, old);
    const owner = JSON.stringify({ type: 'session-owner', sessionId: 'sess-owned' });
    fs.writeFileSync(p, `${owner}\n${fs.readFileSync(p, 'utf-8')}`);
    const provider = createProvider('claude');
    expect(provider.maybeRotateContinuation!('sess-owned', CWD)).toContain('d old');
    expect(fs.existsSync(p)).toBe(false);
  });

  it('rotates a session whose transcript is gone, with nothing to archive or move', () => {
    const other = writeTranscript('sess-other', 4096);
    const provider = createProvider('claude');
    expect(provider.maybeRotateContinuation!('does-not-exist', CWD)).toBe('transcript not found');
    expect(fs.existsSync(path.join(tmp, 'conversations'))).toBe(false);
    expect(fs.readdirSync(path.dirname(other))).toEqual(['sess-other.jsonl']);
  });

  it('rotates a session whose transcript is gone when a plain file sits in the projects dir', () => {
    const projects = path.join(tmp, '.claude', 'projects');
    fs.mkdirSync(projects, { recursive: true });
    fs.writeFileSync(path.join(projects, '.DS_Store'), '');
    const provider = createProvider('claude');
    expect(provider.maybeRotateContinuation!('does-not-exist', CWD)).toBe('transcript not found');
  });

  it('rotates a session whose transcript is gone when the projects dir does not exist', () => {
    expect(fs.existsSync(path.join(tmp, '.claude', 'projects'))).toBe(false);
    const provider = createProvider('claude');
    expect(provider.maybeRotateContinuation!('does-not-exist', CWD)).toBe('transcript not found');
  });

  it('keeps resuming when the projects dir cannot be listed', () => {
    writeTranscript('sess-hidden', 4096);
    const readdirSpy = spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    let reason: string | null;
    try {
      reason = createProvider('claude').maybeRotateContinuation!('sess-hidden', CWD);
    } finally {
      readdirSpy.mockRestore();
    }
    expect(reason!).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)('keeps resuming when a project dir cannot be searched', () => {
    const dir = path.dirname(writeTranscript('sess-locked', 4096));
    fs.chmodSync(dir, 0o600);
    let reason: string | null;
    try {
      reason = createProvider('claude').maybeRotateContinuation!('sess-locked', CWD);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    expect(reason!).toBeNull();
  });
});

// [PATCH-myia #42] isSessionInvalid must match the autocompact-thrash result
// text so the poll-loop's result path can clear the continuation and let the
// next turn start fresh — the self-heal that breaks the infinite thrash loop.
// The SDK surfaces it as a result error string (not a thrown Error), so both
// the string and Error-message shapes must match.
describe('ClaudeProvider.isSessionInvalid (thrash detection)', () => {
  it('matches the autocompact-thrash result text (string form, from result path)', () => {
    const provider = createProvider('claude');
    expect(
      provider.isSessionInvalid(
        'Error: Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row.',
      ),
    ).toBe(true);
  });

  it('matches an Error carrying the thrash message (thrown-error form, catch path)', () => {
    const provider = createProvider('claude');
    expect(provider.isSessionInvalid(new Error('Autocompact is thrashing: refill loop'))).toBe(true);
  });

  it('does not match a non-session error (e.g. billing) — regression guard', () => {
    const provider = createProvider('claude');
    expect(provider.isSessionInvalid('Error: 403 billing_error: usage limit reached')).toBe(false);
  });
});

// [PATCH-myia #43] The thrash notice arrives as an ASSISTANT text message, not
// a result error — verified firsthand in transcript 6b55129b (2026-07-19),
// where the final assistant block was "Autocompact is thrashing: the context
// refilled...". detectAutocompactThrash must find it in that shape so
// translateEvents can throw and route into the message-preserving recovery.
describe('detectAutocompactThrash (assistant-message shape)', () => {
  it('detects the thrash notice in an assistant text block (real SDK shape)', () => {
    const msg = {
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row. Use /clear to start fresh.',
          },
        ],
      },
    };
    expect(detectAutocompactThrash(msg)).toContain('thrashing');
  });

  it('detects the thrash even when mixed with other blocks', () => {
    const msg = {
      message: {
        content: [
          { type: 'text', text: 'Working on the review...' },
          { type: 'tool_use', name: 'Bash', input: {} },
          { type: 'text', text: 'Autocompact is thrashing: refill loop, 3x in a row.' },
        ],
      },
    };
    expect(detectAutocompactThrash(msg)).toContain('thrashing');
  });

  it('does not fire on a casual mention without the SDK colon format — false-positive guard', () => {
    const msg = {
      message: {
        content: [{ type: 'text', text: 'I noticed the autocompact is thrashing again on that session, investigating.' }],
      },
    };
    expect(detectAutocompactThrash(msg)).toBeNull();
  });

  it('returns null for a normal assistant reply', () => {
    const msg = { message: { content: [{ type: 'text', text: 'Here is the PR review summary.' }] } };
    expect(detectAutocompactThrash(msg)).toBeNull();
  });

  it('returns null when content is missing or malformed', () => {
    expect(detectAutocompactThrash({})).toBeNull();
    expect(detectAutocompactThrash({ message: {} })).toBeNull();
    expect(detectAutocompactThrash({ message: { content: 'not-an-array' } })).toBeNull();
  });
});
