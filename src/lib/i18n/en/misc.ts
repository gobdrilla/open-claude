// English UI texts, keyed by the German text in the code (see i18n.ts).
export default {
  // atelier-ui
  "Neu laden": "Reload",
  "{n} laufen": "{n} running",
  Abbrechen: "Cancel",
  Zielordner: "Target folder",
  "Ordner wählen": "Choose folder",
  "Vorherige Datei (←)": "Previous file (←)",
  "Vorherige Datei": "Previous file",
  "Nächste Datei (→)": "Next file (→)",
  "Nächste Datei": "Next file",
  Schließen: "Close",
  // ctx.process (plugins/ctxapi.ts)
  "Beendet: Das Programm liest seine Eingabe nicht, es warten zu viele Daten.": "Stopped: the program is not reading its input, too much data is waiting.",
  // Claude's editor tools (agent.svelte.ts)
  "Unbekanntes Tool: {tool}": "Unknown tool: {tool}",
  "Nichts gefunden.": "Nothing found.",
} satisfies Record<string, string>;
