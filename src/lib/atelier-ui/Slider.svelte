<script lang="ts">
  import type { HTMLInputAttributes } from "svelte/elements";
  import { cn } from "$lib/utils.js";

  let {
    value = $bindable(0),
    class: className,
    min = 0,
    max = 100,
    style = "",
    ...rest
  }: Omit<HTMLInputAttributes, "type" | "value"> & { value?: number } = $props();

  // WebKit has no selector for the filled part of the track, so its share goes to the CSS as --p.
  const share = $derived(Math.min(1, Math.max(0, (value - Number(min)) / (Number(max) - Number(min)) || 0)));
</script>

<input type="range" class={cn("slider w-24", className)} {min} {max} style="--p: {share}; {style}" bind:value {...rest} />
