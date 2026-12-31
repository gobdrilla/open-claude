# Sprachen und Language-Server

## Farben ohne Code

Eine Sprache braucht nur Dateiendungen und eine TextMate-Grammatik, wie VS Code sie nutzt.
Drei Dateien in einem Ordner, kein `main`:

`manifest.json`:

```json
{
  "manifestVersion": 2,
  "id": "notes-lang",
  "name": "Notiz-Sprache",
  "version": "1.0.0",
  "engines": { "atelier": "^2.0.0" },
  "contributes": {
    "languages": [
      {
        "id": "notes",
        "title": "Notizen",
        "extensions": [".notes"],
        "grammar": { "path": "notes.tmLanguage.json", "scopeName": "source.notes" },
        "configuration": "configuration.json"
      }
    ]
  }
}
```

`notes.tmLanguage.json`:

```json
{
  "scopeName": "source.notes",
  "patterns": [
    { "name": "comment.line.notes", "match": "^#.*$" },
    { "name": "keyword.control.notes", "match": "\\b(TODO|DONE)\\b" },
    { "name": "string.quoted.double.notes", "begin": "\"", "end": "\"" }
  ]
}
```

`configuration.json` (wie `language-configuration.json` in VS Code; darf fehlen):

```json
{
  "comments": { "lineComment": "#" },
  "brackets": [["(", ")"], ["[", "]"]],
  "autoClosingPairs": [{ "open": "(", "close": ")" }]
}
```

Installiere den Ordner mit *Aus Ordner installieren* und schalte die Erweiterung ein. Eine
Erweiterung ohne Code, Programme, Language-Server und Werkzeuge installiert die App ohne
Rückfrage.

Grammatiken und `configuration` sind nur ein Rückfall: Dateien, die die App schon selbst färbt
(z. B. `.js`, `.md`, `.py`), behalten ihre Farben. Wer einen eigenen Parser will, nimmt
`ctx.cm.registerLanguage` (Beispiel an `CmApi` in der
[atelier-editor.d.ts](../../src/lib/plugins/atelier-editor.d.ts)). Dateien über 1 MB bleiben
ungefärbt.

## Language-Server

Auch ohne Code. Den Server installiert die App nicht: er muss auf dem `PATH` liegen oder in
`node_modules/.bin` des Projekts.

```json
{
  "manifestVersion": 2,
  "id": "nix",
  "name": "Nix",
  "version": "1.0.0",
  "engines": { "atelier": "^2.0.0" },
  "contributes": {
    "languages": [{ "id": "nix", "title": "Nix", "extensions": [".nix"] }],
    "languageServers": [
      {
        "id": "nil",
        "title": "nil",
        "languages": ["nix"],
        "command": "nil",
        "hint": "cargo install --git https://github.com/oxalica/nil nil"
      }
    ]
  }
}
```

Gestartet wird er von der mitgelieferten Erweiterung *Language-Server* (muss eingeschaltet
sein), beim Öffnen einer passenden Datei. Fehlt das Programm, steht über dem Editor
*Programm nicht gefunden* mit deinem `hint`. Vor dem ersten Start fragt die App je Projekt:
*Language-Server erlauben?* mit der vollen Befehlszeile. Installiere Server global
(`npm i -g …`), nicht im Ordner der Erweiterung. Für Sprachen, die die App selbst bedient
(z. B. TypeScript, Python), gilt ihr Server.

## Aus VS Code übernehmen (VSIX)

Unter *Einstellungen › Erweiterungen*, Zeile *Sprachen aus VS Code (.vsix)*:

1. Entweder eine ID wie `jnoortheen.nix-ide` oder eine Adresse von open-vsx.org eingeben und
   *Von Open VSX laden …* klicken, oder *VSIX-Datei wählen …*.
2. Die Vorschau zeigt Herausgeber, Lizenz, was übernommen und was ignoriert wird.
   *Importieren*.
3. *Einschalten* oder *Später*.

Übernommen werden nur Sprachen mit Grammatik oder Konfiguration samt Lizenztext. **Code der
VS-Code-Extension läuft nie.** Nicht übernommen werden unter anderem Befehle, Themes,
Snippets, Einschub-Grammatiken, Dateimuster und die Erkennung an der ersten Zeile. Das
Ergebnis ist eine normale Erweiterung ohne Code.
