// Rueckfragen als Promise, ein Dialog (in AppDialogs.svelte) fuer alle Aufrufer.
// window.confirm taugt in der Tauri-Webview nicht: es wird asynchron umgeleitet, ohne Dialog-Recht abgelehnt
// und liefert ein Promise, das als "ja" zaehlt.
import { t } from "./i18n.ts";

/** Eintrag einer Liste im Dialog: Name fett, Detail klein darunter. */
export type Item = { name: string; detail: string };
type Opts = { items?: Item[]; tone?: "destructive" | "default" };
/** unstyled: eine Freigabe (Programm ausfuehren, Rechte geben); solange ConfirmBar sie zeigt, ist das Theme-CSS aus. */
type BarOpts = Opts & { unstyled?: boolean };
type Question = { title: string; message: string; action: string; resolve: (ok: boolean) => void } & Opts;

export const confirming = $state<{ q: Question | null }>({ q: null });

/** true = bestaetigt. Eine neue Frage beantwortet eine noch offene mit nein. */
export function confirm(message: string, action = t("Fortfahren"), title = t("Sicher?"), opts: Opts = {}): Promise<boolean> {
  confirming.q?.resolve(false);
  return new Promise((resolve) => {
    confirming.q = { title, message, action, resolve, ...opts };
  });
}

export function answer(ok: boolean) {
  const q = confirming.q;
  confirming.q = null;
  q?.resolve(ok);
}

/** Rueckfrage innerhalb eines offenen Dialogs: ConfirmBar zeigt sie dort an, statt einen zweiten Dialog zu oeffnen. */
export class Asker {
  q = $state.raw<({ title: string; message: string; action: string; done: (ok: boolean) => void } & BarOpts) | null>(null);

  /** Gleiche Form wie confirm(). */
  ask = (message: string, action = t("Fortfahren"), title = "", opts: BarOpts = {}): Promise<boolean> => {
    this.q?.done(false);
    return new Promise((resolve) => {
      const q = {
        title,
        message,
        action,
        ...opts,
        done: (ok: boolean) => {
          if (this.q === q) this.q = null;
          resolve(ok);
        },
      };
      this.q = q;
    });
  };
}
