import { EditorState, type Extension } from "@codemirror/state";

const RESOLVED = new Error("resolved");

/**
 * Stammt die Extension aus einem mitgebuendelten CodeMirror? EditorState.create loest erst die Konfiguration auf (und wirft dabei)
 * und liest dann `doc`: dort wird abgebrochen, bevor ein StateField.create der Erweiterung liefe.
 */
export function foreign(ext: Extension): boolean {
  try {
    EditorState.create({
      extensions: ext,
      get doc(): string {
        throw RESOLVED;
      },
    });
  } catch (e) {
    return e !== RESOLVED && e instanceof Error && e.message.startsWith("Unrecognized extension value");
  }
  return false;
}
