# Tutorial: Markdown-Vorschau

In sechs Schritten baust du ein Panel, das die aktive Markdown-Datei neben dem Editor zeigt. Nach
jedem Schritt läuft die Erweiterung. Der fertige Ordner liegt unter
[examples/markdown-preview](examples/markdown-preview/main.js).

Grundlagen (*Aus Ordner entwickeln*, Befehlspalette, Fehler finden) stehen in
[quickstart.md](quickstart.md).

## 1. Ordner und Manifest

Lege einen neuen, leeren Ordner an, zum Beispiel `C:\Dev\markdown-vorschau`, und darin
`manifest.json`:

```json
{
  "manifestVersion": 2,
  "id": "md-preview",
  "name": "Markdown-Vorschau",
  "version": "1.0.0",
  "description": "Zeigt die aktive Markdown-Datei neben dem Editor.",
  "engines": { "atelier": "^2.0.0" },
  "main": "main.js",
  "contributes": {
    "commands": [{ "id": "show", "title": "Markdown-Vorschau zeigen" }],
    "keybindings": [{ "command": "show", "key": "Mod+Shift+D" }],
    "panels": [{ "id": "preview", "title": "Vorschau" }]
  }
}
```

Es meldet einen Befehl, sein Kürzel und ein Panel an. `Mod` ist Strg (macOS Cmd). `Mod+Shift+V`
und andere Kürzel zum Kopieren und Einfügen lehnt die App ab. Daneben kommt `main.js`, zunächst leer:

```js
export function activate(ctx) {}
```

Für Hilfe beim Tippen kopierst du `atelier-editor.d.ts` und `jsconfig.json` aus der
[Vorlage](template) dazu. Nötig ist das nicht.

**Prüfen:** *Einstellungen › Erweiterungen › Ordner prüfen …* meldet *Keine Probleme*.

## 2. Das Panel

Ersetze `main.js`:

```js
export function activate(ctx) {
  ctx.commands.register("show", ({ project }) => ctx.panels.reveal("preview", { project }));

  ctx.panels.register("preview", (el) => {
    const p = document.createElement("p");
    p.textContent = "Hier kommt die Vorschau.";
    p.style.padding = "12px";
    el.append(p);
    return () => p.remove();
  });
}
```

Wähle den Ordner mit *Aus Ordner entwickeln*, klicke *Entwickeln* und **schalte die Erweiterung ein**.

**Prüfen:** Öffne ein Projekt im Editor und drücke `Strg` + `Umschalt` + `D` (macOS `Cmd`). Rechts
erscheint *Vorschau* mit deinem Satz. Der Befehl *Markdown-Vorschau zeigen* in der Palette tut
dasselbe.

## 3. Den Text anzeigen

`ctx.ui.markdown` zeigt Markdown so sicher an wie die App selbst. Setze nie eigenes HTML aus
einer fremden Datei mit `innerHTML` ein. Ersetze in `main.js` den ganzen Block
`ctx.panels.register(…)`:

```js
  ctx.panels.register("preview", (el) => {
    el.style.cssText = "height: 100%; overflow: auto; padding: 12px";
    const doc = ctx.editor.active();
    const view = ctx.ui.markdown(el, doc?.text() ?? "Öffne eine Markdown-Datei.");
    return () => view.dispose();
  });
```

**Prüfen:** Öffne eine `.md`-Datei, schließe das Panel und rufe den Befehl erneut auf. Du siehst
die Datei gesetzt. Beim Tippen ändert sich noch nichts.

## 4. Mitlaufen

Jetzt folgt das Panel dem Editor. Dafür merkst du dir je Projekt den letzten Stand. Setze diesen
Speicher direkt über `ctx.commands.register`:

```js
  // Je Projekt der letzte Stand: er bleibt bei anderen Dateien und wenn die App das Panel neu einhängt.
  const shown = new Map();
```

Dann ersetze den Block `ctx.panels.register(…)` noch einmal:

```js
  ctx.panels.register("preview", (el, { project }) => {
    el.style.cssText = "height: 100%; overflow: auto; padding: 12px";
    const view = ctx.ui.markdown(el, "");
    const show = () => {
      // active() gehört zum sichtbaren Editor, der kann ein anderes Projekt zeigen.
      const doc = ctx.editor.active();
      if (doc?.project === project && doc.languageId === "markdown") shown.set(project, { path: doc.path, text: doc.text() });
      view.update(shown.get(project)?.text ?? "Öffne eine Markdown-Datei.");
    };
    let timer = 0;
    const later = () => {
      clearTimeout(timer);
      timer = window.setTimeout(show, 200);
    };
    const subs = [ctx.editor.onDidChangeActive(later), ctx.editor.onDidChange(later)];
    show();
    return () => {
      clearTimeout(timer);
      subs.forEach((sub) => sub.dispose());
      view.dispose();
    };
  });
```

