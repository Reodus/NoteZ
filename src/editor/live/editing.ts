import { Annotation, Facet, StateEffect, StateField, Transaction } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { app, notify } from "../../core/app";
import { t } from "../../core/i18n";
import { goToLine, root, state } from "../../core/store";
import { prefs, setPrefs } from "../../core/preferences";

export const openPreviewLink = Facet.define<(target: string, markdown?: boolean) => void>();
let noteActivation = 0;
app.events.on("note:opened", () => { noteActivation++; });
app.events.on("vault:opened", () => { noteActivation++; });

export const formattingEdit = Annotation.define<boolean>();

type TextRange = { from: number; to: number };
const track = StateEffect.define<{ key: object; range: TextRange }>();
const forget = StateEffect.define<object>();

export const visualEditTargets = StateField.define<ReadonlyMap<object, TextRange>>({
  create: () => new Map(),
  update(targets, tr) {
    if (!targets.size && !tr.effects.some(effect => effect.is(track))) return targets;
    const next = new Map<object, TextRange>();
    for (const [key, range] of targets) {
      let touched = false;
      tr.changes.iterChangedRanges((from, to) => {
        if (from < range.to && to > range.from || from === to && from > range.from && from < range.to ||
            range.from === range.to && from <= range.from && to >= range.to) touched = true;
      });
      if (!touched) next.set(key, { from: tr.changes.mapPos(range.from, 1), to: tr.changes.mapPos(range.to, -1) });
    }
    for (const effect of tr.effects) {
      if (effect.is(track)) next.set(effect.value.key, effect.value.range);
      if (effect.is(forget)) next.delete(effect.value);
    }
    return next;
  },
});

export function showSource(view: EditorView, position: number) {
  const line = view.state.doc.lineAt(position);
  const path = state.active;
  setPrefs("editorMode", "source");
  requestAnimationFrame(() => {
    if (state.active === path && prefs.editorMode === "source") goToLine(line.number, position - line.from);
  });
}

export function beginVisualEdit(view: EditorView, range: TextRange) {
  const key = {};
  const activation = noteActivation;
  const vault = root();
  const path = state.active;
  const source = view.state.sliceDoc(range.from, range.to);
  view.dispatch({ effects: track.of({ key, range }) });
  const current = () => activation === noteActivation && root() === vault && state.active === path && view.dom.isConnected &&
    prefs.editorMode === "live" && !view.state.readOnly;
  const cancel = () => {
    if (view.state.field(visualEditTargets, false)?.has(key)) view.dispatch({ effects: forget.of(key) });
  };
  return {
    cancel,
    commit(insert: string) {
      const mapped = view.state.field(visualEditTargets, false)?.get(key);
      if (!current() || !mapped || view.state.sliceDoc(mapped.from, mapped.to) !== source) {
        cancel();
        notify(t("The block changed. Open it again to edit it."), "error");
        return false;
      }
      if (insert === source) { cancel(); return true; }
      view.dispatch({
        changes: { ...mapped, insert },
        effects: forget.of(key),
        annotations: [isolateHistory.of("full"), Transaction.userEvent.of("input.visual")],
      });
      return true;
    },
  };
}

export function action(label: string, run: (button: HTMLButtonElement) => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "nz-live-action";
  button.textContent = label;
  button.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    run(button);
  });
  return button;
}
