import { syntaxTree } from "@codemirror/language";
import { StateField, type Range, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { t } from "../../core/i18n";
import { ipc } from "../../core/ipc";
import { state } from "../../core/vaultState";
import { frontmatterRange } from "../../core/frontmatter";
import { explicitDirAt, markdownDivs } from "../dirrules";
import { markdownRanges } from "../markdownComments";
import { holdDecorations, released } from "../pointer";
import { PropertiesWidget } from "../properties";
import { TableWidget } from "../tables";
import { canRender, darkFacet, previewsEnabled, renderBlock } from "../widgets";
import { action, beginVisualEdit, showSource } from "./editing";
import { UnclosedFormattingBlock } from "./formattingBlocks";
import { editTechnicalBlock } from "./technicalEditor";
import { composeFormula, renderFormula } from "./formula";

export class Formula extends WidgetType {
  constructor(readonly tex: string, readonly source: string, readonly display: boolean, readonly read: boolean, readonly block = false) { super(); }
  eq(other: Formula) {
    return other.source === this.source && other.display === this.display && other.block === this.block && other.read === this.read;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement(this.block ? "div" : "span");
    wrap.className = this.block ? "cm-nz-lp-mathblock" : this.display ? "cm-nz-lp-math display" : "cm-nz-lp-math";
    wrap.dir = "ltr";
    const math = document.createElement("span");
    math.textContent = this.tex;
    wrap.append(math);
    const original = renderFormula(this.tex, this.display);
    let draft = 0;
    const paint = (html: string) => {
      math.innerHTML = html;
      if (wrap.isConnected) view.requestMeasure();
    };
    void original.then(html => { if (!draft) paint(html); }).catch(() => {});
    if (!this.read) formulaTrigger(wrap, () => {
      const from = view.posAtDOM(wrap);
      if (view.state.sliceDoc(from, from + this.source.length) !== this.source) return;
      const target = beginVisualEdit(view, { from, to: from + this.source.length });
      const current = ++draft;
      const restore = () => {
        void original.then(html => { if (draft === current && wrap.isConnected) paint(html); }).catch(() => {});
      };
      composeFormula(view, {
        anchor: wrap,
        initial: this.tex,
        display: this.display,
        showPreview: paint,
        cancel: () => { target.cancel(); restore(); },
        commit: next => {
          if (next === this.tex) target.cancel();
          else {
            const marker = this.display ? "$$" : "$";
            target.commit(this.block || next.includes("\n") ? `$$\n${next}\n$$` : `${marker}${next}${marker}`);
          }
          restore();
        },
      });
    });
    return wrap;
  }
}

function formulaTrigger(element: HTMLElement, open: () => void) {
  element.classList.add("nz-editable-formula");
  element.tabIndex = 0;
  element.setAttribute("role", "button");
  element.setAttribute("aria-haspopup", "dialog");
  element.setAttribute("aria-label", t("Edit formula"));
  element.addEventListener("mousedown", event => {
    if (event.button === 0) event.preventDefault();
  });
  element.addEventListener("click", open);
  element.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    open();
  });
}

type Fence = { language: string; code: string; source: string; bodyStart: number; bodyEnd: number; empty: boolean; open: string; closed: boolean };

class CodeBlock extends WidgetType {
  private dispose?: () => void;
  private destroyed = false;
  constructor(readonly fence: Fence, readonly draw: boolean, readonly dark: boolean, readonly read: boolean) { super(); }
  eq(other: CodeBlock) {
    return other.fence.source === this.fence.source && other.draw === this.draw && other.dark === this.dark && other.read === this.read;
  }
  get estimatedHeight() { return this.draw ? 180 : 24; }
  destroy() { this.destroyed = true; this.dispose?.(); }