- Beim Tippen meldet die App jede Änderung. 200 ms zu warten genügt.
- Ist keine Markdown-Datei aktiv, bleibt die letzte Ansicht stehen. Auch nach dem Schließen der
  Datei, denn gemerkt ist der Text, nicht das Dokument.
- Die Aufräumfunktion meldet alles ab, siehe [panels.md](panels.md#aufräumen).

**Prüfen:** Tippe in der `.md`-Datei, wechsle zu einer anderen Datei und zurück.

## 5. Bilder und Links

Noch fehlen relative Bilder und relative Links. Dafür bekommt `view.update` den Ordner der Datei
und `ctx.ui.markdown` eine Funktion `onLink`. Das ist die ganze `main.js`:

```js
/** @param {import("./atelier-editor").Context} ctx */
export function activate(ctx) {
  // Je Projekt der letzte Stand: er bleibt bei anderen Dateien und wenn die App das Panel neu einhängt.
  /** @type {Map<string, { path: string, text: string }>} */
  const shown = new Map();

  ctx.commands.register("show", ({ project }) => ctx.panels.reveal("preview", { project }));

  ctx.panels.register("preview", (el, { project }) => {
    el.style.cssText = "height: 100%; overflow: auto; padding: 12px";
    const view = ctx.ui.markdown(el, "", { onLink: (href) => follow(project, href) });
    const show = () => {
      // active() gehört zum sichtbaren Editor, der kann ein anderes Projekt zeigen.
      const doc = ctx.editor.active();
      if (doc?.project === project && doc.languageId === "markdown") shown.set(project, { path: doc.path, text: doc.text() });
      const now = shown.get(project);
      // Der zweite Wert ist der Ordner der Datei: dagegen gelten relative Bildpfade.
      view.update(now?.text ?? "Öffne eine Markdown-Datei.", `${project}/${resolveLink(now?.path ?? "", ".")}`);
    };
    let timer = 0;
    const later = () => {
      clearTimeout(timer);
      timer = window.setTimeout(show, 200);
    };
    const subs = [ctx.editor.onDidChangeActive(later), ctx.editor.onDidChange(later)];
    show();
    return () => {
      clearTimeout(timer);
      subs.forEach((sub) => sub.dispose());
      view.dispose();
    };
  });

  /** @param {string} project @param {string} href */
  async function follow(project, href) {
    let path = resolveLink(shown.get(project)?.path ?? "", href);
    if (path === null) return ctx.ui.notify("Der Link führt aus dem Projekt heraus.", "warning");
    try {
      let info = await ctx.fs.stat(path, { project });
      if (info?.dir) {
        path = path ? `${path}/README.md` : "README.md";
        info = await ctx.fs.stat(path, { project });
      }
      if (!info) return ctx.ui.notify(`Nicht gefunden: ${path}`, "warning");
      await ctx.editor.open(path, { project });
    } catch (e) {
      ctx.ui.notify(String(e), "warning");
    }
  }
}

/**
 * Relativer Link aus der Datei `from` als Pfad im Projekt; null: er führt hinaus. "/x" gilt ab dem Projektordner.
 * @param {string} from
 * @param {string} href wie im Dokument, also URL-kodiert
 */
export function resolveLink(from, href) {
  let link = href.split(/[?#]/)[0];
  try {
    link = decodeURIComponent(link);
  } catch {
    // Ein einzelnes "%" im Namen: so lassen.
  }
  link = link.replaceAll("\\", "/");
  if (!link) return from;
  const parts = link.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of link.split("/")) {
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}
```

- Relative Bildpfade wie `logo.png` gelten ab dem Ordner der Datei. Ein Pfad mit `/` vorne gilt bei
  Bildern **nicht** ab dem Projektordner.
- `onLink` bekommt nur relative Links, und zwar wie im Dokument: `%20` statt Leerzeichen, samt
  `#…`. `resolveLink` macht daraus einen Pfad im Projekt.
- `ctx.fs.stat` sagt vor dem Öffnen, ob es das Ziel gibt. Bei einem Ordner öffnet sich dessen
  `README.md`.
- `http`- und `https`-Links öffnet die App selbst im Browser. Anker (`#…`) tun nichts.

**Prüfen:** Ein Bild neben der Datei erscheint, ein Klick auf einen Link zu `andere.md` öffnet die
Datei, ein Link auf eine fehlende Datei meldet das oben in der Leiste.

## 6. Abschluss

Schalte die Erweiterung unter *Installiert* aus: Das Panel verschwindet. Nach dem Einschalten ist
es wieder da. Beende die App und starte sie neu: Die Erweiterung bleibt installiert. *Entwickeln*
ist dann zu Ende, spätere Änderungen wirken erst nach erneutem *Aus Ordner entwickeln*.

Weiter geht es mit [publishing.md](publishing.md), wenn du sie weitergeben willst.
