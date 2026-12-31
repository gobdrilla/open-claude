// Abgesicherter Modus (src-tauri/src/safemode.rs): Rust setzt die Variable vor den Skripten der Seite, app.html liest sie ebenso.
export const safeMode = (globalThis as { __ATELIER_SAFE__?: boolean }).__ATELIER_SAFE__ === true;

/** Neu starten mit oder ohne Erweiterungen; +page.svelte setzt run (dort liegt die Rueckfrage zu Sitzungen und Ungespeichertem). */
export const restarter = { run: async (_safe: boolean): Promise<void> => {} };
