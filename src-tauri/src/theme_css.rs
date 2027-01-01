//! Prueft CSS, das ein Theme mitbringt. Sicherheitsgrenze: das Theme kann aus dem Netz kommen.
//! Alles ist Erlaubnisliste, ein Verstoss verwirft den ganzen Text. Ausgegeben wird nur, was aus den
//! dekodierten Tokens neu serialisiert wurde, nie Quelltext.

use cssparser::{ParseError, Parser, ParserInput, ToCss, Token, TokenSerializationType};
use std::collections::HashMap;

const MAX_BYTES: usize = 64 * 1024;
const MAX_RULES: u32 = 1000;
const MAX_BLOCKS: u32 = 8; // { }
const MAX_PARENS: u32 = 8; // ( ) [ ] und Funktionen
const MAX_NUMBER: f32 = 10_000.0;
const MAX_HAS: u32 = 10;
/// Alle Deklarationen mit var() zusammen, ausgeschrieben: ungebremst vervielfacht var() in var() die Arbeit je
/// Element (Sekunden pro Bild).
const MAX_EXPANDED: u64 = 32 * 1024;
/// Angenommene Laenge einer Variable, die die App selbst setzt.
const APP_VAR: u64 = 32;
/// Eintraege einer Kommaliste (Hintergruende, Schatten), auch aus var(): jede Ebene malt der Browser je Element.
const MAX_LAYERS: u64 = 32;

const HEAD: &str = "@layer theme, base, components, utilities, user;@layer user{";

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct CssError {
    pub line: u32,
    pub column: u32,
    pub message: String,
}

type Result<T = ()> = std::result::Result<T, CssError>;

struct Node<'i> {
    tok: Token<'i>,
    kids: Vec<Node<'i>>,
    line: u32,
    column: u32,
}

impl Node<'_> {
    fn err(&self, message: String) -> CssError {
        CssError {
            line: self.line,
            column: self.column,
            message,
        }
    }

    fn blank(&self) -> bool {
        matches!(self.tok, Token::WhiteSpace(_) | Token::Comment(_))
    }

    fn show(&self) -> String {
        let s = match self.tok {
            Token::Function(ref name) => format!("{name}()"),
            ref t => t.to_css_string(),
        };
        s.chars().take(40).collect()
    }

    fn no(&self) -> CssError {
        let x = self.show();
        self.err(tr!(
            "`{x}` ist hier nicht erlaubt",
            "`{x}` is not allowed here"
        ))
    }
}

pub fn check(css: &str) -> Result<String> {
    let css = css.strip_prefix('\u{feff}').unwrap_or(css);
    if css.len() > MAX_BYTES {
        let message = tr!(
            "Das CSS ist größer als 64 KiB",
            "The CSS is larger than 64 KiB"
        );
        return Err(CssError {
            line: 1,
            column: 1,
            message,
        });
    }
    if let Some(at) = css.find(|c: char| c.is_control() && !"\t\n\r\x0c".contains(c)) {
        let before = &css[..at];
        let line = before.matches('\n').count() as u32 + 1;
        let column = before
            .rsplit('\n')
            .next()
            .unwrap_or("")
            .encode_utf16()
            .count() as u32
            + 1;
        let message = tr!(
            "Steuerzeichen sind nicht erlaubt",
            "Control characters are not allowed"
        );
        return Err(CssError {
            line,
            column,
            message,
        });
    }
    // Ein `;` hinter dem Text: kommt es nicht als eigenes Token auf oberster Ebene an, ist etwas offen
    // (Block, Kommentar, String), was der Tokenizer sonst stillschweigend schliesst.
    let src = format!("{css}\n;");
    let mut input = ParserInput::new(&src);
    let mut nodes = tree(&mut Parser::new(&mut input), css.len(), 0, 0)?;
    nodes.pop();

    let mut out = String::from(HEAD);
    let mut checker = Checker {
        rules: 0,
        has: 0,
        decls: Vec::new(),
    };
    checker.list(&nodes, Ctx::Top, &mut out)?;
    expansion(&checker.decls)?;
    out.push('}');
    Ok(out)
}

