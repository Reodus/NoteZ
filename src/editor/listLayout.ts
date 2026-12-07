import { syntaxTree } from "@codemirror/language";
import { isolateHistory } from "@codemirror/commands";
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { MarkdownConfig } from "@lezer/markdown";
import { explicitDirAt, listProse, rtlLine, languageDirection } from "./dirrules";
import { readFrontmatter, frontmatterRange } from "../core/frontmatter";

type Node = ReturnType<typeof syntaxTree>["topNode"];
export type ListDirection = "rtl" | "ltr";
type ItemLayout = {
  marker: Node;
  taskMarker: Node | null;
  number: number | null;
  directive: { from: number; to: number; direction: ListDirection } | null;
};
type ListLine = { direction: ListDirection; item: ItemLayout; continuation?: boolean };

const prose = (node: Node) => node.name === "Paragraph" || node.name === "Task" ||
  /^(?:ATX|Setext)Heading/.test(node.name);
const directivePattern = /^[ \t]+<!--notez:list-dir=(rtl|ltr)-->/;

/** CommonMark accepts a bare marker as an empty item. While editing, leave
 * that marker as text until it has a separator or actual list content. */
export function isPendingListMarker(state: EditorState, marker: Node): boolean {
  return !state.readOnly && marker.to === state.doc.lineAt(marker.from).to && !marker.nextSibling;
}

/** Leave a leading item directive outside the paragraph's parsed text.
 * Otherwise CommonMark treats a leading comment and its trailing prose as an HTML block. */
export const listDirectionSyntax: MarkdownConfig = {
  parseBlock: [{
    name: "NotezListDirection",
    before: "IndentedCode",
    parse(cx, line) {
      if (cx.parentType().name !== "ListItem" ||
          !/(?:^|[\s>])(?:[-+*]|[0-9]{1,9}[.)])[ \t]+$/.test(line.text.slice(0, line.pos))) return false;
      const marker = /^<!--notez:list-dir=(?:rtl|ltr)-->/.exec(line.text.slice(line.pos));
      if (marker) {
        line.pos = line.skipSpace(line.pos + marker[0].length);
        line.next = line.text.charCodeAt(line.pos);
      }
      return false;
    },
  }],
};

function itemDirection(doc: Text, item: Node): ListDirection | null {
  const parts: string[] = [];
  for (let child = item.firstChild; child; child = child.nextSibling) {
    if (prose(child)) parts.push(doc.sliceString(child.from, child.to));
  }
  const text = listProse(parts.join(" "));
  return /\p{L}/u.test(text) ? (rtlLine(text) ? "rtl" : "ltr") : null;
}

const cache = new WeakMap<Text, { tree: ReturnType<typeof syntaxTree>; readOnly: boolean; lines: Map<number, ListLine> }>();

export function listLines(state: EditorState): ReadonlyMap<number, ListLine> {
  const { doc } = state;
  const tree = syntaxTree(state);
  const cached = cache.get(doc);
  if (cached?.tree === tree && cached.readOnly === state.readOnly) return cached.lines;
  const lines = new Map<number, ListLine>();
  let base: ListDirection | undefined;
  const baseDirection = () => {
    if (base) return base;
    const source = doc.toString();
    const lang = readFrontmatter(source).lang;
    return base = (typeof lang === "string" ? languageDirection(lang) : undefined) ??
      (rtlLine(listProse(source.slice(frontmatterRange(source)?.bodyStart ?? 0))) ? "rtl" : "ltr");
  };
  tree.iterate({
    enter(node) {
      if (node.name !== "BulletList" && node.name !== "OrderedList") return;
      const items = node.node.getChildren("ListItem");
      const firstMarker = items[0]?.getChild("ListMark");
      let number = node.name === "OrderedList" && firstMarker
        ? parseInt(doc.sliceString(firstMarker.from, firstMarker.to), 10) : null;

      for (const item of items) {
        const marker = item.getChild("ListMark");
        if (!marker) continue;
        const ordinal = number;
        if (number !== null) number++;
        if (isPendingListMarker(state, marker)) continue;
        const taskMarker = item.getChild("Task")?.getChild("TaskMarker") ?? null;
        const first = doc.lineAt(marker.from);
        const markEnd = taskMarker?.to ?? marker.to;
        const match = directivePattern.exec(doc.sliceString(markEnd, first.to));
        const directive = match ? { from: markEnd, to: markEnd + match[0].length, direction: match[1] as ListDirection } : null;
        const layout = { marker, taskMarker, number: ordinal, directive };
        const direction = directive?.direction ?? explicitDirAt(doc, first.number) ?? itemDirection(doc, item) ?? baseDirection();
        lines.set(first.number, { direction, item: layout });
        for (let block = marker.nextSibling; block; block = block.nextSibling) {
          if (!prose(block)) continue;
          const start = doc.lineAt(block.from).number;
          const end = doc.lineAt(block.to).number;
          for (let line = Math.max(first.number + 1, start); line <= end; line++) {
            lines.set(line, { direction, item: layout, continuation: true });
          }
        }
      }
    },
  });
  cache.set(doc, { tree, readOnly: state.readOnly, lines });
  return lines;
}

export function selectedListItems(state: EditorState) {
  const lines = listLines(state);
  const items = new Map<number, ItemLayout>();
  for (const selection of state.selection.ranges) {
    const first = state.doc.lineAt(selection.from).number;
    const last = state.doc.lineAt(selection.empty ? selection.to : selection.to - 1).number;
    for (let n = first; n <= last; n++) {
      const item = lines.get(n)?.item;
      if (item) items.set(item.marker.from, item);
    }
  }
  return [...items.values()].sort((a, b) => a.marker.from - b.marker.from);
}

export function listDirectionSelection(state: EditorState) {
  const directions = new Set(selectedListItems(state).map((item) => item.directive?.direction ?? "auto"));
  return directions.size > 1 ? "mixed" : directions.values().next().value ?? null;
}

export function setListDirection(view: EditorView, direction: ListDirection | null) {
  if (view.state.readOnly) return;
  const changes = selectedListItems(view.state).flatMap(({ marker, taskMarker, directive }) => {
    if ((directive?.direction ?? null) === direction) return [];
    const from = directive?.from ?? taskMarker?.to ?? marker.to;
    const to = directive?.to ?? from;
    const insert = direction ? ` <!--notez:list-dir=${direction}-->` : "";
    return [{ from, to, insert }];
  });
  if (changes.length) view.dispatch({ changes, annotations: isolateHistory.of("full"), userEvent: "input.listDirection" });
  view.focus();
}
