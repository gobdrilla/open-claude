<script lang="ts">
  // In eine Frage, bei der ein Klick freigibt, loescht oder Rechte gibt: solange sie im DOM ist (samt
  // Schliess-Animation), gilt das Theme-CSS nicht. Beim Rendern, nicht erst im Effekt: die Frage wird nie mit ihm gezeigt.
  import { onDestroy } from "svelte";
  import { holdThemeCss } from "$lib/themes.svelte";

  onDestroy(holdThemeCss());
</script>