  toDOM(view: EditorView) {
    const { language, code, source, bodyStart, bodyEnd, empty, open, closed } = this.fence;
    const data = language === "base" || language === "query";
    const formula = this.draw && ["math", "latex", "tex"].includes(language);
    const outer = document.createElement("div");
    outer.className = this.draw ? "cm-nz-block-outer" : "nz-live-code-header";
    const card = document.createElement("div");
    card.className = this.draw ? "cm-nz-block-preview" : "nz-live-code-card";
    const header = document.createElement("div");
    header.className = "nz-live-block-tools";
    const badge = document.createElement("span");
    badge.className = "cm-nz-block-tag";
    badge.textContent = language || t("Code block");
    header.append(badge);
    card.append(header);
    outer.append(card);
    const body = document.createElement("div");
    body.className = "cm-nz-block-body";
    card.append(body);

    const target = () => {
      if (!outer.isConnected) return null;
      const from = view.posAtDOM(outer);
      if (view.state.sliceDoc(from, from + source.length) !== source) return null;
      return beginVisualEdit(view, { from, to: from + source.length });
    };
    const replaceCode = (next: string) => {
      // Keep the original fence and its info string. A longer delimiter is
      // necessary if the edited program contains a matching fence line.
      const line = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(open);
      if (!line) return source.slice(0, bodyStart) + (empty ? "\n" : "") + next + source.slice(bodyEnd);
      let length = line[2].length;
      for (const text of next.split("\n")) {
        const fence = /^\s*(`{3,}|~{3,})\s*$/.exec(text);
        if (fence?.[1][0] === line[2][0]) length = Math.max(length, fence[1].length + 1);
      }
      const marker = line[2][0].repeat(length);
      if (length !== line[2].length || !closed) return `${line[1]}${marker}${line[3]}\n${next}\n${line[1]}${marker}`;
      return source.slice(0, bodyStart) + (empty ? "\n" : "") + next + source.slice(bodyEnd);
    };

    const paint = (html: string) => {
      body.classList.remove("cm-nz-block-error");
      body.innerHTML = html;
      if (outer.isConnected) view.requestMeasure();
    };
    const paintError = (error: unknown) => {
      body.classList.add("cm-nz-block-error");
      body.textContent = String(error);
      if (outer.isConnected) view.requestMeasure();
    };
    let formulaDraft = 0;
    if (formula && !this.read) {
      const original = () => renderBlock(language, code, this.dark);
      formulaTrigger(card, () => {
        const edit = target();
        if (!edit) return;
        const current = ++formulaDraft;
        const restore = () => {
          const stillCurrent = () => formulaDraft === current && body.isConnected;
          void original().then(html => {
            if (stillCurrent()) paint(html);
          }, error => {
            if (stillCurrent()) paintError(error);
          });
        };
        composeFormula(view, {
          anchor: card,
          initial: code,
          display: true,
          preview: value => renderBlock(language, value, this.dark),
          showPreview: paint,
          cancel: () => { edit.cancel(); restore(); },
          commit: next => {
            if (next === code) edit.cancel();
            else edit.commit(replaceCode(next));
            restore();
          },
        });
      });
    } else if (!this.read) {
      const host = state.active;
      header.append(action(t("Edit block"), async () => {
        const edit = target();
        if (!edit) return;
        const next = await editTechnicalBlock(language || t("Code block"), code, {
          chart: language === "chart" || language === "plot",
          preview: data ? async value => {
            const results = language === "query" ? await ipc.queryBlock(value, host) :
              await ipc.baseQuery(value, null, host);
            if (results.errors.length) throw new Error(results.errors.join("\n"));
            const list = document.createElement("ul");
            for (const row of results.rows.slice(0, 8)) {
              const item = document.createElement("li");
              item.textContent = row.path;
              list.append(item);
            }
            return list.outerHTML;
          } : this.draw ? value => renderBlock(language, value, this.dark) : undefined,
        });
        if (next === null || next === code) edit.cancel();
        else edit.commit(replaceCode(next));
      }), action(t("Show source"), () => showSource(view, view.posAtDOM(outer))));
    }

    if (!this.draw) return outer;
    if (data) {
      const note = state.active;
      void import("../../ui/BaseView").then(module => {
        if (this.destroyed) return;
        this.dispose = module.mountBase(body, {
          kind: language, src: code, thisPath: note, embedded: true, readOnly: this.read,
          onSrc: language === "base" && !this.read ? next => target()?.commit(replaceCode(next.trimEnd())) : undefined,
        });
      });
    } else {
      body.textContent = t("Rendering…");
      void renderBlock(language, code, this.dark).then(html => {
        if (!this.destroyed && !formulaDraft) paint(html);
      }, error => {
        if (!this.destroyed && !formulaDraft) paintError(error);
      });
    }
    return outer;
  }
}

class NestedFenceLabel extends WidgetType {
  constructor(readonly name: string, readonly read: boolean) { super(); }
  eq(other: NestedFenceLabel) { return other.name === this.name && other.read === this.read; }
  toDOM(view: EditorView) {
    const label = document.createElement("span");
    label.className = "nz-live-nested-fence";
    label.textContent = this.name || t("Code block");
    if (!this.read) label.append(action(t("Show source"), () => showSource(view, view.posAtDOM(label))));
    return label;
  }
}

class FenceEnd extends WidgetType {
  get estimatedHeight() { return 16; }
  toDOM() {
    const end = document.createElement("div");
    end.className = "nz-live-code-end";
    return end;
  }
}

function build(state: EditorState) {
  const doc = state.doc;
  const result: Range<Decoration>[] = [];
  const add = (from: number, to: number, widget?: WidgetType) => {
    result.push(Decoration.replace({ block: true, widget }).range(from, to));
  };
  const tree = syntaxTree(state);
  const fm = frontmatterRange(doc.toString());
  const metadataEnd = fm ? doc.lineAt(fm.to).to : -1;
  if (fm) add(0, metadataEnd, new PropertiesWidget(doc.sliceString(0, metadataEnd), state.readOnly));

  tree.iterate({
    enter(node) {
      if (node.to <= metadataEnd) return false;
      if (node.from <= metadataEnd) return;
      const first = doc.lineAt(node.from);
      const last = doc.lineAt(node.to);
      if (node.name === "Table") {
        const prefixes: string[] = [];
        for (let row = node.node.firstChild; row; row = row.nextSibling) {
          if (!/^Table(?:Header|Delimiter|Row)$/.test(row.name)) continue;
          const line = doc.lineAt(row.from);
          prefixes[line.number - first.number] = doc.sliceString(line.from, row.from);
        }
        add(first.from, last.to, new TableWidget(doc.sliceString(first.from, last.to),
          explicitDirAt(doc, first.number), state.readOnly, prefixes));
        return false;
      }
      if (node.name !== "FencedCode") return;
      const open = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(first.text);
      if (!open) {
        // A quoted or listed fence starts after its Markdown container prefix.
        // Leave that prefix's layout intact and replace only the fence syntax.
        const marks = node.node.getChildren("CodeMark");
        const marker = marks[0];
        if (!marker || first.number === last.number) return false;
        const info = node.node.getChild("CodeInfo");
        const language = info ? doc.sliceString(info.from, info.to).trim() : "";
        result.push(Decoration.replace({ widget: new NestedFenceLabel(language, state.readOnly) }).range(marker.from, first.to));
        for (const quote of node.node.getChildren("QuoteMark")) {
          const to = doc.sliceString(quote.to, quote.to + 1) === " " ? quote.to + 1 : quote.to;
          result.push(Decoration.replace({}).range(quote.from, to));
        }
        if (marks.length > 1) result.push(Decoration.replace({}).range(marks[1].from, last.to));
        return false;
      }
      const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(last.text);
      const closed = last.number > first.number && !!closing &&
        closing[1][0] === open[1][0] && closing[1].length >= open[1].length;
      const from = first.to < doc.length ? first.to + 1 : first.to;
      const to = Math.max(from, closed ? last.from - 1 : last.to);
      const language = (open[2] || "").toLowerCase();
      const draw = state.facet(previewsEnabled) && (canRender(language) || language === "base" || language === "query");
      const code = doc.sliceString(from, to);
      const source = doc.sliceString(first.from, last.to);
      const fence = { language, code, source, bodyStart: from - first.from, bodyEnd: to - first.from, open: first.text, closed, empty: closed && last.number === first.number + 1 };
      // An empty fence has no newline between its two delimiters to preserve as a suffix.
      if (fence.empty) fence.bodyStart = fence.bodyEnd = first.to - first.from;
      if (draw && closed) {
        add(first.from, last.to, new CodeBlock(fence, true, state.facet(darkFacet), state.readOnly));
      } else if (last.number > first.number) {
        add(first.from, first.to, new CodeBlock(fence, false, state.facet(darkFacet), state.readOnly));
        if (closed) add(last.from, last.to, new FenceEnd());
      }
      return false;
    },
  });

  for (const { from, to } of markdownRanges(doc).comments) {
    const first = doc.lineAt(from);
    const last = doc.lineAt(to);
    if (first.from <= metadataEnd || first.number === last.number || doc.sliceString(first.from, from).trim() ||
        doc.sliceString(to, last.to).trim()) continue;
    add(first.from, last.to);
  }

  let opening: number | null = null;
  for (let number = 1; number <= doc.lines; number++) {
    const line = doc.line(number);
    if (line.from <= metadataEnd) continue;
    const text = line.text.trim();
    if (!text.startsWith("$$") && !text.endsWith("$$")) continue;
    if (result.some(range => line.from >= range.from && line.from <= range.to)) { opening = null; continue; }
    if (opening === null) {
      if (text.startsWith("$$") && (text.length === 2 || !text.endsWith("$$"))) opening = number;
    } else if (text.endsWith("$$")) {
      const first = doc.line(opening);
      const source = doc.sliceString(first.from, line.to);
      add(first.from, line.to, new Formula(source.trim().slice(2, -2).trim(), source, true, state.readOnly, true));
      opening = null;
    }
  }
  for (const [number, block] of markdownDivs(doc).markers) {
    const line = doc.line(number);
    if (result.some(range => range.from <= line.from && range.to >= line.to)) continue;
    const warning = block?.open === number && block.close === null ? new UnclosedFormattingBlock(state.readOnly) : undefined;
    add(line.from, line.to, warning);
  }
  return Decoration.set(result, true);
}

export const renderedBlocks = StateField.define({
  create: build,
  update(value, tr) {
    if (holdDecorations(tr)) return value;
    return tr.docChanged || tr.reconfigured || released(tr) || syntaxTree(tr.startState) !== syntaxTree(tr.state) ? build(tr.state) : value;
  },
  provide: field => EditorView.decorations.from(field),
});
