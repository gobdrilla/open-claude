// Dialoge fuer ctx.ui.prompt und ctx.ui.pick: Zustand hier, gezeichnet von PluginDialogs.svelte (global in shell/AppDialogs.svelte). Je Art ein Dialog,
// eine neue Frage beantwortet die offene mit "Abbruch". Das sind Komfortdialoge im App-Fenster, keine Sicherheitsgrenze.
import type { PickItem } from "./atelier-editor";

type Prompt = { owner: string; title: string; value: string; placeholder?: string; resolve: (v: string | undefined) => void };
type Pick = { owner: string; items: PickItem[]; placeholder?: string; resolve: (v: PickItem | undefined) => void };
export const pluginUi = $state<{ prompt: Prompt | null; pick: Pick | null }>({ prompt: null, pick: null });

export const prompt = (owner: string, title: string, o?: { value?: string; placeholder?: string }) =>
  new Promise<string | undefined>((resolve) => {
    pluginUi.prompt?.resolve(undefined);
    pluginUi.prompt = { owner, title, value: o?.value ?? "", placeholder: o?.placeholder, resolve };
  });

export function pick<T extends PickItem>(owner: string, list: T[], o?: { placeholder?: string }): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    pluginUi.pick?.resolve(undefined);
    pluginUi.pick = { owner, items: list, placeholder: o?.placeholder, resolve: resolve as Pick["resolve"] };
  });
}

/** Weitere offene Fragen je Besitzer (z. B. confirm), die beim Ausschalten abgebrochen werden: track liefert die Abmeldung. */
const open = new Map<string, Set<() => void>>();
export function track(owner: string, cancel: () => void): () => void {
  const set = open.get(owner) ?? open.set(owner, new Set()).get(owner)!;
  set.add(cancel);
  return () => void set.delete(cancel);
}

/** Offene Fragen eines ausgeschalteten Plugins abbrechen. */
export function cancelUi(owner: string): void {
  for (const c of open.get(owner) ?? []) c();
  open.delete(owner);
  if (pluginUi.prompt?.owner === owner) pluginUi.prompt.resolve(undefined), (pluginUi.prompt = null);
  if (pluginUi.pick?.owner === owner) pluginUi.pick.resolve(undefined), (pluginUi.pick = null);
}
