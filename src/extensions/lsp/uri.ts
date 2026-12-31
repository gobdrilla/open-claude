// Projektpfade <-> file-URIs.

/** Repo-relativer Pfad ("" = Projektordner) -> file-URI, Segmente prozentkodiert, Laufwerk unkodiert. */
export function fileUri(project: string, path: string): string {
  const p = (project.replace(/[\\/]$/, "") + (path && "/" + path)).replace(/\\/g, "/");
  const enc = p
    .split("/")
    .map((seg, i) => (i <= 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  return enc.startsWith("/") ? "file://" + enc : "file:///" + enc;
}

/** file-URI -> Repo-relativer Pfad mit "/"; null, wenn ausserhalb des Projekts oder keine file-URI. */
export function uriPath(project: string, uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  let p: string;
  try {
    p = decodeURIComponent(uri.slice("file://".length).replace(/^localhost\//, "/"));
  } catch {
    return null;
  }
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  p = p.replace(/\\/g, "/");
  const root = project.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  // Windows: Server schreiben Laufwerk und Ordner teils anders gross.
  const inside = project.includes("\\") ? p.toLowerCase().startsWith(root.toLowerCase()) : p.startsWith(root);
  const r = p.slice(root.length);
  return !inside || r === "" || r.startsWith("../") ? null : r;
}

/** Path to show: relative to the project, outside it the full path, never the URI. */
export function shownPath(project: string, uri: string): string {
  return uriPath(project, uri) ?? decodeURIComponent(uri.replace(/^file:\/\//, "")).replace(/^\/([a-z]):/i, (_, d: string) => `${d.toUpperCase()}:`);
}