/// Token-Baum mit begrenzter Tiefe, damit nichts Weiteres rekursiv ueberlaufen kann.
fn tree<'i>(p: &mut Parser<'i, '_>, len: usize, blocks: u32, parens: u32) -> Result<Vec<Node<'i>>> {
    let mut out = Vec::new();
    loop {
        let at = p.position().byte_index();
        let loc = p.current_source_location();
        let Ok(tok) = p.next_including_whitespace_and_comments().cloned() else {
            return Ok(out);
        };
        let mut node = Node {
            tok,
            kids: Vec::new(),
            line: loc.line + 1,
            column: loc.column,
        };
        let unclosed = |n: &Node| n.err(tr!("Nicht geschlossen", "Not closed"));
        let sentinel = at == len + 1;
        if sentinel && (blocks, parens) != (0, 0) {
            // Der Aufrufer ersetzt die Stelle durch die des offenen Blocks.
            return Err(CssError {
                line: 0,
                column: 0,
                message: String::new(),
            });
        }
        if !sentinel && !matches!(node.tok, Token::WhiteSpace(_)) && p.position().byte_index() > len
        {
            return Err(unclosed(&node));
        }
        if matches!(node.tok, Token::QuotedString(ref s) if s.contains("</")) {
            return Err(node.no());
        }
        let (b, q) = match node.tok {
            Token::CurlyBracketBlock => (blocks + 1, parens),
            Token::Function(_) | Token::ParenthesisBlock | Token::SquareBracketBlock => {
                (blocks, parens + 1)
            }
            _ => {
                out.push(node);
                continue;
            }
        };
        if b > MAX_BLOCKS || q > MAX_PARENS {
            return Err(node.err(tr!("Zu tief verschachtelt", "Nested too deeply")));
        }
        let kids: std::result::Result<_, ParseError<CssError>> =
            p.parse_nested_block(|p| tree(p, len, b, q).map_err(|e| p.new_custom_error(e)));
        node.kids = match kids {
            Ok(k) => k,
            Err(ParseError {
                kind: cssparser::ParseErrorKind::Custom(e),
                ..
            }) if e.line != 0 => return Err(e),
            Err(_) => return Err(unclosed(&node)),
        };
        // Ohne schliessende Klammer laeuft der Block bis hinter das Sentinel.
        if p.position().byte_index() > len {
            return Err(unclosed(&node));
        }
        out.push(node);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Ctx {
    Top,
    Style,
    Keyframes,
    Frame,
}

/// Welche Werte eine Eigenschaft annimmt.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Any,
    /// Malt ueber den eigenen Kasten hinaus: kurze Laengen, kein calc.
    Paint,
    /// Eigene und Farb-Variablen. Sie landen per var() auch in Paint, darum dieselben Grenzen.
    Custom,
    /// margin, padding, gap, Breiten und Hoehen: nur kleine nicht-negative Literale.
    Space,
    Tracking,
    LineHeight,
    FontSize,
    /// font-family und --font-*: der einzige Ort fuer Strings.
    Family,
    Animation,
}

/// Variablen, die ein Theme setzen und lesen darf; dazu eigene mit `--theme-`. Alles andere (--tw-*,
/// --spacing, --shadow-*, --text-*, ...) steuert in der App Groessen, Lagen oder Texte.
const VARS: &[&str] = &[
    "background",
    "foreground",
    "card",
    "card-foreground",
    "popover",
    "popover-foreground",
    "primary",
    "primary-foreground",
    "primary-2",
    "secondary",
    "secondary-foreground",
    "muted",
    "muted-foreground",
    "accent",
    "accent-foreground",
    "destructive",
    "destructive-foreground",
    "border",
    "input",
    "ring",
    "chrome",
    "success",
    "warning",
    "info",
    "syn-string",
    "syn-regexp",
    "syn-number",
    "syn-type",
    "syn-fn",
    "syn-prop",
    "syn-meta",
    "syn-const",
    "syn-keyword",
    "syn-comment",
    "syn-operator",
    "bracket-1",
    "bracket-2",
    "bracket-3",
    "terminal",
    "activity",
    "files",
    "editor",
    "code-text",
    "line-number",
    "current-line",
    "code-selection",
    "focus-tint",
    "glow-color",
    "radius",
];
const FONT_VARS: &[&str] = &["--font-sans", "--font-mono"];

fn own_var(name: &str) -> bool {
    name.starts_with("--theme-") || name.strip_prefix("--").is_some_and(|n| VARS.contains(&n))
}

fn kind(name: &str) -> Option<Kind> {
    if name.starts_with("--") {
        return if FONT_VARS.contains(&name) {
            Some(Kind::Family)
        } else {
            own_var(name).then_some(Kind::Custom)
        };
    }
    let plain = |p: &str| p.ends_with("color") || p.ends_with("style") || p.ends_with("radius");
    Some(match name {
        "color" | "content" => Kind::Any,
        "box-shadow" | "text-shadow" | "border-spacing" => Kind::Paint,
        "border-collapse" | "text-decoration-line" | "stroke" => Kind::Any,
        "text-transform" | "text-align" | "text-overflow" | "white-space" => Kind::Any,
        "display" | "opacity" | "visibility" | "cursor" | "fill" | "filter" => Kind::Any,
        "overflow" | "overflow-x" | "overflow-y" | "overflow-wrap" => Kind::Any,
        "caret-color" | "accent-color" | "scrollbar-color" | "scrollbar-width" => Kind::Any,
        "letter-spacing" | "word-spacing" => Kind::Tracking,
        "line-height" => Kind::LineHeight,
        "font" | "font-size" => Kind::FontSize,
        "font-family" => Kind::Family,
        "font-weight" | "font-style" | "font-stretch" | "font-kerning" | "font-optical-sizing" => {
            Kind::Any
        }
        "font-feature-settings" | "font-variation-settings" => Kind::Any,
        "animation" | "animation-name" => Kind::Animation,
        "gap" | "row-gap" | "column-gap" => Kind::Space,
        // Feste Gross-Masse liessen ein schwebendes Element der App alles verdecken.
        "width" | "height" => Kind::Space,
        _ if name.starts_with("font-variant") || name.starts_with("font-synthesis") => Kind::Any,
        _ if ["margin", "padding", "min-", "max-"]
            .iter()
            .any(|p| name.starts_with(p)) =>
        {
            Kind::Space
        }
        _ if name.starts_with("background") || name.starts_with("transition") => Kind::Any,
        _ if name.starts_with("animation-") => Kind::Any,
        // border-image malt auch mit blossem Gradienten beliebig weit nach aussen.
        _ if name.starts_with("border-image") => return None,
        _ if ["border", "outline", "text-decoration", "stroke"]
            .iter()
            .any(|p| name.starts_with(p)) =>
        {
            if plain(name) {
                Kind::Any
            } else {
                Kind::Paint
            }
        }
        _ => return None,
    })
}

const COLOR_FNS: &[&str] = &[
    "rgb",
    "rgba",
    "hsl",
    "hsla",
    "hwb",
    "lab",
    "lch",
    "oklab",
    "oklch",
    "color",
    "color-mix",
    "light-dark",
    "linear-gradient",
    "radial-gradient",
    "conic-gradient",
    "repeating-linear-gradient",
    "repeating-radial-gradient",
    "repeating-conic-gradient",
    "cubic-bezier",
    "steps",
    "linear",
    "hue-rotate",
    "saturate",
    "brightness",
    "contrast",
    "grayscale",
    "sepia",
    "invert",
    "opacity",
];
const MATH_FNS: &[&str] = &["calc", "min", "max", "clamp"];
const ANIMATION_WORDS: &[&str] = &[
    "none",
    "infinite",
    "alternate",
    "alternate-reverse",
    "reverse",
    "normal",
    "forwards",
    "backwards",
    "both",
    "running",
    "paused",
    "linear",
    "ease",
    "ease-in",
    "ease-out",
    "ease-in-out",
    "step-start",
    "step-end",
    "inherit",
    "initial",
    "unset",
    "revert",
    "revert-layer",
];
const SELECTOR_FNS: &[&str] = &[
    "not",
    "is",
    "where",
    "has",
    "nth-child",
    "nth-last-child",
    "nth-of-type",
    "nth-last-of-type",
    "dir",
    "lang",
    "selector",
];

fn listed(list: &[&str], name: &str) -> bool {
    list.iter().any(|x| x.eq_ignore_ascii_case(name))
}

fn number(n: &Node) -> Result {
    let v = match n.tok {
        Token::Number { value, .. } | Token::Dimension { value, .. } => value,
        Token::Percentage { unit_value, .. } => unit_value * 100.0,
        _ => return Ok(()),
    };
    if v.abs() <= MAX_NUMBER {
        return Ok(());
    }
    Err(n.err(tr!("Zahl über 10000", "Number above 10000")))
}

/// Grenzen je Art; `slash`: Zahl ist die Zeilenhoehe in `font: 12px/1.5`.
fn limit(n: &Node, kind: Kind, slash: bool) -> Result {
    let (value, unit) = match n.tok {
        Token::Number { value, .. } => (value, ""),
        Token::Percentage { unit_value, .. } => (unit_value * 100.0, "%"),
        Token::Dimension {
            value, ref unit, ..
        } => (value, &**unit),
        _ => return Ok(()),
    };
    let unit = unit.to_ascii_lowercase();
    // (kleinster, groesster) Wert
    let range = match (kind, unit.as_str()) {
        (Kind::Paint, "" | "px") => (-64.0, 64.0),
        (Kind::Paint, "em") => (-2.0, 2.0),
        (Kind::Paint, "rem") => (-4.0, 4.0),
        (Kind::Custom, "" | "px") => (-64.0, 64.0),
        (Kind::Custom, "em") => (-2.0, 2.0),
        (Kind::Custom, "rem") => (-4.0, 4.0),
        (Kind::Custom, "%") => (-100.0, 100.0),
        (Kind::Custom, "deg" | "turn" | "rad" | "grad" | "s" | "ms") => (-MAX_NUMBER, MAX_NUMBER),
        (Kind::Space, "" | "px") => (0.0, 64.0),
        (Kind::Space, "em") => (0.0, 2.0),
        (Kind::Space, "rem") => (0.0, 4.0),
        // Stark negativ schiebt Buchstaben uebereinander und damit den Text um.
        (Kind::Tracking, "" | "px") => (-1.0, 16.0),
        (Kind::Tracking, "em") => (-0.1, 1.0),
        (Kind::Tracking, "rem") => (-0.0625, 1.0),
        (Kind::LineHeight, "" | "em") => (0.0, 3.0),
        (Kind::LineHeight, "%") => (0.0, 300.0),
        (Kind::LineHeight, "px") => (0.0, 64.0),
        (Kind::FontSize, "") if slash => (0.0, 3.0),
        (Kind::FontSize, "") => (0.0, 1000.0), // Schriftstaerke
        (Kind::FontSize, "px") => (0.0, 64.0),
        (Kind::FontSize, "rem") => (0.0, 4.0),
        // Relativ nur verkleinern: verschachtelt vervielfacht sich die Groesse.
        (Kind::FontSize, "em") => (0.0, 1.0),
        (Kind::FontSize, "%") => (0.0, 100.0),
        (Kind::Any | Kind::Animation, _) => return Ok(()),
        _ => return Err(n.no()),
    };
    if value >= range.0 && value <= range.1 {
        return Ok(());
    }
    let x = n.show();
    Err(n.err(tr!(
        "`{x}` liegt außerhalb der Grenze für diese Eigenschaft",
        "`{x}` is outside the limit for this property"
    )))
}

fn value(nodes: &[Node], kind: Kind, math: bool) -> Result {
    let mut slash = false;
    for n in nodes {
        number(n)?;
        limit(n, kind, slash)?;
        if !n.blank() {
            slash = n.tok == Token::Delim('/');
        }
        match n.tok {
            Token::WhiteSpace(_) | Token::Comment(_) | Token::Comma => {}
            Token::Ident(ref id) => {
                let ok = match kind {
                    Kind::Animation => listed(ANIMATION_WORDS, id) || id.starts_with("theme-"),
                    // `larger` vervielfacht sich verschachtelt.
                    Kind::FontSize => !id.eq_ignore_ascii_case("larger"),
                    _ => true,
                };
                if !ok {
                    return Err(n.no());
                }
            }
            Token::Number { .. } if kind != Kind::Family => {}
            Token::Percentage { .. } | Token::Dimension { .. } if kind != Kind::Family => {}
            Token::Hash(_) | Token::IDHash(_) if kind != Kind::Family => {}
            Token::QuotedString(_) if kind == Kind::Family => {}
            Token::Delim('/') if kind != Kind::Family => {}
            Token::Delim('+' | '-' | '*') if math => {}
            Token::ParenthesisBlock if math => value(&n.kids, kind, true)?,
            Token::Function(ref f) => function(n, f, kind, math)?,
            _ => return Err(n.no()),
        }
    }
    Ok(())
}

fn function(n: &Node, name: &str, kind: Kind, math: bool) -> Result {
    let literal_only = matches!(
        kind,
        Kind::Space | Kind::Tracking | Kind::LineHeight | Kind::FontSize
    );
    if literal_only {
        return Err(n.no());
    }
    if name.eq_ignore_ascii_case("var") {
        let mut kids = n.kids.iter().skip_while(|k| k.blank());
        let first = kids.next().ok_or_else(|| n.no())?;
        let Token::Ident(ref var) = first.tok else {
            return Err(first.no());
        };
        // Schrift-Variablen tragen Strings: nur dort, wo ein Schriftname steht.
        let ok = if FONT_VARS.contains(&&**var) {
            kind == Kind::Family
        } else {
            own_var(var) && kind != Kind::Animation
        };
        if !ok {
            return Err(first.no());
        }
        return match kids.find(|k| !k.blank()) {
            None => Ok(()),
            Some(c) if c.tok == Token::Comma => {
                let at = n
                    .kids
                    .iter()
                    .position(|k| k.tok == Token::Comma)
                    .unwrap_or(0);
                value(&n.kids[at + 1..], kind, math)
            }
            Some(other) => Err(other.no()),
        };
    }
    if listed(MATH_FNS, name) && matches!(kind, Kind::Any | Kind::Animation) {
        return value(&n.kids, Kind::Any, true);
    }
    if listed(COLOR_FNS, name) && kind != Kind::Family {
        // Farben rechnen mit eigenen Zahlen (rgb 255, hsl 360); eine Laenge entsteht daraus nie.
        let inner = if name.eq_ignore_ascii_case("light-dark") {
            kind
        } else {
            Kind::Any
        };
        return value(&n.kids, inner, math);
    }
    Err(n.no())
}

fn trim<'a, 'i>(mut n: &'a [Node<'i>]) -> &'a [Node<'i>] {
    while n.first().is_some_and(Node::blank) {
        n = &n[1..];
    }
    while n.last().is_some_and(Node::blank) {
        n = &n[..n.len() - 1];
    }
    n
}

