import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Banc minimal pour les quatre hooks Tier-1 (avis Hermes 6488436496, P3-4).
 * On exécute chaque script en sous-processus `node <script>` avec un payload
 * JSON sur stdin, marqueur redirigé vers un dossier temporaire via une copie
 * du script dont on a remplacé le chemin `/tmp/ncl-tier1`.
 */

const HOOKS = ['mark-read.js', 'rearm-per-turn.js', 'require-read-before-send.js', 'block-placeholder.js'];
const REPO_HOOKS = path.resolve(__dirname, '.');
let tmpDir: string;
let markerDir: string;

function materialize(script: string): string {
  // Copie le script dans tmpDir en remplaçant le chemin du marqueur.
  const src = fs.readFileSync(path.join(REPO_HOOKS, script), 'utf8');
  const patched = src.replaceAll('/tmp/ncl-tier1', markerDir);
  const dest = path.join(tmpDir, script);
  fs.writeFileSync(dest, patched);
  return dest;
}

function run(script: string, payload: object): { status: number; stderr: string } {
  const dest = materialize(script);
  const input = JSON.stringify(payload);
  try {
    execFileSync('node', [dest], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    return { status: 0, stderr: '' };
  } catch (e: any) {
    return { status: e.status ?? 1, stderr: e.stderr?.toString() ?? '' };
  }
}

function markerExists(sessionId: string): boolean {
  return fs.existsSync(path.join(markerDir, `${sessionId}.read`));
}

function armMarker(sessionId: string) {
  fs.mkdirSync(markerDir, { recursive: true });
  fs.writeFileSync(path.join(markerDir, `${sessionId}.read`), String(Date.now()));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tier1-test-'));
  markerDir = path.join(tmpDir, 'ncl-tier1');
  fs.mkdirSync(markerDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// P2 — mark-read ne doit PAS armer sur les outils d'écriture inter-agents
// ---------------------------------------------------------------------------
describe('mark-read.js — P2 : filtrage par outil ET action', () => {
  const SID = 'p2-test';

  it('arme sur un outil de lecture simple (Read)', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'Read', tool_input: { file_path: '/x' } });
    expect(markerExists(SID)).toBe(true);
  });

  it('arme sur roosync_dashboard action=read', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_dashboard', tool_input: { action: 'read' } });
    expect(markerExists(SID)).toBe(true);
  });

  it('N\'arme PAS sur roosync_dashboard action=append', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_dashboard', tool_input: { action: 'append' } });
    expect(markerExists(SID)).toBe(false);
  });

  it('N\'arme PAS sur roosync_messages action=send', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_messages', tool_input: { action: 'send', to: 'x', body: 'y' } });
    expect(markerExists(SID)).toBe(false);
  });

  it('arme sur roosync_messages action=inbox (lecture)', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_messages', tool_input: { action: 'inbox' } });
    expect(markerExists(SID)).toBe(true);
  });

  it('N\'arme PAS sur roosync_config (pas d\'action de lecture)', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_config', tool_input: { action: 'publish' } });
    expect(markerExists(SID)).toBe(false);
  });

  it('N\'arme PAS sur roosync_baseline update', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_baseline', tool_input: { action: 'update' } });
    expect(markerExists(SID)).toBe(false);
  });

  it('arme sur codebase_search (lecture)', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__codebase_search', tool_input: { query: 'foo' } });
    expect(markerExists(SID)).toBe(true);
  });

  it('arme sur roosync_search action=semantic', () => {
    run('mark-read.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_search', tool_input: { action: 'semantic', search_query: 'x' } });
    expect(markerExists(SID)).toBe(true);
  });

  it('fail-open sur JSON malformé', () => {
    const dest = materialize('mark-read.js');
    const result = execFileSync('node', [dest], { input: 'not-json', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    // Ne doit pas throw
  });
});

