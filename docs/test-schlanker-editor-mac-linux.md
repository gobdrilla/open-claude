# Testanleitung macOS und Linux: Schlanker Editor

Branch `refactor/schlanker-editor`, vor dem Merge nach `master`. Der Umbau wurde nur unter Windows
getestet. Der Code für macOS und Linux ist seitdem weder gebaut noch gestartet worden, Fehler schon
beim Kompilieren sind also möglich.

Am einfachsten: Auf dem jeweiligen Rechner Claude Code im Repo starten und schreiben:

> Arbeite docs/test-schlanker-editor-mac-linux.md für dieses System ab. Mach alles mit [C] selbst,
> sammle alles mit [H] und gib es mir am Ende als Liste. Ändere keinen Code.

- **[C]** kann Claude allein prüfen.
- **[H]** braucht dich: echte Tasten, Menüs des Systems, Deckel, Tray. `scripts/ui.mjs` schickt nur
  künstliche Ereignisse in die Seite und kommt an Menüs und Kürzeln des Systems nicht vorbei.

Reihenfolge: 1 und 2 zuerst. Scheitert dort etwas, lohnt der Rest noch nicht.

## 0. Vorbereitung

```sh
git fetch
git switch refactor/schlanker-editor
git pull
npm ci
git rev-parse --short HEAD    # für den Bericht notieren
```

Gebraucht werden Node 24 und Rust (stable). Dazu:

- **macOS:** `xcode-select --install`. Für Screenshots mit `ui.mjs shot` braucht das Terminal die
  Freigabe *Bildschirmaufnahme* (Systemeinstellungen › Datenschutz & Sicherheit).
- **Linux (Debian/Ubuntu):**

  ```sh
  sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
    patchelf libssl-dev libdbus-1-dev pkg-config xdotool imagemagick
  ```

**Eigenes Testprofil.** Die Dev-App benutzt sonst dieselben Einstellungen wie die installierte
Atelier. Darum immer mit eigener Kennung starten:

```sh
node scripts/dev-bg.mjs --config '{"identifier":"com.marlonschmitz.openclaude.test"}'
```

Unter Linux mit Wayland `GDK_BACKEND=x11` davorsetzen, sonst sehen `xdotool` und `import` das
Fenster nicht. Bereit ist die App, sobald `node scripts/ui.mjs eval "return 1"` mit `1` antwortet.

Die Daten des Testprofils liegen hier, im Folgenden *App-Daten* genannt:

| System | Ordner |
| --- | --- |
| macOS | `~/Library/Application Support/com.marlonschmitz.openclaude.test` |
| Linux | `~/.local/share/com.marlonschmitz.openclaude.test` |

`~/.claude` ist trotzdem das echte. Im Testprofil *Autostart* nicht umschalten und keine Konten
entfernen.

**Testprojekt** (nie in echten Projekten testen):

```sh
mkdir -p ~/atelier-test/projekt ~/atelier-test/remote.git
git init --bare ~/atelier-test/remote.git
cd ~/atelier-test/projekt
git init -b main
printf 'const zahl: number = "text";\nexport default zahl;\n' > a.ts
printf 'zwei\n' > b.txt
printf 'drei\n' > c.txt
printf '{"compilerOptions":{"strict":true}}\n' > tsconfig.json
git add .
git commit -m "Start"
git remote add origin ~/atelier-test/remote.git
git push -u origin main
```

In der App über *+ Projekt › Ordner hinzufügen …* aufnehmen. Der Klick auf die Projektzeile startet
Claude, der Editor öffnet mit `Strg+2` bzw. `Cmd+2`.

## 1. Bauen und automatische Tests [C]

Im Repo-Ordner:

```sh
npm run check
node --test src/lib/*.test.ts src/extensions/*/*.test.ts
npm run build
cd src-tauri
cargo build --bin ocui-sh
cargo clippy --all-targets -- -D warnings
cargo test
cd ..
```

- [ ] `npm run check`: 0 errors und `atelier-ui: ok`
- [ ] `node --test`: 380 bestanden, `fail 0`
- [ ] `clippy`: keine Warnung. Ungenutzter Code in Zweigen nur für Windows fällt erst hier auf.
- [ ] `cargo test`: `0 failed` (einige stehen absichtlich auf `ignored`). Die Anzahl weicht von
      Windows ab, weil manche Tests nur dort oder nur hier laufen.