/// Tokens neu schreiben; Kommentare fallen weg, Leerraum wird ein Leerzeichen.
fn write(nodes: &[Node], out: &mut String) {
    let mut space = false;
    let mut prev: Option<TokenSerializationType> = None;
    for n in nodes {
        if n.blank() {
            space |= matches!(n.tok, Token::WhiteSpace(_));
            continue;
        }
        let ty = n.tok.serialization_type();
        if let Some(prev) = prev {
            if space {
                out.push(' ');
            } else if prev.needs_separator_when_before(ty) {
                out.push_str("/**/");
            }
        }
        space = false;
        prev = Some(ty);
        // Schreiben in einen String schlaegt nicht fehl.
        let _ = n.tok.to_css(out);
        let close = match n.tok {
            Token::Function(_) | Token::ParenthesisBlock => ')',
            Token::SquareBracketBlock => ']',
            Token::CurlyBracketBlock => '}',
            _ => continue,
        };
        write(&n.kids, out);
        out.push(close);
        prev = Some(Token::CloseParenthesis.serialization_type());
    }
}

struct Decl {
    /// Name, wenn die Deklaration eine Variable setzt.
    var: Option<String>,
    len: u64,
    /// Kommas der Liste, Fallbacks mitgezaehlt.
    commas: u64,
    /// Jede var() im Wert, auch in Funktionen und Fallbacks.
    refs: Vec<String>,
    line: u32,
    column: u32,
}

struct Checker {
    rules: u32,
    has: u32,
    decls: Vec<Decl>,
}

fn refs(nodes: &[Node], out: &mut Vec<String>) {
    for n in nodes {
        if matches!(n.tok, Token::Function(ref f) if f.eq_ignore_ascii_case("var")) {
            if let Some(Token::Ident(name)) = n.kids.iter().find(|k| !k.blank()).map(|k| &k.tok) {
                out.push(name.to_string());
            }
        }
        refs(&n.kids, out);
    }
}

fn commas(nodes: &[Node]) -> u64 {
    let mut all = 0;
    for n in nodes {
        match n.tok {
            Token::Comma => all += 1,
            // Das erste Komma trennt nur den Fallback ab.
            Token::Function(ref f) if f.eq_ignore_ascii_case("var") => {
                all += commas(&n.kids).saturating_sub(1)
            }
            _ => {}
        }
    }
    all
}