// ---------------------------------------------------------------------------
// P3-1 — block-placeholder : écritures non latines ne sont pas « sans mot »
// ---------------------------------------------------------------------------
describe('block-placeholder.js — P3-1 : unicode', () => {
  const SID = 'p3-1-test';

  it('bloque "." (ponctuation seule)', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: '.' } });
    expect(status).toBe(2);
  });

  it('bloque "placeholder"', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: 'placeholder' } });
    expect(status).toBe(2);
  });

  it('bloque "test"', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: 'test' } });
    expect(status).toBe(2);
  });

  it('laisse passer deux idéogrammes CJC', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: '你好' } });
    expect(status).toBe(0);
  });

  it('laisse passer cinq kana', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: 'こんにちは' } });
    expect(status).toBe(0);
  });

  it('laisse passer du cyrillique', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: 'привет' } });
    expect(status).toBe(0);
  });

  it('laisse passer du texte accentué court', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: 'çà' } });
    expect(status).toBe(0);
  });

  it('laisse passer du texte normal', () => {
    const { status } = run('block-placeholder.js', { session_id: SID, tool_input: { text: 'Bonjour, voici le rapport.' } });
    expect(status).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// P3-2 — require-read-before-send : refresh est une écriture
// ---------------------------------------------------------------------------
describe('require-read-before-send.js — P3-2 : refresh', () => {
  const SID = 'p3-2-test';

  it('bloque refresh sans marqueur', () => {
    const { status } = run('require-read-before-send.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_dashboard', tool_input: { action: 'refresh' } });
    expect(status).toBe(2);
  });

  it('laisse passer refresh avec marqueur', () => {
    armMarker(SID);
    const { status } = run('require-read-before-send.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_dashboard', tool_input: { action: 'refresh' } });
    expect(status).toBe(0);
  });

  it('bloque append sans marqueur', () => {
    const { status } = run('require-read-before-send.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_dashboard', tool_input: { action: 'append' } });
    expect(status).toBe(2);
  });

  it('laisse passer read sans marqueur', () => {
    const { status } = run('require-read-before-send.js', { session_id: SID, tool_name: 'mcp__roo-state-manager__roosync_dashboard', tool_input: { action: 'read' } });
    expect(status).toBe(0);
  });

  it('bloque send_message sans marqueur', () => {
    const { status } = run('require-read-before-send.js', { session_id: SID, tool_name: 'mcp__nanoclaw__send_message', tool_input: { to: 'x', text: 'y' } });
    expect(status).toBe(2);
  });

  it('laisse passer send_message avec marqueur', () => {
    armMarker(SID);
    const { status } = run('require-read-before-send.js', { session_id: SID, tool_name: 'mcp__nanoclaw__send_message', tool_input: { to: 'x', text: 'y' } });
    expect(status).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// P3-3 — rearm-per-turn : settings.hooks.json couvre clear|resume|compact
// ---------------------------------------------------------------------------
describe('settings.hooks.json — P3-3 : matcher SessionStart', () => {
  it('le matcher du rearm inclut compact, clear et resume', () => {
    const settings = JSON.parse(fs.readFileSync(path.join(REPO_HOOKS, 'settings.hooks.json'), 'utf8'));
    const sessionStartHooks = settings.hooks.SessionStart;
    const rearmEntry = sessionStartHooks.find(
      (h: any) => h.hooks?.some((hh: any) => hh.command?.includes('rearm-per-turn.js'))
    );
    expect(rearmEntry).toBeDefined();
    const matcher = rearmEntry.matcher;
    expect(matcher).toContain('compact');
    expect(matcher).toContain('clear');
    expect(matcher).toContain('resume');
  });
});

describe('rearm-per-turn.js — efface le marqueur', () => {
  const SID = 'rearm-test';

  it('efface un marqueur existant', () => {
    armMarker(SID);
    expect(markerExists(SID)).toBe(true);
    run('rearm-per-turn.js', { session_id: SID });
    expect(markerExists(SID)).toBe(false);
  });

  it('ne plante pas sans marqueur', () => {
    const { status } = run('rearm-per-turn.js', { session_id: SID });
    expect(status).toBe(0);
  });
});
