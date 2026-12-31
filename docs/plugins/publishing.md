# Verteilen über Git

Eine Erweiterung ist ein Git-Repo. Andere installieren es mit seiner Adresse.

## Aufbau

- `manifest.json` liegt im Hauptordner des Repos.
- Die Datei aus `main` ist eingecheckt, **fertig gebaut**. Die App führt kein `npm install`
  und keinen Build aus.
- Keine Symlinks. Submodule werden nicht mitgeholt.
- Höchstens 5000 Dateien und 50 MiB.

## Neu veröffentlichen

```sh
git init
git add .
git commit -m "Version 0.1.0"
git remote add origin <deine Adresse>
git push -u origin HEAD
```

## Installieren

*Einstellungen › Erweiterungen*, Zeile *Aus Git installieren*: Adresse eintragen, bei Bedarf
*Ref (optional)*, dann *Installieren …*. Erlaubt sind `https://…`, `ssh://…`, `git@host:pfad`
und zum Ausprobieren ein absoluter Ordnerpfad zu einem lokalen Repo.

Der *Ref* ist ein Branch, Tag oder SHA; leer heißt Standardzweig. Die Frage nennt den genauen
Commit und das Ergebnis einer Prüfung auf unsichtbare Zeichen. Danach einschalten.

## Updates

1. Erhöhe `version` in der `manifest.json`, committe und pushe.
2. Der Nutzer klickt *Nach Updates suchen* (die App sucht auch beim Start, höchstens einmal
   am Tag).
3. Unter der Erweiterung steht *Update verfügbar*. *Jetzt aktualisieren* zeigt Änderungen und
   neue Rechte und fragt. Von selbst wird nie installiert.

Ein Update ist ein neuer Commit auf dem Ref, die Versionsnummer allein zählt nicht. Die `id`
muss gleich bleiben. Wurde eine SHA installiert, gibt es keine Updates. Wurde ein Tag
installiert, meldet die App nur, wenn **dieser Tag** verschoben wird, nicht neue Tags.

## Einem Projekt empfehlen

Lege im Projekt die Datei `.atelier/plugins.json` an:

```json
{
  "recommendations": [
    { "url": "https://github.com/beispiel/notizen.git", "ref": "main" }
  ]
}
```

Wer das Projekt im Editor öffnet, sieht *Dieses Projekt empfiehlt eine Erweiterung* mit
*Ansehen* und *Ignorieren*. Unter *Empfohlen von diesem Projekt* steht *Installieren …*; es
wird nie von selbst installiert.

- Nur `https` und `ssh` (auch `git@host:pfad`), keine lokalen Pfade.
- `ref` und `sha` dürfen fehlen. `sha` muss vollständig sein (40 Zeichen) und legt den Commit fest.
- Höchstens 20 Einträge. Ungültige werden stillschweigend übergangen.
