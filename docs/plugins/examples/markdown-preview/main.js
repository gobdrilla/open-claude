/** @param {import("./atelier-editor").Context} ctx */
export function activate(ctx) {
  // Je Projekt der letzte Stand: er bleibt bei anderen Dateien und wenn die App das Panel neu einhängt.
  /** @type {Map<string, { path: string, text: string }>} */
  const shown = new Map();

  ctx.commands.register("show", ({ project }) => ctx.panels.reveal("preview", { project }));

  ctx.panels.register("preview", (el, { project }) => {
    el.style.cssText = "height: 100%; overflow: auto; padding: 12px";
    const view = ctx.ui.markdown(el, "", { onLink: (href) => follow(project, href) });
    const show = () => {
      // active() gehört zum sichtbaren Editor, der kann ein anderes Projekt zeigen.
      const doc = ctx.editor.active();
      if (doc?.project === project && doc.languageId === "markdown") shown.set(project, { path: doc.path, text: doc.text() });
      const now = shown.get(project);
      // Der zweite Wert ist der Ordner der Datei: dagegen gelten relative Bildpfade.
      view.update(now?.text ?? "Öffne eine Markdown-Datei.", `${project}/${resolveLink(now?.path ?? "", ".")}`);
    };
    let timer = 0;
    const later = () => {
      clearTimeout(timer);
      timer = window.setTimeout(show, 200);
    };
    const subs = [ctx.editor.onDidChangeActive(later), ctx.editor.onDidChange(later)];
    show();
    return () => {
      clearTimeout(timer);
      subs.forEach((sub) => sub.dispose());
      view.dispose();
    };
  });

  /** @param {string} project @param {string} href */
  async function follow(project, href) {
    let path = resolveLink(shown.get(project)?.path ?? "", href);
    if (path === null) return ctx.ui.notify("Der Link führt aus dem Projekt heraus.", "warning");
    try {
      let info = await ctx.fs.stat(path, { project });
      if (info?.dir) {
        path = path ? `${path}/README.md` : "README.md";
        info = await ctx.fs.stat(path, { project });
      }
      if (!info) return ctx.ui.notify(`Nicht gefunden: ${path}`, "warning");
      await ctx.editor.open(path, { project });
    } catch (e) {
      ctx.ui.notify(String(e), "warning");
    }
  }
}

/**
 * Relativer Link aus der Datei `from` als Pfad im Projekt; null: er führt hinaus. "/x" gilt ab dem Projektordner.
 * @param {string} from
 * @param {string} href wie im Dokument, also URL-kodiert
 */
export function resolveLink(from, href) {
  let link = href.split(/[?#]/)[0];
  try {
    link = decodeURIComponent(link);
  } catch {
    // Ein einzelnes "%" im Namen: so lassen.
  }
  link = link.replaceAll("\\", "/");
  if (!link) return from;
  const parts = link.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of link.split("/")) {
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}
