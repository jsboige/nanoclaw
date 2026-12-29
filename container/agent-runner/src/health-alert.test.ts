import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  clearHealthAlertState,
  decideHealthAlert,
  DEFAULT_HEALTH_ALERT_REMINDER_MS,
  failureSignature,
  healthAlertStatePath,
  readHealthAlertState,
  writeHealthAlertState,
} from './health-alert.js';

const failed = [
  { name: 'sk-agent', result: { ok: false, status: 404 } },
  { name: 'roo-state-manager', result: { ok: false, error: 'ECONNRESET: closed' } },
];

afterEach(() => {
  delete process.env.NANOCLAW_HEALTH_ALERT_STATE_PATH;
});

describe('failureSignature', () => {
  it('names each failed server and its reason', () => {
    expect(failureSignature(failed)).toBe('roo-state-manager=ECONNRESET: closed; sk-agent=HTTP 404');
  });

  it('does not depend on probe completion order', () => {
    expect(failureSignature([...failed].reverse())).toBe(failureSignature(failed));
  });

  it('separates a new reason on the same server from the same incident', () => {
    const other = [{ name: 'sk-agent', result: { ok: false, status: 503 } }];
    expect(failureSignature(other)).not.toBe(failureSignature([failed[0]]));
  });
});

describe('decideHealthAlert', () => {
  const sig = failureSignature(failed);
  const t0 = 1_798_498_800_000;

  it('notifies the first failing boot of an incident', () => {
    const d = decideHealthAlert(null, sig, t0);
    expect(d.action).toBe('emit');
    expect(d.state).toEqual({ sig, at: t0, count: 1 });
    expect(d.suppressed).toBe(0);
  });

  it('suppresses the next boots of the same incident inside the window', () => {
    const first = decideHealthAlert(null, sig, t0).state;
    const second = decideHealthAlert(first, sig, t0 + 2_000);
    expect(second.action).toBe('suppress');
    expect(second.state).toEqual({ sig, at: t0, count: 2 });

    const third = decideHealthAlert(second.state, sig, t0 + 20_000);
    expect(third.action).toBe('suppress');
    expect(third.state).toEqual({ sig, at: t0, count: 3 });
  });

  it('keeps the window anchored on the notice, not on the last boot', () => {
    // Boots every 5 h for 30 h: the window is 6 h from the LAST NOTICE, so a
    // boot 5 h after a notice stays silent and the next one (10 h later)
    // reminds. Four notices for seven boots — not one per boot, not one only.
    let state: ReturnType<typeof decideHealthAlert>['state'] | null = null;
    let now = t0;
    let emits = 0;
    for (let boot = 0; boot < 7; boot++) {
      const d = decideHealthAlert(state, sig, now);
      if (d.action === 'emit') emits++;
      state = d.state;
      now += 5 * 60 * 60 * 1000;
    }
    expect(emits).toBe(4);
  });

  it('reminds once the window has elapsed, and says how many boots stayed silent', () => {
    const first = decideHealthAlert(null, sig, t0).state;
    const second = decideHealthAlert(first, sig, t0 + 1_000).state;
    const third = decideHealthAlert(second, sig, t0 + 2_000).state;
    const reminder = decideHealthAlert(third, sig, t0 + DEFAULT_HEALTH_ALERT_REMINDER_MS);
    expect(reminder.action).toBe('emit');
    expect(reminder.suppressed).toBe(2);
    expect(reminder.previousAt).toBe(t0);
    expect(reminder.state).toEqual({ sig, at: t0 + DEFAULT_HEALTH_ALERT_REMINDER_MS, count: 1 });
  });

  it('notifies at once when the failure set changes', () => {
    const first = decideHealthAlert(null, sig, t0).state;
    const other = failureSignature([{ name: 'sk-agent', result: { ok: false, status: 404 } }]);
    const d = decideHealthAlert(first, other, t0 + 1_000);
    expect(d.action).toBe('emit');
    expect(d.suppressed).toBe(0);
    expect(d.previousAt).toBeNull();
    expect(d.state.sig).toBe(other);
  });
});

describe('health alert state file', () => {
  function tempState() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-alert-'));
    const file = path.join(dir, '.mcp-health-alert.json');
    process.env.NANOCLAW_HEALTH_ALERT_STATE_PATH = file;
    return file;
  }

  it('defaults to the session workspace', () => {
    expect(healthAlertStatePath()).toBe('/workspace/.mcp-health-alert.json');
  });

  it('round-trips a state and clears it', () => {
    const file = tempState();
    expect(readHealthAlertState()).toBeNull();

    expect(writeHealthAlertState({ sig: 'a=HTTP 404', at: 7, count: 2 })).toBe(true);
    expect(readHealthAlertState()).toEqual({ sig: 'a=HTTP 404', at: 7, count: 2 });

    clearHealthAlertState();
    expect(fs.existsSync(file)).toBe(false);
    expect(readHealthAlertState()).toBeNull();
    // Clearing an absent file is not an error.
    clearHealthAlertState();
  });

  it('reads a torn file as absent so the boot notifies', () => {
    const file = tempState();
    fs.writeFileSync(file, '{"sig":"a=HTTP 404","at":7,"cou');
    expect(readHealthAlertState()).toBeNull();
  });

  it('reads a malformed state as absent', () => {
    tempState();
    for (const bad of [
      'null',
      '[]',
      '{"sig":"a","at":"7","count":1}',
      '{"sig":"a","count":1}',
      '{"sig":"a","at":1e999,"count":1}',
    ]) {
      fs.writeFileSync(healthAlertStatePath(), bad);
      expect(readHealthAlertState()).toBeNull();
    }
  });

  it('reports a write it could not make instead of throwing', () => {
    // A directory in place of the file: writeFileSync fails, the caller is told.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-alert-dir-'));
    process.env.NANOCLAW_HEALTH_ALERT_STATE_PATH = dir;
    expect(writeHealthAlertState({ sig: 'a', at: 1, count: 1 })).toBe(false);
  });
});