/// Obergrenze fuer jede Kaskade: je Variable zaehlt ihre laengste Deklaration. Im Kreis: ueber der Grenze.
fn expansion(decls: &[Decl]) -> Result {
    /// (Bytes, Listeneintraege), ausgeschrieben.
    type Size = (u64, u64);
    const OVER: Size = (MAX_EXPANDED + 1, MAX_LAYERS + 1);
    fn size<'a>(
        name: &'a str,
        by_var: &HashMap<&'a str, Vec<&'a Decl>>,
        memo: &mut HashMap<&'a str, Size>,
        depth: u32,
    ) -> Size {
        if let Some(&n) = memo.get(name) {
            return n;
        }
        // Lange Ketten gelten wie Kreise als zu gross, damit die Rekursion nicht den Stack sprengt.
        if depth > 32 {
            return OVER;
        }
        memo.insert(name, OVER);
        let mut max = (APP_VAR, 1);
        for d in by_var.get(name).into_iter().flatten() {
            let s = expanded(d, by_var, memo, depth + 1);
            max = (max.0.max(s.0), max.1.max(s.1));
        }
        memo.insert(name, max);
        max
    }
    fn expanded<'a>(
        d: &'a Decl,
        by_var: &HashMap<&'a str, Vec<&'a Decl>>,
        memo: &mut HashMap<&'a str, Size>,
        depth: u32,
    ) -> Size {
        d.refs.iter().fold((d.len, d.commas + 1), |sum, r| {
            let s = size(r, by_var, memo, depth);
            (sum.0.saturating_add(s.0), sum.1.saturating_add(s.1 - 1))
        })
    }
    let mut by_var: HashMap<&str, Vec<&Decl>> = HashMap::new();
    for d in decls {
        if let Some(name) = &d.var {
            by_var.entry(name).or_default().push(d);
        }
    }
    let mut memo = HashMap::new();
    let mut total = 0u64;
    for d in decls {
        let (bytes, layers) = expanded(d, &by_var, &mut memo, 0);
        if !d.refs.is_empty() {
            total = total.saturating_add(bytes);
        }
        let message = if total > MAX_EXPANDED {
            tr!(
                "`var()` vervielfacht sich hier zu stark (mehr als 32 KiB ausgeschrieben oder im Kreis)",
                "`var()` multiplies too much here (more than 32 KiB written out, or circular)"
            )
        } else if layers > MAX_LAYERS {
            tr!(
                "Mehr als 32 Einträge in einer Kommaliste",
                "More than 32 entries in one comma list"
            )
        } else {
            continue;
        };
        return Err(CssError {
            line: d.line,
            column: d.column,
            message,
        });
    }
    Ok(())
}

/// Ein versetzter Textschatten zeichnet die Beschriftung ueber die daneben: Versatz nur als Verzierung.
fn text_shadow(val: &[Node]) -> Result {
    for shadow in val.split(|n| n.tok == Token::Comma) {
        let (mut lengths, mut early_var) = (0, None);
        for n in shadow {
            let (v, unit) = match n.tok {
                Token::Number { value, .. } => (value, ""),
                Token::Dimension {
                    value, ref unit, ..
                } => (value, &**unit),
                Token::Function(ref f) if f.eq_ignore_ascii_case("var") => {
                    if lengths < 2 {
                        early_var.get_or_insert(n);
                    }
                    continue;
                }
                _ => continue,
            };
            lengths += 1;
            let max = if unit.ends_with("em") || unit.ends_with("EM") {
                0.25
            } else {
                4.0
            };
            if lengths <= 2 && v.abs() > max {
                let x = n.show();
                return Err(n.err(tr!(
                    "Textschatten: `{x}` versetzt zu weit (höchstens 4px)",
                    "Text shadow: `{x}` is offset too far (4px at most)"
                )));
            }
        }
        // Steht var() vor dem Versatz, kann es ihn selbst liefern, ausser alle drei Laengen stehen schon da.
        if let Some(n) = early_var.filter(|_| lengths < 3) {
            return Err(n.err(tr!(
                "Textschatten: Versatz und Weichzeichnung als Zahlen schreiben, `var()` nur für die Farbe",
                "Text shadow: write offsets and blur as numbers, `var()` only for the color"
            )));
        }
    }
    Ok(())
}

impl Checker {
    fn list(&mut self, nodes: &[Node], ctx: Ctx, out: &mut String) -> Result {
        let ends = |n: &Node| matches!(n.tok, Token::Semicolon | Token::CurlyBracketBlock);
        for segment in nodes.split_inclusive(ends) {
            let end = segment.last().filter(|n| ends(n));
            let head = trim(&segment[..segment.len() - usize::from(end.is_some())]);
            let block = end.filter(|n| n.tok == Token::CurlyBracketBlock);
            match (head.first(), block) {
                (None, None) => {
                    // In Deklarationen sind leere `;` harmlos, sonst nicht.
                    if let Some(semi) = end.filter(|_| !matches!(ctx, Ctx::Style | Ctx::Frame)) {
                        return Err(semi.no());
                    }
                }
                (None, Some(block)) => return Err(block.no()),
                (Some(first), Some(block)) => self.rule(first, head, block, ctx, out)?,
                (Some(first), None) => {
                    if !matches!(ctx, Ctx::Style | Ctx::Frame)
                        || matches!(first.tok, Token::AtKeyword(_))
                    {
                        return Err(first.no());
                    }
                    self.decls.push(declaration(head, out)?);
                }
            }
        }
        Ok(())
    }

    fn rule(
        &mut self,
        first: &Node,
        head: &[Node],
        block: &Node,
        ctx: Ctx,
        out: &mut String,
    ) -> Result {
        if ctx == Ctx::Frame {
            return Err(block.no());
        }
        self.rules += 1;
        if self.rules > MAX_RULES {
            return Err(first.err(tr!("Mehr als 1000 Regeln", "More than 1000 rules")));
        }
        let inner = if let Token::AtKeyword(ref at) = first.tok {
            let prelude = &head[1..];
            let at = at.to_ascii_lowercase();
            let inner = match at.as_str() {
                _ if ctx == Ctx::Keyframes => return Err(first.no()),
                "media" | "supports" | "container" => {
                    self.condition(prelude)?;
                    ctx
                }
                "keyframes" => {
                    // Nur eigene Namen: die Keyframes der App verschieben und vergroessern.
                    match trim(prelude) {
                        [Node {
                            tok: Token::Ident(name),
                            ..
                        }] if name.starts_with("theme-") => {}
                        _ => {
                            return Err(first.err(tr!(
                                "Der Name von @keyframes muss mit `theme-` beginnen",
                                "The name of @keyframes has to start with `theme-`"
                            )))
                        }
                    }
                    Ctx::Keyframes
                }
                _ => return Err(first.no()),
            };
            out.push('@');
            out.push_str(&at);
            out.push(' ');
            write(prelude, out);
            inner
        } else if ctx == Ctx::Keyframes {
            for n in head {
                number(n)?;
                let ok = match n.tok {
                    Token::Ident(ref id) => listed(&["from", "to"], id),
                    Token::Percentage { .. } | Token::Comma => true,
                    _ => n.blank(),
                };
                if !ok {
                    return Err(n.no());
                }
            }
            write(head, out);
            Ctx::Frame
        } else {
            // `--x: {…}` liest der Browser als Variable, nicht als Regel.
            if matches!(first.tok, Token::Ident(ref id) if id.starts_with("--")) {
                return Err(block.no());
            }
            self.selector(head, false, false)?;
            write(head, out);
            Ctx::Style
        };
        out.push('{');
        self.list(&block.kids, inner, out)?;
        out.push('}');
        Ok(())
    }

    fn condition(&mut self, nodes: &[Node]) -> Result {
        for (i, n) in nodes.iter().enumerate() {
            number(n)?;
            // Nie `</` ausgeben (Ausbruch aus einem <style>).
            let next = nodes[i + 1..]
                .iter()
                .find(|k| !matches!(k.tok, Token::Comment(_)));
            if n.tok == Token::Delim('<') && next.is_some_and(|k| k.tok == Token::Delim('/')) {
                return Err(n.no());
            }
            match n.tok {
                Token::WhiteSpace(_) | Token::Comment(_) | Token::Comma | Token::Colon => {}
                Token::Ident(_) | Token::Hash(_) | Token::IDHash(_) => {}
                Token::Number { .. } | Token::Percentage { .. } | Token::Dimension { .. } => {}
                Token::Delim('/' | '<' | '>' | '=') => {}
                Token::ParenthesisBlock => self.condition(&n.kids)?,
                Token::Function(ref f) if f.eq_ignore_ascii_case("selector") => {
                    self.selector(&n.kids, false, false)?
                }
                Token::Function(ref f)
                    if listed(COLOR_FNS, f)
                        || listed(MATH_FNS, f)
                        || f.eq_ignore_ascii_case("var") =>
                {
                    self.condition(&n.kids)?
                }
                _ => return Err(n.no()),
            }
        }
        Ok(())
    }

