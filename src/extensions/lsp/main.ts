// Mitgelieferte Erweiterung "lsp": Language-Server ueber die Plugin-API, bis Schritt 6.8 standardmaessig aus.
import type { Context } from "../../lib/plugins/atelier-editor";
import { ctx, setCtx } from "./host.ts";

let client: typeof import("./client.ts") | undefined;

export async function activate(c: Context) {
  setCtx(c);
  client = await import("./client.ts");
  // Waehrend des Imports aus und wieder an: dann laeuft schon die naechste Aktivierung.
  if (ctx === c) client.start();
}

/** Mitgelieferter Code wird beim Wiedereinschalten nicht neu ausgewertet: aller Modulzustand muss hier weg. */
export function deactivate(c: Context) {
  if (ctx === c) client?.clear();
}
