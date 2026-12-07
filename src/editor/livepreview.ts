// Live preview (Obsidian-style): Markdown syntax is hidden and rendered —
// headings without `#`, bold without `**`, links as links, checkboxes,
// math, images, rules — everywhere except on the lines the cursor is on,
// where the raw source comes back for editing.
import { EditorState, Extension, Prec, Range, StateField } from "@codemirror/state";
import { BlockInfo, BlockType, Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType, keymap } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { fileSrc } from "../core/native";
import { coverField } from "./cover";
import { blockAttr, setBlockAttr } from "./format";
import { markdownDivs } from "./dirrules";
import { isPendingListMarker, listLines } from "./listLayout";
import { frontmatterRange } from "../core/frontmatter";
import { markdownRanges } from "./markdownComments";
import { parseAttrs } from "./dirrules";
import { spanDirection, spanStyle } from "./styling";
import { ipc } from "../core/ipc";
import { root as vaultRoot } from "../core/vaultState";
import { isolateHistory } from "@codemirror/commands";
import { pushLayer } from "../ui/primitives";
import { canRender, previewsEnabled } from "./widgets";
import { explicitDirAt } from "./bidi";
import { TableWidget, rawTableField } from "./tables";
import { PropertiesWidget } from "./properties";
import { holdDecorations, released } from "./pointer";

import { t } from "../core/i18n";
import { imageCaption, markdownImages } from "./imageSyntax";
import { footnoteNumbers } from "./footnotes";
export interface LiveOptions {
  /** Open a link target (note name, path or URL). */
  openLink: (target: string, markdown?: boolean) => void;
  /** Vault-relative path of the note being edited (for images). */
  notePath: () => string | null;
  vaultRoot: () => string | null;
  /** Absolute path of an image (relative or Obsidian-style bare name). */
  resolveAsset?: (note: string, url: string) => Promise<string | null>;
}

let liveOpts: LiveOptions | null = null;
export const getLiveOpts = () => liveOpts;
const resolved = new Map<string, Promise<string | null>>();
// Virtualized lines recreate their widgets. Reserve the already known image
// dimensions synchronously so a cached image never collapses to 0px between
// insertion and its load event (which makes CodeMirror compensate scroll twice).
const imageSizes = new Map<string, { width: number; height: number } | null>();
const imageKey = (src: string) => `${liveOpts?.vaultRoot()}\0${liveOpts?.notePath()}\0${src}`;
function rememberImage(key: string, size: { width: number; height: number } | null) {
  imageSizes.delete(key);
  imageSizes.set(key, size);
  if (imageSizes.size > 256) imageSizes.delete(imageSizes.keys().next().value!);
}

/** Image URL the webview can load, or null when the file can't be found. */
export function resolveImage(src: string, from?: string): Promise<string | null> {
  if (/^(https?:|data:)/.test(src)) return Promise.resolve(src);
  const o = liveOpts;
  const vault = vaultRoot();
  if (!vault) return Promise.resolve(null);
  const note = from ?? o?.notePath() ?? "";
  const key = `${vault}\0${note}\0${src}`;
  let p = resolved.get(key);
  if (!p) {
    p = (o?.resolveAsset ?? ipc.resolveAsset)(note, src.split(/[?#]/)[0])
      .then((abs) => (abs && vaultRoot() === vault ? fileSrc(abs) : null))
      .catch(() => null)
      .then((u) => {
        if (!u) resolved.delete(key); // retry later (file may appear)
        return u;
      });
    resolved.set(key, p);
  }
  return p;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|bmp|avif)$/i;

const HIDE = Decoration.replace({});

// ---------------------------------------------------------------- widgets

class BulletWidget extends WidgetType {
  constructor(readonly text = "•", readonly numbered = false) { super(); }
  eq(other: BulletWidget) {
    return this.text === other.text && this.numbered === other.numbered;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = this.numbered ? "cm-nz-lp-number" : "cm-nz-lp-bullet";
    if (this.numbered) s.dir = "ltr";
    s.textContent = this.text;
    return s;
  }
  coordsAt(dom: HTMLElement, pos: number) {
    if (this.numbered) return null;
    const row = dom.closest(".cm-line");
    if (!row) return null;
    const { left, right, top, bottom } = dom.getBoundingClientRect();
    // At an empty item the marker supplies the caret geometry. Its logical
    // edges follow the item direction, including when it differs from the UI.
    const rtl = getComputedStyle(row).direction === "rtl";
    const x = (pos > 0) === rtl ? left : right;
    return { left: x, right: x, top, bottom };
  }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly read: boolean) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked && o.read === this.read;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-nz-lp-check";
    box.checked = this.checked;
    if (this.read) {
      box.disabled = true;
      return box;
    }
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(box);
      const text = view.state.sliceDoc(pos, pos + 3);
      if (!/^\[[ xX]\]$/.test(text)) return;
      view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: this.checked ? " " : "x" } });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-nz-lp-hr";
    return s;
  }
}

class ChipWidget extends WidgetType {
  constructor(readonly label: string, readonly kind: string) {
    super();
  }
  eq(o: ChipWidget) {
    return o.label === this.label && o.kind === this.kind;
  }
  toDOM(view: EditorView) {
    const s = document.createElement("span");
    s.className = `cm-nz-lp-chip ${this.kind}`;
    s.textContent = this.label;
    editOnClick(s, view, (from) => view.state.doc.lineAt(from).to);
    return s;
  }
}

class UnclosedDivWidget extends WidgetType {
  constructor(readonly read: boolean) { super(); }
  eq(other: UnclosedDivWidget) { return this.read === other.read; }
  toDOM(view: EditorView) {
    const button = document.createElement("button");
    button.type = "button";
    button.disabled = this.read;
    button.className = "cm-nz-lp-chip div-warning";
    button.textContent = t("Formatting block has no closing :::");
    button.title = t("Close formatting block at end of note");
    button.addEventListener("mousedown", e => e.preventDefault());
    button.addEventListener("click", () => {
      const { doc } = view.state;
      const line = doc.lineAt(view.posAtDOM(button));
      const { at, markers } = markdownDivs(doc);
      const div = markers.get(line.number);
      if (!div || div.close !== null) return;
      if (at[doc.lines] !== div) {
        view.dispatch({ selection: { anchor: line.to }, scrollIntoView: true });
      } else {
        const newline = doc.line(doc.lines).length ? "\n" : "";
        view.dispatch({ changes: { from: doc.length, insert: newline + ":::\n" },
          selection: { anchor: line.to }, annotations: isolateHistory.of("full") });
      }
      view.focus();
    });
    return button;
  }
}