## 2. Die riskanten Stellen zuerst

### 2.1 Freigabefrage im eigenen Fenster [C + H]

Fragen wie *Language-Server erlauben?* kommen in einem eigenen kleinen Fenster (`ask.rs`). Das
Hauptfenster ist so lange gesperrt. Die Sperre arbeitet auf jedem System anders:

- **macOS:** Sie hängt ein leeres, halb durchsichtiges Blatt an das Hauptfenster. Es könnte sichtbar
  stören, die Frage verdecken oder nach der Antwort hängen bleiben.
- **Linux:** Sie schaltet das Hauptfenster auf „inaktiv“. Unter Wayland darf die App Fenster zudem
  nicht selbst platzieren.

`a.ts` im Testprojekt im Editor öffnen. Die Frage *Language-Server erlauben?* erscheint.

`ui.mjs` steuert nur das Hauptfenster, nicht die Frage. Zum Antworten braucht es also [H], unter
Linux geht auch `xdotool`.

- [ ] Das Fenster erscheint mit Text, sitzt mittig über der App und hat kein fremdes Aussehen
      (kein weißer Kasten, keine doppelte Titelleiste).
- [ ] Kommt stattdessen nach 10 Sekunden *Fenster lädt nicht*: wichtigster Fehler überhaupt, dann geht
      keine Freigabe. Meldung und Terminalausgabe notieren.
- [ ] Nichts liegt über der Frage, *Erlauben* und *Nicht erlauben* sind klickbar.
- [ ] *Erlauben* ist etwa 1 Sekunde gesperrt, danach geht es.
- [ ] Solange die Frage offen ist, reagiert das Hauptfenster nicht auf Klicks und Tasten.
- [ ] `Esc` nach der ersten Sekunde bedeutet *Nicht erlauben*. Enter drückt den Knopf mit dem Fokus,
      das ist zuerst *Nicht erlauben*.
- [ ] **Nach der Antwort ist das Hauptfenster sofort wieder normal bedienbar**, kein Schleier und kein
      Blatt bleibt zurück.
- [ ] Hauptfenster während der Frage minimieren oder die App wechseln und zurück: Die Frage ist wieder
      da und beantwortbar.
- [ ] **macOS:** einmal mit der App im Vollbild.
- [ ] **macOS:** Bei offener Frage `Cmd+W` und `Cmd+Q`: Nichts hängt, die Frage gilt höchstens als
      abgelehnt.
- [ ] **Linux:** einmal unter X11 bzw. XWayland und einmal unter Wayland (ohne `GDK_BACKEND`).

Nach einer Ablehnung fragt die App nicht wieder. Zurücksetzen: *Einstellungen › Erweiterungen ›
Language-Server › Details › Freigaben zurücksetzen*.

### 2.2 Erweiterungen laden [C]

Auch die eingebauten Language-Server und Editor-Extras sind jetzt Erweiterungen. Sie laden über ein
eigenes Schema `plugin://`, das WebKit anders behandelt als WebView2.

- [ ] *Einstellungen › Erweiterungen*: Alle eingebauten sind an, keine zeigt einen roten Fehler.
- [ ] Keine Leiste *Erweiterung „…“: …* beim Start.

Das im **gebauten** Programm wiederholen (Abschnitt 7), dort lädt das Schema anders als in der Dev-App.

### 2.3 Language-Server [C]

- [ ] Nach *Erlauben* installiert die App `typescript-language-server` über `npm`, danach ist
      `"text"` in `a.ts` als Fehler markiert und steht im Panel *Probleme*.
- [ ] Vervollständigung (`Strg+Leertaste`) und Sprung zur Definition (`F12`) gehen.
- [ ] Ein Server aus dem PATH läuft, z. B. `rust-analyzer` in einem Rust-Projekt. Dafür die App einmal
      aus Dock, Finder oder App-Menü starten statt aus dem Terminal: Nur so fällt auf, wenn sie den
      PATH der Shell nicht findet.
- [ ] **Keine Reste:** App beenden, danach darf dieser Befehl keinen Server **der Test-App** mehr zeigen.
      Server anderer Programme (VS Code, installierte Atelier) nicht beenden.

      ```sh
      ps -eo pid,ppid,command | grep -E 'typescript-language-server|tsserver|rust-analyzer' | grep -v grep
      ```

