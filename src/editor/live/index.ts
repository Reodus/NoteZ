import type { Extension } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import { coverField } from "../cover";
import { holdDecorations, released } from "../pointer";
import { inlineDecorations } from "./inlineDecorations";
import { openPreviewLink, visualEditTargets } from "./editing";
import { protectFormattingBlocks } from "./formattingBlocks";
import { renderedBlocks } from "./renderedBlocks";

const inline = ViewPlugin.fromClass(class {
  decorations;
  constructor(view: EditorView) { this.decorations = inlineDecorations(view); }
  update(update: import("@codemirror/view").ViewUpdate) {
    const release = update.transactions.some(released);
    if (!release && !update.docChanged && !update.viewportChanged &&
      update.transactions.length && update.transactions.every(holdDecorations)) return;
    if (release || update.docChanged || update.viewportChanged || update.selectionSet ||
      update.startState.readOnly !== update.state.readOnly ||
      syntaxTree(update.startState) !== syntaxTree(update.state)) this.decorations = inlineDecorations(update.view);
  }
}, {
  decorations: plugin => plugin.decorations.visible,
  provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.decorations.atomic ?? Decoration.none),
});

const links = EditorView.domEventHandlers({
  click(event, view) {
    if (!view.state.readOnly && !event.ctrlKey && !event.metaKey || event.button !== 0 || event.shiftKey ||
      !window.getSelection()?.isCollapsed) return false;
    const link = (event.target as HTMLElement).closest<HTMLElement>(".cm-nz-lp-link");
    if (!link?.dataset.target) return false;
    view.state.facet(openPreviewLink)[0]?.(link.dataset.target, !!link.dataset.markdown);
    return true;
  },
});

export function markdownLive(): Extension {
  return [inline, renderedBlocks, coverField, links, protectFormattingBlocks, visualEditTargets,
    EditorView.editorAttributes.of({ class: "cm-nz-live" })];
}
