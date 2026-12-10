import { syntaxTree } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { t } from "../../core/i18n";
import { askText } from "../../ui/primitives";
import { beginVisualEdit } from "./editing";

function linkAt(view: EditorView) {
  const { state } = view;
  const selection = state.selection.main;
  const line = state.doc.lineAt(selection.head);
  for (const match of line.text.matchAll(/(?<!!)\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g)) {
    const from = line.from + match.index!;
    const to = from + match[0].length;
    if (selection.from >= from && selection.to <= to) {
      return { from, to, target: match[1], label: match[2] ?? match[1], wiki: true, suffix: ")" };
    }
  }
  for (const side of [1, -1] as const) {
    for (let node = syntaxTree(state).resolveInner(selection.head, side); node.parent; node = node.parent) {
      if (node.name !== "Link") continue;
      const marks = node.getChildren("LinkMark");
      const url = node.getChild("URL");
      if (marks.length < 2 || !url) break;
      const endsWithAngle = state.sliceDoc(url.to - 1, url.to) === ">";
      return { from: node.from, to: node.to, target: state.sliceDoc(url.from, url.to).replace(/^<|>$/g, ""),
        label: state.sliceDoc(marks[0].to, marks[1].from), wiki: false,
        suffix: state.sliceDoc(url.to + (!endsWithAngle && state.sliceDoc(url.to, url.to + 1) === ">" ? 1 : 0), node.to) };
    }
  }
  return null;
}

export async function editLiveLink(view: EditorView) {
  const link = linkAt(view);
  const range = link ?? view.state.selection.main;
  const edit = beginVisualEdit(view, range);
  const destination = await askText(t("Link destination"), link?.target ?? "");
  if (!destination || /[<>\r\n]/.test(destination) || link?.wiki && /[\[\]|]/.test(destination)) {
    edit.cancel();
    return;
  }
  const oldLabel = link?.label ?? view.state.sliceDoc(range.from, range.to).replace(/\s*\n\s*/g, " ");
  const text = await askText(t("Link text"), oldLabel || destination);
  if (text === null || link?.wiki && /[\[\]|\r\n]/.test(text)) { edit.cancel(); return; }
  if (link && text === oldLabel && destination === link.target) { edit.cancel(); return; }
  if (link?.wiki) edit.commit(`[[${destination}${text !== destination ? `|${text}` : ""}]]`);
  else {
    const label = link && text === oldLabel ? text : text.replace(/[\\\[\]]/g, "\\$&");
    edit.commit(`[${label}](<${destination}>${link?.suffix ?? ")"}`);
  }
}
