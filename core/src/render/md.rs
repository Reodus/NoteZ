//! Markdown → Typst.
//!
//! Supported beyond CommonMark: GFM tables, task lists, strikethrough,
//! footnotes, alerts (`> [!NOTE]`), `$math$` (LaTeX, via MiTeX), wikilinks,
//! heading attributes, and NoteZ extensions:
//!
//! - fenced divs: `::: {align=center dir=ltr font="Inter" columns=2}` … `:::`
//! - inline spans: `[text]{color=#c00 size=14pt font="Vazirmatn" underline highlight=#ff0}`
//! - `<!-- pagebreak -->`, `<!-- toc -->`
//! - special code blocks: chart, diagram, draw, math, typst (+ plugin blocks)
//!
//! Every paragraph/heading/list item picks its text direction from its first
//! strong character, so Persian and English mix correctly in one document.

use pulldown_cmark::{
    Alignment, BlockQuoteKind, CodeBlockKind, Event, HeadingLevel, LinkType, Options, Parser, Tag, TagEnd,
};
use std::collections::{BTreeSet, HashMap};
use std::ops::Range;

use super::blocks::{self, BlockCtx};
use super::{escape_markup, typst_str as q};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Dir {
    Rtl,
    Ltr,
}

use super::script::{self, is_rtl_char};

/// Direction of a word or text: that of its first strong character, if any.
fn first_strong(text: &str) -> Option<Dir> {
    text.chars().find_map(|c| {
        if c.is_alphabetic() && !unicode_normalization::char::is_combining_mark(c) {
            Some(if is_rtl_char(c) { Dir::Rtl } else { Dir::Ltr })
        } else {
            None
        }
    })
}

/// Paragraph direction: that of the first strong character, except that
/// text starting with a left-to-right word is right-to-left when at least as
/// many of its words are in a right-to-left script (`Windows یک سیستم عامل
/// است`, `hello مرحبا`). A word
/// ends at whitespace or where the script changes, so `helloسلام` is two.
/// The editor uses the same rule (src/editor/bidi.ts).
pub fn detect_dir(text: &str) -> Option<Dir> {
    match first_strong(text)? {
        Dir::Rtl => Some(Dir::Rtl),
        Dir::Ltr => {
            let (mut rtl, mut ltr) = (0, 0);
            let mut prev = None;
            for c in text.chars() {
                let d = if c.is_whitespace() {
                    prev = None;
                    continue;
                } else if c.is_alphabetic() && !unicode_normalization::char::is_combining_mark(c) {
                    if is_rtl_char(c) { Dir::Rtl } else { Dir::Ltr }
                } else {
                    continue;
                };
                if prev != Some(d) {
                    match d {
                        Dir::Rtl => rtl += 1,
                        Dir::Ltr => ltr += 1,
                    }
                    prev = Some(d);
                }
            }
            Some(if rtl >= ltr { Dir::Rtl } else { Dir::Ltr })
        }
    }
}

/// Remove item directives before parsing the display text. A leading HTML
/// comment would otherwise consume its trailing prose as an HTML block.
pub(crate) fn prepare_list_directions(source: &mut String, synthetic_lines: &mut [usize]) -> HashMap<usize, Dir> {
    static PREFIX: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:[-+*]|[0-9]{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(<!--notez:list-dir=(rtl|ltr)-->[ \t]*)").unwrap()
    });
    let mut directions = HashMap::new();
    if !source.contains("<!--notez:list-dir=") {
        return directions;
    }
    let mut edits = Vec::new();
    let mut removed = 0;
    for (event, range) in Parser::new_ext(source, markdown_options()).into_offset_iter() {
        if !matches!(event, Event::Start(Tag::Item)) { continue; }
        let line = source[range.clone()].lines().next().unwrap_or("");
        let text = line.trim_start();
        let Some(m) = PREFIX.captures(text) else { continue; };
        let marker = m.get(1).unwrap();
        let start = range.start + (line.len() - text.len()) + marker.start();
        let end = start + marker.len();
        directions.insert(range.start - removed, if &m[2] == "rtl" { Dir::Rtl } else { Dir::Ltr });
        removed += end - start;
        edits.push((start, end));
    }
    for line in synthetic_lines {
        *line -= edits.iter().take_while(|(_, to)| *to <= *line).map(|(from, to)| to - from).sum::<usize>();
    }
    for (from, to) in edits.into_iter().rev() {
        source.replace_range(from..to, "");
    }
    directions
}

pub(crate) fn div_direction(attrs: &[(String, String)]) -> Option<Dir> {
    attrs.iter().rev().find_map(|(k, v)| match (k.as_str(), v.as_str()) {
        ("dir", "rtl") => Some(Dir::Rtl),
        ("dir", "ltr") => Some(Dir::Ltr),
        _ => None,
    }).or_else(|| {
        let lang = attrs.iter().rev().find(|(k, _)| k == "lang")?;
        script::normalize_lang(&lang.1).map(|v| if script::is_rtl_lang(&v) { Dir::Rtl } else { Dir::Ltr })
    })
}

pub(crate) fn visible_direction_text(text: &str) -> std::borrow::Cow<'_, str> {
    static URL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:https?://|www\.)[^\s<>]+").unwrap()
    });
    URL.replace_all(text, " ")
}

/// Pre-rendered blocks supplied by the frontend (Mermaid, plugin blocks):
/// (lang, trimmed code) → Typst.
pub type Rendered = HashMap<(String, String), String>;

pub struct Output {
    pub typst: String,
    /// (generated line, source line) checkpoints, both 0-based, relative to
    /// the converted text (the caller shifts them).
    pub checkpoints: Vec<(usize, usize)>,
    /// Packages the output needs imported.
    pub packages: BTreeSet<&'static str>,
}

// ---------------------------------------------------------------- preprocess

pub(crate) fn parse_attrs(s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut chars = s.trim().trim_start_matches('{').trim_end_matches('}').chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        let mut key = String::new();
        while let Some(&c) = chars.peek() {
            if c == '=' || c.is_whitespace() {
                break;
            }
            key.push(c);
            chars.next();
        }
        if key.is_empty() {
            break;
        }
        let mut val = String::new();
        if chars.peek() == Some(&'=') {
            chars.next();
            if chars.peek() == Some(&'"') {
                chars.next();
                for c in chars.by_ref() {
                    if c == '"' {
                        break;
                    }
                    val.push(c);
                }
            } else {
                while let Some(&c) = chars.peek() {
                    if c.is_whitespace() {
                        break;
                    }
                    val.push(c);
                    chars.next();
                }
            }
        }
        out.push((key, val));
    }
    out
}

/// Obsidian compatibility (outside inline code): `%% comments %%` are
/// dropped, `<center>…</center>` becomes a centered span and
/// `==text==` a highlight. `in_comment` carries multi-line `%%` comments.
fn rewrite_obsidian(line: &str, in_comment: &mut bool) -> String {
    // Comments first (they may span lines).
    let mut prose = String::with_capacity(line.len());
    let mut rest = line;
    loop {
        if *in_comment {
            match rest.find("%%") {
                Some(i) => {
                    *in_comment = false;
                    rest = &rest[i + 2..];
                }
                None => break,
            }
        } else {
            match rest.find("%%") {
                Some(i) => {
                    prose.push_str(&rest[..i]);
                    *in_comment = true;
                    rest = &rest[i + 2..];
                }
                None => {
                    prose.push_str(rest);
                    break;
                }
            }
        }
    }
    if !prose.contains('<') && !prose.contains("==") {
        return prose;
    }
    let mut out = String::with_capacity(prose.len() + 32);
    for (i, seg) in prose.split('`').enumerate() {
        if i > 0 {
            out.push('`');
        }
        if i % 2 == 1 {
            out.push_str(seg);
            continue;
        }
        let seg = seg
            .replace("<center>", "<span data-nz='align=center'>")
            .replace("<CENTER>", "<span data-nz='align=center'>")
            .replace("</center>", "</span>")
            .replace("</CENTER>", "</span>");
        // ==highlight== : no space just inside the markers.
        let mut rest = seg.as_str();
        while let Some(a) = rest.find("==") {
            let after = &rest[a + 2..];
            let ok_open = after.chars().next().is_some_and(|c| !c.is_whitespace() && c != '=');
            let close = if ok_open { after.find("==") } else { None };
            match close {
                Some(b) if !after[..b].ends_with(char::is_whitespace) && b > 0 => {
                    out.push_str(&rest[..a]);
                    out.push_str("<mark>");
                    out.push_str(&after[..b]);
                    out.push_str("</mark>");
                    rest = &after[b + 2..];
                }
                _ => {
                    out.push_str(&rest[..a + 2]);
                    rest = after;
                }
            }
        }
        out.push_str(rest);
    }
    out
}

