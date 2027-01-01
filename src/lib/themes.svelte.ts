// Active theme and the user's own themes. localStorage, like the light/dark choice: app.html needs the generated
// CSS before the first paint ("themeCss"). Everything read back goes through parseTheme again.
import { PRESETS, blankTheme, isPreset, newId, parseTheme, terminalColors, terminalFont, themeCss, type ColorId, type Theme } from "./themes";
import { LANG, t } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { cssFiller, type CssError } from "./usercss";
import { safeMode } from "./safemode";

const OWN = "themes";
const ACTIVE = "themeId";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* only for this session */
  }
}

function ownThemes(): Theme[] {
  try {
    const v: unknown = JSON.parse(read(OWN) ?? "[]");
    if (!Array.isArray(v)) return [];
    // A taken or built-in id (edited storage) gets a new one: the theme stays, the list keys stay unique.
    const seen = new Set<string>();
    return v.map(parseTheme).filter((x) => x !== undefined).map((th) => {
      let id = th.id;
      for (let n = 2; seen.has(id) || isPreset(id); n++) id = `${th.id.slice(0, 60)}-${n}`;
      seen.add((th.id = id));
      return th;
    });
  } catch {
    return [];
  }
}
export const themes = $state({ own: ownThemes(), active: read(ACTIVE) ?? "atelier" });

export const current = (): Theme => themes.own.find((x) => x.id === themes.active) ?? PRESETS.find((p) => p.id === themes.active) ?? PRESETS[0];

/** xterm colors of the active theme; updated with a delay so dragging a slider does not re-raster terminals per frame. */
const shown = () => (safeMode ? PRESETS[0] : $state.snapshot(current())) as Theme;
const palette = () => {
  const th = shown();
  return { light: terminalColors(th, false), dark: terminalColors(th, true) };
};
export const terminal = $state({ v: palette(), font: terminalFont(shown()) });

const interp = typeof CSS !== "undefined" && CSS.supports("background-image", "linear-gradient(in oklch, red, blue)");
let frame = 0;
let later: ReturnType<typeof setTimeout> | undefined;

const CSS_OFF = "themeCssOff";
/** The theme's own CSS: switched off by the user (all themes), and what the checker says about the current text. */
export const userCss = $state<{ off: boolean; error: CssError | null }>({ off: read(CSS_OFF) === "1", error: null });
/** Questions on screen in which a click approves, destroys or grants something: a theme must not move, hide or
 *  relabel anything there, which no property list can rule out. */
let held = 0;
// Safe mode: no sheet, the css is not even checked.
const sheet = safeMode ? undefined : new CSSStyleSheet();
const syncSheet = () => {
  if (sheet) sheet.disabled = userCss.off || held > 0;
};
if (sheet) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
syncSheet();
// Die erste Pruefung laeuft vor onMount der Seite: ohne die Sprache vorher kaeme ihre Meldung auf Deutsch.
const lang = sheet && invoke("set_lang", { lang: LANG }).catch(() => {});
const fill = sheet && cssFiller(sheet, (css) => lang!.then(() => invoke<string>("theme_css_check", { css })), (e) => (userCss.error = e));

/** Theme css off until the returned release is called (once counts). Components use HoldTheme.svelte. */
export function holdThemeCss(): () => void {
  held++;
  syncSheet();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held--;
    syncSheet();
  };
}

/** The way out (Ctrl+Shift+F12). false in safe mode, where there is nothing to switch. */
export function toggleThemeCss(): boolean {
  if (!sheet) return false;
  userCss.off = !userCss.off;
  write(CSS_OFF, userCss.off ? "1" : "");
  syncSheet();
  return true;
}

function apply() {
  fill?.(current().id, current().css ?? "");
  cancelAnimationFrame(frame);
  // Abgesichert: eingebautes Aussehen (app.css), Auswahl und gespeichertes themeCss bleiben unberuehrt.
  if (!safeMode) frame = requestAnimationFrame(() => {
    const th = $state.snapshot(current()) as Theme;
    const text = themeCss(th, interp);
    let el = document.getElementById("user-theme");
    if (!el) {
      el = document.createElement("style");
      el.id = "user-theme";
      document.head.appendChild(el);
    }
    el.textContent = text;
    write("themeCss", text);
  });
  clearTimeout(later);
  later = setTimeout(() => {
    terminal.v = palette();
    // Only on a change: open terminals re-measure and refit on every new object.
    const font = terminalFont(shown());
    if (JSON.stringify(font) !== JSON.stringify(terminal.font)) {
      terminal.font = font;
      // CodeMirror does not notice a new font size by itself (stale gutter and sticky lines); a resize makes it measure.
      window.dispatchEvent(new Event("resize"));
    }
    write(OWN, JSON.stringify(themes.own));
    write(ACTIVE, themes.active);
  }, 150);
}

