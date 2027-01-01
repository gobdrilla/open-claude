# Erweiterungen für L'Atelier de Claude

Eine Erweiterung (Plugin) bringt der App etwas Neues bei: Befehle, Panels, Einstellungen,
Sprachen für den Editor oder Werkzeuge für Claude. Sie ist ein Ordner mit einer `manifest.json`
und, wenn sie eigenen Code hat, einer JavaScript-Datei. Ein Build ist nicht nötig.

**Vertraue nur Erweiterungen, deren Code du vertraust.** Eine Erweiterung mit eigenem Code kann
alles, was die App kann: Dateien lesen und schreiben, in Claudes Terminal tippen und damit auch
Rückfragen bestätigen. Es gibt keine Sandbox. Die Grenze ist die Installation, nach der die App
fragt. Mehr dazu in [permissions.md](permissions.md).

## Seiten

| Seite | Inhalt |
| --- | --- |
| [quickstart.md](quickstart.md) | Vorlage kopieren, ausprobieren, ändern, Fehler finden |
| [tutorial-markdown.md](tutorial-markdown.md) | Schritt für Schritt eine Markdown-Vorschau bauen |
| [manifest.md](manifest.md) | Alle Felder der `manifest.json` mit Grenzen |
| [contributions.md](contributions.md) | Was eine Erweiterung beitragen kann und wann ihr Code startet |
| [panels.md](panels.md) | Panels bauen und gestalten |
| [languages-vsix.md](languages-vsix.md) | Sprachen, Language-Server, Import aus VS Code |
| [permissions.md](permissions.md) | Rückfragen und Freigaben |
| [publishing.md](publishing.md) | Über Git verteilen und aktualisieren |

Jede einzelne Funktion (`ctx.…`) ist in
[atelier-editor.d.ts](../../src/lib/plugins/atelier-editor.d.ts) beschrieben, mit Beispielen.
Die Datei liegt auch in der [Vorlage](template), dein Editor zeigt sie beim Tippen an.