/// `text ^block-id` → `text<!--nz:bid block-id-->`; a line that is only
/// `^id` (after a table or quote) becomes the marker alone.
fn rewrite_block_id(line: &str) -> String {
    match crate::blockidx::trailing_id(line) {
        Some(id) => {
            let t = line.trim_end();
            let head = t[..t.len() - id.len() - 1].trim_end();
            format!("{head}<!--nz:bid {id}-->")
        }
        None => line.to_string(),
    }
}

/// `> [!type]± Title` (Obsidian/GitHub callout header) →
/// `> Title<!--nz:callout type-->`. The marker sits after the title so the
/// line stays a normal paragraph line inside the quote.
fn rewrite_callout(line: &str) -> String {
    let t = line.trim_start();
    if !t.starts_with('>') {
        return line.to_string();
    }
    let lead = line.len() - t.len();
    let prefix_len = t.len() - t.trim_start_matches(|c: char| c == '>' || c == ' ' || c == '\t').len();
    let rest = &t[prefix_len..];
    let Some(after) = rest.strip_prefix("[!") else { return line.to_string() };
    let Some(close) = after.find(']') else { return line.to_string() };
    let kind = &after[..close];
    if kind.is_empty() || !kind.chars().all(|c| c.is_alphanumeric() || c == '-' || c == '_') {
        return line.to_string();
    }
    let title = after[close + 1..].trim_start_matches(['+', '-']).trim();
    let kind = kind.to_lowercase();
    let title = if title.is_empty() { callout_style(&kind).0.to_string() } else { title.to_string() };
    format!("{}{}{title}<!--nz:callout {kind}-->", &line[..lead], &t[..prefix_len])
}

/// Default title and color of a callout type.
pub fn callout_style(kind: &str) -> (&'static str, &'static str) {
    match kind {
        "tip" | "hint" => ("Tip", "#1f9d55"),
        "success" | "check" | "done" => ("Success", "#1f9d55"),
        "important" => ("Important", "#8a4fd8"),
        "example" => ("Example", "#8a4fd8"),
        "warning" | "attention" => ("Warning", "#c98a10"),
        "caution" => ("Caution", "#d13c3c"),
        "danger" | "error" => ("Danger", "#d13c3c"),
        "bug" => ("Bug", "#d13c3c"),
        "failure" | "fail" | "missing" => ("Failure", "#d13c3c"),
        "question" | "faq" | "help" => ("Question", "#0e8f9e"),
        "abstract" | "summary" | "tldr" => ("Summary", "#0e8f9e"),
        "quote" | "cite" => ("Quote", "#7a7f8f"),
        "todo" => ("To do", "#2f6fde"),
        "info" => ("Info", "#2f6fde"),
        _ => ("Note", "#2f6fde"),
    }
}

/// Rewrite `[text]{attrs}` (outside inline code) into span markers.
fn rewrite_spans(line: &str) -> String {
    if !line.contains("]{") {
        return line.to_string();
    }
    let mut out = String::new();
    // Split on backticks: even segments are prose, odd are inline code.
    for (i, seg) in line.split('`').enumerate() {
        if i > 0 {
            out.push('`');
        }
        if i % 2 == 1 {
            out.push_str(seg);
            continue;
        }
        let mut rest = seg;
        while let Some(close) = rest.find("]{") {
            let Some(end) = rest[close..].find('}').map(|e| close + e) else { break };
            // Find the matching '[' for this ']' (allow nested brackets).
            let bytes = rest.as_bytes();
            let mut depth = 0i32;
            let mut open = None;
            for j in (0..close).rev() {
                match bytes[j] {
                    b']' => depth += 1,
                    b'[' if depth == 0 => {
                        open = Some(j);
                        break;
                    }
                    b'[' => depth -= 1,
                    _ => {}
                }
            }
            let Some(open) = open else {
                out.push_str(&rest[..end + 1]);
                rest = &rest[end + 1..];
                continue;
            };
            let attrs = &rest[close + 2..end];
            out.push_str(&rest[..open]);
            out.push_str(&format!("<span data-nz='{}'>", attrs.replace('\'', "")));
            out.push_str(&rest[open + 1..close]);
            out.push_str("</span>");
            rest = &rest[end + 1..];
        }
        out.push_str(rest);
    }
    out
}

/// Line-preserving rewrite of NoteZ syntax into HTML markers that the
/// CommonMark parser passes through.
pub fn preprocess(src: &str) -> String {
    let mut lines: Vec<(String, &str)> = Vec::new();
    let mut blank: Vec<usize> = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut in_comment = false;
    for line in src.split_inclusive('\n') {
        let (body, nl) = match line.strip_suffix('\n') {
            Some(b) => (b, "\n"),
            None => (line, ""),
        };
        let trimmed = body.trim_start();
        // Track fenced code blocks so we never rewrite inside them.
        let fence_char = trimmed.chars().next().filter(|c| *c == '`' || *c == '~');
        if let Some(fc) = fence_char {
            let n = trimmed.chars().take_while(|c| *c == fc).count();
            if n >= 3 {
                match fence {
                    None => fence = Some((fc, n)),
                    Some((c, len)) if c == fc && n >= len && trimmed[n..].trim().is_empty() => fence = None,
                    _ => {}
                }
                lines.push((body.to_string(), nl));
                continue;
            }
        }
        if fence.is_some() {
            lines.push((body.to_string(), nl));
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix(":::") {
            let attrs = rest.trim();
            let marker = if attrs.is_empty() { "<!--nz:/div-->".to_string() } else { format!("<!--nz:div {}-->", attrs.replace("--", "")) };
            lines.push((marker, nl));
            continue;
        }
        let was_comment = in_comment;
        let body = rewrite_block_id(body);
        let body = rewrite_obsidian(&body, &mut in_comment);
        let body = rewrite_callout(&body);
        let body = rewrite_spans(&body);
        if !was_comment && body.trim().is_empty() {
            blank.push(lines.len());
        }
        lines.push((body, nl));
    }
    mark_blank_runs(&mut lines, &blank);
    let mut out = String::with_capacity(src.len() + 64);
    for (body, nl) in lines {
        out.push_str(&body);
        out.push_str(nl);
    }
    crate::markdown_images::normalize(out)
}

/// Extra empty lines become vertical space, as they look in the editor
/// (Markdown would collapse them). In a run of `n >= 2` blank lines the
/// second becomes `<!--nz:vspace n-1-->`, so the line count is unchanged.
/// Skipped where an HTML block would break the structure: before indented
/// lines (list continuations, indented code) and between list items.
fn mark_blank_runs(lines: &mut [(String, &str)], blank: &[usize]) {
    let is_item = |l: &str| {
        let t = l.trim_start();
        t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") || {
            let d = t.chars().take_while(|c| c.is_ascii_digit()).count();
            d > 0 && (t[d..].starts_with(". ") || t[d..].starts_with(") "))
        }
    };
    let mut i = 0;
    while i < blank.len() {
        let start = blank[i];
        let mut end = start;
        while i + 1 < blank.len() && blank[i + 1] == end + 1 {
            i += 1;
            end += 1;
        }
        i += 1;
        let n = end - start + 1;
        if n < 2 || start == 0 || end + 1 >= lines.len() {
            continue;
        }
        let prev = &lines[start - 1].0;
        let next = &lines[end + 1].0;
        if next.starts_with([' ', '\t']) || (is_item(prev) && is_item(next)) || prev.trim_start().starts_with('|') && next.trim_start().starts_with('|') {
            continue;
        }
        lines[start + 1].0 = format!("<!--nz:vspace {}-->", n - 1);
    }
}

