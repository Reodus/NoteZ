import { syntaxTree } from "@codemirror/language";
import type { Range, Text } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { t } from "../../core/i18n";
import { frontmatterRange } from "../../core/frontmatter";
import { CALLOUTS } from "../callouts";
import { markdownDivs } from "../dirrules";
import { footnoteNumbers } from "../footnotes";
import { imageCaption } from "../imageSyntax";
import { isPendingListMarker, listLines } from "../listLayout";
import { markdownRanges } from "../markdownComments";
import { IMAGE_EXT } from "../previewAssets";
import { imageAlt } from "../previewInlineHtml";
import { CalloutControl, EmbedReference, FootnoteControl, ListMarker, StaticMark, TaskCheckbox } from "./controls";
import { pageDirective } from "./formattingBlocks";
import { EmbeddedPdf, RenderedImage } from "./image";
import { Formula } from "./renderedBlocks";

const hidden = Decoration.replace({});
const wiki = /(!?)\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
const markdownMarks = new Set(["EmphasisMark", "StrikethroughMark", "SuperscriptMark", "SubscriptMark", "QuoteMark"]);

function linkMark(target: string, kind = "") {
  return Decoration.mark({ class: `cm-nz-lp-link ${kind}`, attributes: {
    "data-target": target,
    ...(kind === "markdown" ? { "data-markdown": "true" } : {}),
  } });
}

function followingSpace(doc: Text, offset: number) {
  return /[ \t]/.test(doc.sliceString(offset, offset + 1)) ? offset + 1 : offset;
}

