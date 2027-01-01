<script lang="ts">
	import { cn, type WithElementRef } from "$lib/utils.js";
	import { inputClass } from "./class.js";
	import type { HTMLInputAttributes, HTMLInputTypeAttribute } from "svelte/elements";

	type InputType = Exclude<HTMLInputTypeAttribute, "file">;

	// density: Atelier addition. sm = forms in panels/dialogs, xs = filter fields in pane bars.
	type Props = WithElementRef<
		Omit<HTMLInputAttributes, "type"> &
			({ type: "file"; files?: FileList } | { type?: InputType; files?: undefined }) & { density?: "default" | "sm" | "xs" }
	>;

	const DENSITY = {
		default: "",
		sm: "h-7 text-ui md:text-ui",
		xs: "h-6 rounded px-1.5 py-0.5 text-meta md:text-meta",
	};

	let {
		ref = $bindable(null),
		value = $bindable(),
		type,
		files = $bindable(),
		class: className,
		density = "default",
		// Off unless a field opts in: the OS-level check is enabled globally (lib.rs) and would mark names and paths.
		spellcheck = false,
		"data-slot": dataSlot = "input",
		onkeydown,
		...restProps
	}: Props = $props();

	// Handlers that close a dialog on Enter move focus to the opener; the same Enter would then click it.
	// Inside a <form> the default stays: there it submits. In a Command too: it ignores an Enter that is already prevented.
	function keydown(e: KeyboardEvent & { currentTarget: EventTarget & HTMLInputElement }) {
		if (e.key === "Enter" && !e.currentTarget.form && dataSlot !== "command-input") e.preventDefault();
		onkeydown?.(e);
	}
</script>

{#if type === "file"}
	<input
		bind:this={ref}
		data-slot={dataSlot}
		class={cn(
			inputClass,
			DENSITY[density],
			className
		)}
		type="file"
		bind:files
		{spellcheck}
		bind:value
		{...restProps}
	/>
{:else}
	<input
		bind:this={ref}
		data-slot={dataSlot}
		class={cn(
			inputClass,
			DENSITY[density],
			className
		)}
		{type}
		{spellcheck}
		bind:value
		onkeydown={keydown}
		{...restProps}
	/>
{/if}
