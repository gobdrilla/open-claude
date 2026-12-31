<script lang="ts" module>
  // Sichtbarer Text je Terminal-id, fuer Panels, die claudes Zustand am Bildschirm erkennen muessen.
  export const screens = new Map<string, () => string>();
</script>

<script lang="ts">
  import { onMount, onDestroy, untrack } from "svelte";
  import { Channel, invoke } from "@tauri-apps/api/core";
  import { listen, type UnlistenFn } from "@tauri-apps/api/event";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { Terminal } from "@xterm/xterm";
  import { FitAddon } from "@xterm/addon-fit";
  import { Unicode11Addon } from "@xterm/addon-unicode11";
  import { WebglAddon } from "@xterm/addon-webgl";
  import { SerializeAddon } from "@xterm/addon-serialize";
  import "@xterm/xterm/css/xterm.css";
  import ClaudeLoader from "./ClaudeLoader.svelte";
  import { evenCell } from "$lib/termcell";
  import { theme } from "$lib/theme.svelte";
  import { terminal } from "$lib/themes.svelte";
  import { DARK, LIGHT, LINKS, clipboardKey, fixDim, look, windowsPty } from "$lib/termtheme";
  import { effortOf, modeOf } from "$lib/claudemode";
  import { pasted } from "$lib/pasteimg.svelte";
  import { keep, pathHits } from "$lib/termlinks";
  import { abs, cite, rel } from "$lib/editor.logic";
  import { sendTo } from "$lib/ide.svelte";
  import { ContextMenu } from "bits-ui";
  import { ContextItem, menuContent } from "$lib/atelier-ui";
  import { shares } from "$lib/share.svelte";
  import { t } from "$lib/i18n";
  import { keyCmd } from "$lib/keys.svelte";

  let {
    id,
    cwd,
    dirs = [],
    visible,
    onexit,
    onmode,
    oneffort,
    onfile,
    guest,
    onguest,
    resume,
    startMode,
  }: {
    id: string;
    cwd: string;
    dirs?: string[];
    /** Earlier session to continue (claude --resume), from the Verlauf panel. */
    resume?: string;
    /** Permission mode claude starts in (bypassPermissions, dontAsk), from a restart in ClaudeBar. */
    startMode?: string;
    visible: boolean;
    onexit: () => void;
    onmode?: (mode: string) => void;
    /** Denk-Stufe aus dem Hinweis "◐ medium · /effort" ueber der Eingabe. */
    oneffort?: (effort: string) => void;
    /** Klick auf einen Dateipfad im Output; path relativ zu cwd, line/col ab 1. */
    onfile?: (path: string, line?: number, col?: number) => void;
    /** Einladung: Gast-Sitzung, claude laeuft beim Host (share.rs). */
    guest?: string;
    /** Gast verbunden; cwd des Hosts. */
    onguest?: (cwd: string) => void;
  } = $props();

  let el: HTMLDivElement;
  // Terminal-Auswahl beim letzten Rechtsklick, fuer "An Claude"
  let cited = $state("");
  let term: Terminal | undefined;
  const fit = new FitAddon();
  // Host: Bildschirm fuer neu beigetretene Gaeste
  const ser = new SerializeAddon();
  // Gast: darf beim Host tippen
  let writable = $state(false);
  // Zuletzt an die PTY gemeldete Groesse; leer bis pty_open durch ist.
  let sent = "";
  // Gast: Rastergroesse des Hosts (PTY hat nur eine)
  let host: { cols: number; rows: number } | undefined;
  let unlisten: Promise<UnlistenFn>[] = [];
  const out = new Channel<ArrayBuffer>();
  // Unmount vor pty_open-Antwort: sonst bliebe eine PTY ohne UI zurueck.
  let dead = false;
  // claude braucht ~2 s bis zur ersten Ausgabe; solange laufen die Clawds.
  let booting = $state(true);
  // claude mit theme "auto" meldet sich per DECSET 2031 fuer Farbschema-Meldungen an (xterm.js kennt den Modus nicht).
  let notify = false;
  // Ohne notify bleiben xterm und claude in den Startfarben; die Karte wuerde aber mit dem App-Theme umfaerben
  // (heller Text auf hell). Dann deckend in der Start-Hintergrundfarbe.
  const startDark = theme.dark;
  const fixedBg = $derived(!notify && theme.dark !== startDark ? (startDark ? DARK : LIGHT).background.slice(0, 7) : undefined);

  // Zeilenhoehe und Zeichenabstand fuer den DOM-Renderer; WebGL rundet den Abstand auf ganze Geraetepixel.
  // A guest keeps 1.2: its view shrinks to the host's rows, a wide line height would push them out of the card.
  const base = { lineHeight: untrack(() => guest) ? 1.2 : terminal.font.lineHeight, letterSpacing: 0.3 };
  let webgl = false;

  // WebGL zeichnet Block- und Quadrantenzeichen in Achteln der Zelle. Bei ungerader Zellgroesse in
  // Geraetepixeln (haengt an Zoom mal Bildschirmskalierung) liegen die Kanten auf halben Pixeln:
  // Haarlinien im Logo, etwa ueber den Augen. Darum die Zelle je DPR auf gerade Pixel bringen.
  function snap() {
    if (!term || !webgl) return;
    // Private API wie im FitAddon; die Zeichengroesse gibt xterm nicht oeffentlich heraus.
    const cs = (term as any)._core?._charSizeService;
    if (cs?.width) Object.assign(term.options, evenCell(cs.width, cs.height, devicePixelRatio, base.lineHeight));
  }

  // Der DOM-Renderer nimmt Block- und Linienzeichen aus der Schrift: Logo mit Luecken,
  // Trennlinien mit Zacken (Windows). WebGL zeichnet sie selbst, zellfuellend.
  // WebKit haelt nur 16 WebGL-Kontexte je Seite; bei vielen Sitzungen verliert die aelteste ihren,
  // darum holt ein Terminal ihn beim Sichtbarwerden zurueck.
  // Linux (WebKitGTK): der WebGL-Canvas wird skaliert, Text verpixelt; DOM-Text bleibt scharf, Logo dafuer mit Luecken.
  const linux = !navigator.userAgent.includes("Windows") && !navigator.userAgent.includes("Mac");
  function loadGl() {
    if (!term || webgl || linux) return;
    const t = term;
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => {
        gl.dispose();
        webgl = false;
        Object.assign(t.options, base);
      });
      t.loadAddon(gl);
      // The atlas may not exist yet: then patch when it is created.
      if (fixDim(gl)) t.clearTextureAtlas();
      else gl.onChangeTextureAtlas(() => fixDim(gl) && t.clearTextureAtlas());
      webgl = true;
    } catch {
      // Kein WebGL2: DOM-Renderer bleibt.
    }
  }

  // xterm 6.0 loses the end of the buffer or the scrollbar position when size or cell height change, above all while
  // the terminal is hidden (private API, Viewport.ts):
  // 1. _sync sets the scrollbar while the paused renderer still has the old height; the clamped position comes back
  //    as a user scroll and moves the view up. A sync must never move the buffer.
  // 2. It skips the scrollbar when the line equals its last one: old pixels stay and the next scroll event jumps
  //    there. Forgetting that value after the next render (renderer is up to date then) makes it set them again.
  let resync = false;
  function guardScroll(t: Terminal) {
    const v = (t as any)._core?._viewport;
    // Umbenannt in einer neuen Version: dann ohne diesen Schutz, das Terminal selbst geht weiter.
    if (!v?._sync || !v.queueSync) return;
    const sync = v._sync.bind(v);
    v._sync = (ydisp?: number) => {
      const was = v._isHandlingScroll;
      v._isHandlingScroll = true;
      sync(ydisp);
      v._isHandlingScroll = was;
    };
    t.onRender(() => {
      if (!resync) return;
      resync = false;
      v._latestYDisp = undefined;
      v.queueSync();
    });
  }

  // FitAddon zieht immer 14 px fuer die Scrollbar ab, die unten per CSS ausgeblendet ist: rechts blieb ein leerer Streifen.
  function fitFull() {
    const t = term;
    const p = fit.proposeDimensions();
    if (!t || !p) return;
    const cell: number | undefined = (t as any)._core?._renderService?.dimensions?.css?.cell?.width;
    const cols = cell ? Math.max(2, Math.floor(el.clientWidth / cell)) : p.cols;
    if (cols !== t.cols || p.rows !== t.rows) t.resize(cols, p.rows);
  }

  function refit() {
    // Versteckt liefert der Container 0x0 und wuerde die PTY auf 0 Spalten setzen.
    if (!term || !visible || !el.clientWidth || !el.clientHeight) return;
    snap();
    // Gast: Groesse gibt der Host vor (share-size), das PTY hat nur eine. Schrift so skalieren, dass sein Raster passt.
    if (guest) return fitGuest();
    fitFull();
    resync = true;
    const size = `${term.cols}x${term.rows}`;
    if (!sent || size === sent) return;
    sent = size;
    invoke("pty_resize", { id, cols: term.cols, rows: term.rows }).catch(() => {});
  }

  function fitGuest() {
    if (!term || !host || !visible || !el.clientWidth) return;
    const t = term;
    const { cols, rows } = host;
    const size = (px: number) => {
      t.options.fontSize = px;
      snap();
      return fit.proposeDimensions();
    };
    let px = terminal.font.fontSize;
    let p = size(px);
    if (p && (p.cols < cols || p.rows < rows)) p = size((px = Math.max(6, Math.floor(2 * px * Math.min(p.cols / cols, p.rows / rows)) / 2)));
    // letterSpacing und gerade Zellen skalieren nicht mit: Rest in halben Punkten
    while (p && (p.cols < cols || p.rows < rows) && px > 6) p = size((px -= 0.5));
    t.resize(cols, rows);
    resync = true;
  }

  // Tauri faengt Datei-Drops ab (kein HTML-drop), darum der Webview-Event. Pfade fuer die Shell quoten.
  const win = navigator.userAgent.includes("Windows");
  const mac = navigator.userAgent.includes("Mac");
  const quote = (p: string) => (win ? `"${p}"` : `'${p.replaceAll("'", "'\\''")}'`);

  // Eingefuegtes Bild selbst merken: claude legt es erst beim Absenden ins Transkript.
  // Das hoechste "[Image #n]" im Output kurz danach ist das neue (claude zaehlt nur hoch).
  let pend: { url: string; at: number } | null = null;
  const dec = new TextDecoder();
  function grab(img: Blob | null | undefined) {
    if (!img?.type.startsWith("image/")) return;
    pend = { url: URL.createObjectURL(img), at: Date.now() };
    // Gast: claude beim Host kaeme nur an dessen Zwischenablage, darum das Bild selbst hinschicken.
    if (guest)
      img.arrayBuffer().then((b) => invoke("share_image", new Uint8Array(b), { headers: { id } })).catch((e) => term?.write(`\r\n\x1b[31m${e}\x1b[0m\r\n`));
  }
  function claim(bytes: Uint8Array) {
    if (!pend) return;
    if (Date.now() - pend.at > 5000) return void (URL.revokeObjectURL(pend.url), (pend = null));
    const ns = [...dec.decode(bytes, { stream: true }).matchAll(/\[Image #(\d+)\]/g)].map((m) => Number(m[1]));
    if (!ns.length) return;
    const n = Math.max(...ns);
    // Nach /clear zaehlt claude neu: alte Blob-URL zu gleichem n sonst nie freigegeben.
    const old = pasted.local[id]?.[n];
    if (old) URL.revokeObjectURL(old.url);
    pasted.local[id] ??= {};
    pasted.local[id][n] = pend;
    pend = null;
  }
  async function grabClipboard() {
    try {
      for (const it of await navigator.clipboard.read()) {
        const type = it.types.find((t) => t.startsWith("image/"));
        if (type) return grab(await it.getType(type));
      }
    } catch {}
  }

  function onKeyEvent(e: KeyboardEvent) {
    if (e.type !== "keydown") return true;
    // Strg+1/2/3 and Strg+Umschalt+E never get here: the app takes them in the capture phase (+page.svelte).
    // "Zurueck zu den Projekten" (Standard Umschalt+Esc, Strg+Umschalt+W) gehoert der App; einfaches Esc bleibt bei claude.
    // false = xterm ignoriert das Event, es blubbert zum App-Handler am window.
    if (keyCmd(e, "app") === "view.back") return false;
    if (!e.ctrlKey) return true;
    const key = e.key.toLowerCase();
    // Linux: WebKitGTK lehnt clipboard.readText() ab. Strg+(Umschalt+)V als natives Einfuegen durchlassen,
    // xterm nimmt den Text aus dem paste-Event (wie Cmd+V am Mac), statt ^V an die Shell zu schicken.
    if (linux && key === "v" && !e.altKey) return false;
    // Gast: leeres Einfuegen liesse claude beim Host dessen Zwischenablage lesen.
    const t = term!;
    const target = guest ? { hasSelection: () => t.hasSelection(), getSelection: () => t.getSelection(), clearSelection: () => t.clearSelection(), paste: (s: string) => s && t.paste(s) } : t;
    return !clipboardKey(target, e, mac, grabClipboard);
  }

  onMount(() => {
    // Output roh ueber einen Kanal (Events kaemen als JSON-Zahlenliste per eval, viel langsamer).
    out.onmessage = (buf) => {
      const b = new Uint8Array(buf);
      term?.write(b);
      claim(b);
    };
    // Exit-Listener vor pty_open, damit ein sofortiges Ende nicht verloren geht.
    unlisten = [
      listen(`pty-exit:${id}`, () => onexit()),
      // Host: ein Gast kam dazu, er bekommt den aktuellen Bildschirm (Reset vorn, siehe share_snapshot).
      listen<{ guests: number; joined: boolean }>(`share:${id}`, (e) => {
        if (shares[id]) shares[id].guests = e.payload.guests;
        if (e.payload.joined && term) invoke("share_snapshot", { id, data: "\x1bc" + ser.serialize({ scrollback: 1000 }) }).catch(() => {});
      }),
      listen<{ cols: number; rows: number }>(`share-size:${id}`, (e) => ((host = e.payload), fitGuest())),
      listen<boolean>(`share-write:${id}`, (e) => (writable = e.payload)),
      getCurrentWebview().onDragDropEvent((e) => {
        // visible kennt nur den aktiven Tab; in Editor-/Git-Ansicht ist ein Elternteil hidden (offsetParent null).
        // Gast: Pfade gibt es beim Host nicht.
        if (guest || e.payload.type !== "drop" || !visible || !el.offsetParent || !e.payload.paths.length) return;
        term?.paste(e.payload.paths.map(quote).join(" ") + " ");
        term?.focus();
      }),
    ];
    // Farben aus der App; Hintergrund dunkel transparent (kommt von der Karte), hell deckend (look()).
    const t = new Terminal({
      // fuer das Unicode11-Addon
      allowProposedApi: true,
      cursorBlink: true,
      cursorStyle: "bar",
      // Unfokussiert sonst ein Umriss-Kasten ueber dem Zeichen (v. a. auf dem Mac auffaellig).
      cursorInactiveStyle: "none",
      linkHandler: LINKS,
      ...terminal.font,
      ...base,
      scrollback: 10000,
      smoothScrollDuration: 90,
      drawBoldTextInBrightColors: false,
      // Live-Wechsel nur, wenn claude mitzieht (notify), sonst bliebe sein Text in den alten Farben unlesbar.
      ...look(theme.dark),
    });
    term = t;
    windowsPty().then((p) => p && (t.options.windowsPty = p));
    screens.set(id, () => {
      const b = t.buffer.active;
      return Array.from({ length: t.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) ?? "").join("\n");
    });
    t.loadAddon(fit);
    t.loadAddon(ser);
    // Zeichenbreiten wie claude (Emoji = 2 Zellen); mit dem Standard (Unicode 6) verrutschen Teil-Neuzeichnungen
    // nach einem Emoji um eine Spalte und lassen alte Zeichen stehen ("💡nAAktivitaet").
    t.loadAddon(new Unicode11Addon());
    t.unicode.activeVersion = "11";
    // "[Image #n]" aus claudes Eingabe-Echo: Klick zeigt das eingefuegte Bild im Aktivitaets-Panel.
    t.registerLinkProvider({
      provideLinks: (y, cb) => {
        const line = t.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        const links = [...line.matchAll(/\[Image #(\d+)\]/g)].map((m) => ({
          text: m[0],
          range: { start: { x: m.index + 1, y }, end: { x: m.index + m[0].length, y } },
          activate: () => {
            pasted.req = { id, n: Number(m[1]) };
          },
        }));
        cb(links.length ? links : undefined);
      },
    });
    // Dateipfade aus claudes Ausgabe ("src/a.ts:42", ganze Pfadzeilen auch mit Leerzeichen), nur existierende.
    // Klick: Datei im Projekt oeffnet den Editor, alles andere zeigt der Finder/Explorer.
    // shortcut: Spalte = Zeichenindex, bei CJK-Zeichen davor verrutscht der Link; umgebrochene Pfade zaehlen nicht.
    t.registerLinkProvider({
      provideLinks: (y, cb) => {
        const line = t.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        const hits = guest ? [] : pathHits(line);
        if (!hits.length) return cb(undefined);
        const paths = hits.map((h) => (/^([\\/~]|[A-Za-z]:)/.test(h.path) ? h.path : abs(cwd, h.path)));
        invoke<([string, boolean] | null)[]>("path_kinds", { paths })
          .then((kinds) => {
            const found = keep(hits.flatMap((h, i) => (kinds[i] ? [{ ...h, full: kinds[i][0], dir: kinds[i][1] }] : [])));
            const links = found.map((h) => ({
              text: line.slice(h.start, h.end),
              range: { start: { x: h.start + 1, y }, end: { x: h.end, y } },
              activate: () => {
                const r = rel(cwd, h.full);
                if (!h.dir && onfile && !/^([\\/]|[A-Za-z]:)/.test(r)) onfile(r, h.line, h.col);
                else invoke("reveal", { path: h.full }).catch(() => {});
              },
            }));
            cb(links.length ? links : undefined);
          })
          .catch(() => cb(undefined));
      },
    });
    t.open(el);
    guardScroll(t);
    // scripts/ui.mjs reads and types into terminals without focus.
    if (import.meta.env.DEV) Object.assign(el, { xterm: t });
    // Cmd+V: Bilddaten liegen nur im paste-Event, claude holt sich das Bild selbst aus der Zwischenablage.
    el.addEventListener(
      "paste",
      (e) => {
        grab([...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith("image/"))?.getAsFile());
        // Gast: ohne Text nichts an xterm, siehe onKeyEvent.
        if (guest && !e.clipboardData?.getData("text/plain")) e.stopPropagation(), e.preventDefault();
      },
      true,
    );
    loadGl();
    snap();
    fitFull();
    // Anderer Monitor/andere Skalierung bei gleicher Fenstergroesse: kein ResizeObserver, aber neue DPR.
    // Nach open() angemeldet, also nach xterms eigenem Listener (misst neu); endet mit dem Terminal.
    (t as any)._core?._coreBrowserService?.onDprChange(refit);
    t.attachCustomKeyEventHandler(onKeyEvent);
    // Trackpad unter macOS: Im Verlauf teilt xterms Scrollable die Deltas und glaettet je nach
    // Heuristik, fuer Maus-Apps/Alt-Screen drosselt xterm Deltas < 50 px auf 30 %. Langsam wischen
    // kriecht, schnell rast. Darum selbst: Verlauf 1:1 in Pixeln, sonst ein Event je Zeilenhoehe Weg.
    // claude erkennt xterm.js nicht (kein XTVERSION) und scrollt je Wheel-Meldung genau eine Zeile;
    // xterm meldet je Event genau einmal. 50 px Delta je Event umgehen xterms 30-%-Drossel.
    // Capture auf dem Container, sonst hat xterms Scrollable das Event schon.
    let wheelPx = 0;
    if (mac) {
      el.addEventListener(
        "wheel",
        (e) => {
          if (!e.isTrusted || e.ctrlKey || !e.deltaY || e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return;
          e.preventDefault();
          e.stopPropagation();
          if (t.modes.mouseTrackingMode === "none" && t.buffer.active.type === "normal") {
            // scrollLines nimmt Bruchteile, Viewport rechnet in Pixel zurueck.
            t.scrollLines(e.deltaY / (el.clientHeight / t.rows));
            return;
          }
          // Richtungswechsel: Rest der alten Richtung verwerfen, sonst reagiert die Umkehr verzoegert.
          if (Math.sign(wheelPx) !== Math.sign(e.deltaY)) wheelPx = 0;
          wheelPx += e.deltaY;
          const line = el.clientHeight / t.rows;
          if (!(line > 0)) return;
          while (Math.abs(wheelPx) >= line) {
            wheelPx -= Math.sign(wheelPx) * line;
            const deltaY = Math.sign(e.deltaY) * 50;
            const { clientX, clientY } = e;
            e.target?.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX, clientY, bubbles: true, cancelable: true }));
          }
        },
        { capture: true, passive: false },
      );
    }
    // ConPTY schickt vorab nur Steuersequenzen; erst sichtbarer Text heisst, claude ist da.
    const ready = t.onWriteParsed(() => {
      const b = t.buffer.active;
      for (let y = 0; y < b.length; y++) {
        if (b.getLine(y)?.translateToString(true).trim()) {
          booting = false;
          ready.dispose();
          return;
        }
      }
    });
    // Berechtigungsmodus aus der Fusszeile von claude (untere Bildschirmzeilen); unbekannt (Dialog offen) behaelt den letzten.
    t.onWriteParsed(() => {
      const b = t.buffer.active;
      const end = b.baseY + t.rows;
      const lines = [];
      for (let y = Math.max(0, end - 10); y < end; y++) lines.push(b.getLine(y)?.translateToString(true) ?? "");
      const m = modeOf(lines);
      if (m) onmode?.(m);
      const ef = effortOf(lines);
      if (ef) oneffort?.(ef);
    });
    t.onData((data) => invoke("pty_write", { id, data }).catch(() => {}));
    const mode2031 = (on: boolean) => (p: (number | number[])[]) => {
      if (p.includes(2031)) notify = on;
      return false;
    };
    t.parser.registerCsiHandler({ prefix: "?", final: "h" }, mode2031(true));
    t.parser.registerCsiHandler({ prefix: "?", final: "l" }, mode2031(false));
    t.focus();

    const { cols, rows } = t;
    const join = (ticket: string) =>
      invoke<{ cwd: string; cols: number; rows: number; write: boolean }>("share_join", { id, ticket, out }).then((h) => {
        host = { cols: h.cols, rows: h.rows };
        fitGuest();
        writable = h.write;
        onguest?.(h.cwd);
      });
    Promise.all(unlisten)
      .then(() => (dead ? undefined : guest ? join(guest) : invoke("pty_open", { id, cwd, cols, rows, theme: theme.dark ? "dark" : "light", dirs, resume, mode: startMode, out })))
      .then(() => {
        if (dead) return invoke("pty_close", { id });
        sent = `${cols}x${rows}`;
        refit();
      })
      .catch((e) => dead || t.write(`\x1b[31m${e}\x1b[0m\r\n`));

    const ro = new ResizeObserver(refit);
    ro.observe(el);
    return () => ro.disconnect();
  });

  $effect(() => {
    if (visible && term) {
      loadGl();
      refit();
      term.focus();
    }
  });

  // Theme-Schrift gewechselt: neu vermessen und Spalten/Zeilen anpassen, der Puffer bleibt.
  $effect(() => {
    const f = terminal.font;
    // untrack: a rerun on visibility alone would drop the even cell of snap() on a hidden terminal.
    untrack(() => {
      if (!term) return;
      base.lineHeight = guest ? 1.2 : f.lineHeight;
      Object.assign(term.options, f, base);
      snap();
      refit();
    });
  });

  // App-Theme gewechselt: Farben tauschen und claude den Wechsel melden (CSI ?997;1|2n), es fragt dann per
  // OSC 11 den neuen Hintergrund ab und faerbt um. Ohne notify (eigenes Theme) bleibt die Sitzung wie gestartet.
  $effect(() => {
    const dark = theme.dark;
    // Gast: der Host bestimmt claudes Farben.
    if (!term || !notify || guest) return;
    Object.assign(term.options, look(dark));
    invoke("pty_write", { id, data: `\x1b[?997;${dark ? 1 : 2}n` }).catch(() => {});
  });

  onDestroy(() => {
    dead = true;
    for (const u of unlisten) u.then((f) => f());
    invoke("pty_close", { id }).catch(() => {});
    term?.dispose();
    screens.delete(id);
    for (const m of Object.values(pasted.local[id] ?? {})) URL.revokeObjectURL(m.url);
    delete pasted.local[id];
  });
</script>

<!-- ponytail: kein Scrollback ueber Neustart, Output lebt nur im xterm-Buffer. -->
<div class="h-full p-2 {visible ? '' : 'hidden'}">
  <!-- Dezenter Primary-Schimmer, scheint durchs transparente Terminal. -->
  <div
    data-ui="claude.terminal"
    style:background-color={fixedBg}
    data-theme-area="terminal"
    class="bg-terminal dark:glow h-full overflow-hidden rounded-xl px-3 py-2.5 shadow-lg ring-1 shadow-black/10 dark:shadow-black/30 ring-foreground/5 transition-shadow duration-300 focus-within:ring-primary/40 focus-within:shadow-primary/10"
  >
    <!-- Auswahl beim Rechtsklick merken: das Menue nimmt den Fokus, danach waere sie evtl. weg. -->
    <ContextMenu.Root>
      <ContextMenu.Trigger class="relative block h-full {guest ? 'overflow-auto' : ''}" oncontextmenu={() => (cited = term?.getSelection() ?? "")}>
        <div bind:this={el} class="h-full"></div>
        {#if booting}<ClaudeLoader />{/if}
        {#if guest && !booting && !writable}
          <span class="bg-muted text-muted-foreground pointer-events-none absolute top-1 right-1 rounded px-1.5 py-0.5 text-[10px]">{t("Nur zuschauen")}</span>
        {/if}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        {#if cited.trim() && !guest}
          <ContextMenu.Content class={menuContent}>
            <ContextItem label={t("An Claude")} onSelect={() => sendTo(id, cite(cited)).then(() => term?.focus())} />
          </ContextMenu.Content>
        {/if}
      </ContextMenu.Portal>
    </ContextMenu.Root>
  </div>
</div>

<style>
  /* xterm.css gibt dem Viewport schwarz, das verdeckt den Verlauf. */
  :global(.xterm .xterm-viewport) {
    background-color: transparent !important;
  }
  /* xterm 6 bringt eine eigene Scrollbar mit; Scrollen per Rad/Trackpad reicht. */
  :global(.xterm .xterm-scrollable-element > .scrollbar) {
    display: none !important;
  }
</style>