export function inlineDecorations(view: EditorView) {
  const { state } = view;
  const { doc, readOnly } = state;
  const tree = syntaxTree(state);
  const lists = listLines(state);
  const divs = markdownDivs(doc);
  const comments = markdownRanges(doc).comments;
  const frontmatter = frontmatterRange(doc.toString());
  const metadataEnd = frontmatter ? doc.lineAt(frontmatter.to).to : -1;
  const decorations: Range<Decoration>[] = [];
  const replacements: { from: number; to: number }[] = [];
  const available = (from: number, to: number) => !replacements.some(range => from < range.to && to > range.from);
  const add = (from: number, to: number, deco: Decoration = hidden) => {
    if (from >= to || !available(from, to)) return;
    if (deco.point) {
      if (to > doc.lineAt(from).to) return;
      replacements.push({ from, to });
    }
    decorations.push(deco.range(from, to));
  };
  function hideLines(from: number, to: number) {
    for (let line = doc.lineAt(from); line.from < to; line = doc.line(line.number + 1)) {
      add(Math.max(from, line.from), Math.min(to, line.to));
      if (line.to >= to) break;
    }
  }

  const image = (from: number, to: number, url: string, caption: string, width: string | null) => {
    if (!available(from, to)) return;
    const [file, fragment = ""] = url.split("#");
    const selected = !readOnly && state.selection.ranges.some(selection => selection.from === from && selection.to === to);
    const widget = /\.pdf$/i.test(file)
      ? new EmbeddedPdf(file, /(?:^|&)page=(\d+)/.exec(fragment)?.[1] ?? null,
        width, /(?:^|&)height=(\d+)/.exec(fragment)?.[1] ?? null, readOnly)
      : new RenderedImage(url, caption, width, doc.sliceString(from, to), readOnly, selected);
    const firstLine = doc.lineAt(from);
    add(from, Math.min(to, firstLine.to), Decoration.replace({ widget }));
    if (firstLine.to < to) hideLines(firstLine.to + 1, to);
  };

  const inCode = (pos: number) => {
    for (let node: typeof tree.topNode | null = tree.resolveInner(pos, 1); node; node = node.parent) {
      if (["FencedCode", "CodeBlock", "InlineCode", "CodeText", "URL"].includes(node.name) ||
          (node.name === "Image" || node.name === "SpacedImage") && node.getChild("URL")) return true;
    }
    return false;
  };

  let previousLine = 0;
  for (const visible of view.visibleRanges) {
    for (let offset = visible.from; offset <= visible.to;) {
      const line = doc.lineAt(offset);
      offset = line.to + 1;
      if (line.number <= previousLine || line.from <= metadataEnd) continue;
      previousLine = line.number;
      if (inCode(line.from)) continue;
      if (divs.markers.has(line.number)) continue;
      const directive = /^\s*<!--\s*(pagebreak|toc)\s*-->\s*$/i.exec(line.text);
      if (directive) { add(line.from, line.to, pageDirective(directive[1].toLowerCase() === "pagebreak", readOnly)); continue; }
      const item = lists.get(line.number);
      if (item && !item.continuation && item.item.directive) {
        const { from, to } = item.item.directive;
        add(from + 1, to);
      }
      for (const comment of comments) {
        if (comment.to <= line.from) continue;
        if (comment.from >= line.to) break;
        add(Math.max(line.from, comment.from), Math.min(line.to, comment.to));
      }
      if (/^\s*<center>/i.test(line.text)) {
        decorations.push(Decoration.line({ attributes: { style: "text-align:center" } }).range(line.from));
      }
      const matches = (pattern: RegExp, decorate: (match: RegExpMatchArray, from: number, to: number) => void) => {
        for (const match of line.text.matchAll(pattern)) {
          const from = line.from + match.index!;
          const to = from + match[0].length;
          if (!inCode(from) && available(from, to)) decorate(match, from, to);
        }
      };
      matches(/^\s*\$\$(.+)\$\$\s*$/g, (m, from, to) =>
        add(from, to, Decoration.replace({ widget: new Formula(m[1].trim(), m[0], true, readOnly) })));
      matches(wiki, (m, from, to) => {
        const target = m[2].trim();
        if (m[1] && (IMAGE_EXT.test(target) || /\.pdf(?:#|$)/i.test(target))) {
          image(from, to, target, "", /^\d+$/.test(m[3] ?? "") ? m[3] : null);
          return;
        }
        if (m[1]) {
          add(from, to, Decoration.replace({ widget: new EmbedReference(target, m[0], readOnly) }));
          return;
        }
        const textFrom = m[3] ? to - 2 - m[3].length : from + 2;
        add(from, textFrom);
        add(textFrom, to - 2, linkMark(target, "internal"));
        add(to - 2, to);
      });
      matches(/\[([^\]\n]*)\]\{([^}\n]*)\}/g, (m, from, to) => {
        add(from, from + 1);
        add(from + 1 + m[1].length, to);
      });
      matches(/(?<![\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$|\d)/g, (m, from, to) =>
        add(from, to, Decoration.replace({ widget: new Formula(m[1], m[0], false, readOnly) })));
      matches(/\[\^([^\]\s]+)\](:?)/g, (m, from, to) => {
        const number = footnoteNumbers(doc).get(m[1]);
        const definition = !!m[2] && from === line.from;
        add(from, to, Decoration.replace({ widget: new FootnoteControl(m[1], number ? String(number) : m[1], definition, readOnly) }));
      });
      matches(/<\/?center>|<br\s*\/?>/gi, (m, from, to) =>
        add(from, to, /^<br/i.test(m[0]) ? Decoration.replace({ widget: new StaticMark("br") }) : hidden));
      matches(/<u>(.+?)<\/u>/gi, (_m, from, to) => {
        add(from, from + 3);
        decorations.push(Decoration.mark({ class: "cm-nz-underline" }).range(from + 3, to - 4));
        add(to - 4, to);
      });
      matches(/(?<!=)==([^=\s](?:[^=\n]*?[^=\s])?)==(?!=)/g, (_m, from, to) => {
        add(from, from + 2);
        decorations.push(Decoration.mark({ class: "cm-nz-lp-mark" }).range(from + 2, to - 2));
        add(to - 2, to);
      });
    }
  }

  for (const visible of view.visibleRanges) tree.iterate({
    from: visible.from,
    to: visible.to,
    enter(node) {
      if (node.to <= metadataEnd) return false;
      if (node.from <= metadataEnd) return;
      if (["FencedCode", "CodeBlock", "HTMLBlock", "Table"].includes(node.name)) return false;
      const line = doc.lineAt(node.from);
      const parent = node.node.parent;
      if (node.name === "Blockquote") {
        const callout = /^(\s*>\s*)\[!(\w+)\]([+-]?)\s*(.*)$/.exec(line.text);
        if (!callout) return;
        const aliases: Record<string, string> = { hint: "tip", done: "success", check: "success", attention: "warning",
          error: "danger", failure: "danger", fail: "danger", missing: "danger", faq: "question", help: "question",
          summary: "abstract", tldr: "abstract", cite: "quote" };
        const kind = callout[2].toLowerCase();
        const type = CALLOUTS[kind] ? kind : aliases[kind] ?? "note";
        const icon = CALLOUTS[type];
        const last = doc.lineAt(node.to);
        for (let n = line.number; n <= last.number; n++) {
          const edge = (n === line.number ? " first" : "") + (n === last.number ? " last" : "");
          decorations.push(Decoration.line({ class: `cm-nz-callout cm-nz-callout-${type}${edge}` }).range(doc.line(n).from));
        }
        add(line.from, line.to, Decoration.replace({
          widget: new CalloutControl(icon.icon, callout[2], callout[4] || t(icon.label), line.text, readOnly),
        }));
      } else if (node.name === "HeaderMark") {
        if (parent?.name.startsWith("SetextHeading")) add(node.from, node.to);
        else if (parent?.name.startsWith("ATXHeading")) {
          const opening = node.from === parent.from;
          const before = !opening && doc.sliceString(node.from - 1, node.from) === " ";
          add(before ? node.from - 1 : node.from, opening ? followingSpace(doc, node.to) : node.to);
        }
      } else if (markdownMarks.has(node.name) || node.name === "CodeMark" && parent?.name === "InlineCode") {
        add(node.from, node.name === "QuoteMark" ? followingSpace(doc, node.to) : node.to);
      } else if (node.name === "Superscript" || node.name === "Subscript") {
        decorations.push(Decoration.mark({ class: node.name === "Superscript" ? "cm-nz-sup" : "cm-nz-sub" }).range(node.from, node.to));
      } else if (node.name === "HorizontalRule") {
        add(node.from, node.to, Decoration.replace({ widget: new StaticMark("span", "cm-nz-lp-hr") }));
      } else if (node.name === "ListMark") {
        if (isPendingListMarker(state, node.node)) return;
        const list = lists.get(line.number);
        if (!list) return;
        const { number, taskMarker } = list.item;
        const widget = number !== null ? new ListMarker(number, doc.sliceString(node.to - 1, node.to), list.direction === "rtl") :
          taskMarker ? undefined : new ListMarker();
        add(node.from, followingSpace(doc, node.to), Decoration.replace({ widget }));
      } else if (node.name === "TaskMarker") {
        const checked = /x/i.test(doc.sliceString(node.from, node.to));
        add(node.from, node.to, Decoration.replace({ widget: new TaskCheckbox(checked, readOnly) }));
        if (checked && node.to < line.to) decorations.push(Decoration.mark({ class: "cm-nz-lp-done" }).range(node.to, line.to));
      } else if (node.name === "Image" || node.name === "SpacedImage") {
        const source = node.node.getChild("URL");
        if (!source) return false;
        const url = doc.sliceString(source.from, source.to).replace(/^<|>$/g, "");
        const alt = imageCaption(doc.sliceString(node.from, source.from));
        const { caption, width } = imageAlt(alt, url);
        image(node.from, node.to, url, caption, width);
        return false;
      } else if (node.name === "Link") {
        const marks = node.node.getChildren("LinkMark");
        const url = node.node.getChild("URL");
        if (marks.length >= 2 && url && available(node.from, node.to)) {
          add(node.from, marks[0].to);
          add(marks[0].to, marks[1].from, linkMark(doc.sliceString(url.from, url.to).replace(/^<|>$/g, ""), "markdown"));
          hideLines(marks[1].from, node.to);
        }
      } else if (node.name === "Autolink") {
        const url = node.node.getChild("URL");
        if (url) {
          add(node.from, url.from);
          add(url.to, node.to);
        }
      } else if (node.name === "URL" && ["Autolink", "Document", "Paragraph"].includes(parent?.name ?? "")) {
        add(node.from, node.to, linkMark(doc.sliceString(node.from, node.to)));
      } else if (node.name === "Escape") {
        add(node.from, node.from + 1);
      }
    },
  });
  return { visible: Decoration.set(decorations, true), atomic: Decoration.set(decorations.filter(range => range.value.point), true) };
}
