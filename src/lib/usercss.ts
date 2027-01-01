// Das eigene CSS eines Themes ins Blatt. Einzige Stelle, die es fuellt, und nur mit der Antwort des Pruefers
// (Command theme_css_check, src-tauri/src/theme_css.rs).
export type CssError = { line: number; column: number; message: string };

export function cssFiller(
  sheet: { replaceSync(text: string): unknown },
  check: (css: string) => Promise<string>,
  report: (e: CssError | null) => void,
  delay = 300,
) {
  let asked: { id: string; css: string } | undefined;
  let shown = ""; // Theme, dessen CSS im Blatt steht
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return (id: string, css: string) => {
    if (asked?.id === id && asked.css === css) return;
    const edit = asked?.id === id;
    asked = { id, css };
    const mine = ++seq;
    clearTimeout(timer);
    const put = (text: string, error: CssError | null) => {
      sheet.replaceSync(text);
      shown = id;
      report(error);
    };
    if (!css) return put("", null);
    const run = () =>
      check(css).then(
        (out) => mine === seq && put(out, null),
        (e: CssError | string) => {
          if (mine !== seq) return;
          const error = typeof e === "string" ? { line: 1, column: 1, message: e } : e;
          // Beim Tippen bleibt der letzte gueltige Stand; das CSS eines anderen Themes bleibt nie stehen.
          if (shown === id) report(error);
          else put("", error);
        },
      );
    if (edit) timer = setTimeout(run, delay);
    else void run();
  };
}
