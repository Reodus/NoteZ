// Shortcut labels. Commands use CodeMirror-style keys ("Mod-Shift-p"); Mod
// runs on Ctrl or Cmd, and is shown as the platform's own key.

export const isMac = typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform);

/** The name of the main modifier on this platform. */
export const modName = isMac ? "Cmd" : "Ctrl";

export function parseKey(spec: string) {
  const cut = spec.endsWith("--") ? spec.length - 2 : spec.lastIndexOf("-");
  const key = spec.endsWith("--") || spec === "-" ? "-" : spec.slice(cut + 1);
  return { key, mods: cut > 0 ? spec.slice(0, cut).split("-") : [] };
}

export function keySpec(e: KeyboardEvent): string | null {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(e.key)) return null;
  const code = e.code.replace(/^Key|^Digit/, "");
  const key = e.key.length === 1 ? (/^[A-Za-z0-9]$/.test(code) ? code.toLowerCase() : e.key.toLowerCase()) : e.key;
  return [e.ctrlKey || e.metaKey ? "Mod" : "", e.altKey ? "Alt" : "", e.shiftKey ? "Shift" : "", key].filter(Boolean).join("-");
}

/** "Mod-Shift-p" → "Ctrl + Shift + P" (or "Cmd + Shift + P" on a Mac). */
export function fmtKey(k?: string, sep = " + "): string | undefined {
  if (!k) return k;
  // "Mod--" is Ctrl and the minus key.
  const { key: last, mods: parts } = parseKey(k);
  const mods = parts.map((p) => (p === "Mod" || (isMac && p === "Ctrl") ? modName : p));
  return [...mods, last.length === 1 ? last.toUpperCase() : last].join(sep);
}

/** Replace "Ctrl+" in a ready-made label with the platform's modifier. */
export function platformKeys(s: string): string {
  return isMac ? s.replace(/\bCtrl(\s*\+)/g, "Cmd$1") : s;
}
