#!/usr/bin/env node
// Tier-1 guard : bloque send_message sans contenu en début de tour
// (réflexe de 1re action parasite — 7 occurrences au 30/08, ids 35985→36187 ;
// 4e du 02/09 = "." qui bypassait le filtre littéral → durcissement).
// Bloque : littéral "placeholder"/"test"/"ping", et tout texte ponctuation-seule
// sans caractère de mot (".", "...", "???", "—"). Tout contenu réel passe ;
// toute erreur de parse passe (fail-open).
let d = "";
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", () => {
  try {
    const t = String((JSON.parse(d).tool_input || {}).text || "");
    const s = t.trim();
    const wordless = !/\w/.test(s) && s.length < 8;
    if (/^(placeholder|test|ping)\.?$/i.test(s) || wordless) {
      console.error(
        "BLOCAGE (hook block-placeholder) : un tour cron commence par la LECTURE dashboard, jamais par un envoi Telegram (règle Tier 1). Reprends par roosync_dashboard(read, workspace=cluster-coordination)."
      );
      process.exit(2);
    }
  } catch (e) {
    /* fail-open : ne jamais bloquer sur erreur de parse */
  }
});
