#!/usr/bin/env node
// Tier-1 guard (composant marqueur) : crée le marqueur "lecture faite ce tour"
// pour la session courante. Câblé en PreToolUse sur les tools de lecture
// (Read/Glob/Grep/Bash/WebFetch/WebSearch/mcp__roo-state-manager__*).
// Le marqueur est consommé par require-read-before-send.js (contrôle send_message
// et écritures roosync_dashboard) et réarmé à chaque tour par rearm-per-turn.js
// (UserPromptSubmit).
// roosync_dashboard : seules les actions de LECTURE arment le marqueur — une
// écriture (append/write/update/delete/merge/scrub) ne vaut pas lecture
// (proposition du bot 16/12, nc-proposal-hook-ecriture-dashboard-20261216T0517Z).
// Fail-open : toute erreur sort silencieusement (exit 0), ne bloque jamais.
const DASH_READ_ACTIONS = new Set([
  "read",
  "read_archive",
  "read_overview",
  "list",
  "census",
  "user_questions",
]);
// Avis Hermes 6488436496 (P2) : le matcher câblé couvre tout
// mcp__roo-state-manager__*, donc un outil d'ÉCRITURE inter-agents
// (roosync_messages send, roosync_baseline update, roosync_config publish,
// roosync_harmonization, roosync_mcp_management…) armait le marqueur et
// laissait passer un envoi en premier geste. On n'arme que pour des outils
// nommément de lecture (et, pour dashboard/search, des actions de lecture).
const READ_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "Bash",
  "WebFetch",
  "WebSearch",
  "mcp__roo-state-manager__codebase_search",
  "mcp__roo-state-manager__conversation_browser",
  "mcp__roo-state-manager__roosync_diagnose",
  "mcp__roo-state-manager__roosync_inventory",
  "mcp__roo-state-manager__read_resource",
  "mcp__roo-state-manager__read_vscode_logs",
]);
const ACTION_READ_TOOLS = {
  "mcp__roo-state-manager__roosync_dashboard": DASH_READ_ACTIONS,
  "mcp__roo-state-manager__roosync_messages": new Set(["inbox", "message"]),
  "mcp__roo-state-manager__roosync_search": new Set(["semantic", "text", "diagnose"]),
};
let d = "";
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", () => {
  try {
    const { session_id, tool_name, tool_input } = JSON.parse(d);
    if (!session_id) process.exit(0);
    const action = (tool_input && tool_input.action) || "";
    const allowed =
      READ_TOOLS.has(tool_name) ||
      (ACTION_READ_TOOLS[tool_name] && ACTION_READ_TOOLS[tool_name].has(action));
    if (!allowed) process.exit(0);
    const fs = require("fs");
    const path = require("path");
    const dir = "/tmp/ncl-tier1";
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${session_id}.read`), String(Date.now()));
  } catch (e) {
    /* fail-open */
  }
});