let katexP: Promise<typeof import("katex").default> | null = null;
const loadKatex = () =>
  (katexP ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(([k]) => k.default));
const mathCache = new Map<string, string>();

/** Let the user reveal the range that a widget replaced. */
function editOnClick(el: HTMLElement, view: EditorView, offset: (from: number) => number) {
  if (view.state.readOnly) return;
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.title ||= t("Edit source");
  const reveal = () => {
    if (view.state.readOnly) return;
    const from = view.posAtDOM(el);
    view.dispatch({ selection: { anchor: Math.min(view.state.doc.length, offset(from)) }, scrollIntoView: true });
    view.focus();
  };
  el.addEventListener("mousedown", (e) => {
    if (view.state.readOnly || e.button !== 0) return;
    e.preventDefault();
    reveal();
  });
  el.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    reveal();
  });
}

class MathWidget extends WidgetType {
  constructor(readonly tex: string, readonly display: boolean) {
    super();
  }
  eq(o: MathWidget) {
    return o.tex === this.tex && o.display === this.display;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("span");
    // `$x$` → just after the `$`; one-line `$$x$$` → after the `$$`.
    editOnClick(el, view, (from) => {
      const line = view.state.doc.lineAt(from);
      const lead = this.display ? /^\s*\$\$/.exec(line.text)?.[0].length ?? 2 : 1;
      return this.display ? line.from + lead : from + 1;
    });
    el.className = this.display ? "cm-nz-lp-math display" : "cm-nz-lp-math";
    el.dir = "ltr";
    const key = (this.display ? "D" : "I") + this.tex;
    const cached = mathCache.get(key);
    if (cached) el.innerHTML = cached;
    else {
      el.textContent = this.tex;
      loadKatex().then((katex) => {
        const html = katex.renderToString(this.tex, { displayMode: this.display, throwOnError: false, output: "html" });
        mathCache.set(key, html);
        el.innerHTML = html;
      });
    }
    return el;
  }
}

/** A display formula on its own block (for multi-line $$ … $$). */
class MathBlockWidget extends WidgetType {
  constructor(readonly tex: string) {
    super();
  }
  eq(o: MathBlockWidget) {
    return o.tex === this.tex;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    // Multi-line $$ … $$ → start of the first formula line.
    editOnClick(el, view, (from) => {
      const doc = view.state.doc;
      const first = doc.lineAt(from);
      // Shown under its source while editing: the cursor is already there.
      if (from > first.from) return view.state.selection.main.head;
      if (first.text.trim() !== "$$" || first.number >= doc.lines) return first.from + first.text.indexOf("$$") + 2;
      return doc.line(first.number + 1).to;
    });
    el.className = "cm-nz-lp-mathblock";
    el.dir = "ltr";
    const key = "D" + this.tex;
    const cached = mathCache.get(key);
    if (cached) el.innerHTML = cached;
    else {
      el.textContent = this.tex;
      loadKatex().then((katex) => {
        const html = katex.renderToString(this.tex, { displayMode: true, throwOnError: false, output: "html" });
        mathCache.set(key, html);
        el.innerHTML = html;
      });
    }
    return el;
  }
}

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

const ICONS: Record<string, string> = {
  zoom: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  edit: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  left: '<path d="M21 5H3M15 12H3M17 19H3"/>',
  center: '<path d="M21 5H3M17 12H7M19 19H5"/>',
  right: '<path d="M21 5H3M21 12H9M21 19H7"/>',
};

