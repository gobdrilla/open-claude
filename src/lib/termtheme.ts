import { forge } from "$lib/git";
import { invoke } from "@tauri-apps/api/core";
import { terminal } from "$lib/themes.svelte";

/** xterm-linkHandler fuer OSC-8-Links (claude gibt Links so aus): http(s) im Browser, Rest verwerfen.
 *  xterms Standard fragt per window.confirm und oeffnet window.open, also ein App-Fenster. */
export const LINKS = {
  activate: (_e: MouseEvent, uri: string) => {
    if (/^https?:\/\//i.test(uri)) forge.openUrl(uri).catch(() => {});
  },
};

// Terminal-Farben (xterm ITheme) fuer Terminal und RunPane.
// Aus app.css abgeleitet (oklch -> Hex), bei Token-Aenderung neu umrechnen.
export const DARK = {
  // --card mit Alpha 0: WebGL malt Zellen mit Attribut (dim, kursiv) deckend in dieser Farbe,
  // bei #00000000 also schwarz.
  background: "#181b2100",
  foreground: "#e5e8ed", // --foreground 0.93 0.008 265
  cursor: "#a793f4", // --primary 0.72 0.14 292
  cursorAccent: "#181b21", // --card
  selectionBackground: "#a793f440",
  black: "#21242b", // --secondary 0.26 0.014 265
  red: "#eb8182", // 0.72 0.13 20
  green: "#6fc884", // 0.76 0.13 150
  yellow: "#e8be62", // 0.82 0.12 85
  blue: "#6fa7ee", // 0.72 0.12 255
  magenta: "#a793f4", // --primary
  cyan: "#5fc9db", // 0.78 0.10 210
  white: "#c1c4c9", // 0.82 0.008 265
  brightBlack: "#8a8f99", // --muted-foreground 0.65 0.016 265
  brightRed: "#fda1a0", // 0.80 0.11 20
  brightGreen: "#95dfa4", // 0.84 0.11 150
  brightYellow: "#f6d389", // 0.88 0.10 85
  brightBlue: "#92c1fd", // 0.80 0.10 255
  brightMagenta: "#bfb1ff", // 0.80 0.11 292
  brightCyan: "#91e0ee", // 0.86 0.08 210
  brightWhite: "#e5e8ed", // --foreground
};
export const LIGHT = {
  background: "#fdfdff", // --card, deckend: siehe look()
  foreground: "#1c1f27",
  cursor: "#7046cf",
  cursorAccent: "#fdfdff",
  selectionBackground: "#7046cf40",
  black: "#1c1f27",
  red: "#c12535",
  green: "#137738",
  yellow: "#8d5e00",
  blue: "#2460b7",
  magenta: "#7046cf",
  cyan: "#0e7381",
  white: "#676c75",
  // Hell: Bright dunkler als normal, sonst zu wenig Kontrast auf weiss.
  brightBlack: "#555b66",
  brightRed: "#a51d2b",
  brightGreen: "#0f6a31",
  brightYellow: "#7e4f04",
  brightBlue: "#1351a6",
  brightMagenta: "#6335be",
  brightCyan: "#006471",
  brightWhite: "#5e636f", // --muted-foreground
};

/** Theme-abhaengige xterm-Optionen fuer Terminal und RunPane.
 *  Hell: Mindestkontrast fuer Fremdfarben, die fuer dunkle Terminals gedacht sind (Statuszeile, Hooks, claudes
 *  Truecolor); xterm dunkelt sie nach. 7 statt 4.5, weil xterm fuer gedimmten Text (claudes Nebentext) nur die
 *  Haelfte verlangt, sonst grau auf weiss. Dazu kraeftigere Schrift: WebGL-Glyphen ohne Subpixel wirken auf hellem
 *  Grund duenn. Dunkel bleibt alles exakt.
 *  Hell ohne Transparenz: Nur auf deckendem Canvas rastert Chromium Glyphen mit ClearType, auf transparentem nur in
 *  Graustufen, und dunkle Schrift wirkt auf hellem Grund dann duenn und blass (im Dunkeln faellt das nicht auf).
 *  Dafuer muss der xterm-Hintergrund deckend sein und genau --terminal treffen; der Glow der Karte entfaellt hell. */
export const look = (dark: boolean) => ({
  // A custom theme brings its own palette (themes.ts); the built-in one uses the tuned values above.
  theme: (dark ? terminal.v.dark : terminal.v.light) ?? (dark ? DARK : LIGHT),
  allowTransparency: dark,
  minimumContrastRatio: dark ? 1 : 7,
  fontWeight: (dark ? "normal" : "500") as "normal" | "500",
  fontWeightBold: (dark ? "600" : "700") as "600" | "700",
});

type Color = { css: string; rgba: number };
const ch = (v: number, shift: number) => (v >>> shift) & 255;

/** Dim (SGR 2) on a light background: the full color mixed 38 % toward the background, opaque. */
export function dimColor(fg: number, bg: number): Color {
  const [r, g, b] = [24, 16, 8].map((s) => Math.round(ch(fg, s) * 0.62 + ch(bg, s) * 0.38));
  return { css: "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join(""), rgba: ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0 };
}

let dimPatched = false;
/** xterm-WebGL (addon 0.19) draws dim text at half opacity into an atlas with a transparent background; on screen it
 *  ends up near a quarter (measured 1.5:1 on white), so claude's secondary text (tool lines, tips, hints) was barely
 *  readable in light mode. Patches the shared atlas class once: on light backgrounds dim is drawn opaque instead.
 *  Private API: the atlas class is not exported. Dark mode keeps xterm's dim. true = patched now (clear the atlas). */
export function fixDim(gl: object): boolean {
  const atlas = (gl as { _renderer?: { _charAtlas?: object } })._renderer?._charAtlas;
  const proto = atlas && Object.getPrototypeOf(atlas);
  if (dimPatched || typeof proto?._getForegroundColor !== "function") return false;
  dimPatched = true;
  const orig = proto._getForegroundColor as (...a: unknown[]) => Color;
  proto._getForegroundColor = function (this: { _config: { colors: { background: Color } } }, ...a: unknown[]) {
    const bg = this._config.colors.background.rgba;
    const light = 0.299 * ch(bg, 24) + 0.587 * ch(bg, 16) + 0.114 * ch(bg, 8) > 128;
    if (!a[7] || !light) return orig.apply(this, a); // a[7]: dim
    a[7] = false; // full color with the normal minimum contrast, then mixed
    return dimColor(orig.apply(this, a).rgba, bg);
  };
  return true;
}

let pty: Promise<{ backend: "conpty"; buildNumber: number } | undefined> | undefined;
/** Windows: ConPTY samt Build fuer xterm (Reflow erst ab Build 21376, sonst doppelte Zeilen nach Resize); sonst undefined. */
export const windowsPty = () =>
  (pty ??= invoke<number | null>("windows_build")
    .then((b) => (b ? { backend: "conpty" as const, buildNumber: b } : undefined))
    .catch(() => undefined));

/** Strg+Umschalt+C, Strg+C mit Auswahl (nicht macOS: dort ist Cmd+C nativ) und Strg+V fuer Terminal und RunPane.
 *  true = erledigt, xterm soll das Event schlucken; sonst nicht zustaendig. `noText`: Zwischenablage ohne Text. */
export function clipboardKey(term: { hasSelection(): boolean; getSelection(): string; clearSelection(): void; paste(t: string): void }, e: KeyboardEvent, mac: boolean, noText?: () => unknown): boolean {
  if (e.type !== "keydown" || !e.ctrlKey || e.altKey) return false; // AltGr = Strg+Alt
  const key = e.key.toLowerCase();
  // Ctrl+Umschalt+C nie als ^C durchlassen (bricht den Prozess ab); Ctrl+C mit Auswahl kopiert wie im Windows-Terminal.
  if (key === "c" && (e.shiftKey || (!mac && term.hasSelection()))) {
    const text = term.getSelection();
    if (text) navigator.clipboard.writeText(text);
    term.clearSelection();
  } else if (key === "v") {
    // readText kann unter WebKitGTK/WebView2 abgelehnt werden: dann wenigstens den Fallback (Bild) versuchen.
    navigator.clipboard.readText().then(
      async (t) => {
        // noText true = Bild schon selbst eingefuegt, dann kein leeres Einfuegen hinterher.
        if (!t && (await noText?.()) === true) return;
        term.paste(t);
      },
      () => noText?.(),
    );
  } else {
    return false;
  }
  // Sonst feuert zusaetzlich das native paste-Event und es kommt doppelt an.
  e.preventDefault();
  return true;
}
