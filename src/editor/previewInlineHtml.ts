import { parseAttrs } from "./dirrules";
import { spanDirection, spanStyle } from "./styling";
import { markdownImages } from "./imageSyntax";
import { IMAGE_EXT } from "./previewAssets";

let katexP: Promise<typeof import("katex").default> | null = null;
export const loadKatex = () =>
  (katexP ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(([k]) => k.default));
export const mathCache = new Map<string, string>();


/** `![caption|300](a.png)` → caption and width, as the PDF export reads them
 * (a file name or empty alt is not a caption). */
export function imageAlt(alt: string, url: string): { caption: string; width: string | null } {
  const bar = alt.lastIndexOf("|");
  const w = bar >= 0 ? alt.slice(bar + 1).trim() : "";
  const width = bar >= 0 && /^\d+(\.\d+)?$/.test(w) ? w : null;
  const text = (width ? alt.slice(0, bar) : alt).trim();
  const isFile = !text || text === url || (text.includes(".") && !text.includes(" "));
  return { caption: isFile ? "" : text, width };
}

const escHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Renders the `.nz-math` placeholders that `inlineHtml` emits with KaTeX. */
export function hydrateMath(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>(".nz-math[data-tex]").forEach((el) => {
    const tex = el.dataset.tex!;
    const display = el.classList.contains("display");
    const key = (display ? "D" : "I") + tex;
    el.removeAttribute("data-tex");
    const cached = mathCache.get(key);
    if (cached) return void (el.innerHTML = cached);
    loadKatex().then((katex) => {
      const html = katex.renderToString(tex, { displayMode: display, throwOnError: false, output: "html" });
      mathCache.set(key, html);
      if (el.isConnected) el.innerHTML = html;
    });
  });
}

// `$$x$$`, or `$x$` with no space just inside the dollars and no digit right
// after the closing one (so prices like "$5 and $10" stay text). Code spans
// are matched too so the dollars inside them are left alone.
const INLINE_MATH = /`[^`]+`|(?<!\\)\$\$((?:\\.|[^$\\])+?)\$\$|(?<![\\$])\$(?=[^\s$])((?:\\.|[^$\\])+?)(?<=\S)\$(?![\d$])/g;

/** Minimal inline Markdown → HTML for table cells and properties. */
export function inlineHtml(src: string, editable = false): string {
  const original = (raw: string) => editable ? ` contenteditable="false" data-cell-source="${escHtml(raw)}"` : "";
  const syntax = (open: string, close: string) => editable ?
    ` data-cell-open="${escHtml(open)}" data-cell-close="${escHtml(close)}"` : "";
  const code: string[] = [];
  src = src.replace(/(?<!`)(`+)(?!`)([\s\S]*?[^\x60])\1(?!`)/g, (_, marks, literal: string) => {
    code.push(`<code${syntax(marks, marks)}>${escHtml(literal)}</code>`);
    return `\u0003${code.length - 1}\u0003`;
  });
  const math: string[] = [];
  src = src.replace(/%%.*?%%/g, comment => {
    if (!editable) return "";
    code.push(`<span hidden${original(comment)}></span>`);
    return `\u0003${code.length - 1}\u0003`;
  }).replace(INLINE_MATH, (m, d, i) => {
    if (m[0] === "`") return m;
    math.push(d === undefined ? `<span class="nz-math" dir="ltr" data-tex="${escHtml(i)}"${original(m)}>${escHtml(m)}</span>` : `<span class="nz-math display" dir="ltr" data-tex="${escHtml(d)}"${original(m)}>${escHtml(m)}</span>`);
    return `\u0001${math.length - 1}\u0001`;
  });
  return renderInline(src, original, syntax)
    .replace(/\u0001(\d+)\u0001/g, (_, n) => math[+n])
    .replace(/\u0003(\d+)\u0003/g, (token, n) => code[+n] ?? token);
}