function iconButton(icon: string, title: string, run: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `cm-nz-img-btn ${icon}`;
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</svg>`;
  b.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    run();
  });
  return b;
}

/** The image full size over the window; a click or Esc closes it. */
function openLightbox(url: string, caption: string, view: EditorView) {
  const box = document.createElement("div");
  box.className = "nz-lightbox";
  box.tabIndex = -1;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", caption || t("Image"));
  const img = document.createElement("img");
  img.src = url;
  img.alt = caption;
  box.append(img);
  if (caption) box.append(Object.assign(document.createElement("div"), { className: "nz-lightbox-caption", textContent: caption }));
  let pop = () => {};
  const close = () => {
    pop();
    box.remove();
    view.focus();
  };
  pop = pushLayer(close, true);
  box.addEventListener("click", close);
  document.body.append(box);
  box.focus();
}

/** An image in live preview: click to zoom; the bar on top edits the source
 * or aligns the image. `mode` is "selected" when the selection is exactly the
 * image, "preview" when shown under its revealed source. */
class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly caption: string,
    readonly width: string | null,
    readonly source: string,
    readonly editOffset: number,
    readonly mode: "" | "selected" | "preview" | "read" = "",
  ) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.caption === this.caption && o.width === this.width && o.source === this.source && o.editOffset === this.editOffset && o.mode === this.mode;
  }
  toDOM(view: EditorView) {
    const outer = document.createElement("span");
    outer.className = "cm-nz-lp-image" + (this.mode ? ` ${this.mode}` : "");
    const wrap = this.mode === "preview" ? outer.appendChild(document.createElement("span")) : outer;
    if (this.mode === "preview") wrap.className = "cm-nz-lp-image-inner";
    const frame = document.createElement("span");
    frame.className = "cm-nz-img-frame";
    const img = document.createElement("img");
    img.alt = this.caption;
    const sizeKey = imageKey(this.src);
    const size = imageSizes.get(sizeKey);
    if (size) { img.width = size.width; img.height = size.height; }
    img.onload = () => {
      // Cache the intrinsic size constrained by the image's height cap. Using
      // unconstrained width/height attributes on a tall image would turn its
      // auto width into a fixed width and distort it when max-height applies.
      const cap = parseFloat(getComputedStyle(img).maxHeight);
      const scale = Number.isFinite(cap) ? Math.min(1, cap / img.naturalHeight) : 1;
      rememberImage(sizeKey, { width: img.naturalWidth * scale, height: img.naturalHeight * scale });
      if (outer.isConnected) view.requestMeasure();
    };
    if (this.width) img.style.width = `${this.width}px`;
    frame.append(img);
    wrap.append(frame);
    if (this.caption) wrap.append(Object.assign(document.createElement("span"), { className: "cm-nz-lp-caption", textContent: this.caption }));

    const range = () => {
      if (!outer.isConnected) return null;
      const from = view.posAtDOM(outer);
      const to = from + this.source.length;
      return to <= view.state.doc.length && view.state.sliceDoc(from, to) === this.source ? { from, to } : null;
    };
    let url: string | null = null;
    let missingLabel: Text | null = null;
    const missing = () => {
      wrap.classList.add("missing");
      url = null;
      // Keep the bar: the edit button fixes a wrong path.
      rememberImage(sizeKey, null);
      if (!missingLabel) {
        missingLabel = document.createTextNode(`🖼 ${this.caption || this.src}`);
        img.replaceWith(missingLabel);
      }
      if (outer.isConnected) view.requestMeasure();
    };
    img.onerror = missing;
    // Keep a missing-asset label stable too, but retry resolution so copying
    // the asset into the vault later can recover without restarting the app.
    if (size === null) missing();
    resolveImage(this.src).then((u) => {
      if (!u) return missing();
      if (missingLabel) { missingLabel.replaceWith(img); missingLabel = null; }
      wrap.classList.remove("missing");
      url = u;
      img.src = u;
    });

    if (this.mode !== "preview") {
      const bar = document.createElement("span");
      bar.className = "cm-nz-img-bar";
      bar.contentEditable = "false";
      const align = (a: string) => () => {
        const r = range();
        if (!r) return;
        // Select the image itself so the alignment wraps only its line.
        view.dispatch({ selection: { anchor: r.from, head: r.to } });
        setBlockAttr(view, "align", blockAttr(view.state, r.from, "align") === a ? null : a);
      };
      const buttons = [
        iconButton("zoom", t("Zoom"), () => url && openLightbox(url, this.caption, view)),
        iconButton("edit", t("Edit image"), () => {
          const r = range();
          if (!r) return;
          view.dispatch({ selection: { anchor: r.from + this.editOffset }, scrollIntoView: true });
          view.focus();
        }),
        iconButton("left", t("Align left"), align("left")),
        iconButton("center", t("Center"), align("center")),
        iconButton("right", t("Align right"), align("right")),
      ];
      bar.append(...(this.mode === "read" ? buttons.slice(0, 1) : buttons));
      frame.append(bar);
      // Show which alignment is on.
      outer.addEventListener("mouseenter", () => {
        const r = range();
        const a = r ? blockAttr(view.state, r.from, "align") : null;
        for (const b of buttons.slice(2)) b.classList.toggle("on", b.classList.contains(a ?? "-"));
      });
      img.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
      });
      img.addEventListener("click", (e) => {
        e.preventDefault();
        if (url) openLightbox(url, this.caption, view);
      });
      img.title = t("Click to zoom");
    }
    return outer;
  }
  ignoreEvent() {
    return true;
  }
}

/** `![[doc.pdf]]`, `![[doc.pdf#page=3|500]]`: the PDF in Chromium's viewer. */
class PdfWidget extends WidgetType {
  /** `|300` = width in px (as in the PDF export); `#height=400` = viewer height. */
  constructor(readonly src: string, readonly page: string | null, readonly width: string | null, readonly height: string | null = null) {
    super();
  }
  eq(o: PdfWidget) {
    return o.src === this.src && o.page === this.page && o.width === this.width && o.height === this.height;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-nz-lp-pdf";
    const bar = document.createElement("span");
    bar.className = "cm-nz-lp-pdf-bar";
    bar.textContent = `📄 ${this.src.split("/").pop()}${this.page ? ` · page ${this.page}` : ""}`;
    bar.title = t("Click to edit the embed");
    editOnClick(bar, view, (from) => from + 3);
    const frame = document.createElement("iframe");
    if (this.width) wrap.style.width = `${this.width}px`;
    frame.style.height = `${this.height ?? (this.width ? Math.round(Number(this.width) * 1.35) : 560)}px`;
    frame.title = this.src;
    resolveImage(this.src).then((u) => {
      if (u) frame.src = u + (this.page ? `#page=${this.page}` : "");
      else {
        wrap.classList.add("missing");
        frame.replaceWith(Object.assign(document.createElement("span"), { textContent: `missing: ${this.src}` }));
      }
    });
    wrap.append(bar, frame);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class FootnoteWidget extends WidgetType {
  constructor(readonly label: string, readonly def: boolean) {
    super();
  }
  eq(o: FootnoteWidget) {
    return o.label === this.label && o.def === this.def;
  }
  toDOM(view: EditorView) {
    const s = document.createElement("sup");
    s.className = this.def ? "cm-nz-lp-fn def" : "cm-nz-lp-fn";
    s.dir = "ltr";
    s.textContent = this.label;
    editOnClick(s, view, (from) => from + 2);
    return s;
  }
}

class BreakWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    return document.createElement("br");
  }
}

/** Load images inside rendered HTML (tables) marked with data-src. */
export function hydrateImages(root: HTMLElement, from?: string) {
  root.querySelectorAll<HTMLImageElement>(from === undefined ? "img[data-src]" : "img[data-src], img[src]").forEach((img) => {
    const src = img.dataset.src ?? img.getAttribute("src")!;
    img.onerror = () => img.replaceWith(Object.assign(document.createElement("span"), { className: "cm-nz-lp-image missing", textContent: `🖼 ${src}` }));
    resolveImage(src, from).then((u) => (u ? (img.src = u) : img.onerror?.(new Event("error"))));
  });
}

export const CALLOUTS: Record<string, { label: string; icon: string; color?: string }> = {
  note: { label: "Note", icon: "ℹ" },
  info: { label: "Info", icon: "ℹ" },
  tip: { label: "Tip", icon: "💡" },
  important: { label: "Important", icon: "❕" },
  warning: { label: "Warning", icon: "⚠" },
  caution: { label: "Caution", icon: "⛔" },
  danger: { label: "Danger", icon: "⛔" },
  success: { label: "Success", icon: "✓" },
  question: { label: "Question", icon: "?" },
  quote: { label: "Quote", icon: "❝" },
  abstract: { label: "Summary", icon: "≡" },
  example: { label: "Example", icon: "☰" },
  todo: { label: "To do", icon: "☐" },
  bug: { label: "Bug", icon: "🐞" },
};

class CalloutIcon extends WidgetType {
  constructor(readonly type: string, readonly label: string) {
    super();
  }
  eq(o: CalloutIcon) {
    return o.type === this.type && o.label === this.label;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-nz-callout-icon";
    s.dir = "ltr"; // own direction → ignored by the line's dir=auto
    const i = document.createElement("b");
    i.textContent = CALLOUTS[this.type]?.icon ?? "ℹ";
    s.appendChild(i);
    if (this.label) s.append(this.label);
    return s;
  }
}

// ------------------------------------------------------ block-level parts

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
export function inlineHtml(src: string): string {
  const code: string[] = [];
  src = src.replace(/(?<!`)(`+)(?!`)([\s\S]*?[^\x60])\1(?!`)/g, (_, _marks, literal: string) => {
    code.push(`<code>${escHtml(literal)}</code>`);
    return `\u0003${code.length - 1}\u0003`;
  });
  const math: string[] = [];
  src = src.replace(/%%.*?%%/g, "").replace(INLINE_MATH, (m, d, i) => {
    if (m[0] === "`") return m;
    math.push(d === undefined ? `<span class="nz-math" dir="ltr" data-tex="${escHtml(i)}">${escHtml(m)}</span>` : `<span class="nz-math display" dir="ltr" data-tex="${escHtml(d)}">${escHtml(m)}</span>`);
    return `\u0001${math.length - 1}\u0001`;
  });
  return renderInline(src)
    .replace(/\u0001(\d+)\u0001/g, (_, n) => math[+n])
    .replace(/\u0003(\d+)\u0003/g, (token, n) => code[+n] ?? token);
}

function renderInline(src: string): string {
  const images = markdownImages(src);
  const html = images.map(({ alt, url }) => {
    const { caption, width } = imageAlt(alt, url);
    return `<img data-src="${escHtml(url)}" alt="${escHtml(caption)}"${width ? ` style="width:${width}px"` : ""}>`;
  });
  for (let i = images.length - 1; i >= 0; i--) {
    const { from, to } = images[i];
    src = src.slice(0, from) + `\u0002${i}\u0002` + src.slice(to);
  }
  return escHtml(src)
    .replace(/!\[\[([^\]|]+?)(?:\|(\d+))?\]\]/g, (_, f, w) =>
      IMAGE_EXT.test(f) ? `<img data-src="${f}"${w ? ` style="width:${w}px"` : ""}>` : `<span class="cm-nz-lp-link internal" data-target="${f}">↪ ${f}</span>`,
    )
    .replace(/&lt;center&gt;/gi, '<span class="cm-nz-center">')
    .replace(/&lt;\/center&gt;/gi, "</span>")
    .replace(/&lt;br\s*\/?&gt;/gi, "<br>")
    .replace(/==([^=\s][^=]*?)==/g, '<mark class="cm-nz-lp-mark">$1</mark>')
    .replace(/&lt;(\/?u)&gt;/gi, "<$1>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/__([^_]+)__/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<i>$2</i>")
    .replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?![\p{L}\p{N}_])/gu, "$1<i>$2</i>")
    .replace(/~~([^~]+)~~/g, "<s>$1</s>")
    .replace(/\^([^\s^]+)\^/g, "<sup>$1</sup>")
    .replace(/(?<!~)~([^\s~]+)~(?!~)/g, "<sub>$1</sub>")
    .replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, t, a) => `<span class="cm-nz-lp-link internal" data-target="${t}">${a || t}</span>`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, '<span class="cm-nz-lp-link" data-target="$2" data-markdown="true">$1</span>')
    .replace(/\[([^\]]*)\]\{([^}]*)\}/g, (_, text: string, raw: string) => {
      const attrs = parseAttrs(raw.replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
      const dir = spanDirection(attrs);
      return `<span${dir ? ` dir="${dir}"` : ""}${attrs.lang ? ` lang="${escHtml(attrs.lang)}"` : ""} style="${escHtml(spanStyle(attrs))}">${text}</span>`;
    })
    .replace(/\u0002(\d+)\u0002/g, (token, i) => html[+i] ?? token);
}