    fn selector(&mut self, nodes: &[Node], nth: bool, in_has: bool) -> Result {
        for (i, n) in nodes.iter().enumerate() {
            number(n)?;
            match n.tok {
                Token::WhiteSpace(_)
                | Token::Comment(_)
                | Token::Comma
                | Token::Ident(_)
                | Token::IDHash(_) => {}
                Token::Delim('.' | '&' | '>' | '+' | '~') => {}
                Token::Delim('*') if !in_has => {}
                Token::Delim('-') | Token::Number { .. } | Token::Dimension { .. } if nth => {}
                Token::Colon => {
                    let next = nodes[i + 1..]
                        .iter()
                        .find(|k| !matches!(k.tok, Token::Comment(_)));
                    if !matches!(
                        next.map(|k| &k.tok),
                        Some(Token::Colon | Token::Ident(_) | Token::Function(_))
                    ) {
                        return Err(n.no());
                    }
                }
                Token::SquareBracketBlock => {
                    for k in &n.kids {
                        match k.tok {
                            Token::WhiteSpace(_)
                            | Token::Comment(_)
                            | Token::Ident(_)
                            | Token::QuotedString(_) => {}
                            Token::Delim('=') | Token::IncludeMatch | Token::DashMatch => {}
                            Token::PrefixMatch | Token::SuffixMatch | Token::SubstringMatch => {}
                            _ => return Err(k.no()),
                        }
                    }
                }
                Token::Function(ref f) if listed(SELECTOR_FNS, f) => {
                    let has = f.eq_ignore_ascii_case("has");
                    if has {
                        self.has += 1;
                        if self.has > MAX_HAS {
                            return Err(n.err(tr!(
                                "Mehr als 10-mal `:has()`",
                                "`:has()` more than 10 times"
                            )));
                        }
                    }
                    let nth = f.to_ascii_lowercase().starts_with("nth-");
                    self.selector(&n.kids, nth, in_has || has)?;
                }
                _ => return Err(n.no()),
            }
        }
        Ok(())
    }
}

fn declaration(nodes: &[Node], out: &mut String) -> Result<Decl> {
    let first = &nodes[0];
    let Token::Ident(ref name) = first.tok else {
        return Err(first.no());
    };
    let name = if name.starts_with("--") {
        name.to_string()
    } else {
        name.to_ascii_lowercase()
    };
    let rest = trim(&nodes[1..]);
    let Some((colon, mut val)) = rest.split_first().filter(|(c, _)| c.tok == Token::Colon) else {
        return Err(first.no());
    };
    let Some(kind) = kind(&name) else {
        let x: String = name.chars().take(40).collect();
        return Err(first.err(tr!(
            "Eigenschaft `{x}` ist nicht erlaubt",
            "Property `{x}` is not allowed"
        )));
    };
    val = trim(val);

    let mut important = false;
    if let Some((last, before)) = val.split_last() {
        if matches!(last.tok, Token::Ident(ref id) if id.eq_ignore_ascii_case("important")) {
            if let Some((bang, before)) = trim(before).split_last() {
                if bang.tok == Token::Delim('!') {
                    important = true;
                    val = trim(before);
                }
            }
        }
    }
    if val.is_empty() && !name.starts_with("--") {
        return Err(colon.err(tr!("Wert fehlt", "Value missing")));
    }

    if name == "content" {
        // Kein eigener Text: sonst liesse sich eine Frage nachmachen.
        let ok = match val {
            [Node {
                tok: Token::QuotedString(s),
                ..
            }] => s.is_empty(),
            [Node {
                tok: Token::Ident(id),
                ..
            }] => id.eq_ignore_ascii_case("none"),
            _ => false,
        };
        if !ok {
            return Err(val[0].err(tr!(
                "`content` darf nur `\"\"` oder `none` sein",
                "`content` may only be `\"\"` or `none`"
            )));
        }
    } else {
        value(val, kind, false)?;
    }
    if name == "text-shadow" {
        text_shadow(val)?;
    }

    let start = out.len();
    let _ = cssparser::serialize_identifier(&name, out);
    out.push(':');
    write(val, out);
    if important {
        out.push_str("!important");
    }
    out.push(';');
    let mut decl = Decl {
        var: None,
        len: (out.len() - start) as u64,
        commas: commas(val),
        refs: Vec::new(),
        line: first.line,
        column: first.column,
    };
    refs(val, &mut decl.refs);
    if name.starts_with("--") {
        decl.var = Some(name);
    }
    Ok(decl)
}

#[tauri::command]
pub fn theme_css_check(css: String) -> Result<String> {
    check(&css)
}

/// Was die Frage zeigt: genau das, was angewendet wuerde (ohne Kommentare), umbrochen, unsichtbare Zeichen als
/// CSS-Escape. None: keine Regel, nichts zu fragen.
fn readable(checked: &str) -> Option<String> {
    let inner = checked.strip_prefix(HEAD)?.strip_suffix('}')?;
    fn line(s: &mut String, depth: usize) {
        s.truncate(s.trim_end().len());
        s.push('\n');
        s.extend(std::iter::repeat_n("  ", depth));
    }
    fn put(s: &mut String, c: char) {
        if crate::plugin_proc::hidden(c) {
            s.push_str(&format!("\\{:X} ", c as u32));
        } else {
            s.push(c);
        }
    }
    let (mut s, mut depth, mut quoted) = (String::new(), 0, false);
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                s.push(c);
                chars.next().into_iter().for_each(|c| put(&mut s, c));
            }
            '{' if !quoted => {
                s.push_str(" {");
                depth += 1;
                line(&mut s, depth);
            }
            '}' if !quoted => {
                depth = usize::saturating_sub(depth, 1);
                line(&mut s, depth);
                s.push('}');
                line(&mut s, depth);
            }
            ';' if !quoted => {
                s.push(c);
                line(&mut s, depth);
            }
            ' ' if s.ends_with([' ', '\n']) && !quoted => {}
            c => {
                quoted ^= c == '"';
                put(&mut s, c);
            }
        }
    }
    s.truncate(s.trim_end().len());
    (!s.is_empty()).then_some(s)
}

/// Name aus fremder Hand: eine Zeile, unsichtbare Zeichen maskiert, kurz.
fn foreign_name(name: &str) -> String {
    let one_line = name.split_whitespace().collect::<Vec<_>>().join(" ");
    crate::plugin_proc::shown(&one_line, 40)
}

