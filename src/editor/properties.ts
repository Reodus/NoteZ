// Editable Properties card (Obsidian-style) for a note's YAML frontmatter,
// plus the big document title (`title:`). Every edit goes through the
// `yaml` Document API (comments and key order survive) as one undo step.
import { WidgetType, EditorView } from "@codemirror/view";
import { parseDocument } from "yaml";
import { editFrontmatter, renameFrontmatterKey, frontmatterRange, readFrontmatter } from "../core/frontmatter";
import { cellMarkdown } from "./live/cellText";
import { hydrateMath, inlineHtml } from "./previewInlineHtml";
import { openPreviewLink, showSource } from "./live/editing";

import { t } from "../core/i18n";
import { notify } from "../core/app";
import { root, state } from "../core/vaultState";
type Scalar = string | number | boolean | null;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isScalar = (v: unknown): v is Scalar => v === null || ["string", "number", "boolean"].includes(typeof v);

function parse(src: string): [string, unknown][] {
  const yaml = src.split("\n").slice(1, -1).join("\n");
  try {
    const js = parseDocument(yaml).toJS();
    return js && typeof js === "object" && !Array.isArray(js) ? Object.entries(js) : [];
  } catch {
    return [];
  }
}

const show = (v: unknown) => (v == null ? "" : String(v));

/** Scalar typed in a text field → YAML value (numbers stay numbers). */
function typed(s: string, old: unknown): Scalar {
  const t = s.trim();
  if (t === "") return null;
  if (typeof old === "number" && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** A one-line editable property that keeps its inline formatting on focus. */
function inlineEditor(raw: string, placeholder: string, commit: (v: string) => void, render = true, enter?: () => void): HTMLElement {
  const el = h("div", "nz-prop-edit");
  el.contentEditable = "true";
  el.spellcheck = false;
  el.dir = "auto";
  el.dataset.placeholder = placeholder;
  let value = raw;
  const paint = () => (render ? ((el.innerHTML = inlineHtml(value, true)), hydrateMath(el)) : (el.textContent = value));
  paint();
  el.addEventListener("mousedown", (e) => {
    const link = (e.target as HTMLElement).closest?.(".cm-nz-lp-link") as HTMLElement | null;
    if (link && document.activeElement !== el) {
      e.preventDefault();
      EditorView.findFromDOM(el.closest(".cm-editor")!)?.state.facet(openPreviewLink)[0]?.(link.dataset.target ?? "");
    }
  });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      el.blur();
      enter?.();
    } else if (e.key === "Escape") {
      e.preventDefault();
      paint();
      el.blur();
    }
  });
  el.addEventListener("paste", (e) => {
    e.preventDefault();
    const t = e.clipboardData?.getData("text/plain").replace(/\s*\n\s*/g, " ") ?? "";
    document.execCommand("insertText", false, t);
  });
  el.addEventListener("blur", () => {
    const next = (render ? cellMarkdown(el) : el.textContent ?? "").replace(/ /g, " ").trim();
    if (next !== value) {
      value = next;
      commit(next);
    }
    paint();
  });
  return el;
}

export class PropertiesWidget extends WidgetType {
  constructor(readonly src: string, readonly read = false) {
    super();
  }
  eq(o: PropertiesWidget) {
    return o.src === this.src && o.read === this.read;
  }
  ignoreEvent() {
    return true; // the card handles its own mouse/keyboard
  }

  toDOM(view: EditorView): HTMLElement {
    const outer = h("div", "nz-props-wrap");
    this.fill(outer, view);
    // A rebuild requested while the user was typing waits until focus leaves.
    outer.addEventListener("focusout", (e) => {
      if (outer.contains(e.relatedTarget as Node)) return;
      const pending = (outer as any)._pending as PropertiesWidget | undefined;
      if (pending) requestAnimationFrame(() => pending.fill(outer, view));
    });
    return outer;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    if (dom.classList.contains("nz-props-read") !== this.read) return false;
    if (dom.contains(document.activeElement)) (dom as any)._pending = this;
    else this.fill(dom, view);
    return true;
  }

