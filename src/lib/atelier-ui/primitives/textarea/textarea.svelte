<script lang="ts">
	import { cn, type WithElementRef, type WithoutChildren } from "$lib/utils.js";
	import type { HTMLTextareaAttributes } from "svelte/elements";

	let {
		ref = $bindable(null),
		value = $bindable(),
		class: className,
		density = "default",
		bare = false,
		// Off unless a field opts in: the OS-level check is enabled globally (lib.rs) and would mark names and paths.
		spellcheck = false,
		"data-slot": dataSlot = "textarea",
		...restProps
	}: WithoutChildren<WithElementRef<HTMLTextareaAttributes>> & {
		/** Atelier: sm = text-ui, xs = text-meta like pane fields. */
		density?: "default" | "sm" | "xs";
		/** Atelier: borderless, fixed size, fills its space (editor surfaces). */
		bare?: boolean;
	} = $props();

	const DENSITY = {
		default: "",
		sm: "text-ui md:text-ui",
		xs: "px-2 py-1 text-meta md:text-meta",
	};
	const BARE = "bg-background dark:bg-background field-sizing-fixed min-h-0 resize-none rounded-none border-0 outline-none";
</script>

<textarea
	bind:this={ref}
	data-slot={dataSlot}
	class={cn(
		"border-input dark:bg-input/30 focus-visible:border-ring aria-invalid:outline-destructive aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 disabled:bg-input/50 dark:disabled:bg-input/80 rounded-lg border bg-transparent px-2.5 py-2 text-base transition-colors md:text-sm flex field-sizing-content min-h-16 w-full placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
		DENSITY[density],
		bare && BARE,
		className
	)}
	{spellcheck}
	bind:value
	{...restProps}></textarea>
