# Panels

Ein Panel ist ein Bereich im Editor. Du deklarierst es in `contributes.panels` und gibst mit
`ctx.panels.register` eine Funktion an, die es füllt.

```json
{
  "manifestVersion": 2,
  "id": "counter",
  "name": "Zähler",
  "version": "1.0.0",
  "engines": { "atelier": "^2.0.0" },
  "main": "main.js",
  "contributes": {
    "commands": [{ "id": "show", "title": "Zähler zeigen" }],
    "panels": [{ "id": "count", "title": "Zähler", "area": "right" }]
  }
}
```

```js
export function activate(ctx) {
  let clicks = 0; // im Modul merken, nicht im DOM

  ctx.commands.register("show", ({ project }) => ctx.panels.reveal("count", { project }));

  ctx.panels.register("count", (el) => {
    const button = document.createElement("button");
    button.className = ctx.ui.classes.button({ variant: "outline", size: "sm" });
    button.style.margin = "12px";
    const show = () => (button.textContent = `Geklickt: ${clicks}`);
    button.onclick = () => (clicks++, show());
    show();
    el.append(button);
    return () => button.remove();
  });
}
```

`area` ist `left`, `right`, `bottom` oder `editor` und gilt nur beim ersten Öffnen. Danach
entscheidet der Nutzer (*Einstellungen › Layout*).

`reveal` braucht ein Projekt mit offenem Editor. Ohne `project` gilt der sichtbare Editor; ist
keiner zu sehen, wirft der Aufruf *Kein Editor offen* (aus einem Befehl heraus als Meldung).

## Aufräumen

Die Funktion läuft **oft**: Liegt das Panel hinter einem anderen Tab, hängt die App es aus
und später neu ein. Darum:

- Gib eine Aufräumfunktion zurück. Die Funktion darf deshalb nicht `async` sein: Daten lädst du
  danach mit `.then(…)` und prüfst dort, ob das Panel inzwischen weg ist.
- Melde dort jedes `ctx.…onDid…` ab, das du im Panel angemeldet hast (`sub.dispose()`), sonst
  sammeln sich die Listener.
- Merke Zustand im Modul (bis zum Neuladen) oder in `ctx.storage.project()` (bleibt).

Die [Vorlage](template/main.js) macht genau das.

## Markdown anzeigen

Fremdes Markdown (z. B. eine README) zeigst du mit `ctx.ui.markdown`. Die App bereinigt es wie
ihre eigene Anzeige; eigenes `marked` oder ein Sanitizer sind nicht nötig.

```js
export function activate(ctx) {
  ctx.panels.register("preview", (el, { project }) => {
    const view = ctx.ui.markdown(el, ctx.editor.active()?.text() ?? "# Hallo", {
      root: project,
      onLink: (href) => ctx.ui.notify(decodeURI(href)),
    });
    return () => view.dispose();
  });
}
```

- `view.update(text, root)` tauscht den Inhalt; ohne `root` bleibt der bisherige Ordner.
- `root` ist der Ordner, gegen den relative Bildpfade gelten, meist der Ordner der Datei.
  Bilder mit `../` oder absolutem Pfad zeigt die App auch außerhalb des Projekts.
- Bilder aus dem Netz werden nicht geladen, sondern als Link angezeigt.
- `http`/`https`-Links öffnen im System-Browser. Relative Links gehen an `onLink`, ohne
  `onLink` tun sie nichts. Anker (`#…`) und andere Links tun nichts.
- Abstände und Scrollen regelst du an `el`.
- `view.dispose()` entfernt auch den Inhalt.

Eine ganze Vorschau baut das [Tutorial](tutorial-markdown.md).

## Aussehen

- Abstände setzt du selbst, das Panel hat keine.
- `ctx.ui.classes.button` bricht nicht um. Für Listen mit langen Zeilen setzt du am Button
  `overflow: hidden` und `text-overflow: ellipsis`, dazu `title` mit dem ganzen Text.
- Fertige Klassen gibt es nur drei: `ctx.ui.classes.button(…)`, `ctx.ui.classes.input` und
  `ctx.ui.classes.paneBar` (Kopfleiste). `button` ist eine Funktion, `input` und `paneBar` sind
  Zeichenketten. Eigene Tailwind-Klassen wirken nicht zuverlässig.
- Farben nimmst du aus dem Theme: `var(--foreground)`, `var(--muted-foreground)`,
  `var(--primary)`, `var(--border)`, `var(--card)`. Dann passt das Panel zu hell und dunkel.
  Alle Namen stehen als `DesignToken` in der
  [atelier-editor.d.ts](../../src/lib/plugins/atelier-editor.d.ts).
- Fremden Text (Dateinamen, Dateiinhalte) nie mit `innerHTML` einsetzen, sondern mit
  `textContent`, Markdown mit `ctx.ui.markdown`. Sonst läuft darin versteckter Code mit allen
  Rechten der App.
