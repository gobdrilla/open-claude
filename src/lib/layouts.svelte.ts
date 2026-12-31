// Die Layouts aus settings.json (Schluessel "layouts"); Regeln und Migration stehen in layout.logic.ts.
import { fs } from "./files.ts";
import { effective as of, emptyLayouts, openLayouts, type Layouts } from "./layout.logic.ts";
import { settings } from "./settings.ts";

class State {
  current = $state.raw<Layouts>(emptyLayouts());
  /** Vorher ist `current` nur der Platzhalter Standard. */
  loaded = $state(false);
  /** Gesetzt = nur lesen (neuere Version oder Ladefehler), siehe openLayouts. */
  problem = $state<"newer" | "load" | null>(null);
  saveError = $state("");
  /** Die Einstellungen sollen auf den Reiter Layout springen. */
  showTab = $state(false);
}
export const layouts = new State();
export const effective = (repo: string | null) => of(layouts.current, repo);

/** Die alten Editor-Layouts je Projekt; die Eintraege selbst bleiben unberuehrt. */
async function editorEntries() {
  const out: [string, string | null][] = [];
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith("editor:") || key === "editor:wrap" || key === "editor:ai") continue;
    const repo = key.slice("editor:".length);
    // Geloeschte Projekte bekommen kein Layout; bei unklarem Fehler lieber uebernehmen.
    if (await fs.info(repo, "").then((i) => !!i?.dir, () => true)) out.push([repo, localStorage.getItem(key)]);
  }
  return out;
}

let ready: ReturnType<typeof openLayouts> | undefined;
export function loadLayouts() {
  return (ready ??= openLayouts(settings, editorEntries).then((r) => {
    layouts.current = r.layouts;
    layouts.problem = r.problem;
    layouts.loaded = true;
    return r;
  }));
}

/** Aendern und speichern. Erst nach dem Laden und immer auf dem neuesten Stand, damit nichts verloren geht. */
export async function changeLayouts(fn: (l: Layouts) => Layouts) {
  const { save } = await loadLayouts();
  const next = fn(layouts.current);
  if (next === layouts.current) return;
  layouts.current = next;
  try {
    await save(next);
    layouts.saveError = "";
  } catch (e) {
    layouts.saveError = String(e);
  }
}