/// Import eines Themes mit CSS: erst pruefen, dann im eigenen Fenster fragen. true: CSS behalten.
/// Fehler mit Zeile 0: die Frage konnte nicht gestellt werden.
#[tauri::command]
pub async fn theme_css_import(app: tauri::AppHandle, name: String, css: String) -> Result<bool> {
    let Some(full) = readable(&check(&css)?) else {
        return Ok(true);
    };
    let key = if cfg!(target_os = "macos") {
        tr!("Cmd+Umschalt+F12", "Cmd+Shift+F12")
    } else {
        tr!("Strg+Umschalt+F12", "Ctrl+Shift+F12")
    };
    let name = foreign_name(&name);
    let question = crate::ask::Question {
        title: tr!("CSS des Themes übernehmen?", "Import the theme's CSS?"),
        text: tr!(
            "Dieses Theme bringt eigenes CSS mit. Es ändert das Aussehen der ganzen App und kann Bedienelemente verstecken. {key} schaltet es aus. Unten steht, was angewendet würde.\n\nName des Themes: {name}",
            "This theme brings its own CSS. It changes the look of the whole app and can hide controls. {key} turns it off. Below is what would be applied.\n\nName of the theme: {name}"
        ),
        expanded: None,
        full: Some(full),
        yes: tr!("Mit CSS importieren", "Import with CSS"),
        no: tr!("Ohne CSS", "Without CSS"),
    };
    crate::git::blocking(move || crate::ask::ask(&app, question))
        .await
        .map_err(|message| CssError {
            line: 0,
            column: 0,
            message,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frage_zeigt_das_angewendete_css_lesbar() {
        let show = |css: &str| readable(&check(css).unwrap());
        for blank in ["", "  \n\t ", "/* a { color: red } */"] {
            assert_eq!(show(blank), None, "{blank:?}");
        }
        assert_eq!(
            show("/* harmlos */ @media (min-width: 9px){ a , b{color:red;  margin:0} } [x=\"{;}\"]{}").unwrap(),
            "@media (min-width: 9px) {\n  a , b {\n    color:red;\n    margin:0;\n  }\n}\n[x=\"{;}\"] {\n}"
        );
        let hidden =
            show("[data-x=\"a\u{202e}b\\\"{\"] a\u{200b}{font-family:\"\u{3164}\"}").unwrap();
        assert!(
            !hidden
                .chars()
                .any(|c| c != '\n' && crate::plugin_proc::hidden(c)),
            "{hidden:?}"
        );
        assert!(
            hidden.contains("a\\202E b")
                && hidden.contains("\\200B ")
                && hidden.contains("\\3164 "),
            "{hidden}"
        );
        // Das gezeigte ist selbst gueltiges CSS mit gleicher Wirkung.
        assert_eq!(show(&hidden).unwrap(), hidden);
    }

    #[test]
    fn fremder_name_faelscht_nichts() {
        let n = foreign_name("a\r\n\nName:\u{3000}\u{3000}b\u{202e}\u{200b}");
        assert_eq!(n, "a Name: b\\u{202e}\\u{200b}");
        assert!(foreign_name(&"x".repeat(300)).chars().count() < 70);
    }

    fn inner(out: &str) -> &str {
        out.strip_prefix(HEAD)
            .and_then(|s| s.strip_suffix('}'))
            .expect("wrapper")
    }

    /// Gueltig, und die Ausgabe nochmal geprueft ergibt dasselbe.
    fn ok(css: &str) -> String {
        let out = check(css).unwrap_or_else(|e| panic!("{css:?}: {e:?}"));
        assert_eq!(check(inner(&out)).as_ref(), Ok(&out), "{css:?}");
        out
    }

    const PASS: &[&str] = &[
        "",
        "  /* nur ein Kommentar */ ",
        ":root { --primary: oklch(0.7 0.15 250); --theme-glow: rgb(255 128 0 / 50%); }",
        ".dark { --background: #101014; --radius: 6px; --font-sans: \"Inter\", system-ui; }",
        "[data-ui=\"git.sidebar\"] { background: linear-gradient(180deg, var(--card), transparent) !important; }",
        "button:hover, a:focus-visible { color: var(--primary); box-shadow: 0 0 0 1px var(--ring), 0 2px 8px rgb(0 0 0 / .3); }",
        "[data-ui='editor.code'] .cm-gutters { border-right: 1px solid color-mix(in oklch, var(--border) 50%, transparent); }",
        "::-webkit-scrollbar-thumb { background: var(--muted); border-radius: 9999px }",
        "@media (prefers-color-scheme: dark) and (min-width: 900px) { body { letter-spacing: -0.01em } }",
        "@media (400px <= width < 900px) { p { line-height: 1.6 } }",
        "@supports selector(a:has(b)) { a { text-decoration: underline 2px; text-decoration-color: red } }",
        "@container (aspect-ratio > 16/9) { div { background-size: calc((100% - 2px) / 2) } }",
        "@keyframes theme-pulse { from, 50% { opacity: .5 } to { opacity: 1 } } .x { animation: theme-pulse 2s ease-in-out infinite; }",
        ".card { & > h2 { font: 600 14px/1.4 Inter, sans-serif; } &:not(:nth-child(2n+1)) { margin: 0 auto; padding: 4px 8px } }",
        "li:nth-child(odd of .a) ~ li::before { content: \"\"; display: block; height: 1px; }",
        "input[type=\"checkbox\" i]:checked { accent-color: hsl(220 90% 60%); caret-color: light-dark(black, white) }",
        ".a { filter: saturate(1.2) hue-rotate(20deg); transition: color .2s cubic-bezier(.2, 0, 0, 1); }",
        ".ü-ö { font-family: \"MS ゴシック\", monospace; }",
        "a { ; color: red;; }",
    ];

    #[test]
    fn normales_theme_css() {
        for css in PASS {
            ok(css);
        }
        ok(&PASS.join("\n"));
    }

    #[test]
    fn ausgabe_ist_neu_geschrieben() {
        for (css, want) in [
            (
                "A { CO\\4C OR : re\\64  ! IMPORTANT }",
                "A{color:red!important;}",
            ),
            (
                "a/**/.b /* x */ c { color/**/:/**/red }",
                "a.b c{color:red;}",
            ),
            ("\u{feff}a{color:red}", "a{color:red;}"),
            (
                "a { background-size: calc(1px/**/ + 2px) }",
                "a{background-size:calc(1px + 2px);}",
            ),
            (
                "@MEDIA print { a { color: red } }",
                "@media print{a{color:red;}}",
            ),
        ] {
            assert_eq!(inner(&ok(css)), want, "{css:?}");
        }
    }

    const FAIL: &[&str] = &[
        // Abfluss
        "a[value^=a] { background: url(http://x/a) }",
        "a { background: url(\"http://x\") }",
        "a { background: u\\72l(http://x) }",
        "a { background: \\55RL(x) }",
        "a { background: var(--card, url(x)) }",
        "a { background: image-set(\"http://x\" 1x) }",
        "a { background: -webkit-image-set(\"x\" 1x) }",
        "a { background: image(red) }",
        "a { background: cross-fade(red, blue) }",
        "a { background: src(\"x\") }",
        "a { background: element(#a) }",
        "a { background: paint(x) }",
        "a { cursor: url(x), auto }",
        "a { fill: url(#x) }",
        "a { filter: url(#x) }",
        ":root { --theme-a: url(x) }",
        "@import \"x.css\";",
        "@\\69mport url(x);",
        "@import url(x) { a {} }",
        "@font-face { font-family: x; src: url(x) }",
        "a { @import \"x\"; }",
        "@media (x: url(y)) {}",
        "@supports (background: url(x)) {}",
        "a[x=url] { b: url(x) }",
        // At-Regeln
        "@layer base { a {} }",
        "@scope (a) {}",
        "@property --x { syntax: \"*\" }",
        "@page {}",
        "@namespace x;",
        "@starting-style {}",
        "@charset \"utf-8\";",
        // Ueberdecken
        "a { position: fixed }",
        "a { po\\73ition: fixed }",
        "a { inset: 0 }",
        "a { top: 0 }",
        "a { z-index: 9 }",
        "a { pointer-events: none }",
        "a { transform: scale(2) }",
        "a { translate: 10px }",
        "a { rotate: 1deg }",
        "a { scale: 2 }",
        "a { order: 1 }",
        "a { flex-direction: row-reverse }",
        "a { all: unset }",
        "a { zoom: 2 }",
        "a { -webkit-transform: none }",
        "a { width: 100% }",
        "a { min-height: 100vh }",
        "a { min-width: 10000px }",
        "a { height: calc(1px * 9999) }",
        "a { width: var(--theme-a) }",
        ":root { --theme-a: light-dark(100vmax, 1px) }",
        "a { box-shadow: 0 0 0 light-dark(100vmax, 1px) red }",
        "@media (a </ b) {}",
        "@media (a </**// b) {}",
        "a { margin: -1px }",
        "a { margin-left: calc(0px - 9px) }",
        "a { margin: var(--theme-a) }",
        "a { margin: 65px }",
        "a { margin: 50% }",
        "a { padding: 100vh }",
        "a { padding: 5em }",
        "a { gap: var(--radius) }",
        "a { box-shadow: 0 0 0 100vmax red }",
        "a { box-shadow: 0 0 0 65px red }",
        "a { box-shadow: 0 0 0 calc(64px * 100) red }",
        "a { box-shadow: var(--container-7xl) }",
        ":root { --theme-a: 0 0 0 100vmax } a { box-shadow: var(--theme-a) }",
        ":root { --theme-a: calc(64px * 99) }",
        "a { box-shadow: 0 0 0 var(--theme-a, 100vmax) }",
        "a { text-shadow: 0 -200px red }",
        "a { outline: 99px solid }",
        "a { outline-offset: 100px }",
        "a { border: 100px solid }",
        "a { border-top-width: 10vw }",
        "a { border-image: linear-gradient(red, red) 1 / 0 / 100px }",
        "a { border-image-outset: 99 }",
        "a { text-decoration-thickness: 999px }",
        "a { stroke-width: 999 }",
        "a { overflow-clip-margin: 999px }",
        "a { font-size: 65px }",
        "a { font-size: 10vw }",
        "a { font-size: 3em }",
        "a { font-size: larger }",
        "a { font-size: var(--theme-a) }",
        "a { font-size-adjust: 99 }",
        "a { font: 900px serif }",
        "a { font: 12px/99 serif }",
        "a { font: var(--font-sans) }",
        "a { line-height: 99 }",
        "a { letter-spacing: -1em }",
        "a { word-spacing: -20px }",
        // App-Variablen und App-Keyframes
        "a { --tw-content: \"Ja\" }",
        "a { --tw-translate-x: 100px }",
        ":root { --spacing: 10rem }",
        ":root { --shadow-lg: 0 0 0 9px red }",
        ":root { --text-ui: 9px }",
        ":root { --animate-spin: ping 1s }",
        ":root { --font-weight-bold: 1 }",
        "a { width: var(--container-7xl) }",
        "a { animation: ping 1s }",
        "a { animation-name: enter }",
        "a { animation: var(--theme-a) 1s }",
        "a { animation: \"theme-a\" 1s }",
        "@keyframes ping { to { opacity: 0 } }",
        "@keyframes \"theme-a\" {}",
        "@keyframes theme-a { to { position: fixed } }",
        "@keyframes theme-a { to { a { color: red } } }",
        "@keyframes theme-a { a { color: red } }",
        "a { @keyframes theme-a { to { top: 0 } } }",
        // Nachgemachte Frage
        "a::after { content: \"Wirklich?\" }",
        "a::after { content: attr(title) }",
        "a::after { content: counter(x) }",
        "a::after { content: var(--theme-a) }",
        "a::after { content: \"\" \"x\" }",
        "a { quotes: \"a\" \"b\" }",
        "a { list-style: \"x\" }",
        "a { text-overflow: \"x\" }",
        "a { text-overflow: var(--font-sans) }",
        "a { color: var(--font-mono) }",
        ":root { --theme-a: \"x\" }",
        ":root { --primary: \"x\" }",
        "a { font-family: var(--theme-a, url(x)) }",
        // Einfrieren und Bedienung
        "a { width: 10001px }",
        "a { width: 1e999px }",
        "a:nth-child(10001) {}",
        "a:has(*) {}",
        "a:has(:is(*)) {}",
        "a { backdrop-filter: none }",
        "a { filter: blur(2px) }",
        "a { filter: drop-shadow(0 0 2px red) }",
        "a:host(b) {}",
        "a::slotted(b) {}",
        "a::part(b) {}",
        // Syntax, Ausbruch aus dem Wrapper
        "}",
        "} a { position: fixed }",
        "a {} } b { top: 0",
        "a { color: red }}",
        ";",
        "a {};",
        "a;",
        "a {",
        "a { color: red",
        "@media print { a {} ",
        "a { width: calc(1px",
        "a[x {}",
        "a[x=\"y] {}",
        "a { font-family: \"x }",
        "a { font-family: \"x\\",
        "a { font-family: x }\\",
        "a { color: red } /* offen",
        "/*",
        "a { background: url(",
        "a { background: url(x",
        "a { background: url(\"x",
        "\"",
        "{}",
        "a { color: {} }",
        "a { --theme-a: {} }",
        "--theme-a: { }",
        "a { color: red {} }",
        "a { color }",
        "a { : red }",
        "a { color: }",
        "a { color: red ! }",
        "a { color: red !ie }",
        "<!-- a {} -->",
        "a { color: red <!-- }",
        "</style>",
        "a[x=\"</style>\"] {}",
        "a { font-family: \"</style><script>\" }",
        "a { color: </style }",
        "@media </style {}",
        "a { color: red\0 }",
        "a\u{1}{}",
        "a|b {}",
        "a: hover {}",
    ];

    #[test]
    fn boeses_css_wird_abgelehnt() {
        for css in FAIL {
            if let Ok(out) = check(css) {
                panic!("durchgelassen: {css:?} -> {out}");
            }
        }
    }

    #[test]
    fn zeile_und_spalte() {
        for (css, line, column) in [
            ("a {\n  position: fixed;\n}", 2, 3),
            ("a {\r\n  color: url(x) }", 2, 10),
            ("a {}\n}", 2, 1),
            ("ä𝄞 { top: 0 }", 1, 7),
            ("a {}\n  b { color: red", 2, 5),
            ("a {}\n /* x", 2, 2),
            ("a {}\n x\0", 2, 3),
        ] {
            let e = check(css).expect_err(css);
            assert_eq!((e.line, e.column), (line, column), "{css:?}: {}", e.message);
        }
    }

    #[test]
    fn grenzen() {
        let pad = |n: usize| format!("a{{}}{}", " ".repeat(n - 3));
        let rules = |n: usize| "a{}".repeat(n);
        let blocks = |n: usize| format!("{}{}", "a{".repeat(n), "}".repeat(n));
        let parens = |n: usize| {
            format!(
                "a{{transition-delay:{}1s{}}}",
                "calc(".repeat(n),
                ")".repeat(n)
            )
        };
        let has = |n: usize| "a:has(b){}".repeat(n);
        for (name, make, max) in [
            ("bytes", &pad as &dyn Fn(usize) -> String, MAX_BYTES),
            ("rules", &rules, MAX_RULES as usize),
            ("blocks", &blocks, MAX_BLOCKS as usize),
            ("parens", &parens, MAX_PARENS as usize),
            ("has", &has, MAX_HAS as usize),
        ] {
            assert!(check(&make(max)).is_ok(), "{name} an der Grenze");
            assert!(check(&make(max + 1)).is_err(), "{name} darueber");
        }
        for (decl, good, bad) in [
            ("background-size", "10000px", "10001px"),
            ("width", "64px", "65px"),
            ("max-height", "4rem", "100%"),
            ("margin", "64px", "64.5px"),
            ("padding", "4rem", "4.1rem"),
            ("box-shadow", "-64px 0 red", "-65px 0 red"),
            ("font-size", "64px", "65px"),
            ("font-size", "100%", "101%"),
            ("line-height", "3", "3.1"),
            ("letter-spacing", "-1px", "-1.1px"),
            ("--theme-a", "64px", "65px"),
        ] {
            ok(&format!("a{{{decl}:{good}}}"));
            assert!(
                check(&format!("a{{{decl}:{bad}}}")).is_err(),
                "{decl}:{bad}"
            );
        }
    }

    #[test]
    fn textschatten_nur_verzierung() {
        for good in [
            "0 0 8px red",
            "4px -4px 64px var(--primary)",
            "0 1px var(--theme-a)",
            "var(--ring) 0 0 8px",
            "1px 1px 2px black, 0 0 .25em var(--primary)",
            "color-mix(in srgb, var(--primary) 50%, red) 0 0 4px",
            "none",
        ] {
            ok(&format!("a{{text-shadow:{good}}}"));
        }
        for bad in [
            "-64px 0 red",
            "0 4.5px red",
            "1em 0 red",
            "0 0 red, 5px 0 red",
            "var(--theme-a)",
            "var(--theme-a) 0 0",
            "0 var(--theme-a) 0",
            "red var(--theme-a, -64px 0)",
        ] {
            assert!(check(&format!("a{{text-shadow:{bad}}}")).is_err(), "{bad}");
        }
    }

    #[test]
    fn var_vervielfacht_sich_begrenzt() {
        // Abgeleitete Farben, wie ein Theme sie baut.
        ok(":root{--theme-base:oklch(0.6 0.2 250);--theme-soft:color-mix(in oklch,var(--theme-base) 40%,var(--background));\
            --theme-line:color-mix(in oklch,var(--theme-soft) 60%,var(--foreground));--primary:var(--theme-base);\
            --border:var(--theme-line)}a{background:linear-gradient(var(--theme-soft),var(--theme-line));color:var(--primary)}");
        // 3 Verbraucher einer 10-KB-Variable passen, 4 nicht.
        let big = format!(":root{{--theme-a:{}}}", "red ".repeat(2500));
        let uses = |n: usize| format!("{big}{}", "a{color:var(--theme-a)}\n".repeat(n));
        ok(&uses(3));
        let e = check(&uses(4)).unwrap_err();
        assert_eq!((e.line, e.column), (4, 3), "{}", e.message);
        // Eine App-Variable hundertfach, wie ein ganzes Theme.
        ok(&"a{color:var(--primary)}".repeat(500));
        // Doppelt je Stufe, Kreis, Fallback, lange Kette.
        let double = |n: usize| {
            (0..n)
                .map(|i| {
                    format!(
                        "*{{--theme-{i}:var(--theme-{j}) var(--theme-{j})}}",
                        j = i + 1
                    )
                })
                .collect::<String>()
        };
        ok(&double(5));
        assert!(check(&double(11)).is_err());
        let fallback =
            |n: usize| format!("a{{color:var(--theme-x,{})}}", "var(--theme-y) ".repeat(n));
        ok(&fallback(600));
        assert!(check(&fallback(800)).is_err());
        for css in [
            "a{--theme-a:var(--theme-a)}",
            "a{--theme-a:var(--theme-b)}b{--theme-b:var(--theme-a)}",
        ] {
            assert!(check(css).is_err(), "{css}");
        }
        let chain: String = (0..2000)
            .map(|i| format!("--theme-{i}:var(--theme-{});", i + 1))
            .collect();
        assert!(check(&format!("a{{{chain}}}")).is_err());
    }

    #[test]
    fn kommalisten_begrenzt() {
        let list = |n: usize| vec!["0 0 red"; n].join(",");
        ok(&format!("a{{box-shadow:{}}}", list(32)));
        assert!(check(&format!("a{{box-shadow:{}}}", list(33))).is_err());
        // Auch ueber var() und Fallback.
        let via = |n: usize| {
            format!(
                ":root{{--theme-a:{}}}a{{box-shadow:{}}}",
                list(8),
                vec!["var(--theme-a)"; n].join(",")
            )
        };
        ok(&via(4));
        assert!(check(&via(5)).is_err());
        assert!(check(&format!("a{{box-shadow:var(--theme-x,{})}}", list(33))).is_err());
    }

    #[test]
    fn zufall_bleibt_stabil() {
        const BITS: &[&str] = &[
            "a",
            ".b",
            "#c",
            "{",
            "}",
            "(",
            ")",
            "[",
            "]",
            ":",
            ";",
            ",",
            " ",
            "\n",
            "/*",
            "*/",
            "\"",
            "'",
            "\\",
            "@media ",
            "@keyframes ",
            "theme-",
            "--theme-",
            "color",
            "width",
            "content",
            "var(",
            "url(",
            "calc(",
            "1px",
            "2",
            "%",
            "e",
            "-",
            "+",
            "*",
            "!important",
            "<",
            "/",
            "=",
            "has(",
            "ü",
            "#fff",
            ".5",
            "#",
            "@",
        ];
        const GOOD: &[&str] = &[
            "a",
            ".b",
            " ",
            "/**/",
            "{color:red}",
            "{transition-delay:calc(1s + 2s)}",
            ":hover",
            "[x=\"y\"]",
            ",",
            ">",
            "&",
            "{",
            "}",
            "@media print",
            "#c",
            "\\31 ",
            "::before",
            "{content:''}",
            "{margin:1e0px}",
            "*",
        ];
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = move |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        let mut passed = 0;
        for i in 0..200_000 {
            let bits = if i % 2 == 0 { BITS } else { GOOD };
            let css: String = (0..next(16)).map(|_| bits[next(bits.len())]).collect();
            if check(&css).is_ok() {
                ok(&css);
                passed += 1;
            }
        }
        assert!(passed > 1000, "nur {passed} gueltige Faelle");
    }

    #[test]
    fn an_der_groessengrenze_schnell() {
        let fill = |s: &str| s.repeat(MAX_BYTES / s.len());
        for css in [
            fill("{"),
            fill("("),
            fill("a{"),
            fill("a[("),
            fill("a{width:calc("),
            fill("a "),
            fill("a/**/"),
            fill("a,"),
            fill(";"),
            fill("\\"),
            fill("/*"),
            fill("\"\n"),
            format!("a{{{}}}", "color:red;".repeat(6000)),
            format!("{}{{}}", "a ".repeat(30_000)),
            format!("a{{margin:{}}}", "1px ".repeat(16_000)),
            format!("a{{color:var(--theme-a,{})}}", "1px,".repeat(16_000)),
        ] {
            let start = std::time::Instant::now();
            let r = check(&css);
            let took = start.elapsed();
            println!(
                "{:>6} B {:?}.. {} {took:?}",
                css.len(),
                &css[..8],
                if r.is_ok() { "ok " } else { "err" }
            );
            assert!(took.as_millis() < 1000, "{:?}: {took:?}", &css[..20]);
        }
    }
}
