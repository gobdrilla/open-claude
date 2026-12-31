// Ereignisstrom und stdin-Kette fuer ctx.process (ctxapi.ts); eigene Datei, damit node --test sie ohne App-Importe laden kann.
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

/** Hoechstens so viel (UTF-16-Einheiten) wartet auf stdin eines Programms, sonst fuellt eines, das nie liest, den Speicher. */
const WAIT_MAX = 128 << 20;

/**
 * Eine Kette fuer stdin: Tauri ordnet parallele invokes nicht. Meldet Rust "full", geht dieselbe Nachricht nach `retry` ms
 * (verdoppelt bis 1 s: eine grosse ginge sonst staendig neu ueber die Bruecke) noch einmal, bis sie passt oder `gone` (Prozess zu Ende). false: es wartet schon zu viel, nichts eingereiht.
 */
export function sender(gone: () => boolean, fail: (e: unknown) => void, max = WAIT_MAX, retry = 50) {
  let chain = Promise.resolve();
  let waiting = 0;
  return (size: number, send: () => Promise<unknown>): boolean => {
    if (waiting && size && waiting + size > max) return false;
    waiting += size;
    chain = chain
      .then(async () => {
        for (let ms = retry; !gone(); ms = Math.min(ms * 2, 1000)) {
          try {
            return void (await send());
          } catch (e) {
            if (e !== "full") throw e;
            await new Promise((r) => setTimeout(r, ms));
          }
        }
      })
      .catch(fail)
      .finally(() => void (waiting -= size));
    return true;
  };
}