## 3. Tasten

### 3.1 macOS, mit echter Tastatur [H]

Das System-Menü der App belegt `Cmd+W` mit *Fenster schließen*. Im Editor soll der Editor gewinnen.

- [ ] Editor, zwei Dateien offen: `Cmd+W` schließt nur den aktiven Datei-Tab, das Fenster bleibt.
- [ ] Datei mit Änderungen: `Cmd+W` fragt und bietet *Speichern* an.
- [ ] Editor ohne offene Datei: `Cmd+W` tut nichts, das Fenster bleibt.
- [ ] `Cmd+W` gedrückt halten schließt nur einen Tab.
- [ ] `Cmd+W` in der Projektliste, in Claude und in Git versteckt das Fenster (Tray an). Der Klick auf
      das Dock-Symbol holt es zurück.
- [ ] `Cmd+Umschalt+W` führt zurück zu den Projekten.
- [ ] Dateibaum: `F2` (bei Bedarf `Fn+F2`) benennt um, `Cmd+Rücktaste` löscht nach einer Rückfrage.
      Rücktaste allein tut nichts. Im Kontextmenü steht `⌘⌫`.
- [ ] `Cmd+Rücktaste` **im Code** löscht wie gewohnt bis zum Zeilenanfang und nie die Datei.
- [ ] `Cmd+Q` mit ungespeicherter Datei fragt, *Speichern und beenden* speichert und beendet.
- [ ] `Cmd+C/V/X/Z/A` gehen in Code, Textfeldern und Terminal.
- [ ] `Cmd+Umschalt+F12` schaltet eigenes Theme-CSS aus und wieder ein (bei Bedarf mit `Fn`).
- [ ] Sonderzeichen auf deutscher Tastatur im Code und im Terminal: `@ [ ] { } | \ ~ €`.
- [ ] `Option+1` bis `Option+4` wechselt in Git die Tabs und öffnet in der Projektliste Treffer.

Bekannt und kein Fehler: *Beenden* im Dock-Menü und Abmelden fragen nicht nach.

### 3.2 Linux, mit echter Tastatur [H]

- [ ] `Strg+W`, auch mit Änderungen, ohne offene Datei und gedrückt gehalten, verhält sich wie oben.
- [ ] `F2` und `Entf` im Dateibaum; `Entf` im Code löscht nur ein Zeichen.
- [ ] `Strg+C` mit Auswahl und `Strg+V` im Terminal. Ohne Auswahl bricht `Strg+C` ab.
- [ ] `AltGr`: `@ [ ] { } | \ ~ €` in Code und Terminal, ohne dass ein Kürzel auslöst.
- [ ] `Alt+1` bis `Alt+4` in Git und in der Projektliste. Fängt die Desktop-Umgebung ein Kürzel ab,
      welches und welche Umgebung notieren.
- [ ] `Alt+F4` mit ungespeicherter Datei fragt, *Speichern und beenden* speichert und beendet.

### 3.3 Eigene Kürzel, beide Systeme [C]

- [ ] *Einstellungen › Tastatur*: *Datei-Tab schließen* umbelegen und speichern. Die neue Taste geht,
      die alte nicht mehr, *Hilfe* (`F1`) zeigt die neue.
- [ ] `keybindings.json` liegt in den App-Daten. Kaputtes JSON darin: Meldung, Standardbelegung gilt.

## 4. Editor

- [ ] [C] Ein Klick im Dateibaum öffnet die Vorschau und lässt den Fokus im Baum. Enter und
      Doppelklick gehen in den Code und behalten den Tab.
- [ ] [C] Umbenennen und Löschen einer offenen Datei: Der Tab zieht mit bzw. verschwindet.
- [ ] [H] Die gelöschte Datei liegt im Papierkorb des Systems und lässt sich zurückholen.
- [ ] [C] Projekt mit zwei ungespeicherten Dateien verlassen: *Speichern* schreibt beide auf die Platte.
- [ ] [C] Ungespeicherte Datei außerhalb ändern (`printf 'neu\n' > b.txt`), dann beim Schließen
      *Speichern*: Die App überschreibt nichts und nennt die Datei.