// ---------------------------------------------------------------- converter

enum Frame {
    Root,
    Paragraph,
    Heading { level: usize, id: Option<String> },
    /// Callout type (`note`, `tip`…) or a plain quote.
    Quote(Option<String>),
    List { start: Option<u64>, items: Vec<ListEntry>, tight: bool },
    Item { task: Option<bool>, manual: Option<Dir> },
    Table { aligns: Vec<Alignment>, head: Vec<String>, rows: Vec<Vec<String>>, row: Vec<String>, in_head: bool },
    Cell,
    Code { lang: String },
    Emph,
    Strong,
    Strike,
    Sup,
    Sub,
    Link { url: String, wiki: bool },
    Image { url: String },
    Div(Vec<(String, String)>),
    Span(Vec<(String, String)>),
    Underline,
    Mark,
    Footnote,
}

struct ListEntry {
    content: String,
    dir: Dir,
    task: Option<bool>,
}

struct Node {
    frame: Frame,
    buf: String,
    plain: String,
}

struct Converter<'a> {
    stack: Vec<Node>,
    base: Dir,
    rendered: &'a Rendered,
    footnotes: HashMap<String, String>,
    packages: BTreeSet<&'static str>,
    checkpoints: Vec<(usize, usize)>,
    out_lines: usize,
    line_starts: Vec<usize>,
    resolve_image: &'a dyn Fn(&str) -> Option<String>,
    resolve_note: &'a dyn Fn(&str) -> Option<String>,
    depth: u8,
    block_ctx: BlockCtx,
    /// The note has right-to-left text: keep Latin runs' brackets with them.
    rtl: bool,
    /// The document language (`Theme::lang`, resolved).
    lang: String,
}

/// Typst `lang:` (and `region:`) for text in direction `d`: the language its
/// letters suggest, else the document language when that has direction `d`.
fn lang_args(plain: &str, d: Dir, doc_lang: &str) -> String {
    let rtl = d == Dir::Rtl;
    let lang = script::guess_lang(plain)
        .filter(|l| script::is_rtl_lang(l) == rtl)
        .map(str::to_string)
        .unwrap_or_else(|| script::lang_for_dir(rtl, doc_lang));
    lang_kv(&lang)
}

fn lang_kv(lang: &str) -> String {
    match script::split_lang(lang) {
        (l, Some(r)) => format!("lang: {}, region: {}", q(&l), q(&r)),
        (l, None) => format!("lang: {}", q(&l)),
    }
}

fn dir_kw(d: Dir) -> &'static str {
    match d {
        Dir::Rtl => "rtl",
        Dir::Ltr => "ltr",
    }
}

impl<'a> Converter<'a> {
    fn push(&mut self, frame: Frame) {
        self.stack.push(Node { frame, buf: String::new(), plain: String::new() });
    }

    fn top(&mut self) -> &mut Node {
        self.stack.last_mut().unwrap()
    }

    fn emit(&mut self, s: &str) {
        self.top().buf.push_str(s);
    }

    fn text(&mut self, t: &str) {
        let esc = escape_markup(t);
        let top = self.top();
        top.buf.push_str(&esc);
        top.plain.push_str(t);
    }

    /// Wrap `content` so it uses direction `d` if that differs from the base.
    /// A `dir` set on an enclosing `::: {dir=…}` block wins over detection
    /// (the block already sets it for its contents).
    fn directed(&self, plain: &str, content: String) -> String {
        if self.explicit_direction().is_some() {
            return content;
        }
        match detect_dir(plain) {
            Some(d) if d != self.base => {
                format!("#[#set text(dir: {}, {})\n{}]", dir_kw(d), lang_args(plain, d, &self.lang), content)
            }
            _ => content,
        }
    }

    fn explicit_direction(&self) -> Option<Dir> {
        self.stack.iter().rev().find_map(|node| match &node.frame {
            Frame::Div(attrs) => div_direction(attrs),
            _ => None,
        })
    }

    fn in_item(&self) -> bool {
        self.stack.iter().any(|node| matches!(node.frame, Frame::Item { .. }))
    }

    fn line_of(&self, offset: usize) -> usize {
        self.line_starts.partition_point(|&s| s <= offset).saturating_sub(1)
    }

    /// Append finished block-level output to the parent.
    fn deliver(&mut self, s: String, plain: String, src_offset: Option<usize>) {
        let depth = self.stack.len();
        if depth == 1 {
            if let Some(off) = src_offset {
                let l = self.line_of(off);
                self.checkpoints.push((self.out_lines, l));
            }
            self.out_lines += s.matches('\n').count();
        }
        let top = self.top();
        top.buf.push_str(&s);
        top.plain.push_str(&plain);
        top.plain.push(' ');
    }

    fn pop(&mut self) -> Node {
        self.stack.pop().expect("frame stack underflow")
    }