function renderInline(src: string, original: (raw: string) => string, syntax: (open: string, close: string) => string): string {
  const decode = (value: string) => value.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  // Subsequent Markdown rules can see the text inside a tag, but never its attributes.
  const tags: string[] = [];
  const emit = (html: string) => {
    tags.push(html);
    return `\u0004${tags.length - 1}\u0004`;
  };
  const format = (tag: string, value: string, open: string, close = open, attrs = "") =>
    emit(`<${tag}${attrs}${syntax(open, close)}>`) + value + emit(`</${tag}>`);
  const images = markdownImages(src);
  const html = images.map(({ alt, url, from, to }) => {
    const { caption, width } = imageAlt(alt, url);
    return `<img data-src="${escHtml(url)}" alt="${escHtml(caption)}"${width ? ` style="width:${width}px"` : ""}${original(src.slice(from, to))}>`;
  });
  for (let i = images.length - 1; i >= 0; i--) {
    const { from, to } = images[i];
    src = src.slice(0, from) + `\u0002${i}\u0002` + src.slice(to);
  }
  return escHtml(src)
    .replace(/!\[\[([^\]|]+?)(?:\|(\d+))?\]\]/g, (raw, f, w) =>
      emit(IMAGE_EXT.test(f) ? `<img data-src="${f}"${w ? ` style="width:${w}px"` : ""}${original(decode(raw))}>` : `<span class="cm-nz-lp-link internal" data-target="${f}"${original(decode(raw))}>↪ ${f}</span>`),
    )
    .replace(/&lt;center&gt;/gi, () => emit(`<span class="cm-nz-center"${syntax("<center>", "</center>")}>`))
    .replace(/&lt;\/center&gt;/gi, () => emit("</span>"))
    .replace(/&lt;br\s*\/?&gt;/gi, (raw) => emit(`<br${original(decode(raw))}>`))
    .replace(/==([^=\s][^=]*?)==/g, (_, v) => format("mark", v, "==", "==", ' class="cm-nz-lp-mark"'))
    .replace(/&lt;u&gt;(.*?)&lt;\/u&gt;/gi, (_, v) => format("u", v, "<u>", "</u>"))
    .replace(/\*\*([^*]+)\*\*/g, (_, v) => format("b", v, "**"))
    .replace(/__([^_]+)__/g, (_, v) => format("b", v, "__"))
    .replace(/(^|[^*])\*([^*]+)\*/g, (_, lead, v) => lead + format("i", v, "*"))
    .replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?![\p{L}\p{N}_])/gu, (_, lead, v) => lead + format("i", v, "_"))
    .replace(/~~([^~]+)~~/g, (_, v) => format("s", v, "~~"))
    .replace(/\^([^\s^]+)\^/g, (_, v) => format("sup", v, "^"))
    .replace(/(?<!~)~([^\s~]+)~(?!~)/g, (_, v) => format("sub", v, "~"))
    .replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (raw, t, a) => {
      const attributes = ` class="cm-nz-lp-link internal" data-target="${t}"`;
      return a ? format("span", a, `[[${decode(t)}|`, "]]", attributes) : emit(`<span${attributes}${original(decode(raw))}>${t}</span>`);
    })
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (raw, v, href) => format("span", v, "[", decode(raw.slice(v.length + 1)),
      ` class="cm-nz-lp-link" data-target="${href}" data-markdown="true"`))
    .replace(/\[([^\]]*)\]\{([^}]*)\}/g, (_, text: string, raw: string) => {
      const attrs = parseAttrs(raw.replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
      const dir = spanDirection(attrs);
      return format("span", text, "[", `]{${decode(raw)}}`,
        (dir ? ` dir="${dir}"` : "") + (attrs.lang ? ` lang="${escHtml(attrs.lang)}"` : "") + ` style="${escHtml(spanStyle(attrs))}"`);
    })
    .replace(/\u0002(\d+)\u0002/g, (token, i) => html[+i] ?? token)
    .replace(/\u0004(\d+)\u0004/g, (token, i) => tags[+i] ?? token);
}