class FenceWidget extends WidgetType {
  constructor(readonly lang: string, readonly closing: boolean) {
    super();
  }
  eq(o: FenceWidget) {
    return o.lang === this.lang && o.closing === this.closing;
  }
  toDOM() {
    // Outer box carries the gap (block widgets can't have vertical margins);
    // the inner box is the visible code-card edge.
    const d = document.createElement("div");
    d.className = this.closing ? "cm-nz-lp-fence end" : "cm-nz-lp-fence";
    const box = document.createElement("div");
    box.className = "cm-nz-lp-fence-box";
    if (!this.closing) box.textContent = this.lang || "code";
    d.append(box);
    return d;
  }
}

function blockDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const decos: Range<Decoration>[] = [];
  const sel = state.selection.ranges;
  const touched = (from: number, to: number) => !state.readOnly && sel.some((r) => r.to >= from && r.from <= to);

  // Frontmatter → Properties card.
  const fm = frontmatterRange(doc.toString());
  if (fm) {
    const end = doc.lineAt(fm.to).to;
    if (!touched(0, end)) decos.push(Decoration.replace({ widget: new PropertiesWidget(doc.sliceString(0, end), state.readOnly), block: true }).range(0, end));
  }

  // Multi-line %% comments are hidden.
  for (const { from, to } of markdownRanges(doc).comments) {
    const first = doc.lineAt(from), last = doc.lineAt(to);
    if (first.number === last.number || doc.sliceString(first.from, from).trim() || doc.sliceString(to, last.to).trim()) continue;
    if (!touched(first.from, last.to)) decos.push(Decoration.replace({ block: true }).range(first.from, last.to));
  }

  // Display math: $$ … $$ spanning lines (Obsidian/LaTeX style).
  {
    let fence: string | null = null;
    let open: { from: number; line: number; first: string } | null = null;
    for (let i = 1; i <= doc.lines; i++) {
      const line = doc.line(i);
      const t = line.text.trim();
      const f = /^(`{3,}|~{3,})/.exec(t);
      if (!open && f) {
        if (!fence) fence = f[1][0];
        else if (t[0] === fence) fence = null;
        continue;
      }
      if (fence) continue;
      if (!open) {
        // Opening `$$` (a line that starts with $$ and does not also close it).
        if (t.startsWith("$$") && !(t.length > 4 && t.endsWith("$$"))) {
          open = { from: line.from, line: i, first: t.slice(2) };
          if (t !== "$$" && t.endsWith("$$") && t.length > 2) open = null;
        }
        continue;
      }
      if (t.endsWith("$$")) {
        const tex = [open.first, ...Array.from({ length: i - open.line - 1 }, (_, k) => doc.line(open!.line + 1 + k).text), t.slice(0, -2)]
          .join("\n")
          .trim();
        const to = line.to;
        const widget = new MathBlockWidget(tex);
        if (touched(open.from, to)) decos.push(Decoration.widget({ widget, block: true, side: 1 }).range(to));
        else decos.push(Decoration.replace({ widget, block: true }).range(open.from, to));
        open = null;
      }
    }
  }

  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name === "Table") {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(node.to).to;
        // Tables stay tables while editing (cells are edited in place), unless
        // "Edit as Markdown" asked for the source.
        if (state.readOnly || state.field(rawTableField, false) !== from) {
          const first = doc.lineAt(from).number;
          const prefixes: string[] = [];
          for (let row = node.node.firstChild; row; row = row.nextSibling) {
            if (!/^Table(?:Header|Delimiter|Row)$/.test(row.name)) continue;
            const line = doc.lineAt(row.from);
            prefixes[line.number - first] = doc.sliceString(line.from, row.from);
          }
          decos.push(Decoration.replace({ widget: new TableWidget(doc.sliceString(from, to),
            explicitDirAt(doc, first), state.readOnly, prefixes), block: true }).range(from, to));
        }
        return false;
      }
      if (node.name === "FencedCode") {
        const open = doc.lineAt(node.from);
        const close = doc.lineAt(node.to);
        const m = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(open.text);
        const lang = (m?.[2] ?? "").toLowerCase();
        // Special blocks (charts, diagrams…) are drawn by the block previews.
        if (state.facet(previewsEnabled) && canRender(lang)) return false;
        if (close.number <= open.number + 1) return false;
        for (let n = open.number + 1; n < close.number; n++) {
          const cls = ["cm-nz-lp-code"];
          if (n === open.number + 1) cls.push("first");
          if (n === close.number - 1) cls.push("last");
          decos.push(Decoration.line({ class: cls.join(" ") }).range(doc.line(n).from));
        }
        if (!touched(open.from, close.to)) {
          decos.push(Decoration.replace({ widget: new FenceWidget(lang, false), block: true }).range(open.from, open.to));
          if (/^\s*(`{3,}|~{3,})\s*$/.test(close.text)) {
            decos.push(Decoration.replace({ widget: new FenceWidget(lang, true), block: true }).range(close.from, close.to));
          }
        }
        return false;
      }
    },
  });
  return Decoration.set(decos, true);
}

