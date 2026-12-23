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
let d = "";
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", () => {
  try {
    const { session_id, tool_name, tool_input } = JSON.parse(d);
    if (!session_id) process.exit(0);
    if (
      tool_name === "mcp__roo-state-manager__roosync_dashboard" &&
      !DASH_READ_ACTIONS.has((tool_input && tool_input.action) || "")
    ) {
      process.exit(0);
    }
    const fs = require("fs");
    const path = require("path");
    const dir = "/tmp/ncl-tier1";
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${session_id}.read`), String(Date.now()));
  } catch (e) {
    /* fail-open */
  }
});
