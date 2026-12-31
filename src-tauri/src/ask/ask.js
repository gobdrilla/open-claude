// Alle fremden Texte kommen als textContent in die Seite, nie als HTML.
const $ = (id) => document.getElementById(id);
let token = "";
let locked = true;

const send = (path, extra = "") => fetch(`/${path}?t=${token}${extra}`, { method: "POST" });
/** Hoehe, bei der nichts scrollen muesste; Rust begrenzt auf das Hauptfenster. */
const height = () => `&h=${Math.ceil($("card").offsetHeight + $("scroll").scrollHeight - $("scroll").clientHeight)}`;

for (const type of ["keydown", "keyup"]) {
  addEventListener(
    type,
    (e) => {
      // Browsertasten (Neu laden, Drucken, Suchen) haben hier nichts zu tun; Kopieren bleibt.
      if (e.key === "F5" || (e.ctrlKey && e.key !== "c" && e.key !== "a")) return e.preventDefault();
      if (!["Enter", " ", "Escape"].includes(e.key)) return;
      // Gehaltene Tasten zaehlen auch nach der Sperre nicht.
      if (locked || e.repeat) return e.preventDefault();
      if (type === "keydown" && e.key === "Escape") send("no");
    },
    true,
  );
}
addEventListener("contextmenu", (e) => e.preventDefault());
$("no").onclick = $("x").onclick = () => send("no");
$("yes").onclick = () => send("yes");
// Ein Klick auf das noch gesperrte "Erlauben" naehme "Nein" den Fokus.
document.querySelector("footer").onmousedown = (e) => e.preventDefault();

(async () => {
  const q = await (await fetch("/q")).json();
  token = q.token;
  document.documentElement.lang = q.lang;
  document.documentElement.classList.toggle("dark", q.dark);
  for (const id of ["title", "text", "no", "yes"]) $(id).textContent = q[id];
  $("x").setAttribute("aria-label", q.close);
  if (q.full !== null) {
    $("full").textContent = q.full;
    $("full").hidden = false;
  }
  if (q.expanded !== null) {
    $("more").querySelector("summary").textContent = q.more;
    $("more").querySelector("p").textContent = q.expanded;
    $("more").hidden = false;
    $("more").ontoggle = () => send("size", height());
  }
  $("no").focus();
  // Die Antwort kommt erst, wenn das Fenster zu sehen ist: ab da laeuft die Sperre.
  await send("ready", height());
  setTimeout(() => {
    locked = false;
    $("yes").disabled = false;
  }, 1000);
})();
