import { EditorState, Transaction } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { t } from "../../core/i18n";
import { markdownDivs } from "../dirrules";
import { action, formattingEdit, showSource } from "./editing";

export const protectFormattingBlocks = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || tr.annotation(formattingEdit) || tr.isUserEvent("undo") || tr.isUserEvent("redo") ||
      tr.isUserEvent("move.block") || tr.annotation(Transaction.addToHistory) === false) return tr;
  const doc = tr.startState.doc;
  const { markers } = markdownDivs(doc);
  let blocked = false;
  tr.changes.iterChanges((from, to, _fromNew, _toNew, inserted) => {
    for (const [number, block] of markers) {
      const marker = doc.line(number);
      const whollyCovered = block && block.close !== null && from <= doc.line(block.open).from && to >= doc.line(block.close).to;
      if (whollyCovered) continue;
      if (from < marker.to && to > marker.from ||
          from === to && from >= marker.from && from <= marker.to &&
            !(from === marker.from && inserted.toString().endsWith("\n")) &&
            !(from === marker.to && inserted.toString().startsWith("\n")) ||
          to === marker.from && from < to && (marker.from > 0 && !inserted.toString().endsWith("\n")) ||
          from === marker.to && to > from && !inserted.toString().startsWith("\n")) blocked = true;
    }
  });
  return blocked ? [] : tr;
});

export class UnclosedFormattingBlock extends WidgetType {
  constructor(readonly read: boolean) { super(); }
  eq(other: UnclosedFormattingBlock) { return this.read === other.read; }
  toDOM(view: EditorView) {
    const label = t("Formatting block has no closing :::");
    const wrapper = document.createElement("div");
    wrapper.className = "nz-formatting-warning";
    wrapper.textContent = label;
    if (this.read) return wrapper;
    const close = action(t("Close formatting block"), () => {
      const { doc } = view.state;
      const line = doc.lineAt(view.posAtDOM(wrapper));
      const { at, markers } = markdownDivs(doc);
      const block = markers.get(line.number);
      if (!block || block.close !== null) return;
      const closingLines: string[] = [];
      for (let current = at[doc.lines]; current; current = current.parent) {
        if (current.close !== null) continue;
        closingLines.push(":::");
        if (current === block) break;
      }
      view.dispatch({
        changes: { from: doc.length, insert: (doc.line(doc.lines).length ? "\n" : "") + closingLines.join("\n") + "\n" },
        annotations: formattingEdit.of(true),
      });
      view.focus();
    });
    close.classList.add("div-warning");
    wrapper.append(close);
    return wrapper;
  }
}

class PageDirective extends WidgetType {
  constructor(readonly pageBreak: boolean, readonly read: boolean) { super(); }
  eq(other: PageDirective) { return this.pageBreak === other.pageBreak && this.read === other.read; }
  toDOM(view: EditorView) {
    const wrapper = document.createElement("span");
    wrapper.className = `cm-nz-lp-chip ${this.pageBreak ? "pagebreak" : "toc"}`;
    wrapper.textContent = t(this.pageBreak ? "Page break" : "Table of contents");
    if (!this.read) wrapper.append(action(t("Show source"), () => showSource(view, view.posAtDOM(wrapper))));
    return wrapper;
  }
}

export function pageDirective(pageBreak: boolean, read: boolean) {
  return Decoration.replace({ widget: new PageDirective(pageBreak, read) });
}
