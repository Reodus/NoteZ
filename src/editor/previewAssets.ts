import { fileSrc } from "../core/native";
import { ipc } from "../core/ipc";
import { root as vaultRoot, state } from "../core/vaultState";

const resolved = new Map<string, Promise<string | null>>();

export function resolveImage(src: string, from?: string): Promise<string | null> {
  if (/^(https?:|data:)/.test(src)) return Promise.resolve(src);
  const vault = vaultRoot();
  if (!vault) return Promise.resolve(null);
  const note = from ?? state.active ?? "";
  const key = `${vault}\0${note}\0${src}`;
  let p = resolved.get(key);
  if (!p) {
    p = ipc.resolveAsset(note, src.split(/[?#]/)[0])
      .then((abs) => (abs && vaultRoot() === vault ? fileSrc(abs) : null))
      .catch(() => null)
      .then((u) => {
        if (!u) resolved.delete(key); // retry later (file may appear)
        return u;
      });
    resolved.set(key, p);
    if (resolved.size > 400) resolved.delete(resolved.keys().next().value!);
  }
  return p;
}

export const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|bmp|avif)$/i;

export function hydrateImages(root: HTMLElement, from?: string) {
  root.querySelectorAll<HTMLImageElement>(from === undefined ? "img[data-src]" : "img[data-src], img[src]").forEach((img) => {
    const src = img.dataset.src ?? img.getAttribute("src")!;
    img.onerror = () => {
      const missing = document.createElement("span");
      missing.className = "cm-nz-lp-image missing";
      missing.textContent = `🖼 ${src}`;
      if (img.dataset.cellSource !== undefined) {
        missing.dataset.cellSource = img.dataset.cellSource;
        missing.contentEditable = "false";
      }
      img.replaceWith(missing);
    };
    resolveImage(src, from).then((u) => (u ? (img.src = u) : img.onerror?.(new Event("error"))));
  });
}
