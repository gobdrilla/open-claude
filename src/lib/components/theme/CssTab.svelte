<script lang="ts">
  import { untrack } from "svelte";
  import { Row, SectionToggle, Switch, Textarea } from "$lib/atelier-ui";
  import { LOCALE, t } from "$lib/i18n";
  import { HOOKS } from "$lib/hooks";
  import { MOD, SHIFT } from "$lib/editor.logic";
  import { safeMode } from "$lib/safemode";
  import { MAX_CSS_BYTES } from "$lib/themes";
  import { cssDrafts as drafts, current, editTheme, toggleThemeCss, userCss } from "$lib/themes.svelte";
  import { ruleSpot } from "$lib/usercss";

  // Eigenes CSS des aktiven Themes. Geprueft und angewendet wird in themes.svelte.ts.
  const th = $derived(current());
  const text = $derived(drafts[th.id] ?? th.css ?? "");
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  const size = $derived(bytes(text));
  const big = $derived(size > MAX_CSS_BYTES);
  const key = `${MOD} + ${SHIFT} + F12`;

  let area = $state<HTMLTextAreaElement | null>(null);
  let hooks = $state(false);
  let help = $state(false);

  // Kommt der Text nicht aus dem Feld (anderes Theme, Rueckgaengig-Knopf), ein neues Feld: sonst spielt Strg+Z
  // darin alte Eingaben in den neuen Text.
  let field = $state(0);
  let typed = "";
  $effect.pre(() => {
    const now = `${th.id}\n${text}`;
    if (now === typed) return;
    typed = now;
    untrack(() => field++);
  });

  function type(v: string) {
    delete drafts[th.id];
    if (bytes(v) > MAX_CSS_BYTES) drafts[th.id] = v;
    else if (v !== (th.css ?? ""))
      editTheme((x) => {
        if (v) x.css = v;
        else delete x.css;
      }, "css");
    // Erst danach: die erste Eingabe in ein eingebautes Theme wechselt auf seine Kopie.
    typed = `${current().id}\n${v}`;
  }

  /** Leerer Block fuer einen Hook an der Schreibmarke (nie in einem anderen Block), die Marke steht danach darin. */
  export function insert(name: string) {
    const el = area;
    if (!el) return;
    const at = ruleSpot(el.value, el.selectionStart);
    const head = `${at && el.value[at - 1] !== "\n" ? "\n" : ""}[data-ui="${name}"] {\n  `;
    el.focus();
    el.setSelectionRange(at, at);
    // insertText behaelt das native Rueckgaengig; in einem offenen Dialog bekommt das Feld keinen Fokus.
    if (document.activeElement !== el || !document.execCommand("insertText", false, `${head}\n}`)) {
      el.setRangeText(`${head}\n}`);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.setSelectionRange(at + head.length, at + head.length);
  }
</script>

<div class="flex flex-col gap-2 p-3">
  <div class="flex items-center gap-2">
    <span class="flex-1">{t("Eigenes CSS verwenden")}</span>
    <Switch label={t("Eigenes CSS verwenden")} on={!safeMode && !userCss.off} disabled={safeMode} onclick={toggleThemeCss} />
  </div>
  <p class="text-muted-foreground text-meta">
    {safeMode ? t("Abgesicherter Modus: eigenes Theme-CSS ist aus.") : t("Gilt für alle Themes. {key} schaltet es jederzeit aus.", { key })}
  </p>
  {#key field}
    <Textarea
      bind:ref={area}
      density="xs"
      class="h-[min(16rem,32vh)] min-h-24 resize-y field-sizing-fixed font-mono"
      wrap="off"
      aria-label={t("Eigenes CSS")}
      aria-invalid={big || !!userCss.error}
      placeholder={'[data-ui="app.titlebar"] {\n  \n}'}
      value={text}
      oninput={(e) => type(e.currentTarget.value)}
    />
  {/key}
  <p class="text-meta tabular-nums {big ? 'text-destructive' : 'text-muted-foreground'}">
    {t("{n} von 64 KiB", { n: (Math.ceil(size / 102.4) / 10).toLocaleString(LOCALE) })}
  </p>
  <div role="status" class="text-destructive text-meta break-words empty:hidden">
    {#if big}
      {t("Das CSS ist größer als 64 KiB")}. {t("Diese Eingabe wird nicht gespeichert. Gespeichert bleibt der letzte Stand davor.")}
    {:else if userCss.error}
      {t("Zeile {line}, Spalte {column}: {message}", userCss.error)}
    {/if}
  </div>

  <SectionToggle bind:open={hooks}>{t("Hooks einfügen")}</SectionToggle>
  {#if hooks}
    <div class="flex flex-col">
      {#each HOOKS as h (h.name)}
        <Row class="flex-col items-start gap-0" onclick={() => insert(h.name)}>
          <span class="font-mono">{h.name}</span>
          <span class="text-muted-foreground">{h.desc}</span>
        </Row>
      {/each}
    </div>
  {/if}
  <SectionToggle bind:open={help}>{t("Was ist erlaubt?")}</SectionToggle>
  {#if help}
    <ul class="text-muted-foreground text-meta flex list-disc flex-col gap-1 pr-1 pl-5">
      <li>{t("Nur Aussehen: Farben, Schrift, Rahmen, Schatten, Ecken, Übergänge.")}</li>
      <li>{t("Größen und Abstände bis 64px.")}</li>
      <li>{t("Nicht erlaubt: verschieben, überdecken, url().")}</li>
      <li>{t("Textschatten höchstens 4px versetzt.")}</li>
      <li>{t("Listen wie Verläufe oder Schatten bis 32 Einträge.")}</li>
      <li>{t("Fragen, die etwas freigeben oder löschen, erscheinen ohne dein CSS.")}</li>
      <li>{t("Eigene Variablen heißen --theme-…, eigene Animationen theme-…")}</li>
      <li>{t("Code-Fläche, Terminal-Rahmen und einige Bausteine brauchen !important.")}</li>
      <li>{t("Ausweg, wenn etwas unbrauchbar wird: {key}.", { key })}</li>
    </ul>
  {/if}
</div>
