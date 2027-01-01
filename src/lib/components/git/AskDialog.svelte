<script lang="ts">
  import { t } from "$lib/i18n";
  import { Button, Checkbox, Dialog, HoldTheme } from "$lib/atelier-ui";
  import { pending, setNoAsk } from "$lib/ask.svelte";
  import { onDestroy } from "svelte";

  // Sonst taucht eine offene Rueckfrage beim naechsten Repo wieder auf und wirkt auf das alte.
  onDestroy(() => (pending.ask = null));

  let never = $state(false);
  $effect(() => {
    if (pending.ask) never = false;
  });

  function ok() {
    const a = pending.ask;
    if (!a) return;
    pending.ask = null;
    if (never) setNoAsk(a.key, true);
    a.run();
  }
</script>

<Dialog.Root open={pending.ask !== null} onOpenChange={(o) => !o && (pending.ask = null)}>
  <Dialog.Content class="sm:max-w-sm">
    <HoldTheme />
    <Dialog.Header>
      <Dialog.Title>{pending.ask?.title}</Dialog.Title>
      <Dialog.Description>{pending.ask?.message}</Dialog.Description>
    </Dialog.Header>
    <Checkbox size="md" muted bind:checked={never}>{t("Nicht erneut anzeigen")}</Checkbox>
    <div class="flex justify-end gap-2">
      <Button variant="ghost" size="sm" onclick={() => (pending.ask = null)}>{t("Abbrechen")}</Button>
      <Button size="sm" onclick={ok}>{t("Bestätigen")}</Button>
    </div>
  </Dialog.Content>
</Dialog.Root>