- [ ] [C] Änderungen von außen ohne eigene Änderung erscheinen nach kurzer Zeit von selbst.
- [ ] [C] Datei als Symlink und Datei ohne Schreibrecht (`chmod 444`): Verständliche Meldung, keine
      kaputte Datei, der Symlink bleibt einer.
- [ ] [C] Ausführbares Skript speichern: `ls -l` zeigt danach weiter `x`.
- [ ] [C] **Linux:** `Test.txt` und `test.txt` nebeneinander sind zwei Dateien. **macOS:** `b.txt` in
      `B.txt` umbenennen geht.
- [ ] [C] Dateinamen mit Umlaut, Leerzeichen und `#` öffnen, speichern, umbenennen.
- [ ] [C] Suche im Projekt, Schnell öffnen, Befehlspalette, geteilte Ansicht.

## 5. Erweiterungen und Themes

Ein Dateidialog für Ordner und Dateien kommt vom System, die Auswahl ist darum [H].

- [ ] `docs/plugins/template` nach `~/atelier-test/vorlage` kopieren. *Aus Ordner entwickeln › Ordner
      wählen …*, danach in der Liste einschalten. *Datei-Info zeigen* in der Befehlspalette öffnet das
      Panel.
- [ ] `main.js` der Kopie ändern und speichern: Nach 1 bis 2 Sekunden zeigt das Panel den neuen Text.
- [ ] *Ordner prüfen …* meldet bei einer kaputten `manifest.json` den Fehler.
- [ ] *Aus Git installieren* mit lokalem Repo. Als Adresse den ganzen Pfad nehmen, `~` gilt nicht:

      ```sh
      cp -R docs/plugins/examples/markdown-preview ~/atelier-test/md
      cd ~/atelier-test/md
      git init -b main
      git add .
      git commit -m "Erste Version"
      echo "$PWD"
      ```

      Danach dort etwas committen: *Nach Updates suchen* findet das Update.
- [ ] Die Markdown-Vorschau zeigt Text und lokale Bilder (Schema `preview://`).
- [ ] *Aus Git installieren* mit einer echten `https://`-Adresse, wenn eine zur Hand ist.
- [ ] *Ohne Erweiterungen neu starten*: Die App kommt wieder, Hinweis oben, keine Erweiterung läuft.
      Danach *Normal neu starten*. In der Dev-App kann der Neustart scheitern, maßgeblich ist das
      gebaute Programm.
- [ ] Gebautes Programm mit `--safe-mode` starten: gleiches Ergebnis. `Umschalt` beim Start gibt es nur
      unter Windows.
- [ ] *Einstellungen › Themes*: eigenes CSS eintragen, es wirkt. Schriftgröße und Abstände ändern,
      Editor und Terminal folgen.
- [ ] Mit auffälligem Theme-CSS sieht eine Löschfrage trotzdem normal aus.

## 6. Aussehen und System

- [ ] [C] Checkliste der Ansichten aus `.claude/skills/ux-test/SKILL.md` (Abschnitt 4), hell und dunkel,
      dazu einmal 520 × 360. Gilt auch für macOS, dort mit `ui.mjs` statt `ui.sh`.
- [ ] [C] Fokusrahmen (mit Tab durchgehen) dünn und gut sichtbar, Slider sehen sauber aus.
- [ ] [C] Scrollbalken, Schatten, Unschärfe und Dialoge sind scharf und sitzen richtig.
- [ ] [C] *Einstellungen › Layout*: Panel verschieben, App sauber beenden und neu starten, Layout ist
      noch da. Das Ziehen mit der Maus zusätzlich [H].
- [ ] [H] Claude-Sitzung starten, tippen, scrollen: nichts flackert. Datei aus dem Dateimanager ins
      Terminal ziehen fügt den Pfad ein. Ein Bild aus der Zwischenablage geht.
- [ ] [H] Systemdesign zwischen hell und dunkel wechseln, App auf *System*: Sie zieht live mit.

**macOS [H]**

