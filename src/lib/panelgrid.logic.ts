// Rechtecke fuer einen dock-Baum in px. Der Zweig mit main fuellt, Nachbarn haben feste Groessen. Gezeichnet wird flach,
// damit ein geaendertes Layout Panels nur verschiebt und nie neu mountet. Rein, ohne DOM.
import { groups, panels, type Group, type Node } from "./dock.ts";

export type Box = { x: number; y: number; w: number; h: number };
/** order: Tab-Reihenfolge wie sichtbar (CSS reading-order). */
export type Cell = Box & { group: Group; order: number };
export type Handle = Box & {
  /** localStorage-Schluessel der Groesse. */
  key: string;
  axis: "x" | "y";
  invert: boolean;
  value: number;
  shown: number;
  min: number;
  max: number;
  limit: number;
  order: number;
};

const SIDEBAR = "git.sidebar";
const hasMain = (n: Node) => groups(n).some((g) => g.main);
const hasSidebar = (n: Node) => panels(n).includes(SIDEBAR);

/** Kleinste sinnvolle Ausdehnung entlang der Achse. */
function least(n: Node, axis: "x" | "y"): number {
  if (n.kind === "split") {
    const all = n.children.map((c) => least(c, axis));
    return n.axis === axis ? all.reduce((a, b) => a + b, 0) : Math.max(...all);
  }
  if (axis === "y") return n.main ? 200 : 120;
  return n.tabs.length === 1 && n.tabs[0] === SIDEBAR ? 160 : 240;
}

export function place(tree: Node, width: number, height: number, stored: (key: string) => number) {
  const cells: Cell[] = [];
  const handles: Handle[] = [];
  // Verschachtelt kann dasselbe Panel zwei Splits anfuehren; gleiche Schluessel teilten sich die Groesse und braechen {#each}.
  const used = new Set<string>();
  let order = 0;

  function walk(n: Node, box: Box) {
    if (n.kind === "group") {
      cells.push({ ...box, group: n, order });
      order += 2; // Tabs, dann Panel
      return;
    }
    const x = n.axis === "x";
    const total = x ? box.w : box.h;
    let fill = n.children.findIndex(hasMain);
    if (fill < 0) fill = n.children.length - 1;
    const rest = n.children[fill];
    const items = n.children.map((c, i) => {
      if (i === fill) return null;
      // Teilt sich die Sidebar den Zweig mit einem Nachbarn daneben, gelten dessen Maße, nicht ihre.
      const side = x && hasSidebar(c) && least(c, "x") <= 240;
      let key = side ? "git.side" : `size${x ? "" : ".h"}:${panels(c)[0]}`;
      while (used.has(key)) key += "+";
      used.add(key);
      const min = Math.max(side ? 160 : x ? 240 : 120, least(c, n.axis));
      const max = side ? 480 : Infinity;
      const value = stored(key) || (side ? 240 : x ? 320 : 260);
      // Dieselbe Deckelung wie bisher fuer die Sidebar: max(240px, 25%).
      const cap = side ? Math.max(240, total * 0.25) : Math.max(min, total * (x ? 0.5 : 0.6));
      return { key, side, min, max, value, px: Math.min(Math.max(value, min), Math.max(cap, min)) };
    });
    const fixed = items.filter((i) => i !== null);
    // Passt es nicht: erst geben die uebrigen Nachbarn nach (main soll 400 px behalten), dann auch die Sidebar.
    const shrink = (list: typeof fixed, want: number) => {
      const over = fixed.reduce((a, i) => a + i.px, want) - total;
      const slack = list.reduce((a, i) => a + Math.max(0, i.px - i.min), 0);
      if (over <= 0 || !slack) return;
      const part = Math.min(1, over / slack);
      for (const i of list) i.px -= Math.max(0, i.px - i.min) * part;
    };
    const need = least(rest, n.axis);
    if (x && hasMain(rest)) shrink(fixed.filter((i) => !i.side), Math.max(need, 400));
    // Schmales Fenster: die Sidebar geht auf ihr Minimum, damit Liste und Diff daneben noch lesbar sind.
    shrink(fixed, x && hasMain(rest) ? Math.max(need, 360) : need);
    // Reicht selbst das nicht (Mindestfenster): main behaelt wenigstens einen gleichen Anteil.
    const sum = fixed.reduce((a, i) => a + i.px, 0);
    const scale = Math.min(1, (total - Math.min(need, total / (fixed.length + 1))) / sum);
    for (const i of fixed) i.px *= scale;
    const free = Math.max(0, total - fixed.reduce((a, i) => a + i.px, 0));

    let at = x ? box.x : box.y;
    n.children.forEach((child, i) => {
      const item = items[i];
      const len = item ? item.px : free;
      const handle = (pos: number) =>
        item &&
        handles.push({
          ...(x ? { x: pos, y: box.y, w: 0, h: box.h } : { x: box.x, y: pos, w: box.w, h: 0 }),
          key: item.key,
          axis: n.axis,
          invert: i > fill,
          value: item.value,
          shown: item.px,
          min: item.min,
          max: item.max,
          limit: Math.max(item.min, Math.min(item.max, item.px + free - need)),
          order: order++,
        });
      if (i > fill) handle(at);
      walk(child, x ? { x: at, y: box.y, w: len, h: box.h } : { x: box.x, y: at, w: box.w, h: len });
      at += len;
      if (i < fill) handle(at);
    });
  }

  walk(tree, { x: 0, y: 0, w: width, h: height });
  return { cells, handles };
}
