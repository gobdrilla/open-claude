# Erste Erweiterung

## 1. Vorlage kopieren

Kopiere den Ordner [template](template) an einen Ort deiner Wahl, zum Beispiel nach
`C:\Dev\meine-erweiterung`. Nimm keinen Ordner der App selbst. Darin liegen:

| Datei | Inhalt |
| --- | --- |
| `manifest.json` | Name, ID und alles, was die Erweiterung anmeldet |
| `main.js` | der Code |
| `atelier-editor.d.ts`, `jsconfig.json` | Typen und Hilfe beim Tippen |
| `manifest.schema.json` | Hilfe beim Bearbeiten der `manifest.json` |

Die Vorlage bringt den Befehl *Datei-Info zeigen* mit, ein Panel *Datei-Info*, eine Einstellung
und ein Werkzeug für Claude.

## 2. In der App starten

1. Öffne das Zahnrad (*Einstellungen*) und den Reiter *Erweiterungen*.
2. Klicke bei *Aus Ordner entwickeln* auf *Ordner wählen …* und nimm deine Kopie.
3. Im Fenster *Aus Ordner entwickeln?* klickst du *Entwickeln*.
4. **Die Erweiterung ist jetzt noch aus.** Schalte sie oben unter *Installiert* ein.
5. Öffne ein Projekt im Editor (`Strg` + `2` in der Projektliste) und darin eine Datei.
6. Drücke `Strg` + `Umschalt` + `P` (macOS `Cmd`), das ist die Befehlspalette, und wähle
   *Datei-Info zeigen*.

Rechts erscheint das Panel mit Zeilen und Zeichen der Datei.

## 3. Ändern

Öffne `main.js` und ändere zum Beispiel die Zeile mit `return` in `stats`:

```js
return `${doc.path} hat ${lines.length} Zeilen`;
```

Speichere. Nach ein bis zwei Sekunden übernimmt die App die Änderung ohne Rückfrage und das
Panel zeigt den neuen Text. Verlangt die Änderung neue Rechte (etwa ein neues oder geändertes
Werkzeug für Claude), fragt sie vorher: *Neue Rechte erlauben?*

*Entwickeln* endet, wenn du die App beendest oder *Entwicklung beenden* klickst. Die zuletzt
übernommene Kopie bleibt installiert. Spätere Änderungen an deinem Ordner wirken erst, wenn du
ihn wieder mit *Aus Ordner entwickeln* wählst.

## 4. Eigene Erweiterung daraus machen

- Gib ihr in der `manifest.json` eine eigene `id` und einen eigenen `name`, am besten vor dem
  ersten Start. Ändert sich die `id` während des Entwickelns, meldet die App das und übernimmt
  nichts mehr. Dann *Entwicklung beenden*, die alte Erweiterung entfernen und neu beginnen.
- Lösche, was du nicht brauchst, im Manifest **und** in `main.js`.
- Führe in diesem Ordner kein `npm install` aus. Beim Installieren würde `node_modules`
  mitkopiert.

## Hilfe beim Tippen

VS Code liest `jsconfig.json` und zeigt Fehler und Vorschläge. Der Editor der App tut das auch:
Füge deinen Ordner mit *+ Projekt* › *Ordner hinzufügen …* hinzu, öffne ihn im Editor und
antworte auf *Language-Server erlauben?* mit *Erlauben*. Die App lädt den Server dafür mit
`npm` herunter (Node.js muss installiert sein).
Ohne die `@codemirror`-Pakete sind die Typen von `ctx.cm` `any`, also ohne Vorschläge.

## Wenn es nicht klappt

*Ordner prüfen …* (Reiter *Erweiterungen*) prüft das Manifest und die Dateien darin, ohne etwas
auszuführen. Fehler im Code findet es nicht: dafür `node --check main.js`.

Fehler beim Starten oder in einem Befehl zeigt die App in einer Leiste oben, beim Starten auch
rot unter der Erweiterung im Reiter *Erweiterungen*. Die Meldung beginnt mit
*Erweiterung „Name“:*, beim Übernehmen im Entwickeln mit *Entwicklung „id“:*. Was nur in `console.error` landet (Fehler im Aufräumen eines Panels),
siehst du nicht.

| Du siehst | Ursache und Abhilfe |
| --- | --- |
| Befehl fehlt in der Palette, Panel fehlt, keine Meldung | Nicht eingeschaltet |
| *id muss mit einem Buchstaben beginnen, … höchstens 16 Zeichen lang sein* | `id` kürzen oder ändern |
| *Befehl „x“ steht nicht im Manifest (contributes)* (ebenso Panel, Einstellung, Werkzeug) | Im Code angemeldet, aber nicht in `contributes` |
| *Befehl „x“ ist nicht angemeldet* | In `contributes` deklariert, aber in `activate` fehlt `register` |
| *main fehlt: main.js* | Datei aus `main` gibt es nicht |
| *main.js exportiert kein activate* | `export function activate(ctx)` fehlt |
| *Unexpected …* (englisch, etwa *Unexpected end of input*) | Syntaxfehler in deiner Datei: `node --check main.js` |
| *Failed to resolve module specifier "…"* | `import` eines Pakets geht nicht. CodeMirror kommt aus `ctx.cm` |
| *CodeMirror ist mitgebündelt und wirkt deshalb nicht.* | Deine Erweiterung bündelt CodeMirror mit. Nimm die Module aus `ctx.cm` |
| *activate antwortet nicht (nach 10 s abgebrochen)* | Langes Warten aus `activate` herausziehen |
| *Benötigt eine andere Version von L'Atelier (API …)* | `engines.atelier` passt nicht, heute `^2.0.0` |
| *Nicht über die App installiert, läuft deshalb nicht.* | Ordner von Hand in den Erweiterungsordner kopiert. Woanders hinlegen und *Aus Ordner installieren* wählen |