    fn start(&mut self, tag: Tag, range: &Range<usize>, directions: &HashMap<usize, Dir>) {
        match tag {
            Tag::Paragraph => self.push(Frame::Paragraph),
            Tag::Heading { level, id, .. } => {
                let level = match level {
                    HeadingLevel::H1 => 1,
                    HeadingLevel::H2 => 2,
                    HeadingLevel::H3 => 3,
                    HeadingLevel::H4 => 4,
                    HeadingLevel::H5 => 5,
                    HeadingLevel::H6 => 6,
                };
                self.push(Frame::Heading { level, id: id.map(|i| i.to_string()) });
            }
            Tag::BlockQuote(kind) => self.push(Frame::Quote(kind.map(|k| {
                match k {
                    BlockQuoteKind::Note => "note",
                    BlockQuoteKind::Tip => "tip",
                    BlockQuoteKind::Important => "important",
                    BlockQuoteKind::Warning => "warning",
                    BlockQuoteKind::Caution => "caution",
                }
                .to_string()
            }))),
            Tag::CodeBlock(kind) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(info) => info.split_whitespace().next().unwrap_or("").to_lowercase(),
                    CodeBlockKind::Indented => String::new(),
                };
                self.push(Frame::Code { lang });
            }
            Tag::HtmlBlock => {}
            Tag::List(start) => self.push(Frame::List { start, items: vec![], tight: true }),
            Tag::Item => self.push(Frame::Item { task: None,
                manual: directions.get(&range.start).copied(),
            }),
            Tag::FootnoteDefinition(_) => self.push(Frame::Footnote),
            Tag::Table(aligns) => self.push(Frame::Table {
                aligns,
                head: vec![],
                rows: vec![],
                row: vec![],
                in_head: false,
            }),
            Tag::TableHead => {
                if let Frame::Table { in_head, .. } = &mut self.top().frame {
                    *in_head = true;
                }
            }
            Tag::TableRow => {}
            Tag::TableCell => self.push(Frame::Cell),
            Tag::Emphasis => self.push(Frame::Emph),
            Tag::Strong => self.push(Frame::Strong),
            Tag::Strikethrough => self.push(Frame::Strike),
            Tag::Superscript => self.push(Frame::Sup),
            Tag::Subscript => self.push(Frame::Sub),
            Tag::Link { link_type, dest_url, .. } => self.push(Frame::Link {
                url: dest_url.to_string(),
                wiki: matches!(link_type, LinkType::WikiLink { .. }),
            }),
            Tag::Image { dest_url, .. } => self.push(Frame::Image { url: dest_url.to_string() }),
            Tag::DefinitionList | Tag::DefinitionListTitle | Tag::DefinitionListDefinition => {
                self.push(Frame::Paragraph)
            }
            Tag::MetadataBlock(_) => self.push(Frame::Code { lang: "__meta".into() }),
        }
    }

    fn end(&mut self, tag: TagEnd, range: &Range<usize>) {
        match tag {
            TagEnd::HtmlBlock | TagEnd::TableRow => {
                if matches!(tag, TagEnd::TableRow) {
                    if let Frame::Table { rows, row, .. } = &mut self.top().frame {
                        rows.push(std::mem::take(row));
                    }
                }
                return;
            }
            TagEnd::TableHead => {
                if let Frame::Table { head, row, in_head, .. } = &mut self.top().frame {
                    *head = std::mem::take(row);
                    *in_head = false;
                }
                return;
            }
            _ => {}
        }
        let node = self.pop();
        let Node { frame, buf, plain } = node;
        let start = Some(range.start);
        match frame {
            Frame::Paragraph => {
                let body = if self.in_item() { buf } else { self.directed(&plain, buf) };
                self.deliver(format!("{body}\n\n"), plain, start);
            }
            Frame::Heading { level, id } => {
                // Explicit `{#id}`, else `h:<slug>` so `[[#Heading]]` links can find it.
                let label = match id {
                    Some(i) => format!(" <{}>", sanitize_label(&i)),
                    None => match heading_slug(&plain) {
                        s if s.is_empty() => String::new(),
                        s => format!(" <h:{s}>"),
                    },
                };
                let h = format!("#heading(level: {level})[{buf}]{label}");
                let body = self.directed(&plain, h);
                self.deliver(format!("{body}\n\n"), plain, start);
            }
            Frame::Quote(kind) => {
                let s = match kind {
                    None => format!("#quote(block: true)[\n{buf}]\n\n"),
                    Some(k) => {
                        let (title, color) = callout_style(&k);
                        // Callouts from `[!x] Title` lines carry their title in `buf`
                        // already; GitHub-style alerts get the default one.
                        let head = if buf.contains("<<nz-title>>") {
                            String::new()
                        } else {
                            format!("#text(weight: \"bold\", fill: rgb(\"{color}\"))[{title}] \\\n")
                        };
                        let buf = buf.replace("<<nz-title>>", "");
                        let dir = self.explicit_direction().or_else(|| detect_dir(&plain)).unwrap_or(self.base);
                        let side = if dir == Dir::Rtl { "right" } else { "left" };
                        format!(
                            "#block(width: 100%, inset: (x: 12pt, y: 9pt), radius: 4pt, fill: rgb(\"{color}\").lighten(90%), stroke: ({side}: 3pt + rgb(\"{color}\")))[{head}{buf}]\n\n"
                        )
                    }
                };
                self.deliver(s, plain, start);
            }
            Frame::Code { lang } => {
                if lang == "__meta" {
                    return;
                }
                let s = self.code_block(&lang, &buf);
                self.deliver(s, String::new(), start);
            }
            Frame::List { start: num, items, tight } => {
                let mut out = String::new();
                let mut first = 0;
                while first < items.len() {
                    let entry = &items[first];
                    let marker = if num.is_none() { entry.task } else { None };
                    let end = first + items[first..].iter().take_while(|item| {
                        item.dir == entry.dir && (num.is_some() || item.task == marker)
                    }).count();
                    let func = match (num, marker) {
                        (Some(n), _) if n + first as u64 != 1 => format!("#enum(start: {}, tight: {tight}", n + first as u64),
                        (Some(_), _) => format!("#enum(tight: {tight}"),
                        (None, Some(done)) => format!("#list(marker: [{}], tight: {tight}", if done { "☑" } else { "☐" }),
                        (None, None) => format!("#list(tight: {tight}"),
                    };
                    let group = items[first..end].iter().map(|item| {
                        let check = if num.is_some() { item.task.map(|done| if done { "☑ " } else { "☐ " }).unwrap_or("") } else { "" };
                        format!("[{check}{}]", item.content)
                    }).collect::<Vec<_>>().join(", ");
                    let list = format!("{func}, {group})");
                    if entry.dir != self.explicit_direction().unwrap_or(self.base) || self.in_item() {
                        out.push_str(&format!("#[#set text(dir: {}, {})\n{list}]\n", dir_kw(entry.dir), lang_args(&plain, entry.dir, &self.lang)));
                    } else {
                        out.push_str(&list);
                        out.push('\n');
                    }
                    first = end;
                }
                out.push('\n');
                self.deliver(out, String::new(), start);
            }
            Frame::Item { task, manual } => {
                let content = buf.trim_end().to_string();
                let dir = manual.or_else(|| self.explicit_direction())
                    .or_else(|| detect_dir(&visible_direction_text(&plain))).unwrap_or(self.base);
                let loose = content.contains("\n\n");
                if let Frame::List { items, tight, .. } = &mut self.top().frame {
                    items.push(ListEntry { content, dir, task });
                    if loose {
                        *tight = false;
                    }
                }
                let top = self.top();
                top.plain.push_str(&plain);
                top.plain.push(' ');
            }
            Frame::Cell => {
                if let Frame::Table { row, .. } = &mut self.top().frame {
                    row.push(buf);
                }
                let top = self.top();
                top.plain.push_str(&plain);
                top.plain.push(' ');
            }
            Frame::Table { aligns, head, rows, .. } => {
                let cols = aligns.len().max(head.len()).max(1);
                let al: Vec<&str> = aligns
                    .iter()
                    .map(|a| match a {
                        Alignment::Left => "left",
                        Alignment::Center => "center",
                        Alignment::Right => "right",
                        Alignment::None => "start",
                    })
                    .collect();
                let mut cells = Vec::new();
                if !head.is_empty() {
                    let h: Vec<String> = head.iter().map(|c| format!("[{c}]")).collect();
                    cells.push(format!("table.header({})", h.join(", ")));
                }
                for r in &rows {
                    for i in 0..cols {
                        cells.push(format!("[{}]", r.get(i).map(String::as_str).unwrap_or("")));
                    }
                }
                let t = format!(
                    "#align(center, table(columns: {cols}, align: ({},), {}))",
                    al.join(", "),
                    cells.join(", ")
                );
                let body = self.directed(&plain, t);
                self.deliver(format!("{body}\n\n"), plain, start);
            }
            Frame::Emph => self.inline(format!("#emph[{buf}]"), plain),
            Frame::Strong => self.inline(format!("#strong[{buf}]"), plain),
            Frame::Strike => self.inline(format!("#strike[{buf}]"), plain),
            Frame::Sup => self.inline(format!("#super[{buf}]"), plain),
            Frame::Sub => self.inline(format!("#sub[{buf}]"), plain),
            Frame::Underline => self.inline(format!("#underline[{buf}]"), plain),
            Frame::Mark => self.inline(format!("#highlight[{buf}]"), plain),
            Frame::Link { url, wiki } => {
                // `[[Note#Heading]]` / `[[Note#^id]]` with no alias: a readable name.
                let (buf, plain) = if wiki && plain.trim() == url.trim() && url.contains('#') {
                    let d = wiki_display(&url);
                    (escape_markup(&d), d)
                } else {
                    (buf, plain)
                };
                let block = url.strip_prefix("#^").filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
                let s = if let Some(id) = block {
                    format!(
                        "#context {{ let t = query(label({})); if t.len() > 0 {{ link(t.first().location())[#text(fill: rgb(\"#2f5fc4\"))[{buf}]] }} else [#text(fill: rgb(\"#2f5fc4\"))[{buf}]] }}",
                        q(&format!("b:{id}"))
                    )
                } else if let Some(slug) = url.strip_prefix('#').map(|h| heading_slug(&super::percent_decode(h))).filter(|s| !s.is_empty()) {
                    // A heading in this note: a real PDF link when it exists.
                    format!(
                        "#context {{ let t = query(label({})); if t.len() > 0 {{ link(t.first().location())[#text(fill: rgb(\"#2f5fc4\"))[{buf}]] }} else [#text(fill: rgb(\"#2f5fc4\"))[{buf}]] }}",
                        q(&format!("h:{slug}"))
                    )
                } else if wiki || url.starts_with('#') || !url.contains(':') {
                    // Note-to-note link: no target in a PDF, keep styled text.
                    format!("#text(fill: rgb(\"#2f5fc4\"))[{buf}]")
                } else {
                    format!("#link({})[{buf}]", q(&url))
                };
                self.inline(s, plain);
            }
            Frame::Image { url } => {
                let s = self.embed_note(&url).unwrap_or_else(|| self.image(&url, &plain));
                // Alt text and file names are not text: they don't vote on
                // the direction of the paragraph or table around them (the
                // editor skips images too, tables.ts `tableDir`).
                self.inline(s, String::new());
            }
            Frame::Footnote => {}
            Frame::Span(attrs) => {
                let s = span_markup(&attrs, &buf, &plain, &self.lang);
                self.inline(s, plain);
            }
            Frame::Div(_) | Frame::Root => {
                // Unbalanced; put it back.
                self.stack.push(Node { frame, buf, plain });
            }
        }
    }

    fn inline(&mut self, s: String, plain: String) {
        let top = self.top();
        top.buf.push_str(&s);
        top.plain.push_str(&plain);
    }

    /// `![[Note]]`, `![[Note#Heading]]`, `![[Note#^id]]`: the note's text,
    /// converted and set off with a rule at the start.
    fn embed_note(&mut self, url: &str) -> Option<String> {
        let file = url.split('#').next().unwrap_or("");
        let ext = file.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
        if ext.as_deref() == Some("base") {
            // A database view, run by the app (see bases::embed_key).
            return Some(self.code_block("base", &format!("!embed {}", url.trim())).trim().to_string());
        }
        if ext.as_deref().is_some_and(|e| e != "md") || url.contains("://") {
            return None;
        }
        if self.depth >= 4 {
            return Some("#text(fill: luma(120))[…]".into());
        }
        let md = (self.resolve_note)(url)?;
        let out = convert(
            &md,
            &Options2 {
                base: self.base,
                lang: &self.lang,
                rendered: self.rendered,
                resolve_image: self.resolve_image,
                resolve_note: self.resolve_note,
                depth: self.depth + 1,
            },
        );
        self.packages.extend(out.packages);
        Some(format!(
            "#block(width: 100%, inset: (left: 10pt, y: 2pt), stroke: (left: 2pt + luma(205)))[{}]",
            out.typst.trim()
        ))
    }

    fn image(&mut self, url: &str, alt: &str) -> String {
        // Obsidian-style size: ![alt|300](x.png) or ![[x.png|300]]
        let (alt, width) = match alt.rsplit_once('|') {
            Some((a, w)) if w.trim().parse::<f64>().is_ok() => (a.trim(), Some(w.trim().parse::<f64>().unwrap())),
            _ => (alt.trim(), None),
        };
        if url.starts_with("http://") || url.starts_with("https://") {
            return format!("#text(fill: luma(120))[\\[image: {}\\]]", escape_markup(url));
        }
        // `doc.pdf#page=3`: a PDF page is placed like an image (Typst reads PDFs).
        let (file, frag) = url.split_once('#').unwrap_or((url, ""));
        if file.to_ascii_lowercase().ends_with(".pdf") {
            let Some(path) = (self.resolve_image)(file) else {
                return format!("#text(fill: red)[\\[missing PDF: {}\\]]", escape_markup(file));
            };
            // `#page=3&height=400`: only the page matters for print.
            let page = frag
                .split('&')
                .find_map(|kv| kv.strip_prefix("page="))
                .and_then(|p| p.parse::<u32>().ok())
                .unwrap_or(1)
                .max(1);
            let w = width.map(|px| format!("{:.1}pt", px * 0.75)).unwrap_or_else(|| "100%".into());
            return format!(
                "#align(center, block(stroke: 0.5pt + luma(200), image({}, page: {page}, width: {w})))",
                q(&path)
            );
        }
        let Some(path) = (self.resolve_image)(url) else {
            return format!("#text(fill: red)[\\[missing image: {}\\]]", escape_markup(url));
        };
        let w = width.map(|px| format!("{:.1}pt", px * 0.75)).unwrap_or_else(|| "auto".into());
        let img = format!("nz-image({}, width: {w})", q(&path));
        let is_filename = alt.is_empty() || alt == url || alt.contains('.') && !alt.contains(' ');
        if is_filename {
            format!("#align(center, {img})")
        } else {
            format!("#figure({img}, caption: [{}])", escape_markup(alt))
        }
    }

    fn code_block(&mut self, lang: &str, code: &str) -> String {
        let trimmed = code.trim().to_string();
        if let Some(t) = self.rendered.get(&(lang.to_string(), trimmed.clone())) {
            return format!("{t}\n\n");
        }
        match blocks::render(lang, code, &mut self.block_ctx) {
            Some(Ok((typst, pkgs))) => {
                self.packages.extend(pkgs);
                format!("{typst}\n\n")
            }
            Some(Err(msg)) => format!("{}\n\n", blocks::error_box(lang, &msg)),
            None => format!(
                "#raw(block: true, lang: {}, {})\n\n",
                q(if lang.is_empty() { "txt" } else { lang }),
                q(code.trim_end_matches('\n'))
            ),
        }
    }

    fn html(&mut self, html: &str, block: bool) {
        let h = html.trim();
        if let Some(inner) = h.strip_prefix("<!--").and_then(|s| s.strip_suffix("-->")) {
            let inner = inner.trim();
            if let Some(kind) = inner.strip_prefix("nz:callout") {
                self.callout_title(kind.trim());
                return;
            }
            if let Some(attrs) = inner.strip_prefix("nz:div") {
                self.push(Frame::Div(parse_attrs(attrs)));
            } else if inner == "nz:/div" {
                self.close_div();
            } else if let Some(data) = inner.strip_prefix("nz:comment") {
                // A note comment (src/core/comments.ts) shown as a margin note.
                if let Some(c) = decode_comment(data.trim()) {
                    self.packages.insert("drafting");
                    let replies: Vec<String> = c.replies.iter().map(|r| q(r)).collect();
                    let rtl = c.body.chars().find(|ch| ch.is_alphabetic()).is_some_and(is_rtl_char);
                    let m = format!(
                        "#nz-comment({}, {}, ({}{}){})",
                        c.n,
                        q(&c.body),
                        replies.join(", "),
                        if replies.len() == 1 { "," } else { "" },
                        if rtl { ", rtl-body: true" } else { "" }
                    );
                    if block {
                        self.deliver(format!("{m}\n\n"), String::new(), None);
                    } else {
                        self.emit(&m);
                    }
                }
            } else if let Some(n) = inner.strip_prefix("nz:vspace") {
                // One text line per extra blank line, as in the editor: the
                // advance between two lines in the current font, size and
                // line spacing.
                let n: u32 = n.trim().parse().unwrap_or(1).clamp(1, 50);
                self.deliver(
                    format!("#context v({n} * (measure([x \\ x]).height - measure([x]).height))\n\n"),
                    String::new(),
                    None,
                );
            } else if let Some(id) = inner.strip_prefix("nz:bid ") {
                // `^block-id`: an invisible anchor for `[[#^id]]` links.
                let m = format!("#metadata(none)<b:{}>", id.trim());
                if block {
                    self.deliver(format!("{m}\n\n"), String::new(), None);
                } else {
                    self.emit(&m);
                }
            } else if inner.eq_ignore_ascii_case("pagebreak") {
                self.deliver("#pagebreak()\n\n".into(), String::new(), None);
            } else if inner.eq_ignore_ascii_case("toc") {
                self.deliver("#outline(depth: 3)\n\n".into(), String::new(), None);
            }
            return;
        }
        let lower = h.to_ascii_lowercase();
        if let Some(rest) = h.strip_prefix("<span data-nz='") {
            let attrs = rest.trim_end_matches('>').trim_end_matches('\'');
            self.push(Frame::Span(parse_attrs(attrs)));
        } else if lower == "</span>" || lower == "</u>" || lower == "</mark>" {
            if matches!(self.top().frame, Frame::Span(_) | Frame::Underline | Frame::Mark) {
                self.end(TagEnd::Emphasis, &(0..0)); // frame kind decides; tag unused
            }
        } else if lower == "<u>" {
            self.push(Frame::Underline);
        } else if lower == "<mark>" {
            self.push(Frame::Mark);
        } else if lower.starts_with("<br") {
            self.emit("#linebreak()");
        } else if block {
            // Unknown block HTML is dropped from the PDF.
        }
    }

    /// Everything written so far in the current paragraph is the callout's
    /// title: style it and mark the enclosing quote as a callout.
    fn callout_title(&mut self, kind: &str) {
        let Some(qi) = self.stack.iter().rposition(|n| matches!(n.frame, Frame::Quote(_))) else { return };
        if let Frame::Quote(k) = &mut self.stack[qi].frame {
            *k = Some(kind.to_string());
        }
        if !matches!(self.top().frame, Frame::Paragraph) {
            return;
        }
        let (_, color) = callout_style(kind);
        let title = std::mem::take(&mut self.top().buf);
        self.top().buf = format!("<<nz-title>>#text(weight: \"bold\", fill: rgb(\"{color}\"))[{}] \\\n", title.trim());
    }

    fn close_div(&mut self) {
        if !matches!(self.top().frame, Frame::Div(_)) {
            return;
        }
        let Node { frame: Frame::Div(attrs), buf, plain } = self.pop() else { unreachable!() };
        let s = div_markup(&attrs, &buf, &plain, &self.lang);
        self.deliver(s, plain, None);
    }

    fn finish(mut self) -> Output {
        while self.stack.len() > 1 {
            if matches!(self.top().frame, Frame::Div(_)) {
                self.close_div();
            } else {
                let n = self.pop();
                self.top().buf.push_str(&n.buf);
            }
        }
        Output { typst: self.pop().buf, checkpoints: self.checkpoints, packages: self.packages }
    }
}

