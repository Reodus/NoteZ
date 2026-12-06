// Paste or drop files into a note: images (from disk or the clipboard, e.g.
// a screenshot) are copied into the vault's attachment folder and linked.
import { EditorView, ViewPlugin } from "@codemirror/view";
import { pathForFile } from "../core/native";
import { ipc } from "../core/ipc";
import { notify } from "../core/app";
import { registerSaveParticipant } from "../core/saveParticipants";
import { applyText } from "../core/blocks";
import { mapUnchangedRange } from "../core/textChange";
import { prefs, state, root } from "../core/store";
import { formatDate } from "../plugins/templates";
import { linkTo } from "../ui/fileMenu";

import { t } from "../core/i18n";
const IMAGE = /\.(png|jpe?g|gif|svg|webp|bmp|avif)$/i;

/** Vault folder for new attachments of `note` (prefs.attachmentMode). */
export function attachmentDir(note: string | null): string {
  const noteDir = note && note.includes("/") ? note.slice(0, note.lastIndexOf("/")) : "";
  const folder = (prefs.attachmentFolder ?? "attachments").trim().replace(/^\/+|\/+$/g, "");
  switch (prefs.attachmentMode) {
    case "root":
      return "";
    case "same":
      return noteDir;
    case "subfolder":
      return [noteDir, folder.replace(/^\.\/?/, "") || "attachments"].filter(Boolean).join("/");
    default:
      // Old-style "./x" still means "next to the note".
      if (folder.startsWith(".")) return [noteDir, folder.replace(/^\.\/?/, "")].filter(Boolean).join("/");
      return folder;
  }
}

/** File name for a pasted image that has no name of its own. */
export function pastedName(note: string | null, ext: string): string {
  const base = note ? note.slice(note.lastIndexOf("/") + 1).replace(/\.(md|typ)$/i, "") : "";
  const name = (prefs.attachmentName || "Pasted image {{date:YYYYMMDDHHmmss}}")
    .replace(/\{\{date(?::([^}]*))?\}\}/g, (_, f) => formatDate(new Date(), f || "YYYY-MM-DD"))
    .replace(/\{\{note\}\}/g, base)
    .replace(/[\\/:*?"<>|]/g, "-")
    .trim();
  return `${name || "Pasted image " + stamp()}.${ext}`;
}

export function linkFor(path: string, typst: boolean): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (typst) return IMAGE.test(path) ? `#image("/${path}")` : `#link("/${path}")[${name}]`;
  const url = encodeURI(path);
  return IMAGE.test(path) ? `![](${url})` : `[${name}](${url})`;
}

const stamp = () => formatDate(new Date(), "YYYYMMDDHHmmss");

async function bytesB64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Copy `files` into the vault's attachment folder; returns the links to insert. */
async function saveFiles(files: File[], note: string, vault: string): Promise<string[]> {
  const dir = attachmentDir(note);
  const links: string[] = [];
  for (const f of files) {
    try {
      if (root() !== vault) break;
      const src = pathForFile(f);
      const ext = (f.type.split("/")[1] ?? "png").replace("jpeg", "jpg").replace("svg+xml", "svg");
      const data = src ? null : await bytesB64(f);
      if (root() !== vault) break;
      const saved = src
        ? await ipc.importAttachment(src, dir)
        : await ipc.saveAttachment(f.name && f.name !== "image.png" ? f.name : pastedName(note, ext), data!, dir);
      links.push(linkFor(saved, !!note?.endsWith(".typ")));
    } catch (e) {
      notify(t("Could not add {x}: {error}", { x: f.name || "file", error: e }), "error");
    }
  }
  return links;
}

/** Store `files` in the vault and insert links at `pos`. */
export function insertAttachments(view: EditorView, files: File[], from: number, to: number,
  replacement: (links: string[], selected: string) => string) {
  const note = state.active, vault = root();
  const buffer = note ? state.buffers[note] : undefined;
  if (!note || !vault || !buffer) return;
  const before = view.state.doc.toString();
  const selected = before.slice(from, to);
  const operation = (async () => {
    const links = await saveFiles(files, note, vault);
    if (!links.length) return;
    const current = buffer.content.replace(/\r\n?/g, "\n");
    const range = root() === vault && state.buffers[note] === buffer &&
      !(state.active === note && view.state.readOnly) && mapUnchangedRange(before, current, from, to);
    if (!range) {
      notify(t("Attachment saved, but its insertion point changed."), "error", {
        label: t("Copy link"), run: () => navigator.clipboard.writeText(links.join("\n")),
      }, 0);
      return;
    }
    const next = current.slice(0, range.from) + replacement(links, selected) + current.slice(range.to);
    applyText(note, buffer.content.includes("\r\n") ? next.replace(/\n/g, "\r\n") : next, "input.paste");
  })();
  const unregister = registerSaveParticipant(() => operation);
  void operation.finally(unregister).catch(e => notify(String(e), "error"));
}

const attachmentTarget = ViewPlugin.define(view => {
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true };
  const clear = () => view.dom.classList.remove("nz-attachment-target");
  view.dom.addEventListener("dragover", ev => {
    view.dom.classList.toggle("nz-attachment-target", !!ev.dataTransfer?.types.includes("Files"));
  }, options);
  view.dom.addEventListener("dragleave", ev => {
    if (!view.dom.contains(ev.relatedTarget as Node | null)) clear();
  }, options);
  view.dom.addEventListener("drop", clear, options);
  window.addEventListener("blur", clear, options);
  return { destroy() { controller.abort(); clear(); } };
});

export const attachmentDrop = [attachmentTarget, EditorView.domEventHandlers({
  paste(e, view) {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return false;
    e.preventDefault();
    const { from, to } = view.state.selection.main;
    insertAttachments(view, files, from, to, (links) => links.join("\n"));
    return true;
  },
  drop(e, view) {
    // A file dragged from the file tree: link or embed it.
    const vaultPath = e.dataTransfer?.getData("text/notez-path");
    if (vaultPath) {
      e.preventDefault();
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head;
      const insert = state.active?.endsWith(".typ") ? linkFor(vaultPath, true) : linkTo(vaultPath);
      view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length } });
      view.focus();
      return true;
    }
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length) return false;
    e.preventDefault();
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head;
    insertAttachments(view, files, pos, pos, (links) => links.join("\n"));
    return true;
  },
})];
