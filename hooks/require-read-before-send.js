#!/usr/bin/env node
// Tier-1 guard (composant blocage) : refuse mcp__nanoclaw__send_message tant
// qu'aucun tool call de lecture n'a eu lieu dans le tour courant (règle du
// 30/08 : le PREMIER geste de chaque tour = LECTURE, jamais un envoi —
// 3 récidives consécutives 03-04/09 passées à travers block-placeholder.js
// car le contenu n'était pas "junk").
// Le marqueur <session_id>.read est posé par mark-read.js (tools de lecture)
// et réarmé par rearm-per-turn.js à chaque UserPromptSubmit.
// Depuis le 16/12 (proposition du bot, nc-proposal-hook-ecriture-dashboard-20261216T0517Z) :
// le même contrôle s'applique aux ÉCRITURES de roosync_dashboard (append, write,
// update, delete, merge, scrub) — un POST de dashboard ne peut pas être le
// premier geste d'un tour ; les actions de lecture passent sans marqueur.
// Fail-open : erreur de parse/FS => on ne bloque PAS (block-placeholder reste
// la première ligne ; ce garde n'ajoute que la couche ordre-des-appels).
const DASH_WRITE_ACTIONS = new Set([
  "append",
  "write",
  "update",
  "delete",
  "merge",
  "scrub",
  // Avis Hermes 6488436496 (P3-2) : refresh écrit sous outputs/ (git-ignoré),
  // pas dans le store ; on le garde tout de même derrière la lecture pour
  // rester cohérent avec « aucune écriture en premier geste ».
  "refresh",
]);
let d = "";
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", () => {
  try {
    const { session_id, tool_name, tool_input } = JSON.parse(d);
    if (!session_id) process.exit(0);
    const isDash = tool_name === "mcp__roo-state-manager__roosync_dashboard";
    if (isDash && !DASH_WRITE_ACTIONS.has((tool_input && tool_input.action) || "")) {
      process.exit(0);
    }
    const fs = require("fs");
    if (fs.existsSync(`/tmp/ncl-tier1/${session_id}.read`)) process.exit(0);
    console.error(
      isDash
        ? "BLOCAGE (hook require-read-before-send) : aucune LECTURE dans ce tour — une écriture roosync_dashboard (append/write/update/delete/merge/scrub) ne peut pas être le premier geste (règle Tier 1, proposition du 16/12). Fais d'abord une LECTURE (roosync_dashboard read sur workspace-cluster-coordination, roosync_messages inbox, gh api en lecture, ou Read), puis écris."
        : "BLOCAGE (hook require-read-before-send) : aucun tool call de lecture dans ce tour — un envoi Telegram ne peut pas être le premier geste (règle Tier 1, 3 récidives 03-04/09). Fais d'abord une LECTURE (roosync_dashboard read sur workspace-cluster-coordination, gh api en lecture, ou Read), puis envoie."
    );
    process.exit(2);
  } catch (e) {
    /* fail-open */
  }
});
