// ctx der laufenden Aktivierung als Modulzustand: so bleiben Klassen und Extensions auf Modulebene (main.ts setzt ihn vor allen
// anderen Importen). Wer ueber ein await hinweg arbeitet, merkt ihn sich: nach aus/an steht hier schon der naechste.
import type { Context } from "../../lib/plugins/atelier-editor";

export let ctx: Context;
export const setCtx = (c: Context) => void (ctx = c);
