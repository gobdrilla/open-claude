// Editor tools for Claude: the MCP tools "lsp" and "run" (src-tauri/src/ide.rs) arrive here as "ide-ask"
// and use the same language servers and run targets as the editor. The answer goes back via ide_answer.
// Claude Code asks the user before each call of these tools unless they allowed them.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "./i18n.ts";
import { rel } from "./editor.logic.ts";
import { lspTool, type LspArgs } from "./lsp.svelte.ts";
import { allConfigs, chosen, detect, run, runRestart, runStart, runStop, tailOutput } from "./run.svelte.ts";

type Args = Record<string, unknown>;
type Ask = { id: number; repo: string; tool: string; args: Args | null };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

async function config(repo: string, label: string | undefined) {
  await detect(repo);
  const c = label ? allConfigs(repo).find((x) => x.label === label) : chosen(repo);
  if (!c) throw new Error(label ? t("Kein Startziel „{label}“; run list zeigt alle.", { label }) : t("Kein Startziel gefunden."));
  return c;
}

// ---------- run ----------

async function runTool(repo: string, a: Args): Promise<string> {
  const action = str(a.action) ?? "";
  const label = str(a.config);
  if (action === "list") {
    await detect(repo);
    const sel = chosen(repo)?.label;
    const list = allConfigs(repo).map((c) => `${c.label}${c.label === sel ? " *" : ""}${run(repo).of(c.label)?.state === "running" ? `  (${t("läuft")})` : ""}`);
    return list.join("\n") || t("Kein Startziel gefunden.");
  }
  if (action === "stop") {
    await runStop(repo, label);
    return t("Gestoppt.");
  }
  if (action === "output") return tailOutput(repo, 200, label) || t("Keine Ausgabe.");
  if (action !== "start" && action !== "restart") throw new Error(t("Unbekannte action: {action}", { action }));
  const c = await config(repo, label);
  if (action === "start") await runStart(repo, c);
  else await runRestart(repo, c.label);
  // First output (compile errors, server URL) instead of an empty answer.
  await sleep(3000);
  const r = run(repo).of(c.label);
  return `${c.label}: ${r?.state ?? "idle"}${r?.exit != null ? ` (exit ${r.exit})` : ""}\n${tailOutput(repo, 60, c.label)}`;
}

const TOOLS: Record<string, (repo: string, a: Args) => Promise<string>> = {
  lsp: (repo, a) => lspTool(repo, { ...(a as LspArgs), path: str(a.path) && rel(repo, str(a.path)!) }),
  run: runTool,
};

/** Once at start (+page.svelte). */
export function listenAgent(): Promise<() => void> {
  return listen<Ask>("ide-ask", async ({ payload: { id, repo, tool, args } }) => {
    let ok = true;
    let text: string;
    try {
      const fn = TOOLS[tool];
      if (!fn) throw new Error(t("Unbekanntes Tool: {tool}", { tool }));
      text = await fn(repo, args ?? {});
    } catch (e) {
      ok = false;
      text = e instanceof Error ? e.message : String(e);
    }
    invoke("ide_answer", { id, ok, text }).catch(() => {});
  });
}
