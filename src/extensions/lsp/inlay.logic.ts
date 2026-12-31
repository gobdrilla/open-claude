// Reine Helfer fuer LSP-Inlay-Hinweise (inlay.ts); die Server-Optionen stehen in servers.ts.

export type InlayHint = {
  position: { line: number; character: number };
  label: string | { value: string }[];
  kind?: number;
  paddingLeft?: boolean;
  paddingRight?: boolean;
};

/** Label parts are joined; their tooltips/locations are not used. */
export const inlayLabel = (label: InlayHint["label"]): string => (typeof label === "string" ? label : label.map((p) => p.value).join(""));

/** Hint kind 2 = parameter name: sits in front of the argument, so it stays left of text typed at its position. */
export const inlaySide = (h: InlayHint): number => (h.kind === 2 ? -1 : 1);

/**
 * Delay before asking again, or null. rust-analyzer rejects hints asked while it indexes with ContentModified (-32801) and
 * sends no refresh afterwards: without asking again they would only appear after the first edit.
 */
export const retryMs = (e: unknown, tries: number): number | null => ((e as { code?: number } | null)?.code === -32801 && tries < 5 ? 400 << tries : null);
