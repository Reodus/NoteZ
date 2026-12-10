import { EditorView, WidgetType } from "@codemirror/view";
import { notify } from "../../core/app";
import { t } from "../../core/i18n";
import { ipc } from "../../core/ipc";
import { root, state } from "../../core/vaultState";
import { pushLayer, askText, openMenuAt, type MenuItem } from "../../ui/primitives";
import { markdownImages } from "../imageSyntax";
import { resolveImage } from "../previewAssets";
import { action, beginVisualEdit, showSource } from "./editing";

const imageSizes = new Map<string, { width: number; height: number } | null>();
function rememberSize(key: string, size: { width: number; height: number } | null) {
  imageSizes.delete(key);
  imageSizes.set(key, size);
  if (imageSizes.size > 256) imageSizes.delete(imageSizes.keys().next().value!);
}

function showImage(url: string, caption: string, view: EditorView) {
  const box = document.createElement("div");
  box.className = "nz-lightbox";
  box.tabIndex = -1;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", caption || t("Image"));
  const image = new Image();
  image.src = url;
  image.alt = caption;
  box.append(image);
  if (caption) {
    const label = document.createElement("span");
    label.className = "nz-lightbox-caption";
    label.textContent = caption;
    box.append(label);
  }
  const close = () => {
    pop();
    box.remove();
    view.focus();
  };
  const pop = pushLayer(close, true);
  box.addEventListener("click", close);
  document.body.append(box);
  box.focus();
}

function imageMarkdown(caption: string, width: string | null, destination: string) {
  const alt = caption.replace(/[\\\[\]|]/g, "\\$&");
  return `![${alt}${width ? `|${width}` : ""}](<${destination}>)`;
}

async function vaultImageDestination(note: string, url: string, vault: string | null) {
  const resolved = await ipc.resolveAsset(note, url);
  if (!vault || !resolved) return null;
  const prefix = vault.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  const path = resolved.replace(/\\/g, "/");
  if (!path.startsWith(prefix)) return null;
  return "/" + path.slice(prefix.length).split("/").map(encodeURIComponent).join("/");
}

export class RenderedImage extends WidgetType {
  constructor(readonly src: string, readonly caption: string, readonly width: string | null,
    readonly source: string, readonly read: boolean, readonly selected: boolean) { super(); }

  eq(other: RenderedImage) {
    return other.source === this.source && other.read === this.read && other.selected === this.selected;
  }

