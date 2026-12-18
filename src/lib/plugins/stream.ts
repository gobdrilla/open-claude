// Ereignisstrom fuer ctx.process (ctxapi.ts); eigene Datei, damit node --test ihn ohne App-Importe laden kann.
import type { Listen } from "./atelier-editor";

/** Hoechstens so viel Ausgabe (UTF-16-Einheiten) vor dem ersten Listener; Aelteres faellt weg, die neueste Nachricht bleibt ganz. */
const PENDING_MAX = 1 << 20;

/**
 * Ereignisstrom, der bis zum ersten Listener puffert (Vertrag ProcessBase: frueh startende Programme verlieren nichts).
 * Begrenzt: ein Programm, das ohne Listener endlos schreibt, fuellt sonst den Speicher der WebView.
 */
export function stream(max = PENDING_MAX) {
  let buf: string[] | null = [];
  // Aelteste noch gueltige Stelle in buf und Summe ab dort: Verwerfen ohne shift() (sonst quadratisch bei vielen kleinen Stuecken).
  let head = 0;
  let size = 0;
  const ls = new Set<(e: string) => void>();
  const call = (f: (e: string) => void, v: string) => {
    try {
      f(v);
    } catch (e) {
      console.error(e);
    }
  };
  const listen: Listen<string> = (f) => {
    ls.add(f);
    const b = buf?.slice(head);
    buf = null;
    b?.forEach((v) => call(f, v));
    return { dispose: () => void ls.delete(f) };
  };
  const push = (v: string) => {
    if (!buf) return ls.forEach((f) => call(f, v));
    buf.push(v);
    size += v.length;
    while (size > max && head < buf.length - 1) size -= buf[head++].length;
    if (head > 1024 && head * 2 > buf.length) {
      buf = buf.slice(head);
      head = 0;
    }
  };
  return { push, listen };
}
