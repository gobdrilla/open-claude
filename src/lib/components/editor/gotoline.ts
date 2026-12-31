import { Prec } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { keyCmd } from "$lib/keys.svelte";

// Go-to-line (default Ctrl+G) is opened by EditorView's window handler. Swallowed here so CodeMirror's own binding on
// that key (Mod-g findNext on Windows/Linux, F3 stays find next; Cmd+G on the Mac) does not run as well.
export const gotoLineKey = Prec.high(keymap.of([{ any: (_, e) => keyCmd(e, "editor") === "editor.gotoLine", scope: "editor search-panel" }]));
