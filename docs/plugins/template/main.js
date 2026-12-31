/** @param {import("./atelier-editor").Context} ctx */
export function activate(ctx) {
  /** @param {import("./atelier-editor").Doc} doc */
  const stats = (doc) => {
    const text = doc.text();
    let lines = text.split("\n");
    if (ctx.settings.get("skip-empty")) lines = lines.filter((line) => line.trim());
    return `${doc.path}: Zeilen: ${lines.length}, Zeichen: ${text.length}`;
  };

  ctx.commands.register("show", ({ project }) => ctx.panels.reveal("info", { project }));

  ctx.panels.register("info", (el, { project }) => {
    const p = document.createElement("p");
    p.style.padding = "12px";
    const show = () => {
      // active() gehört zum sichtbaren Editor, der kann ein anderes Projekt zeigen.
      const doc = ctx.editor.active();
      // textContent, nie innerHTML: ein Dateiname darf nicht zu HTML mit allen Rechten der App werden.
      p.textContent = doc?.project === project ? stats(doc) : "Keine Datei offen";
    };
    show();
    el.append(p);
    const subs = [ctx.editor.onDidChangeActive(show), ctx.editor.onDidChange(show), ctx.settings.onDidChange(show)];
    // Das Dock hängt Panels aus und wieder ein: ohne dispose sammeln sich die Listener.
    return () => {
      subs.forEach((sub) => sub.dispose());
      p.remove();
    };
  });

  // documents() statt active(): während man mit Claude spricht, ist kein Editor sichtbar.
  ctx.mcp.registerTool("open_files", (_args, { project }) => {
    const docs = ctx.editor.documents().filter((doc) => doc.project === project);
    return docs.map(stats).join("\n") || "Keine Datei offen";
  });
}
