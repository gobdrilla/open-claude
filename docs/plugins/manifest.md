# manifest.json

Ein vollständiges Beispiel:

```json
{
  "$schema": "./manifest.schema.json",
  "manifestVersion": 2,
  "id": "hello",
  "name": "Hallo",
  "version": "1.0.0",
  "description": "Grüßt auf Befehl.",
  "author": "Ich",
  "engines": { "atelier": "^2.0.0" },
  "main": "main.js",
  "contributes": {
    "commands": [{ "id": "greet", "title": "Grüßen" }]
  }
}
```

| Feld | Pflicht | Regel |
| --- | --- | --- |
| `manifestVersion` | ja | `2` |
| `id` | ja | höchstens 16 Zeichen, `a–z`, `0–9`, `-`, beginnt mit Buchstabe. Nicht `jira`, `extras`, `lsp` und keine Windows-Gerätenamen wie `con` |
| `name` | ja | höchstens 32 Zeichen |
| `version` | ja | wie `1.2.0` |
| `engines.atelier` | ja | Versionsbereich der API, heute `^2.0.0` |
| `description` | nein | höchstens 200 Zeichen |
| `author` | nein | höchstens 100 Zeichen |
| `homepage` | nein | höchstens 300 Zeichen |
| `main` | nein | relativer Pfad zu einer `.js`- oder `.mjs`-Datei (ES-Modul). Ohne `main` hat die Erweiterung keinen Code |
| `permissions` | nein | `{ "process": true }`, wenn sie Programme startet |
| `activationEvents` | nein | siehe [Aktivierung](contributions.md#wann-der-code-startet) |
| `contributes` | nein | siehe [contributions.md](contributions.md) |
| `$schema` | nein | relativer Pfad zur mitkopierten `manifest.schema.json` |

Die IDs in `contributes` (Befehle, Panels, Einstellungen, Sprachen, Ansichten) sind
klein geschrieben mit `-` (`show-info`). Nur Namen von Werkzeugen für Claude nehmen
`_` statt `-` (`open_files`).

Die Datei darf höchstens 256 KiB groß sein. Unbekannte Felder werden mit einer Warnung ignoriert.
Ein Ordner zum Installieren oder Entwickeln darf höchstens 64 MiB und 10000 Dateien haben, ein
Git-Repo höchstens 50 MiB und 5000 Dateien. Tests und andere zusätzliche Dateien dürfen darin
liegen, sie werden aber mitkopiert.
