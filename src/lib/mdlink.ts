/** Art eines Links aus fremdem Markdown, wie der Browser ihn liest (Tab/Zeilenumbruch fallen weg, Steuerzeichen vorne
 *  auch). "none": javascript:, file:, data:, mailto:, Laufwerke, //host, \\host. */
export function mdLink(href: string): "web" | "relative" | "none" {
  const h = href.replace(/[\t\n\r]/g, "").replace(/^[\0-\x20]+/, "");
  if (/^https?:/i.test(h)) return URL.canParse(h) ? "web" : "none";
  return !h || h.startsWith("#") || /^([a-z][a-z\d+.-]*:|[\\/]{2})/i.test(h) ? "none" : "relative";
}
