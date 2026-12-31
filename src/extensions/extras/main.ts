// Mitgelieferte Erweiterung "extras": Editor-Komfort, standardmaessig aus. Nutzt nur die Plugin-API.
import type { Context } from "../../lib/plugins/atelier-editor";
import { bracketColors } from "./bracketColors.ts";
import { postfix } from "./postfix.ts";
import { ruler } from "./ruler.ts";
import { stickyScroll } from "./sticky.ts";

export function activate(ctx: Context) {
  // Einmal bauen: beim refresh bleiben die ViewPlugins der unveraenderten Teile so erhalten.
  const brackets = bracketColors(ctx.cm);
  const overview = ruler(ctx.cm);
  const sticky = stickyScroll(ctx.cm);
  const on = (key: string) => ctx.settings.get<boolean>(key);
  const handle = ctx.cm.registerExtension((doc) => [
    on("brackets") ? brackets : [],
    on("ruler") ? overview : [],
    on("postfix") ? postfix(ctx.cm, doc.path) : [],
    on("sticky") ? sticky : [],
  ]);
  ctx.settings.onDidChange(() => handle.refresh());
}
