import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { t } from "../core/i18n";

type Anchor = number | HTMLElement;

interface ComposerOptions {
  anchor: Anchor;
  kind: "formula" | "footnote";
  title: string;
  placeholder: string;
  initial?: string;
  multiline: boolean;
  commit: (body: string) => void;
  cancel?: () => void;
  preview?: (body: string) => Promise<string>;
  showPreview?: (html: string) => void;
}

class InlineComposer {
  private close: (() => void) | undefined;

  constructor(readonly view: EditorView) {}

  open(options: ComposerOptions) {
    this.close?.();
    const view = this.view;
    const listeners = new AbortController();
    const { signal } = listeners;
    const popup = document.createElement("form");
    popup.className = `nz-inline-composer nz-${options.kind}-compose`;
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-label", options.title);
    const input = document.createElement("textarea");
    input.dir = options.kind === "formula" ? "ltr" : "auto";
    input.rows = 2;
    input.value = options.initial ?? "";
    input.placeholder = options.placeholder;
    input.setAttribute("aria-label", options.placeholder);
    const done = document.createElement("button");
    done.type = "submit";
    done.className = "nz-composer-done";
    done.textContent = t("Done");
    done.setAttribute("aria-keyshortcuts", "Enter");
    const editor = document.createElement("div");
    editor.className = "nz-composer-row";
    editor.append(input, done);
    const feedback = document.createElement("div");
    feedback.className = "nz-composer-error";
    feedback.setAttribute("role", "status");
    popup.append(editor, feedback);
    const preview = document.createElement("div");
    preview.className = "nz-composer-preview";
    if (options.preview && !options.showPreview) popup.append(preview);
    document.body.append(popup);

    let frame = 0;
    let validation = 0;
    let validated = "";
    const finish = (focus: boolean, cancel: boolean) => {
      listeners.abort();
      cancelAnimationFrame(frame);
      popup.remove();
      this.close = undefined;
      // A view update can dismiss a draft. Let it finish before discarding
      // the tracked edit range, which dispatches its own transaction.
      if (cancel) queueMicrotask(() => options.cancel?.());
      if (focus && view.dom.isConnected) view.focus();
    };
    this.close = () => finish(false, true);

    const place = () => {
      frame = 0;
      const bounds = view.scrollDOM.getBoundingClientRect();
      const anchor = options.anchor;
      if (typeof anchor !== "number" && !anchor.isConnected) {
        finish(false, true);
        return;
      }
      const target = typeof anchor === "number" ? view.coordsAtPos(anchor, -1) ?? bounds : anchor.getBoundingClientRect();
      const gap = 6;
      const left = Math.max(bounds.left, 0) + gap;
      const right = Math.min(bounds.right, window.innerWidth) - gap;
      const top = Math.max(bounds.top, 0) + gap;
      const bottom = Math.min(bounds.bottom, window.innerHeight) - gap;
      if (target.bottom < top - gap || target.top > bottom + gap) {
        finish(false, true);
        return;
      }
      popup.style.maxWidth = `${Math.max(0, right - left)}px`;
      popup.style.maxHeight = `${Math.max(0, bottom - top)}px`;
      const { width, height } = popup.getBoundingClientRect();
      const x = Math.max(left, Math.min(target.left, right - width));
      const y = target.bottom + gap + height <= bottom ? target.bottom + gap : target.top - gap - height;
      popup.style.left = `${x}px`;
      popup.style.top = `${Math.max(top, Math.min(y, bottom - height))}px`;
      if (!popup.classList.contains("visible")) {
        popup.classList.add("visible");
        input.focus({ preventScroll: true });
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };

    const refresh = async () => {
      const request = ++validation;
      const body = input.value.trim();
      done.disabled = !body || !!options.preview;
      feedback.textContent = "";
      if (!body || !options.preview) {
        preview.replaceChildren();
        schedule();
        return;
      }
      try {
        if (!options.multiline && body.includes("\n")) throw new Error(t("Inline formulas use one line."));
        const html = await options.preview(body);
        if (signal.aborted || request !== validation) return;
        if (options.showPreview) options.showPreview(html);
        else preview.innerHTML = html;
        validated = body;
        done.disabled = false;
      } catch (error) {
        if (signal.aborted || request !== validation) return;
        feedback.textContent = error instanceof Error ? error.message : String(error);
        preview.replaceChildren();
      }
      schedule();
    };
    const submit = () => {
      const body = input.value.trim();
      if (!body || done.disabled || options.preview && validated !== body) return;
      finish(false, false);
      options.commit(body);
      if (view.dom.isConnected) view.focus();
    };
    popup.addEventListener("submit", event => {
      event.preventDefault();
      submit();
    }, { signal });
    input.addEventListener("input", () => void refresh(), { signal });
    popup.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(true, true);
      } else if (event.target === input && event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.shiftKey && options.multiline) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.shiftKey) submit();
      }
    }, { signal });
    document.addEventListener("pointerdown", event => {
      if (!popup.contains(event.target as Node)) finish(false, true);
    }, { signal, capture: true });
    view.scrollDOM.addEventListener("scroll", schedule, { signal, passive: true });
    window.addEventListener("resize", schedule, { signal });
    void refresh();
    schedule();
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.selectionSet || update.transactions.some(tr => tr.reconfigured)) this.close?.();
  }

  destroy() {
    this.close?.();
  }
}

export const inlineComposer = ViewPlugin.fromClass(InlineComposer);