/// Text shown for a wikilink without an alias: `Note › Heading`, `Note`
/// for a block, `Heading` for one in the same note.
pub(crate) fn wiki_display(url: &str) -> String {
    let (name, sub) = url.split_once('#').unwrap_or((url, ""));
    let name = name.rsplit('/').next().unwrap_or(name).trim_end_matches(".md");
    let sub = sub.rsplit('#').next().unwrap_or(sub);
    match (name.is_empty(), sub.starts_with('^')) {
        (false, true) => name.to_string(),
        (true, true) => "↗".into(),
        (false, false) => format!("{name} › {sub}"),
        (true, false) => sub.to_string(),
    }
}

/// Label-safe slug of a heading's text (`[[#Heading]]` targets).
pub(crate) fn heading_slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.trim().chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() || matches!(c, '_' | '.') {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_string()
}

fn sanitize_label(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ':')).collect()
}

/// Typst `text(...)` args from span/div attributes. `plain` is the text
/// inside (to name the language of a `dir=` block), `doc_lang` the note's.
fn text_args(attrs: &[(String, String)], plain: &str, doc_lang: &str) -> Vec<String> {
    let mut a = Vec::new();
    let lang = attrs.iter().rev().find(|(k, _)| k == "lang").and_then(|(_, v)| script::normalize_lang(v));
    let has_dir = attrs.iter().any(|(k, v)| k == "dir" && (v == "rtl" || v == "ltr"));
    if let Some(l) = &lang {
        a.push(lang_kv(l));
        if !has_dir {
            a.push(format!("dir: {}", if script::is_rtl_lang(l) { "rtl" } else { "ltr" }));
        }
    }
    let regional = lang.as_deref().and_then(script::cjk_font_for);
    let mut font_set = false;
    for (k, v) in attrs {
        match k.as_str() {
            "font" if !v.is_empty() => {
                let extra = regional.map(|f| format!(", {}", q(f))).unwrap_or_default();
                a.push(format!("font: ({}{extra},) + notez-fonts", q(v)));
                font_set = true;
            }
            "size" if super::is_length(v) => a.push(format!("size: {v}")),
            "color" => {
                if let Some(c) = super::styles::color(v) {
                    a.push(format!("fill: {c}"));
                }
            }
            "bold" => a.push("weight: \"bold\"".into()),
            "weight" if v.chars().all(|c| c.is_ascii_alphanumeric()) && !v.is_empty() => {
                if v.chars().all(|c| c.is_ascii_digit()) {
                    a.push(format!("weight: {v}"));
                } else {
                    a.push(format!("weight: {}", q(v)));
                }
            }
            "italic" => a.push("style: \"italic\"".into()),
            "dir" if v == "rtl" || v == "ltr" => {
                a.push(format!("dir: {v}"));
                if lang.is_none() {
                    a.push(lang_args(plain, if v == "rtl" { Dir::Rtl } else { Dir::Ltr }, doc_lang));
                }
            }
            _ => {}
        }
    }
    // `lang=ja` alone: the regional CJK font goes before the shared fallbacks.
    if let (Some(f), false) = (regional, font_set) {
        a.push(format!("font: ({},) + notez-fonts", q(f)));
    }
    a
}

