import { createStore } from "solid-js/store";
import { notify } from "./app";
import { t } from "./i18n";
import { ipc } from "./ipc";
import { ask } from "./native";
import { root } from "./vaultState";

type Draft = { saved: string | null; text: string; conflict: boolean; writing: boolean };
export const [baseDrafts, setBaseDrafts] = createStore<Record<string, Draft>>({});
export const baseDraftKey = (vault: string, path: string) => JSON.stringify([vault, path]);
const pending = new Map<string, Promise<void>>();
const readVersion = new Map<string, number>();
function invalidateRead(key: string) {
  const next = (readVersion.get(key) ?? 0) + 1;
  readVersion.set(key, next);
  return next;
}

export function renameBaseDrafts(vault: string, from: string, to: string) {
  for (const key of Object.keys(baseDrafts)) {
    const [owner, path] = JSON.parse(key) as [string, string];
    if (owner !== vault || (path !== from && !path.startsWith(from + "/"))) continue;
    invalidateRead(key);
    setBaseDrafts(baseDraftKey(vault, to + path.slice(from.length)), { ...baseDrafts[key] });
    setBaseDrafts(key, undefined!);
  }
}

export async function readBaseDraft(vault: string, path: string) {
  const key = baseDraftKey(vault, path);
  if (pending.has(key)) return;
  const request = invalidateRead(key);
  const disk = await ipc.read(path);
  if (root() !== vault || pending.has(key) || readVersion.get(key) !== request) return;
  const draft = baseDrafts[key];
  if (draft && draft.saved === disk) return;
  const dirty = draft && draft.text !== draft.saved;
  setBaseDrafts(key, { saved: disk, text: dirty ? draft.text : disk, conflict: !!dirty && draft.text !== disk, writing: false });
}

export function editBaseDraft(key: string, text: string) {
  setBaseDrafts(key, "text", text);
}

export function revertBaseDraft(key: string) {
  setBaseDrafts(key, { text: baseDrafts[key]?.saved ?? "", conflict: false });
}

export function saveBaseDraft(vault: string, path: string, text: string) {
  const key = baseDraftKey(vault, path);
  const existing = pending.get(key);
  if (existing) return existing;
  invalidateRead(key);
  const expected = baseDrafts[key]?.saved;
  if (expected == null) return Promise.reject(new Error(t("The database source has not loaded.")));
  editBaseDraft(key, text);
  const operation = (async () => {
    if (baseDrafts[key].conflict && !await ask(t("This database changed on disk. Keep your draft and overwrite the disk version?"), {
      title: t("Save database"), okLabel: t("Keep my edits"), cancelLabel: t("Cancel"), kind: "warning",
    })) throw new Error(t("Database draft was kept."));
    if (root() !== vault) throw new Error(t("The vault changed before the write could be saved."));
    await ipc.writeIfUnchanged(path, text, vault, expected);
    setBaseDrafts(key, { saved: text, conflict: false });
  })();
  pending.set(key, operation);
  setBaseDrafts(key, "writing", true);
  return operation.finally(() => {
    pending.delete(key);
    setBaseDrafts(key, "writing", false);
    void readBaseDraft(vault, path).catch(() => {});
  });
}

export async function closeBaseDrafts(vault: string | null, only?: string) {
  if (!vault) return true;
  for (const key of Object.keys(baseDrafts)) {
    const [owner, path] = JSON.parse(key) as [string, string];
    if (owner !== vault || (only !== undefined && path !== only && !path.startsWith(only + "/"))) continue;
    await pending.get(key)?.catch(() => {});
    while (baseDrafts[key].text !== baseDrafts[key].saved) {
      const save = await ask(t("Save the database draft for {path}?", { path }), {
        title: t("Unsaved changes"), okLabel: t("Save"), cancelLabel: t("More options…"),
      });
      if (save) {
        try { await saveBaseDraft(vault, path, baseDrafts[key].text); } catch (e) {
          notify(String(e), "error");
          return false;
        }
      } else {
        const discard = await ask(t("Discard the database draft for {path}?", { path }), {
          title: t("Unsaved changes"), okLabel: t("Discard"), cancelLabel: t("Cancel"), kind: "warning",
        });
        if (!discard) return false;
        revertBaseDraft(key);
      }
    }
  }
  return true;
}
