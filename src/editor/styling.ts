// WYSIWYM styling: the editor mirrors the document's styles — heading
// sizes/colors/fonts from the theme, `::: {align=…}` blocks aligned,
// `[text]{color=…}` spans colored — while staying plain text underneath.
import { RangeSetBuilder, StateEffect, StateField, EditorState, Extension } from "@codemirror/state";
import { Decoration, DecorationSet, Direction, EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { Theme, TextStyle } from "../core/ipc";
import { languageDirection, markdownDivs, parseAttrs } from "./dirrules";
import { frontmatterRange } from "../core/frontmatter";

export const markdownHighlight = HighlightStyle.define([
  { tag: t.heading, fontWeight: "inherit" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--accent)" },
  { tag: t.url, color: "var(--fg-muted)", fontSize: "0.9em" },
  { tag: t.monospace, fontFamily: "var(--font-mono)", fontSize: "0.88em", background: "var(--code-bg)", borderRadius: "4px" },
  { tag: t.quote, color: "var(--fg-soft)", fontStyle: "italic" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--fg-faint)" },
  { tag: t.comment, color: "var(--fg-faint)", fontStyle: "italic" },
  { tag: [t.keyword, t.modifier], color: "var(--syn-keyword)" },
  { tag: [t.function(t.variableName), t.function(t.name)], color: "var(--syn-func)" },
  { tag: t.string, color: "var(--syn-string)" },
  { tag: t.number, color: "var(--syn-number)" },
  { tag: [t.labelName, t.atom, t.bool], color: "var(--syn-atom)" },
  { tag: [t.variableName, t.propertyName], color: "var(--fg)" },
  { tag: t.typeName, color: "var(--syn-type)" },
  { tag: t.operator, color: "var(--fg-muted)" },
]);

// ------------------------------------------------- theme → CSS variables

const PT_TO_EM = (pt: string | null | undefined, body: number) => {
  const m = /^([\d.]+)pt$/.exec(pt ?? "");
  return m ? `${(Number(m[1]) / body).toFixed(3)}em` : null;
};

/** A style's fonts (main font, per-script fonts, old `font-fa`), then the editor's stack. */
const fontStack = (st: TextStyle) =>
  [st.font, ...Object.values(st.fonts ?? {}), st["font-fa"]]
    .filter(Boolean)
    .map((f) => `"${String(f).replace(/"/g, "")}"`)
    .concat(["var(--font-editor)"])
    .join(", ");
const hasFont = (st: TextStyle) => !!(st.font || st["font-fa"] || Object.keys(st.fonts ?? {}).length);

const WEIGHTS: Record<string, string> = {
  thin: "100", extralight: "200", light: "300", regular: "400", medium: "500",
  semibold: "600", bold: "700", extrabold: "800", black: "900",
};

/** CSS custom properties applied on the editor root for the note's theme. */
export function themeCss(theme: Theme | null): Record<string, string> {
  const vars: Record<string, string> = {};
  if (!theme) return vars;
  const body = theme.styles.body ?? {};
  const bodyPt = Number(/^([\d.]+)pt$/.exec(body.size ?? "")?.[1] ?? 11);
  vars["--doc-font"] = fontStack(body);
  if (body.align === "justify") vars["--doc-align"] = "justify";
  for (const key of ["h1", "h2", "h3", "h4", "h5", "h6", "title"]) {
    const st = theme.styles[key];
    if (!st) continue;
    const size = PT_TO_EM(st.size, bodyPt);
    if (size) vars[`--${key}-size`] = size;
    if (st.color) vars[`--${key}-color`] = st.color;
    if (hasFont(st)) vars[`--${key}-font`] = fontStack(st);
    if (st.weight) vars[`--${key}-weight`] = WEIGHTS[st.weight] ?? st.weight;
    if (st.italic) vars[`--${key}-style`] = "italic";
    if (st.align) vars[`--${key}-align`] = st.align === "start" ? "start" : st.align;
  }
  return vars;
}

// ---------------------------------------------------------- decorations

const lineDeco = (cls: string, attrs: Record<string, string> = {}) => Decoration.line({ class: cls, attributes: attrs });

// A differently styled line must not be sampled as the editor's default
// text metrics. CodeMirror skips marked text when choosing a plain-text
// sample; this wrapper leaves rendering unchanged and keeps headings/code
// from alternately resetting its height map as they enter the viewport.
const STYLED_TEXT = Decoration.mark({ class: "cm-nz-styled-text" });

const SYNTAX = Decoration.mark({ class: "cm-nz-syntax" });

export function spanStyle(attrs: Record<string, string>): string {
  const css: string[] = [];
  if (attrs.color) css.push(`color:${attrs.color}`);
  if (attrs.font) css.push(`font-family:"${attrs.font}",var(--font-editor)`);
  if (attrs.size) {
    const m = /^([\d.]+)(pt|em)$/.exec(attrs.size);
    if (m) css.push(`font-size:${m[2] === "pt" ? (Number(m[1]) / 11).toFixed(2) + "em" : attrs.size}`);
  }
  if ("highlight" in attrs || "bg" in attrs) css.push(`background:${attrs.highlight || attrs.bg || "#fff3a3"};color:#111;border-radius:3px`);
  if ("underline" in attrs) css.push("text-decoration:underline");
  if ("strike" in attrs) css.push("text-decoration:line-through");
  if ("bold" in attrs) css.push("font-weight:700");
  if ("italic" in attrs) css.push("font-style:italic");
  if (/^(left|right|center|start|end)$/.test(attrs.align ?? "")) css.push(`display:block;text-align:${attrs.align}`);
  if (/^[1-9]00$/.test(attrs.weight ?? "")) css.push(`font-weight:${attrs.weight}`);
  return css.join(";");
}

export function spanDirection(attrs: Record<string, string>) {
  if (attrs.dir === "rtl" || attrs.dir === "ltr") return attrs.dir;
  return languageDirection(attrs.lang);
}

function build(state: EditorState, typstMode: boolean) {
  const b = new RangeSetBuilder<Decoration>();
  const isolates = new RangeSetBuilder<Decoration>();
  const doc = state.doc;
  const divs = typstMode ? null : markdownDivs(doc);
  const setextHeadings = new Map<number, string>();
  if (!typstMode) syntaxTree(state).iterate({
    enter(node) {
      const heading = /^SetextHeading([12])$/.exec(node.name);
      if (heading) setextHeadings.set(doc.lineAt(node.from).number, heading[1]);
    },
  });
  let inFence = false;
  const fm = !typstMode && frontmatterRange(doc.toString());
  const fmEnd = fm ? doc.lineAt(fm.to).number : 0;

  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    const text = line.text;
    const styledText = () => {
      if (line.length) b.add(line.from, line.to, STYLED_TEXT);
    };

    if (i <= fmEnd) {
      b.add(line.from, line.from, lineDeco("cm-nz-frontmatter"));
      styledText();
      continue;
    }
    if (/^\s*(```|~~~)/.test(text)) {
      inFence = !inFence;
      b.add(line.from, line.from, lineDeco("cm-nz-fence-line"));
      styledText();
      continue;
    }
    if (inFence) {
      b.add(line.from, line.from, lineDeco("cm-nz-code-line"));
      styledText();
      continue;
    }
    if (typstMode) {
      const h = /^(=+)\s/.exec(text);
      if (h) { b.add(line.from, line.from, lineDeco(`cm-nz-h cm-nz-h${Math.min(6, h[1].length)}`)); styledText(); }
      continue;
    }

    if (divs?.markers.has(i)) {
      b.add(line.from, line.from, lineDeco("cm-nz-div-marker"));
      styledText();
      continue;
    }

    const div = divs?.at[i];
    const merged = div?.effective ?? {};
    const classes: string[] = [];
    const style: string[] = [];
    const h = /^(#{1,6})\s/.exec(text);
    const setext = setextHeadings.get(i);
    if (h || setext) classes.push("cm-nz-h", `cm-nz-h${h ? h[1].length : setext}`);
    else if (/^>\s?/.test(text)) classes.push("cm-nz-quote");
    if (merged.align) style.push(`text-align:${merged.align === "justify" ? "justify" : merged.align}`);
    if (merged.color) style.push(`color:${merged.color}`);
    if (merged.font) style.push(`font-family:"${merged.font}",var(--font-editor)`);
    if (merged.box !== undefined) classes.push("cm-nz-boxed");
    const attrs: Record<string, string> = {};
    if (style.length) attrs.style = style.join(";");
    if (div) classes.push("cm-nz-in-div");
    if (classes.length || Object.keys(attrs).length) b.add(line.from, line.from, lineDeco(classes.join(" "), attrs));

    if (h || setext || merged.font) styledText();

    // Inline spans: [text]{attrs}
    const re = /\[([^\]]*)\]\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = line.from + m.index;
      const innerFrom = start + 1;
      const innerTo = innerFrom + m[1].length;
      const end = start + m[0].length;
      b.add(start, innerFrom, SYNTAX);
      const span = parseAttrs(m[2]);
      const style = spanStyle(span), dir = spanDirection(span);
      if ((style || dir || span.lang) && innerTo > innerFrom) {
        const mark = Decoration.mark({
          class: `cm-nz-span${dir ? " cm-nz-span-direction" : ""}`,
          bidiIsolate: dir === "rtl" ? Direction.RTL : dir === "ltr" ? Direction.LTR : undefined,
          attributes: { style, ...(dir ? { dir } : {}), ...(span.lang ? { lang: span.lang } : {}) },
        });
        b.add(innerFrom, innerTo, mark);
        if (dir) isolates.add(innerFrom, innerTo, mark);
      }
      b.add(innerTo, end, SYNTAX);
    }
  }
  return { decorations: b.finish(), isolates: isolates.finish() };
}

const setTypstMode = StateEffect.define<boolean>();
const typstModeField = StateField.define<boolean>({
  create: () => false,
  update: (v, tr) => tr.effects.reduce((acc, e) => (e.is(setTypstMode) ? e.value : acc), v),
});

// Height-affecting styles must also cover CodeMirror's retained cursor line
// outside the viewport. Dropping its font size while scrolling changes the
// editor's text metrics and invalidates already measured paragraph heights.
const wysiwym = StateField.define<{ decorations: DecorationSet; isolates: DecorationSet }>({
  create: state => build(state, state.field(typstModeField)),
  update(value, tr) {
    return tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state) || tr.effects.some(e => e.is(setTypstMode))
      ? build(tr.state, tr.state.field(typstModeField)) : value;
  },
  provide: field => [
    EditorView.decorations.from(field, value => value.decorations),
    EditorView.bidiIsolatedRanges.from(field, value => value.isolates),
  ],
});

export function styling(typstMode: boolean): Extension {
  return [typstModeField.init(() => typstMode), wysiwym, syntaxHighlighting(markdownHighlight)];
}