const blockField = StateField.define<DecorationSet>({
  create: blockDecorations,
  update(value, tr) {
    if (holdDecorations(tr)) return value;
    if (tr.docChanged || tr.selection || tr.reconfigured || released(tr) || syntaxTree(tr.startState) !== syntaxTree(tr.state)) {
      return blockDecorations(tr.state);
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// -------------------------------------------------------------- building

/** End offset of the YAML frontmatter, or -1 when the note has none. */
function frontmatterEnd(view: EditorView): number {
  const doc = view.state.doc;
  const r = frontmatterRange(doc.toString());
  return r ? doc.lineAt(r.to).to : -1;
}

function build(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const decos: Range<Decoration>[] = [];
  const taken: [number, number][] = [];
  const free = (from: number, to: number) => !taken.some(([a, b]) => from < b && to > a);
  // Only the element the cursor (or selection) is in shows its source: the
  // rest of the line — other math, links, emphasis — stays rendered.
  const ranges = state.readOnly ? [] : state.selection.ranges;
  /** The selection touches [from, to] (the cursor right before or after counts). */
  const near = (from: number, to: number) => ranges.some((r) => r.to >= from && r.from <= to);
  /** The cursor is on a line marker itself ([from, to), not just after it). */
  const onMark = (from: number, to: number) => ranges.some((r) => r.to >= from && r.from < to);
  /** The element being decorated: when it is revealed, nothing of it is hidden. */
  let reveal = false;
  const crossesLine = (from: number, to: number) => to > doc.lineAt(from).to;
  const add = (from: number, to: number, deco: Decoration) => {
    if (from > to || (from < to && !free(from, to))) return;
    // Viewport decorations cannot replace a line break. Multi-line
    // constructs that have no block widget keep their source visible.
    if (deco.point && crossesLine(from, to)) return;
    if (from < to) taken.push([from, to]);
    if (reveal) return;
    decos.push(deco.range(from, to));
  };
  /** An image: rendered; selected as a whole (after an align button), it stays
   * rendered with a ring; with the cursor in its source, the source shows and
   * the image is previewed under it. */
  const addImage = (from: number, to: number, src: string, caption: string, width: string | null, editOffset: number) => {
    if (!free(from, to) || crossesLine(from, to)) return;
    const source = doc.sliceString(from, to);
    const exact = ranges.some((r) => r.from === from && r.to === to);
    if (reveal && !exact) {
      taken.push([from, to]);
      decos.push(Decoration.widget({ widget: new ImageWidget(src, caption, width, source, editOffset, "preview"), side: 1 }).range(to));
      return;
    }
    const was = reveal;
    reveal = false;
    add(from, to, Decoration.replace({ widget: new ImageWidget(src, caption, width, source, editOffset, state.readOnly ? "read" : exact ? "selected" : "") }));
    reveal = was;
  };
  const headingLines = new Set<number>();
  for (const r of ranges) {
    const a = doc.lineAt(r.from).number;
    const b = doc.lineAt(r.to).number;
    for (let i = a; i <= b; i++) headingLines.add(i);
  }
  const fmEnd = frontmatterEnd(view);
  const lists = listLines(state);
  const { comments } = markdownRanges(doc);
  const tree = syntaxTree(state);
  const inCode = (pos: number) => {
    for (let n: any = tree.resolveInner(pos, 1); n; n = n.parent) {
      if (/^(FencedCode|CodeBlock|InlineCode|CodeText|HTMLBlock|Comment)$/.test(n.name)) return n.name;
    }
    return null;
  };

  /** `> [!NOTE] Title` blockquotes become colored callout boxes. */
  const calloutLines = (from: number, to: number) => {
    const first = doc.lineAt(from);
    const m = /^(\s*>\s*)\[!(\w+)\]([+-]?)\s?/.exec(first.text);
    if (!m) return;
    const kind = m[2].toLowerCase();
    const type = CALLOUTS[kind] ? kind : "note";
    const last = doc.lineAt(to);
    for (let n = first.number; n <= last.number; n++) {
      const l = doc.line(n);
      const cls = ["cm-nz-callout", `cm-nz-callout-${type}`];
      if (n === first.number) cls.push("first");
      if (n === last.number) cls.push("last");
      decos.push(Decoration.line({ class: cls.join(" ") }).range(l.from));
    }
    if (!onMark(first.from, first.from + m[0].length)) {
      const end = first.from + m[0].length;
      const title = first.text.slice(m[0].length).trim();
      add(first.from, end, Decoration.replace({ widget: new CalloutIcon(type, title ? "" : CALLOUTS[type]?.label ?? kind) }));
    }
  };

  const divs = markdownDivs(doc);
  let lastLine = 0;
  for (const { from, to } of view.visibleRanges) {
    // ----- regex-based syntax (NoteZ extensions, wikilinks, math, comments)
    let pos = Math.max(from, fmEnd + 1);
    while (pos <= to && pos <= doc.length) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (line.number <= lastLine) continue;
      lastLine = line.number;
      if (line.from <= fmEnd) continue;
      reveal = near(line.from, line.to);
      const text = line.text;
      const item = lists.get(line.number);
      if (item && !item.continuation && item.item.directive) {
        const { from, to } = item.item.directive;
        reveal = false;
        // Keep the space after the source marker available to its decoration.
        add(from + 1, to, HIDE);
      }
      const codeAtStart = inCode(line.from);
      if (codeAtStart === "FencedCode" || codeAtStart === "CodeBlock") continue;
      for (const comment of comments) {
        if (comment.to <= line.from) continue;
        if (comment.from >= line.to) break;
        const from = Math.max(line.from, comment.from), to = Math.min(line.to, comment.to);
        reveal = near(comment.from, comment.to);
        add(from, to, HIDE);
      }
      reveal = near(line.from, line.to);

      // Page break / TOC comments.
      const cm = /^\s*<!--\s*(pagebreak|toc)\s*-->\s*$/i.exec(text);
      if (cm) {
        const pb = cm[1].toLowerCase() === "pagebreak";
        add(line.from, line.to, Decoration.replace({ widget: new ChipWidget(pb ? t("Page break") : t("Table of contents"), pb ? "pagebreak" : "toc") }));
        continue;
      }
      if (/^\s*<center>/i.test(text)) decos.push(Decoration.line({ attributes: { style: "text-align:center" } }).range(line.from));
      // Fenced divs.
      if (divs.markers.has(line.number)) {
        const div = divs.markers.get(line.number);
        if (div && div.close === null) {
          decos.push(Decoration.widget({ widget: new UnclosedDivWidget(state.readOnly), side: 1 }).range(line.to));
        } else if (div) {
          const opening = div.open === line.number;
          const label = opening
            ? Object.entries(div.attrs).map(([k, v]) => v ? `${k}: ${v}` : k).join(" · ") || t("Formatting block")
            : t("End of formatting block");
          add(line.from, line.to, Decoration.replace({ widget: new ChipWidget(label, opening ? "div" : "div-end") }));
        }
        continue;
      }
      // Display math on one line: $$ … $$
      const dm = /^\s*\$\$(.+)\$\$\s*$/.exec(text);
      if (dm) {
        add(line.from, line.to, Decoration.replace({ widget: new MathWidget(dm[1].trim(), true) }));
        continue;
      }

      const inline: [RegExp, (m: RegExpExecArray, s: number) => void][] = [
        // Inline math $…$ (not $$, not "$5 and $6" with spaces inside the delimiters).
        [
          /(?<![\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$|\d)/g,
          (m, s) => {
            if (!inCode(s)) add(s, s + m[0].length, Decoration.replace({ widget: new MathWidget(m[1], false) }));
          },
        ],
        // Footnotes: [^1] references and `[^1]:` definitions.
        [
          /\[\^([^\]\s]+)\](:?)/g,
          (m, s) => {
            if (inCode(s)) return;
            const def = m[2] === ":" && s === line.from;
            // Shown by position in the note, as the PDF numbers it.
            const n = footnoteNumbers(doc).get(m[1]);
            add(s, s + m[0].length, Decoration.replace({ widget: new FootnoteWidget(n ? String(n) : m[1], def) }));
          },
        ],
        // ![[embed|width]]
        [
          /!\[\[([^\]|\n]+?)(?:\|([^\]\n]*))?\]\]/g,
          (m, s) => {
            if (inCode(s)) return;
            const e = s + m[0].length;
            const [file, frag = ""] = m[1].trim().split("#");
            if (IMAGE_EXT.test(m[1])) {
              const w = /^\d+$/.test(m[2] ?? "") ? m[2] : null;
              addImage(s, e, m[1].trim(), "", w, 3);
            } else if (/\.pdf$/i.test(file)) {
              const page = /page=(\d+)/.exec(frag)?.[1] ?? null;
              const w = /^\d+$/.test(m[2] ?? "") ? m[2] : null;
              add(s, e, Decoration.replace({ widget: new PdfWidget(file, page, w, /height=(\d+)/.exec(frag)?.[1] ?? null) }));
            } else {
              add(s, s + 3, HIDE);
              add(s + 3, e - 2, Decoration.mark({ class: "cm-nz-lp-link internal embed", attributes: { "data-target": m[1] } }));
              add(e - 2, e, HIDE);
            }
          },
        ],
        // <center> … </center>, <br>
        [
          /<\/?center>|<br\s*\/?>/gi,
          (m, s) => {
            if (inCode(s)) return;
            if (/^<br/i.test(m[0])) add(s, s + m[0].length, Decoration.replace({ widget: new BreakWidget() }));
            else add(s, s + m[0].length, HIDE);
          },
        ],
        [
          /<u>(.*?)<\/u>/gi,
          (m, s) => {
            if (inCode(s) || !m[1]) return;
            const end = s + m[0].length;
            add(s, s + 3, HIDE);
            add(end - 4, end, HIDE);
            decos.push(Decoration.mark({ class: "cm-nz-underline" }).range(s + 3, end - 4));
          },
        ],
        // ==highlight==
        [
          /(?<!=)==([^=\s](?:[^=\n]*?[^=\s])?)==(?!=)/g,
          (m, s) => {
            if (inCode(s)) return;
            const e = s + m[0].length;
            if (!free(s, e)) return;
            add(s, s + 2, HIDE);
            add(s + 2, e - 2, Decoration.mark({ class: "cm-nz-lp-mark" }));
            add(e - 2, e, HIDE);
          },
        ],
        // [[target|alias]]
        [
          /\[\[([^\]|\n]+)(\|([^\]\n]+))?\]\]/g,
          (m, s) => {
            if (inCode(s)) return;
            const e = s + m[0].length;
            const textFrom = m[3] ? s + 2 + m[1].length + 1 : s + 2;
            const textTo = e - 2;
            if (!free(s, e)) return;
            add(s, textFrom, HIDE);
            add(textFrom, textTo, Decoration.mark({ class: "cm-nz-lp-link internal", attributes: { "data-target": m[1] } }));
            add(textTo, e, HIDE);
          },
        ],
        // [text]{attrs}
        [
          /\[([^\]\n]*)\]\{([^}\n]*)\}/g,
          (m, s) => {
            if (inCode(s)) return;
            const innerTo = s + 1 + m[1].length;
            add(s, s + 1, HIDE);
            add(innerTo, s + m[0].length, HIDE);
          },
        ],
      ];
      for (const [re, fn] of inline) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
          const s0 = line.from + m.index;
          reveal = near(s0, s0 + m[0].length);
          fn(m, s0);
        }
      }
    }

    // ----- Markdown syntax tree
    tree.iterate({
      from,
      to,
      enter: (node) => {
        if (node.from <= fmEnd) return;
        const name = node.name;
        if (name === "FencedCode" || name === "CodeBlock" || name === "HTMLBlock") return false;
        if (name === "Blockquote") (reveal = false), calloutLines(node.from, node.to);
        const parent = node.node.parent;
        switch (name) {
          case "HeaderMark":
            // Headings show their # while the cursor is anywhere on them.
            reveal = headingLines.has(doc.lineAt(node.from).number);
            break;
          case "EmphasisMark":
          case "StrikethroughMark":
          case "SuperscriptMark":
          case "SubscriptMark":
          case "CodeMark":
            reveal = parent ? near(parent.from, parent.to) : false;
            break;
          case "QuoteMark":
          case "ListMark":
          case "TaskMarker":
            reveal = onMark(node.from, node.to + (/[ \t]/.test(doc.sliceString(node.to, node.to + 1)) ? 1 : 0));
            break;
          case "URL":
            reveal = false;
            break;
          default:
            reveal = near(node.from, node.to);
        }
        switch (name) {
          case "HeaderMark": {
            const parent = node.node.parent?.name ?? "";
            if (parent.startsWith("SetextHeading")) {
              const heading = doc.lineAt(node.node.parent!.from).number;
              reveal = headingLines.has(heading) || headingLines.has(doc.lineAt(node.from).number);
              add(node.from, node.to, HIDE);
              return;
            }
            if (!parent.startsWith("ATXHeading")) return;
            let end = node.to;
            if (doc.sliceString(end, end + 1) === " ") end++;
            if (node.from === doc.lineAt(node.from).from) add(node.from, end, HIDE);
            else add(node.from - (doc.sliceString(node.from - 1, node.from) === " " ? 1 : 0), node.to, HIDE); // closing ###
            return;
          }
          case "EmphasisMark":
          case "StrikethroughMark":
          case "SuperscriptMark":
          case "SubscriptMark":
            add(node.from, node.to, HIDE);
            return;
          case "Superscript":
          case "Subscript":
            decos.push(Decoration.mark({ class: name === "Superscript" ? "cm-nz-sup" : "cm-nz-sub" }).range(node.from, node.to));
            return;
          case "CodeMark":
            if (node.node.parent?.name === "InlineCode") add(node.from, node.to, HIDE);
            return;
          case "QuoteMark": {
            let end = node.to;
            if (doc.sliceString(end, end + 1) === " ") end++;
            add(node.from, end, HIDE);
            return;
          }
          case "HorizontalRule":
            add(node.from, node.to, Decoration.replace({ widget: new RuleWidget() }));
            return;
          case "ListMark": {
            if (isPendingListMarker(state, node.node)) return;
            const item = node.node.parent;
            const list = item?.parent?.name;
            const task = item?.getChild("Task");
            let end = node.to;
            if (/[ \t]/.test(doc.sliceString(end, end + 1))) end++;
            const layout = lists.get(doc.lineAt(node.from).number)?.item;
            if (layout && layout.number !== null) {
              const suffix = doc.sliceString(node.to - 1, node.to);
              add(node.from, end, Decoration.replace({ widget: new BulletWidget(`${layout.number}${suffix}`, true) }));
            } else if (task) add(node.from, end, HIDE);
            else if (list === "BulletList") add(node.from, end, Decoration.replace({ widget: new BulletWidget() }));
            return;
          }
          case "TaskMarker": {
            const checked = /x/i.test(doc.sliceString(node.from, node.to));
            add(node.from, node.to, Decoration.replace({ widget: new CheckboxWidget(checked, state.readOnly) }));
            reveal = false;
            if (checked) {
              const line = doc.lineAt(node.from);
              if (node.to < line.to) add(node.to, line.to, Decoration.mark({ class: "cm-nz-lp-done" }));
            }
            return;
          }
          case "Image":
          case "SpacedImage": {
            if (node.to > doc.lineAt(node.from).to) return false;
            const src = node.node.getChild("URL");
            if (!src) return false;
            const prefix = doc.sliceString(node.from, src.from);
            const alt = imageCaption(prefix);
            const url = doc.sliceString(src.from, src.to).replace(/^<|>$/g, "");
            const [file, frag = ""] = url.split("#");
            const { caption, width: w } = imageAlt(alt, url);
            if (/\.pdf$/i.test(file)) add(node.from, node.to, Decoration.replace({ widget: new PdfWidget(file, /page=(\d+)/.exec(frag)?.[1] ?? null, w, /height=(\d+)/.exec(frag)?.[1] ?? null) }));
            else addImage(node.from, node.to, url, caption, w, Math.max(2, prefix.lastIndexOf("](")));
            return false;
          }
          case "Link": {
            const marks = node.node.getChildren("LinkMark");
            const url = node.node.getChild("URL");
            if (marks.length < 2) return;
            const textFrom = marks[0].to;
            const textTo = marks[1].from;
            if (!free(node.from, node.to) || crossesLine(node.from, textFrom) || crossesLine(textTo, node.to)) return false;
            add(node.from, textFrom, HIDE);
            const target = url ? doc.sliceString(url.from, url.to).replace(/^<|>$/g, "") : "";
            add(textFrom, textTo, Decoration.mark({ class: "cm-nz-lp-link", attributes: { "data-target": target, "data-markdown": "true" } }));
            add(textTo, node.to, HIDE);
            return false;
          }
          case "URL":
            if (node.node.parent?.name === "Autolink" || node.node.parent?.name === "Document" || node.node.parent?.name === "Paragraph") {
              add(node.from, node.to, Decoration.mark({ class: "cm-nz-lp-link", attributes: { "data-target": doc.sliceString(node.from, node.to) } }));
            }
            return;
          case "Escape":
            add(node.from, node.from + 1, HIDE);
            return;
        }
      },
    });
  }
  return Decoration.set(decos, true);
}

