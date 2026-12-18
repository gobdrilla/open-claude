<script module lang="ts">
  import { invoke } from "@tauri-apps/api/core";
  // Pfad -> data:-URL; beim Streamen rendert der Text staendig neu, die Datei wird trotzdem nur einmal gelesen.
  const local = new Map<string, Promise<string>>();
</script>

<script lang="ts">
  import { marked } from "marked";
  import DOMPurify from "dompurify";
  import { forge } from "$lib/git";

  /** base: Seite, gegen die relative Links aufgeloest werden (z. B. Release-URL). size: Schriftgroesse (Tailwind).
   *  root: Ordner, gegen den relative Bildpfade aufgeloest werden (Projekt der Sitzung). */
  let {
    text,
    base,
    root,
    onerror,
    size = "text-meta",
  }: { text: string; base?: string; root?: string; onerror?: (e: string) => void; size?: string } = $props();

  // Fremdes Markdown: ohne DOMPurify waere {@html} XSS mit Zugriff auf alle Tauri-Commands.
  const html = $derived(render(marked.parse(text, { gfm: true, breaks: true, async: false })));

  function render(raw: string): string {
    if (base) return DOMPurify.sanitize(raw);
    // RETURN_DOM: der Baum liegt in einem inerten Dokument (laedt nichts) und wird nur einmal serialisiert.
    const body = DOMPurify.sanitize(raw, { RETURN_DOM: true }) as HTMLElement;
    offline(body);
    return body.innerHTML;
  }

  /** Wuerde der Browser das von ausserhalb laden? Per Aufloesung statt Muster ("/\host", "https:host", Steuerzeichen
   *  vorne ...). Erlaubt sind nur eigener Origin, data: und blob:; "\\host\x" wird unter Windows file://host (SMB) und
   *  ist damit fremd, ebenso alles, was sich nicht aufloesen laesst. Ausnahme: Laufwerkspfade (C:\..., file:///C:/...),
   *  die der $effect unten ueber fs_image laedt (Rust nimmt nur lokale Laufwerke). */
  function remote(v: string): boolean {
    if (/^\s*(file:\/\/\/)?[A-Za-z]:[\\/]/i.test(v)) return false;
    try {
      const u = new URL(v, document.baseURI);
      if (u.protocol === "data:" || u.protocol === "blob:") return false;
      return !((u.protocol === "http:" || u.protocol === "https:") && u.host === location.host);
    } catch {
      return true;
    }
  }

  const URL_ATTRS = ["src", "href", "xlink:href", "poster", "srcset", "background", "data", "action", "formaction"];
  /** Ohne base (Ausgaben von Claude und Agenten): nichts von fremden Servern laden. Eine Prompt-Injection koennte sonst Daten
   *  in einer Bild-URL hinausschicken. Bilder, Videos und Audio mit fremder Quelle werden Links, Stil-URLs und andere
   *  Quellen fallen weg; Links (a href) bleiben, Klicks oeffnet der System-Browser. Mit base (Release-Notes der Forge)
   *  bleibt alles, wie es ist. */
  function offline(body: HTMLElement) {
    const doc = body.ownerDocument;
    const link = (url: string, label: string | null) => {
      const a = doc.createElement("a");
      a.setAttribute("href", url);
      // Die Adresse sichtbar: so faellt auf, wohin ein Bild Daten schicken wollte.
      a.textContent = label ? `${label}: ${url}` : url;
      return a;
    };
    for (const s of body.querySelectorAll("style")) s.remove();
    for (const el of [...body.querySelectorAll("*")]) {
      if (!el.isConnected) continue;
      el.removeAttribute("style");
      // SVG: fill, filter, mask, clip-path, marker-*, stroke ... mit url(...) ausser Verweisen ins eigene Dokument (#id).
      for (const a of [...el.attributes]) if (/url\s*\(\s*(?!['"]?\s*#)/i.test(a.value)) el.removeAttribute(a.name);
      const name = el.localName;
      if (["img", "video", "audio"].includes(name)) {
        // Medien samt <source>/<track>: jede fremde Quelle als Link statt des Elements.
        const urls = [el, ...el.querySelectorAll("source, track")].flatMap((m) =>
          ["src", "poster"].map((a) => m.getAttribute(a)).filter((v): v is string => v !== null && remote(v)),
        );
        if (urls.length) {
          const label = el.getAttribute("alt") || (name === "img" ? null : name);
          el.replaceWith(...urls.flatMap((u) => [link(u, label), doc.createTextNode(" ")]));
          continue;
        }
      }
      for (const a of URL_ATTRS) {
        const v = el.getAttribute(a);
        if (v === null || (name === "a" && a === "href")) continue;
        // srcset ist eine Liste, die keiner einzeln prueft: weg.
        if (a === "srcset" || remote(v)) el.removeAttribute(a);
      }
    }
  }

  // Claude verlinkt Bilder als lokale Pfade (/Users/..., C:\..., file://, out/x.png); die WebView kann die nicht laden.
  let el: HTMLDivElement;
  $effect(() => {
    void html;
    if (base) return;
    for (const img of el.querySelectorAll("img")) {
      // file:///C:/x -> C:/x, file:///Users/x -> /Users/x
      const src = (img.getAttribute("src") ?? "").replace(/^file:\/\/(\/(?=[A-Za-z]:))?/, "");
      let path: string;
      try {
        path = decodeURI(src);
      } catch {
        continue;
      }
      // Relativ (ohne Schema wie https:/data:) gegen root, absolut direkt.
      // "/\host" und "\\host" sind UNC: Windows verbaende sich per SMB (NTLM-Hash geht raus), Rust lehnt das ohnehin ab.
      if (!/^(\/(?![\/\\])|[A-Za-z]:[\\/])/.test(path)) {
        if (!root || /^([a-z][\w+.-]*:|[\/\\]{2})/i.test(path)) continue;
        path = `${root.replace(/[\\/]+$/, "")}/${path}`;
      }
      // Fehlschlag nicht merken: das Bild entsteht evtl. erst noch.
      if (!local.has(path)) local.set(path, invoke<string>("fs_image", { path }).catch((e) => (local.delete(path), Promise.reject(e))));
      local.get(path)!.then((u) => (img.src = u)).catch(() => {});
    }
  });

  // Links nie in der App-Webview navigieren, sondern im System-Browser oeffnen.
  function click(e: MouseEvent) {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    let url: string;
    try {
      url = new URL(href, base).href;
    } catch {
      return;
    }
    forge.openUrl(url).catch((err) => onerror?.(String(err)));
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div bind:this={el} class="md {size} break-words select-text" onclick={click}>{@html html}</div>

<style>
  .md :global(:where(h1, h2, h3, h4, h5, h6)) {
    font-weight: 600;
    margin: 0.9em 0 0.4em;
  }
  .md :global(h1) { font-size: 1.4em; }
  .md :global(h2) { font-size: 1.25em; }
  .md :global(h3) { font-size: 1.1em; }
  .md :global(:where(h1, h2)) {
    border-bottom: 1px solid var(--border);
    padding-bottom: 0.2em;
  }
  .md :global(:where(p, ul, ol, pre, blockquote, table)) { margin: 0.5em 0; }
  .md :global(:first-child) { margin-top: 0; }
  .md :global(ul) { list-style: disc; padding-left: 1.5em; }
  .md :global(ol) { list-style: decimal; padding-left: 1.5em; }
  .md :global(li > :where(ul, ol)) { margin: 0.1em 0; }
  .md :global(a) { color: var(--primary); text-decoration: underline; cursor: pointer; }
  .md :global(code) {
    font-family: var(--font-mono, ui-monospace, monospace);
    background: var(--muted);
    border-radius: 3px;
    padding: 0.1em 0.3em;
  }
  .md :global(pre) {
    background: var(--muted);
    border-radius: 4px;
    padding: 0.6em 0.8em;
    overflow-x: auto;
  }
  .md :global(pre code) { background: none; padding: 0; }
  .md :global(blockquote) {
    border-left: 3px solid var(--border);
    padding-left: 0.8em;
    color: var(--muted-foreground);
  }
  .md :global(table) { border-collapse: collapse; }
  .md :global(:where(th, td)) { border: 1px solid var(--border); padding: 0.2em 0.5em; }
  .md :global(hr) { border-color: var(--border); margin: 0.8em 0; }
  .md :global(img) { max-width: 100%; }
  .md :global(input[type="checkbox"]) { margin-right: 0.3em; }
</style>
