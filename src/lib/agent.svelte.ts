// Editor tools for Claude: the MCP tool "lsp" (src-tauri/src/ide.rs) arrives here as "ide-ask"
// and uses the same language servers as the editor. The answer goes back via ide_answer.
// Tools of extensions ("<plugin>__<name>", src-tauri/src/plugin_mcp.rs) take the same way to the plugin host.
// Claude Code asks the user before each call of this tool unless they allowed it.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "./i18n.ts";
import { rel } from "./editor.logic.ts";
import { lspTool, type LspArgs } from "./lsp.svelte.ts";
import { core } from "./lsp.logic.ts";
import { editor, poll } from "./editor.svelte.ts";
import { previewAllow } from "./files.ts";
import { callTool } from "./plugins/host.svelte.ts";
import { checkText } from "./plugins/check.ts";

type Args = Record<string, unknown>;
type Ask = { id: number; repo: string; tool: string; args: Args | null };

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

const TOOLS: Record<string, (repo: string, a: Args) => Promise<string>> = {
  lsp: async (repo, a) => {
    const args = { ...(a as LspArgs), path: str(a.path) && rel(repo, str(a.path)!) };
    // Uebergang bis Schritt 6.8: ruht der Kern-Client, antwortet die Erweiterung "lsp".
    if (!core.off()) return lspTool(repo, args);
    // Sie braucht einen offenen Editor, die Vorschau-Freigabe vor dem ersten spawn und Puffer auf dem Stand der Platte.
    editor(repo);
    await previewAllow(repo);
    await poll(repo);
    return callTool("lsp__lsp", repo, args);
  },
  extension_check: (repo, a) => {
    const path = str(a.path);
    if (!path) return Promise.reject(new Error(t("path fehlt")));
    return checkText(/^([A-Za-z]:|[\\/])/.test(path) ? path : `${repo}/${path}`);
  },
};

/** Once at start (+page.svelte). */
export function listenAgent(): Promise<() => void> {
  return listen<Ask>("ide-ask", async ({ payload: { id, repo, tool, args } }) => {
    let ok = true;
    let text: string;
    try {
      const fn = tool.includes("__") ? (r: string, a: Args) => callTool(tool, r, a) : TOOLS[tool];
      if (!fn) throw new Error(t("Unbekanntes Tool: {tool}", { tool }));
      text = await fn(repo, args ?? {});
    } catch (e) {
      ok = false;
      text = e instanceof Error ? e.message : String(e);
    }
    invoke("ide_answer", { id, ok, text }).catch(() => {});
  });
}
