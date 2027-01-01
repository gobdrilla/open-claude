# Beiträge

Was eine Erweiterung anbietet, steht **zweimal** da: in `contributes` im Manifest (damit die
App es kennt, ohne Code zu laden) und in `activate` mit `ctx.…register` (damit etwas passiert).
Die ID ist in beiden gleich.

```json
{
  "manifestVersion": 2,
  "id": "notes",
  "name": "Notizen",
  "version": "1.0.0",
  "engines": { "atelier": "^2.0.0" },
  "main": "main.js",
  "contributes": {
    "commands": [{ "id": "count", "title": "Zeilen zählen" }],
    "keybindings": [{ "command": "count", "key": "Mod+Shift+L" }],
    "settings": [{ "key": "word", "type": "string", "title": "Wort", "default": "TODO" }],
    "mcpTools": [
      {
        "name": "find_word",
        "description": "Sucht das eingestellte Wort in den offenen Dateien.",
        "inputSchema": { "type": "object" },
        "readOnly": true
      }
    ]
  }
}
```

```js
export function activate(ctx) {
  ctx.commands.register("count", () => {
    const doc = ctx.editor.active();
    ctx.ui.notify(doc ? `${doc.text().split("\n").length} Zeilen` : "Keine Datei offen");
  });
  ctx.mcp.registerTool("find_word", (_args, { project }) => {
    const word = ctx.settings.get("word");
    return ctx.editor
      .documents()
      .filter((doc) => doc.project === project && doc.text().includes(word))
      .map((doc) => doc.path)
      .join("\n") || "Nichts gefunden";
  });
}
```

## Was geht

| `contributes.…` | Ergebnis | Code dazu |
| --- | --- | --- |
| `commands` | Eintrag in der Befehlspalette (`Strg` + `Umschalt` + `P` im Editor) | `ctx.commands.register` |
| `keybindings` | Standard-Kürzel für einen eigenen Befehl, z. B. `Mod+Shift+L` (`Mod` = Strg, macOS Cmd) | keiner |
| `panels` | Panel im Editor, siehe [panels.md](panels.md) | `ctx.panels.register`, `reveal` |
| `settings` | Feld unter *Einstellungen › Erweiterungen*, Typ `string`, `boolean` oder `enum` | `ctx.settings.get` |
| `viewers` | eigene Ansicht statt Texteditor für Dateiendungen wie `.png` | `ctx.editor.registerViewer` |
| `languages` | Sprache mit Farben, siehe [languages-vsix.md](languages-vsix.md) | keiner oder `ctx.cm.registerLanguage` |
| `languageServers` | Language-Server, siehe [languages-vsix.md](languages-vsix.md#language-server) | keiner |
| `mcpTools` | Werkzeug für Claude, heißt dort `<id>__<name>` | `ctx.mcp.registerTool` |
| `linkProviders` | macht Treffer in Commit-Nachrichten zu Links | keiner |

Ein Kürzel braucht `Mod`, `Ctrl`, `Alt` oder `Meta` (F-Tasten gehen ohne). Kürzel, die die App
selbst belegt, werden nie ausgelöst. Der Nutzer kann Kürzel unter *Einstellungen › Tastatur*
ändern.

Mit `"scope": "repo"` darf eine Einstellung je Projekt anders sein. Der Nutzer stellt das in der
Git-Ansicht unter *⋯ › Erweiterungen für dieses Projekt …* ein.

Werkzeuge für Claude: Vor der ersten Nutzung fragt die App (siehe
[permissions.md](permissions.md)). Claude liest die Liste der Werkzeuge beim Start einer
Sitzung. Ein neues Werkzeug sieht es erst in einer neuen Sitzung.

Ohne Manifest-Eintrag geht auch: Text lesen und ändern (`ctx.editor`), Befunde im
Probleme-Panel (`ctx.editor.setDiagnostics`), Projektdateien (`ctx.fs`), Programme starten
(`ctx.process`, braucht `permissions.process`), Dialoge und Meldungen (`ctx.ui`), kleiner
Speicher je Projekt (`ctx.storage`), CodeMirror (`ctx.cm`), URLs für Projektbilder
(`ctx.preview`). Alles in
[atelier-editor.d.ts](../../src/lib/plugins/atelier-editor.d.ts).

`ctx.editor.active()` gibt es nur, während man den Editor sieht. Werkzeuge für Claude nehmen
deshalb `ctx.editor.documents()`: während du mit Claude sprichst, ist kein Editor zu sehen.

`documents()`, `onDidOpen`, `onDidClose` und `onDidChange` betreffen die Dokumente aller
Projekte. Filtere mit `doc.project === project`: beide sind derselbe Pfad in derselben
Schreibweise. Zurück zur Projektliste schließt die Dokumente.

Aufrufe mit Projekt (`ctx.fs`, `ctx.settings` …) gehen nur, solange der Editor dieses Projekts
offen ist (ein Wechsel zu Claude oder Git schadet nicht, zurück zur Projektliste schon). Sonst
werfen sie *Kein Editor offen*, und das Werkzeug schlägt mit dieser Meldung fehl. Fang das ab und
antworte mit einem Satz, der sagt, was zu tun ist. Ausnahme ist
`ctx.storage.project({ project })`: das geht auch ohne Editor und bleibt nach einem Neustart.

## Wann der Code startet

Die App lädt `main` erst, wenn er gebraucht wird: Befehl ausgeführt, Panel sichtbar, Datei mit
Viewer-Endung oder einer beigetragenen Sprache geöffnet, Werkzeug von Claude aufgerufen.
Zusätzlich geht in `activationEvents`:

- `"onStartup"`: kurz nach dem Start der App,
- `"onLanguage:markdown"`: sobald eine Datei dieser Sprache offen ist.

Regeln:

- `activate(ctx)` hat höchstens 10 Sekunden (Laden zählt mit). Lange Arbeit danach erledigen.
- Außerhalb von `activate` nichts anmelden, keine Timer, Listener oder Elemente anlegen.
- Beim Ausschalten, Aktualisieren und bei jeder Änderung im Entwickeln entfernt die App alles,
  was über `ctx` angemeldet wurde, und lädt das Modul neu. Für Eigenes (z. B. `setInterval`)
  exportierst du `deactivate()`. Es hat 3 Sekunden.
