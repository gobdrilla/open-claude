<script lang="ts">
  import { tick } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import { Button, Dialog, HoldTheme } from "$lib/atelier-ui";
  import { drop } from "$lib/editor.svelte";
  import { git } from "$lib/git";
  import { dropGit } from "$lib/gitstore.svelte";
  import { t } from "$lib/i18n";
  import { notices } from "$lib/notices.svelte";
  import { projects, saveCache, split, togglePin, type Repo } from "$lib/projects.svelte";
  import { forget, sessions } from "$lib/sessions.svelte";

  // Loeschen: vorher zeigen, was nur auf diesem Rechner liegt.
  let doomed = $state<{ repo: Repo; risks: string[] } | null>(null);
  let trashing = $state(false);

  export async function ask(repo: Repo) {
    const risks: string[] = [];
    try {
      const [st, branches, stashes, remotes] = await Promise.all([
        git.status(repo.path),
        git.branches(repo.path),
        git.stashes(repo.path),
        git.remotes(repo.path),
      ]);
      const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
      if (!remotes.length) risks.push(t("Kein Remote: alles liegt nur hier."));
      if (st.files.length) risks.push(n(st.files.length, t("nicht committete Änderung"), t("nicht committete Änderungen")));
      // Nie gepushte Branches zaehlen nur, wenn sie nicht schon in der Basis stecken.
      const unpushed = branches.filter((b) => !b.remote && (b.ahead > 0 || (!b.upstream && b.unmerged !== 0)));
      if (remotes.length && unpushed.length)
        risks.push(t("Nicht gepusht: {list}", { list: unpushed.map((b) => b.name + (b.ahead ? ` (+${b.ahead})` : "")).join(", ") }));
      if (stashes.length) risks.push(n(stashes.length, "Stash", "Stashes"));
    } catch (e) {
      risks.push(t("Status unbekannt: {e}", { e: String(e) }));
    }
    doomed = { repo, risks };
  }

  async function trashRepo() {
    if (!doomed) return;
    const { repo } = doomed;
    trashing = true;
    try {
      // Erst pruefen, ob geloescht werden darf: sonst stuerben die Prozesse unten umsonst.
      await invoke("trash_check", { path: repo.path, root: projects.root });
      // Laufende Sitzung zuerst beenden, unter Windows sperrt ihr cwd sonst den Ordner (Programme der Erweiterungen beendet trash_repo).
      for (const s of sessions.list) if (s.repo.path === repo.path) forget(s.id);
      sessions.list = sessions.list.filter((s) => s.repo.path !== repo.path);
      await tick();
      await invoke("trash_repo", { path: repo.path, root: projects.root });
      // Der Dialog hat das Loeschen schon bestaetigt: Puffer des Projekts ohne zweite Frage verwerfen.
      drop(repo.path, true);
      dropGit(repo.path);
      projects.repos = projects.repos.filter((r) => r.path !== repo.path);
      if (projects.pins.includes(repo.path)) await togglePin(repo.path);
      await saveCache();
      doomed = null;
    } catch (e) {
      notices.notice = String(e);
      doomed = null;
    }
    trashing = false;
  }

  export const isOpen = () => doomed !== null;
</script>

<Dialog.Root open={doomed !== null} onOpenChange={(o) => !o && !trashing && (doomed = null)}>
  <Dialog.Content class="sm:max-w-md">
    <HoldTheme />
    <Dialog.Header>
      <Dialog.Title>{t("„{name}“ vom Gerät löschen?", { name: doomed ? split(doomed.repo.rel)[1] : "" })}</Dialog.Title>
      <Dialog.Description>
        {t("Der Ordner wandert in den Papierkorb, auf dem Server bleibt alles. Eine laufende Claude-Sitzung wird beendet.")}
      </Dialog.Description>
    </Dialog.Header>
    <p class="text-muted-foreground truncate font-mono text-meta" title={doomed?.repo.path}>{doomed?.repo.path}</p>
    {#if doomed?.risks.length}
      <ul class="bg-destructive/10 text-destructive list-disc rounded-md py-2 pr-3 pl-7 text-ui">
        {#each doomed.risks as r (r)}<li>{r}</li>{/each}
      </ul>
    {/if}
    <div class="flex justify-end gap-2">
      <Button variant="ghost" size="sm" disabled={trashing} onclick={() => (doomed = null)}>{t("Abbrechen")}</Button>
      <Button variant="destructive" size="sm" disabled={trashing} onclick={trashRepo}>
        {trashing ? t("Lösche …") : t("In den Papierkorb")}
      </Button>
    </div>
  </Dialog.Content>
</Dialog.Root>
