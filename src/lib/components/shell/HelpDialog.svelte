<script lang="ts">
  import { Dialog } from "$lib/atelier-ui";
  import { FILES_APP, SHIFT } from "$lib/editor.logic";
  import { t } from "$lib/i18n";

  let { open = $bindable(), mac, mod }: { open: boolean; mac: boolean; mod: string } = $props();

  // Windows/Linux spell keys out like the OS does (Strg+Umschalt+N, Enter); the symbols are the Mac way.
  const enter = $derived(mac ? "⏎" : "Enter");
</script>

{#snippet keys(title: string, list: string[][])}
  <section>
    <h3 class="text-muted-foreground text-meta mb-2 font-semibold tracking-wide uppercase">{title}</h3>
    <!-- 16rem, same in every section: spelled-out keys ("Umschalt + Esc / Strg + Umschalt + W") wrapped at 12rem. -->
    <dl class="text-body grid grid-cols-[16rem_1fr] items-center gap-x-4 gap-y-1.5">
      {#each list as [key, what] (key)}
        <dt class="border-border text-meta justify-self-start rounded border px-1.5 py-0.5 font-mono whitespace-nowrap">{key}</dt>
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
        [`${mod} + 1 / 2 / 3`, t("Claude / Editor / Git des Projekts (auf der Startseite: des gewählten)")],
        [`${mod} + ${SHIFT} + E`, t("Projektordner im {app} öffnen", { app: FILES_APP })],
        [`${SHIFT} + Esc / ${mod} + ${SHIFT} + W`, t("Zurück zu den Projekten, Sitzung läuft weiter")],
        [`F1 / ${mod} + /`, t("Diese Übersicht")],
        [`${mod} + + / − / 0`, t("Zoom größer / kleiner / zurücksetzen")],
        [t("{mod} + Mausrad", { mod }), t("Zoom")],
      ])}
      {@render keys(t("Startseite"), [
        [t("{enter} / Klick", { enter }), t("Claude im Projekt öffnen")],
        ["↑ ↓", t("Projekt wählen")],
        [`${mac ? "⌥" : "Alt"} + 1 … 9`, t("Treffer 1 … 9 öffnen (Ziffern erscheinen, solange die Taste gedrückt ist)")],
        [`${mod} + K`, t("Suche fokussieren")],
        [`${mod} + D`, t("Projekt anpinnen")],
        [`${mod} + N`, t("Repo klonen")],
        [`${mod} + ${SHIFT} + N`, t("Neues Repo anlegen")],
        [`${mod} + T`, t("Claude ohne Projekt (im Home-Ordner)")],
        [`${mod} + R`, t("Neu einlesen")],
        [`${mod} + O`, t("Dev-Ordner wechseln")],
        [t("Rechtsklick"), t("Weitere Aktionen, z. B. vom Gerät löschen")],
        ["Esc", t("Suche leeren, sonst schließen (bzw. ins Tray)")],
      ])}
      {@render keys("Claude", [[mac ? "⌘ + C / ⌘ + V" : `${t("Strg")} + ${SHIFT} + C / ${t("Strg")} + V`, t("Im Terminal kopieren / einfügen")]])}
      {@render keys("Editor", [
        [`${mod} + S`, t("Datei speichern")],
        [`${mod} + P`, t("Datei suchen und öffnen")],
        [`${mod} + ${SHIFT} + P`, t("Befehlspalette")],
        [`${mod} + ${SHIFT} + F`, t("In Dateien suchen")],
        [`${mod} + ${SHIFT} + O / ${mod} + T`, t("Symbol in der Datei / im Projekt suchen")],
        [`${mod} + ${SHIFT} + M`, t("Probleme ein- und ausblenden")],
        [`${mac ? "⌃" : t("Strg")} + G`, t("Zu Zeile springen")],
        [`${mac ? "⌃" : t("Strg")} + Tab / ${mac ? "⌃" : t("Strg")} + ${SHIFT} + Tab`, t("Zuletzt verwendete Dateien durchgehen, Loslassen öffnet")],
        [t("Doppelklick auf Tab"), t("Vorschau-Tab (kursiv) behalten")],
        [t("Tab ziehen"), t("Umsortieren, an eine Kante ziehen teilt den Bereich")],
      ])}
      {@render keys("Git", [
        ["Esc", t("Zurück zu den Projekten")],
        ["Alt + 1 … 5", t("Änderungen / Verlauf / Releases / CI / Unity")],
        [`${mod} + ${SHIFT} + F`, "Fetch"],
        [`${mod} + ${SHIFT} + L`, "Pull"],
        [`${mod} + ${SHIFT} + P`, "Push"],
        ["F5", t("Aktualisieren")],
        [`${mod} + ${enter}`, "Commit"],
        [t("Leertaste"), t("Datei stagen / unstagen")],
        [`F7 / ${SHIFT} + F7`, t("Merge-Editor: nächster / vorheriger Konflikt")],
        [`${mod} + S`, t("Merge-Editor: speichern")],
      ])}
    </div>
  </Dialog.Content>
</Dialog.Root>
