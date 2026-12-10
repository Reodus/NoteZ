import { EditorView, WidgetType } from "@codemirror/view";
import { askText } from "../../ui/primitives";
import { t } from "../../core/i18n";
import { inlineComposer } from "../inlineComposer";
import { footnoteDefinitionRange, footnoteText } from "../footnotes";
import { editTechnicalBlock } from "./technicalEditor";
import { action, beginVisualEdit, openPreviewLink } from "./editing";

export class ListMarker extends WidgetType {
  constructor(readonly ordinal?: number, readonly suffix = ".", readonly rtl = false) { super(); }
  eq(other: ListMarker) {
    return other.ordinal === this.ordinal && other.suffix === this.suffix && other.rtl === this.rtl;
  }
  toDOM() {
    const marker = document.createElement("span");
    if (this.ordinal === undefined) {
      marker.className = "cm-nz-lp-bullet";
      marker.textContent = "•";
      return marker;
    }
    marker.className = "cm-nz-lp-number";
    marker.dir = "ltr";
    const number = document.createElement("span");
    number.className = "nz-list-number";
    number.textContent = String(this.ordinal);
    const suffix = document.createElement("span");
    suffix.className = "nz-list-suffix";
    suffix.textContent = this.suffix;
    marker.append(...(this.rtl ? [suffix, number] : [number, suffix]));
    return marker;
  }
  coordsAt(dom: HTMLElement, position: number) {
    const row = dom.closest(".cm-line");
    if (!row) return null;
    const { left, right, top, bottom } = dom.getBoundingClientRect();
    const rtl = getComputedStyle(row).direction === "rtl";
    const x = (position > 0) === rtl ? left : right;
    return { left: x, right: x, top, bottom };
  }
}

export class TaskCheckbox extends WidgetType {
  constructor(readonly checked: boolean, readonly read: boolean) { super(); }
  eq(other: TaskCheckbox) { return other.checked === this.checked && other.read === this.read; }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-nz-lp-check";
    box.setAttribute("aria-label", t("Task list"));
    box.checked = this.checked;
    box.disabled = this.read;
    box.addEventListener("mousedown", event => event.preventDefault());
    box.addEventListener("click", event => {
      event.preventDefault();
      const from = view.posAtDOM(box);
      if (view.state.readOnly || !/^\[[ xX]\]$/.test(view.state.sliceDoc(from, from + 3))) return;
      beginVisualEdit(view, { from, to: from + 3 }).commit(this.checked ? "[ ]" : "[x]");
    });
    return box;
  }
}

export class FootnoteControl extends WidgetType {
  constructor(readonly label: string, readonly number: string, readonly definition: boolean, readonly read: boolean) { super(); }
  eq(other: FootnoteControl) {
    return other.label === this.label && other.number === this.number && other.definition === this.definition && other.read === this.read;
  }
  toDOM(view: EditorView) {
    const marker = document.createElement("sup");
    marker.className = this.definition ? "cm-nz-lp-fn def" : "cm-nz-lp-fn";
    marker.dir = "ltr";
    marker.textContent = this.number;
    if (!this.read) {
      marker.tabIndex = 0;
      marker.setAttribute("role", "button");
      marker.title = t("Edit footnote");
      const open = () => {
        const composer = view.plugin(inlineComposer);
        if (!composer) return;
        const doc = view.state.doc;
        const range = footnoteDefinitionRange(doc, this.label);
        const edit = beginVisualEdit(view, range ?? { from: doc.length, to: doc.length });
        const initial = footnoteText(doc, this.label);
        composer.open({
          anchor: marker,
          kind: "footnote",
          title: t("Edit footnote"),
          placeholder: t("Footnote text"),
          initial: initial ?? "",
          multiline: true,
          cancel: edit.cancel,
          commit: value => {
            if (value === initial) { edit.cancel(); return; }
            const [first, ...continuation] = value.split("\n");
            const definition = [`[^${this.label}]: ${first}`, ...continuation.map(line => line ? "    " + line : "")].join("\n");
            edit.commit(range ? definition : `\n\n${definition}\n`);
          },
        });
      };
      marker.addEventListener("mousedown", event => event.preventDefault());
      marker.addEventListener("click", open);
      marker.addEventListener("keydown", event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        open();
      });
    }
    return marker;
  }
}

export class EmbedReference extends WidgetType {
  constructor(readonly name: string, readonly source: string, readonly read: boolean) { super(); }
  eq(other: EmbedReference) { return other.source === this.source && other.read === this.read; }
  toDOM(view: EditorView) {
    const wrapper = document.createElement("span");
    wrapper.className = "nz-embed-reference";
    const link = document.createElement("span");
    link.className = "cm-nz-lp-link internal embed";
    link.textContent = this.name;
    link.tabIndex = 0;
    link.setAttribute("role", "link");
    const open = (event: Event) => {
      event.stopPropagation();
      view.state.facet(openPreviewLink)[0]?.(this.name);
    };
    link.addEventListener("click", open);
    link.addEventListener("keydown", event => { if (event.key === "Enter") open(event); });
    wrapper.append(link);
    if (!this.read) wrapper.append(action(t("Edit embed"), async () => {
      const from = view.posAtDOM(wrapper);
      const edit = beginVisualEdit(view, { from, to: from + this.source.length });
      const target = await askText(t("Link destination"), this.name);
      if (target && !/[\[\]|\r\n]/.test(target)) {
        const options = this.source.slice(3, -2).split("|").slice(1);
        edit.commit(`![[${[target, ...options].join("|")}]]`);
      } else edit.cancel();
    }));
    return wrapper;
  }
}

export class StaticMark extends WidgetType {
  constructor(readonly tag: "br" | "span", readonly className = "") { super(); }
  eq(other: StaticMark) { return other.tag === this.tag && other.className === this.className; }
  toDOM() {
    const el = document.createElement(this.tag);
    el.className = this.className;
    return el;
  }
}

export class CalloutControl extends WidgetType {
  constructor(readonly icon: string, readonly type: string, readonly title: string, readonly source: string, readonly read: boolean) {
    super();
  }
  eq(other: CalloutControl) { return other.source === this.source && other.read === this.read; }
  toDOM(view: EditorView) {
    const wrapper = document.createElement("span");
    wrapper.className = "cm-nz-callout-icon";
    const icon = document.createElement("b");
    icon.textContent = this.icon;
    wrapper.append(icon, " ", this.title);
    if (this.read) return wrapper;
    wrapper.append(action(t("Edit callout"), async () => {
      const from = view.posAtDOM(wrapper);
      const target = beginVisualEdit(view, { from, to: from + this.source.length });
      const type = await askText(t("Callout type"), this.type);
      if (type === null || !/^\w+$/.test(type.trim())) { target.cancel(); return; }
      const title = await editTechnicalBlock(t("Callout title"), prefixTitle(this.source), { multiline: false, direction: "auto" });
      const prefix = /^(\s*>\s*)\[!\w+\]([+-]?)/.exec(this.source);
      if (title !== null && prefix) target.commit(`${prefix[1]}[!${type.trim()}]${prefix[2]}${title.trim() ? " " + title.trim() : ""}`);
      else target.cancel();
    }));
    return wrapper;
  }
}

function prefixTitle(source: string) {
  return source.replace(/^\s*>\s*\[!\w+\][+-]?\s*/, "");
}
