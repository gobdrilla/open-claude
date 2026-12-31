// Meldungsleisten ueber allen Ansichten; +page.svelte zeigt sie.
export const notices = $state({
  // Fehler ausserhalb des Scans als Leiste, error wuerde die ganze Liste ersetzen.
  notice: "",
  okNotice: "",
  // Sync-Fehler sichtbar in jeder Ansicht (Liste, Terminal, Git).
  skillNotice: "",
});
