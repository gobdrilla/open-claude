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
