<script lang="ts">
  import { Dialog } from "$lib/atelier-ui";
  import { DEL, FILES_APP, SHIFT } from "$lib/editor.logic";
  import { t } from "$lib/i18n";
  import { keyLabels, keyPair, keyRange } from "$lib/keys.logic";
  import { keys as keymap } from "$lib/keys.svelte";

  let { open = $bindable(), mac, mod }: { open: boolean; mac: boolean; mod: string } = $props();

  // Windows/Linux spell keys out like the OS does (Strg+Umschalt+N, Enter); the symbols are the Mac way.
  const enter = $derived(mac ? "⏎" : "Enter");
  // Die Hilfe schreibt mit Leerzeichen; "" laesst die Zeile weg.
  const all = (id: string) => keyLabels(keymap.map, id, " + ");
  const key = (id: string) => all(id)[0] ?? "";
  const alt = (...list: string[]) => list.filter(Boolean).join(" / ");
  const range = (dots: boolean, ...ids: string[]) => keyRange(keymap.map, ids, dots, " + ");
  const nine = Array.from({ length: 9 }, (_, i) => `start.open${i + 1}`);
</script>

{#snippet keys(title: string, list: string[][])}
  <section>
    <h3 class="text-muted-foreground text-meta mb-2 font-semibold tracking-wide uppercase">{title}</h3>
    <!-- 16rem, same in every section: spelled-out keys ("Umschalt + Esc / Strg + Umschalt + W") wrapped at 12rem. -->
    <dl class="text-body grid grid-cols-[16rem_1fr] items-center gap-x-4 gap-y-1.5">
      {#each list.filter(([key]) => key) as [key, what] (what)}
        <dt class="border-border text-meta justify-self-start rounded border px-1.5 py-0.5 font-mono whitespace-pre">{key}</dt>
        <dd class="text-muted-foreground">{what}</dd>
      {/each}
    </dl>
  </section>
{/snippet}

<Dialog.Root bind:open>
  <!-- 3xl: room for the spelled-out keys and a one-line description next to them -->
  <Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
    <Dialog.Header>
      <Dialog.Title>{t("Tastenkürzel")}</Dialog.Title>
      <Dialog.Description>{t("Ein Schema für alle Ansichten. Alles lässt sich auch ohne Maus bedienen.")}</Dialog.Description>
    </Dialog.Header>
    <div class="grid gap-5">
      {@render keys(t("Überall"), [
        [range(false, "view.claude", "view.editor", "view.git"), t("Claude / Editor / Git des Projekts (auf der Startseite: des gewählten)")],
        [key("project.reveal"), t("Projektordner im {app} öffnen", { app: FILES_APP })],
        [alt(...all("view.back").reverse()), t("Zurück zu den Projekten, Sitzung läuft weiter")],
        [key("session.new"), t("Neue Claude-Sitzung: Projekt suchen, Enter nimmt das jetzige")],
        [alt("F1", key("help.toggle")), t("Diese Übersicht")],
        [`${mod} + + / − / 0`, t("Zoom größer / kleiner / zurücksetzen")],
        [t("{mod} + Mausrad", { mod }), t("Zoom")],
        [`${mod} + ${SHIFT} + F12`, t("Eigenes Theme-CSS aus / wieder ein")],
      ])}
      {@render keys(t("Startseite"), [
        [t("{enter} / Klick", { enter }), t("Claude im Projekt öffnen")],
        [key("start.new"), t("Neue Sitzung im gewählten Projekt, auch wenn schon eine läuft")],
        ["↑ ↓", t("Projekt wählen")],
        [range(true, ...nine), t("Treffer 1 … 9 öffnen (Ziffern erscheinen, solange die Taste gedrückt ist)")],
        [key("start.search"), t("Suche fokussieren")],
        [key("start.pin"), t("Projekt anpinnen")],
        [key("start.clone"), t("Repo klonen")],
        [key("start.create"), t("Neues Repo anlegen")],
        [key("start.free"), t("Claude ohne Projekt (im Home-Ordner)")],
        [key("start.rescan"), t("Neu einlesen")],
        [key("start.root"), t("Dev-Ordner wechseln")],
        [t("Rechtsklick"), t("Weitere Aktionen, z. B. vom Gerät löschen")],
        ["Esc", t("Suche leeren, sonst schließen (bzw. ins Tray)")],
      ])}
      {@render keys("Claude", [[mac ? "⌘ + C / ⌘ + V" : `${t("Strg")} + ${SHIFT} + C / ${t("Strg")} + V`, t("Im Terminal kopieren / einfügen")], [t("{mod} + Klick auf „Sitzung“", { mod }), t("Gleich eine neue Sitzung im selben Projekt")]])}
      {@render keys("Editor", [
        [key("editor.save"), t("Datei speichern")],
        [key("editor.closeTab"), t("Datei-Tab schließen")],
        [key("editor.quickOpen"), t("Datei suchen und öffnen")],
        [key("editor.commands"), t("Befehlspalette")],
        [key("editor.search"), t("In Dateien suchen")],
        [keyPair(key("editor.fileSymbols"), key("editor.projectSymbols")), t("Symbol in der Datei / im Projekt suchen")],
        [key("editor.problems"), t("Probleme ein- und ausblenden")],
        [key("editor.gotoLine"), t("Zu Zeile springen")],
        [`${mac ? "⌃" : t("Strg")} + Tab / ${mac ? "⌃" : t("Strg")} + ${SHIFT} + Tab`, t("Zuletzt verwendete Dateien durchgehen, Loslassen öffnet")],
        [`F2 / ${DEL}`, t("Im Dateibaum: umbenennen / löschen")],
        [t("Doppelklick auf Tab"), t("Vorschau-Tab (kursiv) behalten")],
        [t("Datei-Tab ziehen"), t("Umsortieren, an eine Kante ziehen teilt den Bereich")],
      ])}
      {@render keys("Git", [
        ["Esc", t("Zurück zu den Projekten")],
        [range(true, "git.changes", "git.history", "git.releases", "git.ci", "git.unity"), t("Änderungen / Verlauf / Releases / CI / Unity")],
        [key("git.fetch"), "Fetch"],
        [key("git.pull"), "Pull"],
        [key("git.push"), "Push"],
        [key("git.refresh"), t("Aktualisieren")],
        [key("git.commit").replace("Enter", enter), "Commit"],
        [t("Leertaste"), t("Datei stagen / unstagen")],
        [keyPair(key("merge.next"), key("merge.prev")), t("Merge-Editor: nächster / vorheriger Konflikt")],
        [key("merge.save"), t("Merge-Editor: speichern")],
      ])}
    </div>
  </Dialog.Content>
</Dialog.Root>
