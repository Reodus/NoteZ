import { syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import { explicitDirAt, rtlLine } from "./dirrules";

type Node = ReturnType<typeof syntaxTree>["topNode"];
type Direction = "rtl" | "ltr";
type ItemLayout = {
  marker: Node;
  taskMarker: Node | null;
  ordered: boolean;
};
type ListLine = {
  direction: Direction;
  item?: ItemLayout;
  continuation?: boolean;
};

const prose = (node: Node) => node.name === "Paragraph" || node.name === "Task" ||
  /^(?:ATX|Setext)Heading/.test(node.name);

function listDirection(doc: Text, items: readonly Node[]): Direction {
  for (const item of items) {
    const parts: string[] = [];
    for (let block = item.firstChild; block; block = block.nextSibling) {
      if (!prose(block)) continue;
      let from = block.from;
      block.cursor().iterate((node) => {
        if (node.name !== "InlineCode" && node.name !== "URL" && node.name !== "TaskMarker") return;
        parts.push(doc.sliceString(from, node.from));
        from = node.to;
        return false;
      });
      parts.push(doc.sliceString(from, block.to));
    }
    const text = parts.join(" ");
    if (/\p{L}/u.test(text)) return rtlLine(text) ? "rtl" : "ltr";
  }
  return "ltr";
}

const cache = new WeakMap<Text, { tree: ReturnType<typeof syntaxTree>; lines: Map<number, ListLine> }>();

export function listLines(state: EditorState): ReadonlyMap<number, ListLine> {
  const { doc } = state;
  const tree = syntaxTree(state);
  const cached = cache.get(doc);
  if (cached?.tree === tree) return cached.lines;

  const lines = new Map<number, ListLine>();
  const dirs: Direction[] = [];
  const isList = (name: string) => name === "BulletList" || name === "OrderedList";
  tree.iterate({
    enter(node) {
      if (!isList(node.name)) return;
      const items = node.node.getChildren("ListItem");
      const direction = explicitDirAt(doc, doc.lineAt(node.from).number) ??
        dirs.at(-1) ?? listDirection(doc, items);
      dirs.push(direction);

      for (const item of items) {
        const marker = item.getChild("ListMark");
        if (!marker) continue;
        const taskMarker = item.getChild("Task")?.getChild("TaskMarker") ?? null;
        const layout = { marker, taskMarker, ordered: node.name === "OrderedList" };
        const first = doc.lineAt(marker.from).number;
        lines.set(first, { direction, item: layout });
        for (let block = marker.nextSibling; block; block = block.nextSibling) {
          if (!prose(block)) continue;
          const start = doc.lineAt(block.from).number;
          const end = doc.lineAt(block.to).number;
          for (let line = Math.max(first + 1, start); line <= end; line++) {
            lines.set(line, { direction, item: layout, continuation: true });
          }
        }
      }
    },
    leave(node) {
      if (isList(node.name)) dirs.pop();
    },
  });

  cache.set(doc, { tree, lines });
  return lines;
}