fn span_markup(attrs: &[(String, String)], body: &str, plain: &str, doc_lang: &str) -> String {
    let args = text_args(attrs, plain, doc_lang);
    let mut s = if args.is_empty() { body.to_string() } else { format!("#text({})[{body}]", args.join(", ")) };
    for (k, v) in attrs {
        match k.as_str() {
            "underline" => s = format!("#underline[{s}]"),
            "strike" => s = format!("#strike[{s}]"),
            "highlight" | "bg" => {
                let fill = super::styles::color(v).unwrap_or_else(|| "rgb(\"#fff3a3\")".into());
                s = format!("#highlight(fill: {fill})[{s}]");
            }
            _ => {}
        }
    }
    if let Some((_, a)) = attrs.iter().find(|(k, _)| k == "align") {
        if matches!(a.as_str(), "left" | "right" | "center" | "start" | "end") {
            s = format!("#align({a})[{s}]");
        }
    }
    s
}

fn div_markup(attrs: &[(String, String)], body: &str, plain: &str, doc_lang: &str) -> String {
    let mut sets = Vec::new();
    let mut columns = None;
    let mut boxed = None;
    for (k, v) in attrs {
        match (k.as_str(), v.as_str()) {
            ("align", "justify") => sets.push("#set par(justify: true)".to_string()),
            ("align", a @ ("left" | "right" | "center" | "start" | "end")) => {
                sets.push(format!("#set par(justify: false)\n#set align({a})"))
            }
            ("columns", n) => columns = n.parse::<u32>().ok().filter(|c| (2..=4).contains(c)),
            ("box", c) => boxed = Some(super::styles::color(c).unwrap_or_else(|| "rgb(\"#7b93d1\")".into())),
            _ => {}
        }
    }
    let args = text_args(attrs, plain, doc_lang);
    if !args.is_empty() {
        sets.push(format!("#set text({})", args.join(", ")));
    }
    let inner = format!("{}\n{}", sets.join("\n"), body);
    let inner = match columns {
        Some(n) => format!("#columns({n})[{inner}]"),
        None => inner,
    };
    match boxed {
        Some(c) => format!(
            "#block(width: 100%, inset: 12pt, radius: 6pt, stroke: 0.8pt + {c}, fill: {c}.lighten(92%))[{inner}]\n\n"
        ),
        None => format!("#block(width: 100%)[{inner}]\n\n"),
    }
}

pub struct Options2<'a> {
    pub base: Dir,
    /// The document language (e.g. `en`, `fa`, `ja`).
    pub lang: &'a str,
    pub rendered: &'a Rendered,
    pub resolve_image: &'a dyn Fn(&str) -> Option<String>,
    /// Markdown of an embedded note or part of one (`Note`, `Note#Heading`,
    /// `Note#^id`) for `![[…]]`.
    pub resolve_note: &'a dyn Fn(&str) -> Option<String>,
    /// Embedding depth (embeds inside embeds stop after a few levels).
    pub depth: u8,
}

/// No embedded notes (tests, snippets).
/// The payload of `<!--nz:comment …-->`: base64url (no padding) of
/// `{"n": 1, "body": "…", "replies": ["…"]}`, so the text can't end the
/// HTML comment early.
#[derive(serde::Deserialize)]
struct CommentMark {
    n: u32,
    body: String,
    #[serde(default)]
    replies: Vec<String>,
}

fn decode_comment(data: &str) -> Option<CommentMark> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(data.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

#[cfg(test)]
pub fn no_notes(_: &str) -> Option<String> {
    None
}

pub(crate) fn markdown_options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_HEADING_ATTRIBUTES
        | Options::ENABLE_MATH
        | Options::ENABLE_GFM
        | Options::ENABLE_WIKILINKS
        | Options::ENABLE_SUPERSCRIPT
        | Options::ENABLE_SUBSCRIPT
}