  toDOM(view: EditorView) {
    const outer = document.createElement("span");
    outer.className = `cm-nz-lp-image${this.read ? " read" : this.selected ? " selected" : ""}`;
    const frame = document.createElement("span");
    frame.className = "cm-nz-img-frame";
    const image = new Image();
    image.alt = this.caption;
    const note = state.active ?? "";
    const vault = root();
    const key = JSON.stringify([vault, note, this.src]);
    const size = imageSizes.get(key);
    if (size) { image.width = size.width; image.height = size.height; }
    if (this.width) image.style.width = `${this.width}px`;
    let url: string | null = null;
    image.onload = () => {
      if (!image.naturalHeight) return;
      const cap = parseFloat(getComputedStyle(image).maxHeight);
      const scale = Number.isFinite(cap) ? Math.min(1, cap / image.naturalHeight) : 1;
      rememberSize(key, { width: image.naturalWidth * scale, height: image.naturalHeight * scale });
      if (outer.isConnected) view.requestMeasure();
    };
    let placeholder: Text | null = null;
    const missing = () => {
      url = null;
      if (placeholder) return;
      rememberSize(key, null);
      outer.classList.add("missing");
      placeholder = document.createTextNode(`🖼 ${this.caption || this.src}`);
      image.replaceWith(placeholder);
      if (outer.isConnected) view.requestMeasure();
    };
    image.onerror = missing;
    const zoom = () => { if (url) showImage(url, this.caption, view); };
    image.setAttribute("role", "button");
    image.setAttribute("aria-label", this.caption ? `${t("Zoom")}: ${this.caption}` : t("Zoom"));
    image.tabIndex = 0;
    image.addEventListener("click", zoom);
    image.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      zoom();
    });
    frame.append(image);
    outer.append(frame);
    if (size === null) missing();
    void resolveImage(this.src, note).then(result => {
      if (!result) { missing(); return; }
      url = result;
      if (placeholder) {
        placeholder.replaceWith(image);
        placeholder = null;
        outer.classList.remove("missing");
      }
      image.src = result;
    });

    const caption = document.createElement("span");
    caption.className = "cm-nz-lp-caption";
    caption.dir = "auto";
    caption.textContent = this.caption;
    if (this.caption) outer.append(caption);

    if (this.read) return outer;

    const footer = document.createElement("span");
    footer.className = "nz-image-footer";
    outer.append(footer);
    const range = () => {
      if (!outer.isConnected) return null;
      const from = view.posAtDOM(outer);
      const to = from + this.source.length;
      return view.state.sliceDoc(from, to) === this.source ? { from, to } : null;
    };
    const wiki = this.source.startsWith("![[");
    const markdown = markdownImages(this.source)[0];
    const originalDestination = !wiki && markdown ? this.source.slice(this.source.search(/(?<!\\)\]\(/) + 2, -1) : "";
    const commitImage = async (target: ReturnType<typeof beginVisualEdit>, text: string, width: string | null, replacement?: string) => {
      try {
        if (!replacement && wiki && !text) {
          target.commit(`![[${this.src}${width ? `|${width}` : ""}]]`);
          return;
        }
        if (!replacement && originalDestination) {
          const alt = text.replace(/[\\\[\]|]/g, "\\$&");
          target.commit(`![${alt}${width ? `|${width}` : ""}](${originalDestination})`);
          return;
        }
        const destination = replacement || await vaultImageDestination(note, this.src, vault);
        if (!destination) throw new Error(t("Image could not be resolved"));
        target.commit(imageMarkdown(text, width, destination));
      } catch (error) {
        target.cancel();
        notify(String(error), "error");
      }
    };
    const editCaption = (button: HTMLButtonElement) => {
      const source = range();
      if (!source || outer.querySelector(".nz-caption-input")) return;
      const target = beginVisualEdit(view, source);
      const input = document.createElement("input");
      input.className = "input nz-caption-input";
      input.dir = "auto";
      input.setAttribute("aria-label", t("Image caption"));
      input.value = this.caption;
      if (caption.isConnected) caption.replaceWith(input);
      else footer.before(input);
      let finished = false;
      const finish = (commit: boolean) => {
        if (finished) return;
        finished = true;
        if (this.caption) input.replaceWith(caption);
        else input.remove();
        if (commit) void commitImage(target, input.value.trim(), this.width);
        else target.cancel();
      };
      input.addEventListener("keydown", event => {
        if (event.isComposing || event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        finish(event.key === "Enter");
        if (button.isConnected) button.focus();
      });
      input.addEventListener("blur", () => finish(false));
      input.focus();
      input.select();
      view.requestMeasure();
    };
    const menu = action("⋯", button => {
      const bounds = button.getBoundingClientRect();
      const items: MenuItem[] = [
        { label: t(this.caption ? "Edit caption" : "Add caption"), run: () => editCaption(button) },
        { label: t("Zoom"), run: zoom },
        { label: t("Resize…"), run: async () => {
          const r = range();
          if (!r) return;
          const target = beginVisualEdit(view, r);
          const width = await askText(t("Image width in pixels"), this.width ?? "");
          if (width !== null && /^\d+(?:\.\d+)?$/.test(width) && Number(width) > 0) await commitImage(target, this.caption, width);
          else target.cancel();
        } },
        { label: t("Replace image"), run: async () => {
          const r = range();
          if (!r) return;
          const target = beginVisualEdit(view, r);
          const replacement = await askText(t("Image path or URL"), this.src);
          if (replacement && !/[<>\r\n]/.test(replacement)) await commitImage(target, this.caption, this.width, replacement);
          else target.cancel();
        } },
        { label: t("Select image"), run: () => {
          const r = range();
          if (!r) return;
          view.dispatch({ selection: { anchor: r.from, head: r.to } });
          view.focus();
        } },
        { label: t("Show source"), run: () => {
          const r = range();
          if (r) showSource(view, r.from);
        } },
      ];
      openMenuAt(bounds.left, bounds.bottom + 4, items, button);
    });
    menu.classList.add("nz-image-options");
    menu.title = t("Image options");
    menu.setAttribute("aria-label", menu.title);
    menu.setAttribute("aria-haspopup", "menu");
    footer.append(menu);
    return outer;
  }

  ignoreEvent() { return true; }
}

export class EmbeddedPdf extends WidgetType {
  constructor(readonly file: string, readonly page: string | null, readonly width: string | null, readonly height: string | null, readonly read: boolean) { super(); }
  eq(other: EmbeddedPdf) {
    return other.file === this.file && other.page === this.page && other.width === this.width && other.height === this.height && other.read === this.read;
  }
  toDOM(view: EditorView) {
    const wrapper = document.createElement("span");
    wrapper.className = "cm-nz-lp-pdf";
    const bar = document.createElement("span");
    bar.className = "cm-nz-lp-pdf-bar";
    bar.textContent = `📄 ${this.file.split("/").pop()}${this.page ? ` · ${this.page}` : ""}`;
    if (!this.read) bar.append(action(t("Show source"), () => showSource(view, view.posAtDOM(wrapper))));
    const frame = document.createElement("iframe");
    if (this.width) wrapper.style.width = `${this.width}px`;
    frame.style.height = `${this.height ?? (this.width ? Math.round(Number(this.width) * 1.35) : 560)}px`;
    frame.title = this.file;
    wrapper.append(bar, frame);
    void resolveImage(this.file).then(url => {
      if (url) frame.src = url + (this.page ? `#page=${this.page}` : "");
      else frame.replaceWith(document.createTextNode(`📄 ${this.file}`));
    });
    return wrapper;
  }
}