- [ ] Ampelknöpfe überlappen nichts, auch schmal. Die Titelleiste zieht das Fenster.
- [ ] Roter Knopf versteckt bei Tray an; aus dem Vollbild bleibt kein schwarzer Bildschirm zurück.
- [ ] Tray-Symbol in heller und dunkler Menüleiste erkennbar, *Öffnen* und *Beenden* gehen.
- [ ] *Wach bei zugeklapptem Laptop*: Claude arbeiten lassen, Deckel zu, es läuft weiter. Nach dem
      Beenden der App schläft der Mac beim Zuklappen wieder.

**Linux [H]**

- [ ] Fenster an allen Kanten in der Größe ändern und an der Titelleiste ziehen (X11 und Wayland).
- [ ] Mit AppIndicator: Das Tray-Menü geht. Ohne (GNOME ohne Erweiterung): Der Schließen-Knopf beendet
      die App, statt sie unauffindbar zu verstecken.
- [ ] Skalierung 125 % oder 150 %: Schrift scharf, nichts verschoben.
- [ ] Mit NVIDIA-Karte: kein weißes Fenster.

## 7. Gebautes Programm

Die Dev-App beweist nicht, dass das fertige Programm geht. Es benutzt **die echten Einstellungen** und
ersetzt je nach Weg die installierte Atelier. Darum vorher Atelier beenden und die Daten sichern:

```sh
# macOS
cp -R ~/Library/Application\ Support/com.marlonschmitz.openclaude ~/atelier-sicherung
# Linux
cp -a ~/.local/share/com.marlonschmitz.openclaude ~/atelier-sicherung
```

**Installer bekommen:** GitHub › *Actions › Release › Run workflow*, Branch
`refactor/schlanker-editor`. Das veröffentlicht nichts. Der Lauf baut alle Systeme und lässt auch die
Tests aus Abschnitt 1 auf allen drei laufen. Die Installer hängen danach als `bundles-macos-aarch64`,
`bundles-macos-x86_64` und `bundles-linux` am Lauf.

- [ ] Installiert **über** die letzte veröffentlichte Version: Projekte, Pins, Konten, Themes und
      Einstellungen sind noch da. Nichts hängt an entfernten Teilen (Debugger, Tests, Run-Leiste,
      Vorschau).
- [ ] 2.1, 2.2 und 2.3 hier noch einmal. Das ist der wichtigste Teil dieses Abschnitts.
- [ ] Zweiter Start holt nur das vorhandene Fenster nach vorn.
- [ ] **macOS:** `.dmg` öffnen, App nach *Programme* ziehen. Blockiert macOS den Start:
      `xattr -dr com.apple.quarantine "/Applications/Atelier.app"`.
- [ ] **macOS [H]:** Taste im Code gedrückt halten wiederholt den Buchstaben, kein Akzent-Menü.
- [ ] **Linux:** AppImage **und** `.deb`. Im AppImage besonders: Git (Fetch), Language-Server,
      *Aus Git installieren* und Links im Browser öffnen. Programme, die die App startet, dürfen nicht
      die mitgelieferten Bibliotheken des AppImage laden (Zeichen dafür: `undefined symbol`).

Zurück zur alten Version: Atelier beenden, das letzte Release neu installieren, den App-Datenordner
umbenennen und die Sicherung an seine Stelle kopieren.

## 8. Aufräumen

Dev-App beenden. Danach nur diese Testordner löschen:

```sh
rm -rf ~/atelier-test
# macOS
rm -rf ~/Library/Application\ Support/com.marlonschmitz.openclaude.test
# Linux
rm -rf ~/.local/share/com.marlonschmitz.openclaude.test
```

Die Sicherung aus Abschnitt 7 erst löschen, wenn alles wieder stimmt.

## 9. Bericht

Ergebnis ins Brain (Tags `plan`, `test` und `macos` bzw. `linux`), nicht ins Repo:

```
System: macOS 26.1, M2 | Ubuntu 24.04, GNOME, Wayland, WebKitGTK 2.xx, NVIDIA ja/nein
Stand: <Commit>, Dev-App oder Installer

Fehler: <Abschnitt>: was getan, was erwartet, was passiert, Meldung im Wortlaut
Nicht geprüft: <Abschnitt>: warum
```

**Vor dem Merge behoben sein muss** alles aus Abschnitt 1 und 2, jeder Datenverlust (Abschnitt 3, 4)
und was das gebaute Programm am Starten hindert (Abschnitt 7). Reine Schönheitsfehler können warten.