/// Insert a parser-only blank line before prose that GFM would pad into a
/// table row. The returned offsets mark the synthetic lines for source maps.
pub(crate) fn separate_table_prose(text: &mut String) -> Vec<usize> {
    if !text.contains('|') {
        return Vec::new();
    }

    let mut boundaries = Vec::new();
    let mut in_rows = false;
    for (event, range) in Parser::new_ext(text, markdown_options()).into_offset_iter() {
        match event {
            Event::Start(Tag::Table(_)) => in_rows = true,
            Event::End(TagEnd::Table) => in_rows = false,
            Event::Start(Tag::TableRow) if in_rows => {
                let row = &text[range.clone()];
                let row = row.split_once('\n').map_or(row, |(line, _)| line);
                let mut chars = row.chars();
                let mut has_pipe = false;
                while let Some(ch) = chars.next() {
                    match ch {
                        '|' => { has_pipe = true; break; }
                        '\\' => { chars.next(); }
                        _ => {}
                    }
                }
                if !has_pipe {
                    let line_start = text[..range.start].rfind('\n').map_or(0, |i| i + 1);
                    let prefix = text[line_start..range.start].trim_end();
                    boundaries.push((line_start, format!("{prefix}\n")));
                    in_rows = false;
                }
            }
            _ => {}
        }
    }
    if boundaries.is_empty() {
        return Vec::new();
    }

    let mut normalized = String::with_capacity(text.len() + boundaries.len());
    let mut synthetic_lines = Vec::with_capacity(boundaries.len());
    let mut copied = 0;
    for (offset, separator) in boundaries {
        normalized.push_str(&text[copied..offset]);
        synthetic_lines.push(normalized.len());
        normalized.push_str(&separator);
        copied = offset;
    }
    normalized.push_str(&text[copied..]);
    *text = normalized;
    synthetic_lines
}

pub fn convert(src: &str, opts: &Options2) -> Output {
    let mut pre = preprocess(src);
    let mut synthetic_lines = separate_table_prose(&mut pre);
    let directions = prepare_list_directions(&mut pre, &mut synthetic_lines);
    let events: Vec<(Event, Range<usize>)> = Parser::new_ext(&pre, markdown_options()).into_offset_iter().collect();

    let mut line_starts = vec![0];
    line_starts.extend(pre.match_indices('\n').map(|(i, _)| i + 1).filter(|i| synthetic_lines.binary_search(i).is_err()));

    let new_conv = |line_starts: Vec<usize>| Converter {
        stack: vec![Node { frame: Frame::Root, buf: String::new(), plain: String::new() }],
        base: opts.base,
        rendered: opts.rendered,
        footnotes: HashMap::new(),
        packages: BTreeSet::new(),
        checkpoints: vec![],
        out_lines: 0,
        line_starts,
        resolve_image: opts.resolve_image,
        resolve_note: opts.resolve_note,
        depth: opts.depth,
        block_ctx: BlockCtx::default(),
        rtl: src.chars().any(is_rtl_char),
        lang: opts.lang.to_string(),
    };

    // Pass 1: footnote definitions → Typst, keyed by label.
    let mut footnotes = HashMap::new();
    let mut packages = BTreeSet::new();
    let mut i = 0;
    let mut skip = vec![false; events.len()];
    while i < events.len() {
        if let Event::Start(Tag::FootnoteDefinition(label)) = &events[i].0 {
            let label = label.to_string();
            let mut depth = 0;
            let mut j = i;
            loop {
                match &events[j].0 {
                    Event::Start(_) => depth += 1,
                    Event::End(_) => depth -= 1,
                    _ => {}
                }
                skip[j] = true;
                if depth == 0 {
                    break;
                }
                j += 1;
                if j >= events.len() {
                    break;
                }
            }
            let mut c = new_conv(vec![0]);
            for (ev, r) in &events[i + 1..j.min(events.len())] {
                run(&mut c, ev.clone(), r, &directions);
            }
            let out = c.finish();
            packages.extend(out.packages);
            footnotes.insert(label, out.typst.trim().to_string());
            i = j + 1;
        } else {
            i += 1;
        }
    }

    // Pass 2: the document.
    let mut c = new_conv(line_starts);
    c.footnotes = footnotes;
    c.packages = packages;
    for (idx, (ev, r)) in events.into_iter().enumerate() {
        if !skip[idx] {
            run(&mut c, ev, &r, &directions);
        }
    }
    c.finish()
}

