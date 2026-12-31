// Die wirksame Tastenbelegung; alle Handler fragen hier.
import { buildKeymap, command, keyLabel, type Context, type KeyEvent } from "./keys.logic.ts";

const mac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
export const keys = $state({ map: buildKeymap([], [], mac) });
export const keyCmd = (e: KeyEvent, context: Context | readonly Context[]) => command(keys.map, e, context);
export const keyText = (id: string, sep?: string) => keyLabel(keys.map, id, sep);
/** "Text (Kürzel)", ohne Belegung nur der Text. */
export const withKey = (text: string, id: string) => (keyText(id) ? `${text} (${keyText(id)})` : text);
/** Offener Dialog oder offenes Menue: Kuerzel der Ansicht darunter ruhen. */
export const overlayOpen = () => !!document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]');
