<script lang="ts">
  import { ContextMenu } from "bits-ui";
  import { cn } from "$lib/utils";
  import { menuItem, menuShortcut } from "./menu";

  let { label, onSelect, destructive = false, disabled = false, shortcut }: { label: string; onSelect: () => void; destructive?: boolean; disabled?: boolean; shortcut?: string } = $props();
</script>

<ContextMenu.Item
  class={cn(menuItem, destructive && "text-destructive", disabled && "pointer-events-none opacity-50")}
  {disabled}
  {onSelect}>{label}{#if shortcut}<kbd class={menuShortcut}>{shortcut}</kbd>{/if}</ContextMenu.Item
>