fn run(c: &mut Converter, ev: Event, r: &Range<usize>, directions: &HashMap<usize, Dir>) {
    match ev {
        Event::Start(tag) => c.start(tag, r, directions),
        Event::End(tag) => c.end(tag, r),
        Event::Text(t) => {
            if matches!(c.top().frame, Frame::Code { .. }) {
                c.emit(&t);
            } else if c.rtl {
                c.text(&super::bidi::mark_runs(&t));
            } else {
                c.text(&t);
            }
        }
        Event::Code(t) => {
            let s = format!("#raw({})", q(&t));
            c.inline(s, if c.in_item() { String::new() } else { t.to_string() });
        }
        Event::InlineMath(m) => {
            c.packages.insert("mitex");
            c.inline(format!("#mi({})", q(&m)), String::new());
        }
        Event::DisplayMath(m) => {
            c.packages.insert("mitex");
            c.inline(format!("#mitex({})", q(&m)), String::new());
        }
        Event::Html(h) => c.html(&h, true),
        Event::InlineHtml(h) => c.html(&h, false),
        Event::FootnoteReference(label) => {
            let body = c.footnotes.get(label.as_ref()).cloned().unwrap_or_else(|| "?".into());
            c.emit(&format!("#footnote[{body}]"));
        }
        // A single Enter is a line break, as in Obsidian ("strict line breaks" off).
        Event::SoftBreak => {
            let top = c.top();
            if !top.buf.ends_with("\\\n") {
                top.buf.push_str(" \\\n");
            }
            top.plain.push(' ');
        }
        Event::HardBreak => c.emit(" \\\n"),
        Event::Rule => c.deliver(
            "#line(length: 100%, stroke: 0.5pt + luma(170))\n\n".into(),
            String::new(),
            Some(r.start),
        ),
        Event::TaskListMarker(done) => {
            if let Frame::Item { task, .. } = &mut c.top().frame {
                *task = Some(done);
            } else if let Some(node) = c.stack.iter_mut().rev().find(|n| matches!(n.frame, Frame::Item { .. })) {
                if let Frame::Item { task, .. } = &mut node.frame {
                    *task = Some(done);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conv(src: &str) -> String {
        let rendered = Rendered::new();
        let resolve = |u: &str| Some(format!("/{u}"));
        convert(src, &Options2 { base: Dir::Rtl, lang: "fa", rendered: &rendered, resolve_image: &resolve, resolve_note: &no_notes, depth: 0 }).typst
    }

    #[test]
    fn obsidian_callouts() {
        let out = conv("> [!tip] نکتهٔ مهم\n> متن **پررنگ**\n\n> [!QUOTE]\n> quoted\n\n> [!NOTE]\n> gfm\n");
        assert!(out.contains("#1f9d55") && out.contains("نکتهٔ مهم"), "{out}");
        assert!(out.contains("[Quote]"), "{out}");
        assert!(!out.contains("[!"), "{out}");
        assert!(!out.contains("nz-title"), "{out}");
    }

    #[test]
    fn obsidian_syntax() {
        let out = conv("<center>تصویر ۱: شرح</center>\n\nمتن ==مهم== و `a==b` %%پنهان%% پایان\n\n%%\nchunk\n%%\nآخر\n");
        assert!(out.contains("#align(center)["), "{out}");
        assert!(out.contains("شرح"), "{out}");
        assert!(out.contains("#highlight"), "{out}");
        assert!(!out.contains("پنهان") && !out.contains("chunk"), "{out}");
        assert!(out.contains("a==b"), "{out}");
        assert!(out.contains("آخر"), "{out}");
    }

    #[test]
    fn explicit_div_dir_wins() {
        let out = conv("::: {dir=rtl}\nHello world\n:::\n");
        assert!(out.contains("dir: rtl"), "{out}");
        assert!(!out.contains("dir: ltr"), "{out}");
        let out = conv("::: {dir=ltr}\nسلام دنیا\n:::\n");
        assert!(out.contains("dir: ltr"), "{out}");
        assert!(!out.contains("set text(dir: rtl"), "{out}");
    }

    #[test]
    fn direction_detection() {
        assert_eq!(detect_dir("سلام world"), Some(Dir::Rtl));
        assert_eq!(detect_dir("123 hello world سلام"), Some(Dir::Ltr));
        assert_eq!(detect_dir("123 hello سلام"), Some(Dir::Rtl));
        assert_eq!(detect_dir("asdsaasdsشسیسشی"), Some(Dir::Rtl));
        assert_eq!(detect_dir("hello worldسلام"), Some(Dir::Ltr));
        assert_eq!(detect_dir("123 !!"), None);
        assert_eq!(detect_dir("windows یک سیستم عامل باحال"), Some(Dir::Rtl));
        assert_eq!(detect_dir("Visual Studio Code ویرایشگر"), Some(Dir::Ltr));
    }

    #[test]
    fn pdf_embeds() {
        let out = conv("![[doc.pdf#page=2]]\n\n![](a/b.pdf)\n");
        assert!(out.contains("image(\"/doc.pdf\", page: 2, width: 100%)"), "{out}");
        assert!(out.contains("image(\"/a/b.pdf\", page: 1"), "{out}");
    }

    #[test]
    fn block_ids_and_note_embeds() {
        let out = conv("Para one ^p1\n\n| a |\n|---|\n| 1 |\n\n^t1\n\nGo [[#^p1|there]].\n");
        assert!(out.contains("Para one#metadata(none)<b:p1>"), "{out}");
        assert!(out.contains("#metadata(none)<b:t1>"), "{out}");
        assert!(out.contains("label(\"b:p1\")"), "{out}");
        assert!(!out.contains("^p1"), "{out}");
        let out = conv("[[Other#^x]] [[Other#Part two]] [[#Intro]]\n");
        assert!(out.contains("[Other]") && out.contains("[Other › Part two]") && out.contains("[Intro]"), "{out}");
        let rendered = Rendered::default();
        let resolve = |u: &str| Some(format!("/{u}"));
        let note = |u: &str| (u == "Other#^x").then(|| "Embedded *text*".to_string());
        let out = convert("Before\n\n![[Other#^x]]\n", &Options2 { base: Dir::Ltr, lang: "en", rendered: &rendered, resolve_image: &resolve, resolve_note: &note, depth: 0 }).typst;
        assert!(out.contains("stroke: (left: 2pt + luma(205)))[Embedded #emph[text]"), "{out}");
        // Images are still images.
        let out = convert("![[pic.png]]\n", &Options2 { base: Dir::Ltr, lang: "en", rendered: &rendered, resolve_image: &resolve, resolve_note: &note, depth: 0 }).typst;
        assert!(out.contains("nz-image(\"/pic.png\""), "{out}");
    }

    #[test]
    fn same_note_heading_links() {
        let out = conv("[[#مقدمه اول|برو]]\n\n## مقدمه اول\n\n[x](#Intro%20Two)\n\n# Intro Two\n");
        assert!(out.contains("<h:مقدمه-اول>"), "{out}");
        assert!(out.contains("label(\"h:مقدمه-اول\")"), "{out}");
        assert!(out.contains("<h:intro-two>") && out.contains("label(\"h:intro-two\")"), "{out}");
    }

    #[test]
    fn blank_lines_become_space() {
        let out = conv("a\nb\n\n\n\nc\n\nd\n");
        assert!(out.contains("a \\\nb"), "{out}");
        assert_eq!(out.matches(" v(").count(), 1, "{out}");
        assert!(out.contains("v(2 * (measure("), "{out}");
        // Lists stay one list; indented continuations stay attached.
        let out = conv("- x\n\n\n- y\n\n\n  more\n");
        assert!(!out.contains(" v("), "{out}");
        // Inside code fences nothing changes.
        let out = conv("```\nx\n\n\n\ny\n```\n");
        assert!(!out.contains(" v("), "{out}");
        // Line count is preserved.
        assert_eq!(preprocess("a\n\n\n\nb\n").lines().count(), 5);
    }

    #[test]
    fn mixed_paragraphs() {
        let out = conv("# عنوان\n\nسلام دنیا\n\nHello world\n");
        assert!(out.contains("#heading(level: 1)[عنوان]"));
        assert!(out.contains("سلام دنیا"));
        assert!(out.contains("#[#set text(dir: ltr, lang: \"en\")\nHello world"));
    }

    #[test]
    fn escapes_special_chars() {
        let out = conv("a*b #c $d [e] 1. f // g\n");
        assert!(out.contains("a\\*b \\#c"), "{out}");
        assert!(out.contains("\\[e\\]"));
        assert!(out.contains("\\/\\/"));
    }

    #[test]
    fn spans_and_divs() {
        let out = conv("::: {align=center}\nمتن [رنگی]{color=#ff0000 underline}\n:::\n");
        assert!(out.contains("#set align(center)"), "{out}");
        assert!(out.contains("#underline[#text(fill: rgb(\"#ff0000\"))[رنگی]]"), "{out}");
    }

    #[test]
    fn spans_not_rewritten_in_code() {
        let pre = preprocess("`[a]{b}` and\n```\n[x]{y}\n```\n");
        assert!(pre.contains("`[a]{b}`"));
        assert!(pre.contains("[x]{y}"));
    }

    #[test]
    fn lists_tables_footnotes() {
        let out = conv("- a\n- [x] b\n\n| A | B |\n|:-|-:|\n| 1 | 2 |\n\nText[^n]\n\n[^n]: note\n");
        assert!(out.contains("#list(tight: true, [a])"), "{out}");
        assert!(out.contains("#list(marker: [☑], tight: true, [b])"), "{out}");
        assert!(out.contains("Text#footnote["), "{out}");
        assert!(out.contains("table(columns: 2, align: (left, right,)"), "{out}");
        assert!(out.contains("note]]"), "{out}");
    }

    #[test]
    fn code_and_math() {
        let out = conv("```rust\nfn main() {}\n```\n\n$x^2$\n");
        assert!(out.contains("#raw(block: true, lang: \"rust\", \"fn main() {}\")"), "{out}");
        assert!(out.contains("#mi(\"x^2\")"));
    }

    #[test]
    fn prose_after_table_keeps_its_source_line() {
        let source = "| نام | مقدار |\n| --- | --- |\n| یک | دو |\nمتن بعد از جدول\nسطر دوم";
        let rendered = Rendered::new();
        let out = convert(source, &Options2 {
            base: Dir::Rtl,
            lang: "fa",
            rendered: &rendered,
            resolve_image: &|_| None,
            resolve_note: &no_notes,
            depth: 0,
        });
        assert!(out.typst.contains("متن بعد از جدول"), "{}", out.typst);
        let src_lines: Vec<usize> = out.checkpoints.iter().map(|c| c.1).collect();
        assert_eq!(src_lines, vec![0, 3]);
    }

    #[test]
    fn prose_leaves_quoted_table_inside_its_quote() {
        let mut text = "> | A |\n> | --- |\n> | one |\n> Escaped \\| pipe\n> Continuation".to_string();
        separate_table_prose(&mut text);
        assert_eq!(text, "> | A |\n> | --- |\n> | one |\n>\n> Escaped \\| pipe\n> Continuation");
        let events: Vec<_> = Parser::new_ext(&text, markdown_options()).collect();
        assert_eq!(events.iter().filter(|event| matches!(event, Event::Start(Tag::TableRow))).count(), 1);
        assert_eq!(events.iter().filter(|event| matches!(event, Event::Start(Tag::BlockQuote(_)))).count(), 1);
        assert!(events.iter().any(|event| matches!(event, Event::Start(Tag::Paragraph))));
    }

    #[test]
    fn checkpoints_track_lines() {
        let rendered = Rendered::new();
        let resolve = |u: &str| Some(u.to_string());
        let out = convert("a\n\nb\n\n# c\n", &Options2 { base: Dir::Rtl, lang: "fa", rendered: &rendered, resolve_image: &resolve, resolve_note: &no_notes, depth: 0 });
        let src_lines: Vec<usize> = out.checkpoints.iter().map(|c| c.1).collect();
        assert_eq!(src_lines, vec![0, 2, 4]);
    }
}
