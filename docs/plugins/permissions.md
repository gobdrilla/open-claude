# Rechte und Freigaben

## Das Modell

Erweiterungen laufen in der App selbst. Eine Erweiterung mit eigenem Code hat **volle Rechte**:
Dateien lesen und schreiben, in Claudes Terminal tippen (also auch dessen Rückfragen
bestätigen), Änderungen für Claude annehmen. Auch `permissions` und die Freigaben unten sind
keine Sandbox. Sie schützen vor Versehen und zeigen, wer was startet. Die wirkliche Grenze ist:
installiere nur, wem du vertraust.

`ctx.ui.confirm` ist ein Dialog für den Komfort, keine Sicherheit. Die Sicherheitsfragen
unten stellt die App in einem eigenen Fenster, das keine Erweiterung bedienen kann.

## Wann die App fragt

| Wann | Fenster | Antwort gilt |
| --- | --- | --- |
| Installieren mit Code, Programmen, Language-Servern oder Werkzeugen, aus Git immer | *Erweiterung installieren?* | für diese Installation |
| Update aus Git | *Erweiterung aktualisieren?* | für dieses Update |
| *Aus Ordner entwickeln* | *Aus Ordner entwickeln?* | alle Änderungen bis zum Ende |
| Neue Rechte beim Entwickeln | *Neue Rechte erlauben?* | diese Rechte |
| Erstes Programm in einem Projekt | *Erweiterung darf Programme starten?* | dieses Projekt |
| Erster Start eines Language-Servers in einem Projekt | *Language-Server erlauben?* | genau dieser Befehl in diesem Projekt |
| Lesendes Werkzeug für Claude | *Claude darf Werkzeug nutzen?* | bis sich Name, Beschreibung, Schema oder `readOnly` ändern |
| Schreibendes Werkzeug (`"readOnly": false`) | *Werkzeug ausführen?* | nur dieser Aufruf |

Die Installationsfrage nennt Name, ID, Version, Quelle, *Eigener Code*, *Programme starten*
und *Werkzeuge für Claude*. Neu installierte Erweiterungen sind aus.

`readOnly` ist eine Behauptung der Erweiterung, die App prüft sie nicht.

## Nachsehen und zurücknehmen

Unter *Einstellungen › Erweiterungen* hat jede installierte Erweiterung *Details*: Quelle,
Rechte, freigegebene und abgelehnte Projekte, freigegebene Werkzeuge. Dort gibt es
*Freigaben zurücksetzen* und *Protokoll öffnen* (jeder Programmstart, jede Freigabe und
Ablehnung). *Entfernen* löscht die Erweiterung samt ihren Daten.

Eine Ablehnung für Programme bleibt, bis du sie dort zurücksetzt. Installierst du dieselbe
`id` aus einer anderen Quelle, verfallen alle Freigaben.

## Abgesicherter Modus

Wenn eine Erweiterung die App stört: *Einstellungen › Erweiterungen ›
Ohne Erweiterungen neu starten*, mit `--safe-mode` starten oder unter Windows beim Start
`Umschalt` gedrückt halten. Dann läuft keine Erweiterung.