/** A rendered block (math, code fence, diagram, comment…) that hides source lines. */
function hiddenBlock(b: BlockInfo): boolean {
  if (b.type !== BlockType.WidgetRange || b.from >= b.to) return false;
  return !(b.widget instanceof TableWidget); // tables have their own keys
}

/**
 * Up/Down next to a rendered block go *into* it, showing its source, instead
 * of jumping over the whole block to the line beyond (which looked like the
 * caret skipping lines).
 */
function arrowIntoBlock(view: EditorView, forward: boolean): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(sel.head);
  if (forward ? line.to >= state.doc.length : line.from === 0) return false;
  // Wrapped line: move within it first.
  if (state.doc.lineAt(view.moveVertically(sel, forward).head).number === line.number) return false;
  const next = view.lineBlockAt(forward ? line.to + 1 : line.from - 1);
  if (!hiddenBlock(next)) return false;
  const anchor = forward ? next.from : state.doc.lineAt(next.to).from;
  view.dispatch({ selection: { anchor }, scrollIntoView: true, userEvent: "select" });
  return true;
}

const blockArrows = Prec.high(
  keymap.of([
    { key: "ArrowDown", run: (v) => arrowIntoBlock(v, true) },
    { key: "ArrowUp", run: (v) => arrowIntoBlock(v, false) },
  ]),
);

