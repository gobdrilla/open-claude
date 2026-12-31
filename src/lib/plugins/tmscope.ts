// TextMate-Scopes auf Lezer-Tag-Namen (StreamLanguage), damit die --syn-*-Farben der Themes greifen (cm.ts highlight).
// Laengster passender Praefix je Scope; der innerste Scope zuerst. "": Scope zaehlt nicht (weiter aussen suchen).
// null: Grenze (eingebetteter Code in einem String), dort bleibt der Text ungefaerbt.
const MAP: Record<string, string | null> = {
  comment: "comment", "comment.block.documentation": "docComment",
  string: "string", "string.regexp": "regexp",
  constant: "variableName.constant", "constant.numeric": "number", "constant.language": "atom", "constant.language.boolean": "bool",
  "constant.language.null": "null", "constant.character": "string", "constant.character.escape": "escape", "constant.other.color": "color",
  keyword: "keyword", "keyword.control": "controlKeyword", "keyword.operator": "operator", "keyword.other.unit": "unit",
  storage: "keyword", "storage.modifier": "modifier",
  "entity.name": "variableName.definition", "entity.name.function": "variableName.function.definition", "entity.name.type": "typeName",
  "entity.name.class": "typeName", "entity.name.namespace": "namespace", "entity.name.tag": "tagName", "entity.name.section": "heading",
  "entity.other.inherited-class": "typeName", "entity.other.attribute-name": "attributeName",
  "support.function": "variableName.function", "support.class": "typeName", "support.type": "typeName", "support.type.property-name": "propertyName",
  "support.constant": "variableName.constant", "support.variable": "variableName.standard",
  variable: "variableName", "variable.language": "self", "variable.function": "variableName.function",
  "variable.other.property": "propertyName", "variable.other.member": "propertyName", "variable.other.constant": "variableName.constant",
  "variable.other.enummember": "variableName.constant",
  punctuation: "punctuation", "punctuation.definition.string": "", "punctuation.definition.comment": "",
  "markup.heading": "heading", "markup.bold": "strong", "markup.italic": "emphasis", "markup.strikethrough": "strikethrough",
  "markup.inserted": "inserted", "markup.deleted": "deleted", "markup.changed": "changed", "markup.underline.link": "link",
  "markup.quote": "quote", "markup.raw": "monospace", "markup.inline.raw": "monospace",
  invalid: "invalid",
  "meta.embedded": null, "meta.interpolation": null, "meta.template.expression": null,
};

/** Scopes von aussen nach innen (vscode-textmate) -> Token-Name oder null (ohne Farbe). */
export function tagOf(scopes: readonly string[]): string | null {
  for (let i = scopes.length - 1; i >= 0; i--) {
    for (let s = scopes[i]; s; s = s.slice(0, Math.max(0, s.lastIndexOf(".")))) {
      if (!Object.hasOwn(MAP, s)) continue;
      const tag = MAP[s];
      if (tag === null) return null;
      if (tag) return tag;
      break;
    }
  }
  return null;
}

/**
 * Wann eine Grammatik abgeschaltet wird: max langsame Zeilen in Folge, eine ueber stuckMs oder langsame Zeilen
 * von zusammen ueber totalMs (sonst hebelte jede schnelle Zeile dazwischen die Abschaltung aus). Die erste Zeile (Ausdruecke werden
 * erst dann uebersetzt) zaehlt nicht mit, leere Zeilen unterbrechen die Folge nicht.
 */
export function lineBreaker(max = 5, stuckMs = 1000, totalMs = 10_000) {
  let run = 0;
  let total = 0;
  let first = true;
  return (ms: number, slow: boolean, empty: boolean): boolean => {
    if (ms > stuckMs) return true;
    if (empty) return false;
    if (first) return (first = false);
    run = slow ? run + 1 : 0;
    if (slow) total += ms;
    return run >= max || total > totalMs;
  };
}
