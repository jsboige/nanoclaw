#!/usr/bin/env node
// Tier-1 guard (composant réarmement) : efface le marqueur "lecture faite" à
// chaque nouveau tour (UserPromptSubmit), pour que la règle read-before-send
// s'applique PAR TOUR et pas une seule fois par session.
// Chaque run cron étant sa propre session, ce hook couvre surtout les sessions
// interactives multi-tours. Fail-open : toute erreur sort silencieusement.
// Depuis le 16/12 (mesure du bot, nc-reply-hook-mesure-20261216T0745Z) : aussi
// câblé sur SessionStart / matcher "compact" dans .claude-shared/settings.json.
// À la reprise après compaction il n'y a pas de UserPromptSubmit : le marqueur
// d'avant compaction survivait et laissait passer une écriture en premier geste.
// Le payload SessionStart porte le même session_id ; rien à changer côté code
// (testé à blanc le 16/12 : compact, stdin vide, JSON malformé, sans session_id).
let d = "";
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", () => {
  try {
    const { session_id } = JSON.parse(d);
    if (!session_id) process.exit(0);
    const fs = require("fs");
    const f = `/tmp/ncl-tier1/${session_id}.read`;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch (e) {
    /* fail-open */
  }
});
