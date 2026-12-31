// Die wirksame Tastenbelegung; alle Handler fragen hier. Eigene Regeln aus <App-Daten>/keybindings.json.
import { invoke } from "@tauri-apps/api/core";
import { buildKeymap, command, keyLabel, parseKeys, type Context, type KeyEvent, type Rule } from "./keys.logic.ts";
import { notices } from "./notices.svelte.ts";

const mac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
type Plugins = { commands: { id: string; title: string }[]; bindings: { command: string; key: string }[] };
export const keys = $state({
  map: buildKeymap([], [], mac),
  /** Stand der Datei auf der Platte. */
  text: "",
  errors: [] as string[],
  rules: [] as Rule[],
  plugins: { commands: [], bindings: [] } as Plugins,
  /** Ungespeicherter Text aus Einstellungen > Tastatur (ueberlebt das Schliessen), `base` der Stand, auf dem er beruht. */
  draft: null as string | null,
  base: "",
});

function build(rules: Rule[], plugins: Plugins) {
  // Eine Regel fuer eine fehlende Erweiterung nimmt niemandem die Taste weg.
  const has = (id: string) => !id.startsWith("plugin:") || plugins.commands.some((c) => c.id === id);
  keys.map = buildKeymap(rules.filter((r) => r.remove || has(r.command)), plugins.bindings, mac);
}

export function setPluginKeys(plugins: Plugins) {
  keys.plugins = plugins;
  build($state.snapshot(keys.rules), plugins);
}

let read = false;
/** Beim Start, bei Fensterfokus und per Knopf; neu gebaut wird nur, wenn sich der Text geaendert hat. */
export async function loadKeys() {
  let text = "";
  let parsed: ReturnType<typeof parseKeys>;
  try {
    text = await invoke<string>("keys_read");
    if (read && text === keys.text) return;
    parsed = parseKeys(text, mac);
    read = true;
  } catch (e) {
    // Unlesbar (zu gross, kein UTF-8): Standardbelegung, beim naechsten Mal neu versuchen.
    read = false;
    parsed = { rules: [], errors: [String(e)] };
    if (keys.errors.join() === parsed.errors.join()) return;
  }
  keys.text = text;
  keys.errors = parsed.errors;
  keys.rules = parsed.rules;
  build(parsed.rules, $state.snapshot(keys.plugins));
  if (parsed.errors.length) notices.notice = parsed.errors.join("\n");
}

export const keyCmd = (e: KeyEvent, context: Context | readonly Context[]) => command(keys.map, e, context);
export const keyText = (id: string, sep?: string) => keyLabel(keys.map, id, sep);
/** "Text (Kürzel)", ohne Belegung nur der Text. */
export const withKey = (text: string, id: string) => (keyText(id) ? `${text} (${keyText(id)})` : text);
/** Offener Dialog oder offenes Menue: Kuerzel der Ansicht darunter ruhen. */
// Select-Aufklappliste eigens: ihre Rolle "listbox" tragen auch dauerhafte Listen (Verlauf, Releases).
export const overlayOpen = () => !!document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-select-content]');