export function livePreview(enabled: boolean, typstMode: boolean, opts: LiveOptions): Extension {
  if (!enabled || typstMode) return [];
  liveOpts = opts;
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(u: ViewUpdate) {
        const rel = u.transactions.some(released);
        // Button held and only the selection moved: lines keep their look until release.
        if (!rel && !u.docChanged && !u.viewportChanged && u.transactions.length && u.transactions.every(holdDecorations)) return;
        if (rel || u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || u.startState.readOnly !== u.state.readOnly || syntaxTree(u.startState) !== syntaxTree(u.state)) {
          this.decorations = build(u.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
  const clicks = EditorView.domEventHandlers({
    mousedown(e, view) {
      if (view.state.readOnly) return false;
      const el = (e.target as HTMLElement).closest?.(".cm-nz-lp-link") as HTMLElement | null;
      if (!el || e.button !== 0 || e.shiftKey) return false;
      const target = el.dataset.target;
      if (!target) return false;
      e.preventDefault();
      opts.openLink(target, !!el.dataset.markdown);
      return true;
    },
    click(e, view) {
      if (!view.state.readOnly || e.button !== 0 || e.shiftKey || !window.getSelection()?.isCollapsed) return false;
      const link = (e.target as HTMLElement).closest?.<HTMLElement>(".cm-nz-lp-link");
      const target = link?.dataset.target;
      if (!target) return false;
      opts.openLink(target, !!link.dataset.markdown);
      return true;
    },
  });
  return [rawTableField, plugin, blockField, clicks, blockArrows, coverField, EditorView.editorAttributes.of({ class: "cm-nz-live" })];
}
