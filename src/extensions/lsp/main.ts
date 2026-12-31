// Mitgelieferte Erweiterung "lsp": Language-Server ueber die Plugin-API, bis Schritt 6.8 standardmaessig aus.
import type { Context } from "../../lib/plugins/atelier-editor";
import { ctx, setCtx } from "./host.ts";

let attach: typeof import("./attach.ts") | undefined;

export async function activate(c: Context) {
  setCtx(c);
  attach = await import("./attach.ts");
  // Waehrend des Imports aus und wieder an: dann laeuft schon die naechste Aktivierung.
  if (ctx === c) attach.start();
}

/** Mitgelieferter Code wird beim Wiedereinschalten nicht neu ausgewertet: aller Modulzustand muss hier weg. */
export function deactivate(c: Context) {
  if (ctx === c) attach?.clear();
}