export function selectTheme(id: string) {
  themes.active = id;
  apply();
}

/** Theme editor docked beside the app (ThemeEditor.svelte): open, pick mode (click into the app), selected color. */
export const themeEditor = $state<{ open: boolean; picking: boolean; sel: ColorId | null }>({ open: false, picking: false, sel: null });

// Undo: the theme as it was before each burst of edits (a slider drag is one step, not one per frame).
const history = $state<Theme[]>([]);
let lastEdit = 0;
let lastBurst = "";
export const canUndo = () => history.length > 0;

/** Changes the active theme; a built-in one is copied first (presets stay as shipped). */
export function editTheme(fn: (th: Theme) => void, burst: "" | "css" = "") {
  if (isPreset(themes.active)) copyTheme();
  const th = themes.own.find((x) => x.id === themes.active);
  if (!th) return;
  // Beim Tippen von CSS sind Denkpausen laenger als beim Ziehen eines Reglers.
  if (burst !== lastBurst || Date.now() - lastEdit > (burst ? 2000 : 500)) history.push($state.snapshot(th) as Theme);
  lastBurst = burst;
  if (history.length > 50) history.shift();
  lastEdit = Date.now();
  fn(th);
  apply();
}

/** CSS text over the limit per theme: never saved, but not thrown away while the app runs (CssTab). */
export const cssDrafts = $state<Record<string, string>>({});

/** Back to the state before the last burst of edits (also switches back to that theme). */
export function undoTheme() {
  delete cssDrafts[themes.active];
  const prev = history.pop();
  if (!prev) return;
  const i = themes.own.findIndex((x) => x.id === prev.id);
  if (i < 0) return;
  delete cssDrafts[prev.id];
  themes.own[i] = prev;
  themes.active = prev.id;
  lastEdit = 0;
  apply();
}

/** A new theme with the built-in colors, selected right away. */
export function newTheme() {
  themes.own.push(blankTheme(newId(), t("Neues Theme")));
  selectTheme(themes.own[themes.own.length - 1].id);
}

export function copyTheme() {
  const src = $state.snapshot(current()) as Theme;
  themes.own.push({ ...structuredClone(src), id: newId(), name: t("{name} (Kopie)", { name: src.name }).slice(0, 40) });
  selectTheme(themes.own[themes.own.length - 1].id);
}

export function deleteTheme(id: string) {
  themes.own = themes.own.filter((x) => x.id !== id);
  if (themes.active === id) themes.active = "atelier";
  apply();
}

let asking = false;

/** Theme from pasted JSON, always with a fresh id; undefined if it is not one, null while another import still waits
 *  for its answer. Its CSS may come from anyone: Rust checks it and asks in its own window before it is kept. */
export async function importTheme(text: string): Promise<{ name: string; cssError?: CssError } | undefined | null> {
  if (asking) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const th = parseTheme(raw);
  if (!th) return undefined;
  th.id = newId();
  const css = (raw as { css?: unknown }).css;
  let cssError: CssError | undefined;
  if (th.css) {
    asking = true;
    try {
      if (!(await invoke<boolean>("theme_css_import", { name: th.name, css: th.css }))) delete th.css;
    } catch (e) {
      delete th.css;
      cssError = typeof e === "string" ? { line: 0, column: 0, message: e } : (e as CssError);
    } finally {
      asking = false;
    }
  } else if (typeof css === "string" && css) {
    // parseTheme drops only for size.
    cssError = { line: 0, column: 0, message: t("Das CSS ist größer als 64 KiB") };
  }
  themes.own.push(th);
  selectTheme(th.id);
  return { name: th.name, cssError };
}

export function exportTheme(): string {
  const { id: _, ...rest } = $state.snapshot(current()) as Theme;
  return JSON.stringify(rest, null, 2);
}

// Regenerate on start: the cached CSS may come from an older app version.
apply();