  private fill(outer: HTMLElement, view: EditorView) {
    (outer as any)._pending = undefined;
    outer.replaceChildren();
    const props = parse(this.src);
    const original = new Map(props);
    const vault = root();
    const note = state.active;
    const canEdit = (key: string) => {
      if (!outer.isConnected || view.state.readOnly || root() !== vault || state.active !== note) return false;
      const current = readFrontmatter(view.state.doc.toString());
      if (JSON.stringify(current[key]) === JSON.stringify(original.get(key))) return true;
      notify(t("The block changed. Open it again to edit it."), "error");
      return false;
    };
    const set = (key: string, value: unknown) => {
      if (!canEdit(key)) return;
      editFrontmatter(view, doc => doc.set(key, value === null ? null : doc.createNode(value)));
      original.set(key, value);
    };
    const del = (key: string) => {
      if (canEdit(key)) editFrontmatter(view, doc => void doc.delete(key));
    };

    outer.classList.toggle("nz-props-read", this.read);
    const card = h("div", "cm-nz-lp-props");
    if (this.read) {
      const grid = h("div", "cm-nz-lp-props-grid");
      for (const [key, value] of props) {
        const label = h("div", "k", key);
        const text = isScalar(value) ? show(value) : Array.isArray(value) && value.every(isScalar) ? value.map(show).join(", ") : JSON.stringify(value);
        const field = h("div", "v", text);
        field.dir = "auto";
        grid.append(label, field);
      }
      card.append(h("div", "cm-nz-lp-props-title", t("Properties")), grid);
      outer.append(card);
      return;
    }
    const head = h("div", "cm-nz-lp-props-title", "Properties");
    const raw = h("button", "nz-prop-btn nz-prop-raw", "</>");
    raw.title = t("Show source");
    raw.addEventListener("click", () => {
      showSource(view, Math.min(4, view.state.doc.length));
    });
    head.append(raw);
    card.append(head);

    const grid = h("div", "cm-nz-lp-props-grid");
    for (const [key, value] of props) {
      const k = inlineEditor(key, "name", name => {
        if (!name) del(key);
        else if (canEdit(key)) renameFrontmatterKey(view, key, name);
      }, false);
      k.classList.add("k");
      const v = h("div", "v");
      v.dir = "auto";
      if (typeof value === "boolean") {
        const cb = h("input");
        cb.type = "checkbox";
        cb.checked = value;
        cb.addEventListener("change", () => set(key, cb.checked));
        v.append(cb);
      } else if (typeof value === "string" && DATE.test(value)) {
        const inp = h("input", "nz-prop-date");
        inp.type = "date";
        inp.value = value;
        inp.addEventListener("change", () => inp.value && set(key, inp.value));
        v.append(inp);
      } else if (Array.isArray(value) && value.every(isScalar)) {
        v.append(this.chips(value as Scalar[], (next) => set(key, next.length ? next : null)));
      } else if (isScalar(value)) {
        v.append(inlineEditor(show(value), "empty", (s) => set(key, typed(s, value))));
      } else {
        const more = h("button", "nz-prop-btn", t("Show source"));
        more.addEventListener("click", () => raw.click());
        v.append(h("span", "more", Array.isArray(value) ? t("{n} items", { n: value.length }) : "{…}"), more);
      }
      const x = h("button", "nz-prop-btn nz-prop-del", "×");
      x.title = t("Remove \"{key}\"", { key });
      x.addEventListener("click", () => del(key));
      v.append(x);
      grid.append(k, v);
    }
    card.append(grid);

    const add = h("button", "nz-prop-btn nz-prop-add", "+ Add property");
    add.addEventListener("click", () => {
      const name = inlineEditor("", "property name", (n) => {
        const key = n.replace(/:/g, "").trim();
        if (key && !props.some(([k]) => k === key)) set(key, null);
      }, false);
      name.classList.add("k");
      grid.append(name, h("div", "v"));
      add.remove();
      name.focus();
    });
    card.append(add);
    outer.append(card);

    // The `title:` property is the document title, shown like the PDF does.
    const title = props.find(([k]) => k === "title");
    if (title && isScalar(title[1])) {
      const t = inlineEditor(show(title[1]), "Untitled", (s) => set("title", s || null), true, () => {
        // Blur commits YAML first, so calculate the body offset from the new document.
        const doc = view.state.doc;
        const start = frontmatterRange(doc.toString())?.bodyStart ?? 0;
        const needsLine = start === doc.length && doc.lineAt(start).text.length > 0;
        view.dispatch({
          ...(needsLine ? { changes: { from: start, insert: "\n" } } : {}),
          selection: { anchor: start + (needsLine ? 1 : 0) },
          scrollIntoView: true,
        });
        view.focus();
      });
      t.classList.add("cm-nz-lp-doc-title");
      outer.append(t);
    }
  }

  private chips(items: Scalar[], commit: (next: Scalar[]) => void): HTMLElement {
    const box = h("div", "nz-chips");
    items.forEach((it, i) => {
      const c = h("span", "nz-chip");
      c.dir = "auto";
      c.innerHTML = inlineHtml(show(it));
      hydrateMath(c);
      const x = h("button", "", "×");
      x.addEventListener("click", () => commit(items.filter((_, j) => j !== i)));
      c.append(x);
      box.append(c);
    });
    const inp = h("input", "nz-chip-input");
    inp.placeholder = items.length ? "" : "add…";
    inp.dir = "auto";
    inp.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === ",") && inp.value.trim()) {
        e.preventDefault();
        commit([...items, inp.value.trim().replace(/^#/, "")]);
      } else if (e.key === "Backspace" && !inp.value && items.length) {
        commit(items.slice(0, -1));
      }
    });
    inp.addEventListener("blur", () => inp.value.trim() && commit([...items, inp.value.trim().replace(/^#/, "")]));
    box.append(inp);
    return box;
  }
}
