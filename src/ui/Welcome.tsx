import { For, Show } from "solid-js";
import { openDialog as pickFolder } from "../core/native";
import { FolderOpen, FolderPlus, Clock, X, FileText, Sparkles, Languages, PenTool } from "lucide-solid";
import { prefs, setPrefs, openVault } from "../core/store";
import { ipc } from "../core/ipc";
import { notify } from "../core/app";
import { ask, inspectPath } from "../core/native";

/** First note of a new vault: shows mixed scripts, a chart and the Help docs. */
const WELCOME_NOTE = `---
title: Welcome to NoteZ
theme: default
---

# Getting started

This is your first note. Format text with the toolbar or by typing Markdown, type \`/\` for the insert menu, and use **Export PDF** to typeset it.

Write in any language — each paragraph picks its own direction and font:

- English, Français, Español, Deutsch
- العربية · فارسی · اردو
- 中文 · 日本語 · 한국어
- हिन्दी · বাংলা · ไทย · Русский · Ελληνικά

Open **Help** (F1) for the full guide: Markdown syntax, themes, languages and more.

\`\`\`chart
type: bar
title: A sample chart
data:
  Mon: 4
  Tue: 7
  Wed: 5
\`\`\`
`;
import { Logo } from "./Logo";

import { t, tn } from "../core/i18n";
export async function chooseVault() {
  const picked = await pickFolder({ directory: true, title: t("Open vault folder") });
  if (typeof picked === "string") await openVault(picked);
}

async function createVault() {
  const picked = await pickFolder({ directory: true, title: t("Choose an (empty) folder for the new vault") });
  if (typeof picked !== "string") return;
  try {
    const { entries } = await inspectPath(picked, null, true);
    // A folder that already has files is opened as it is, without a welcome note — say so first.
    if (entries) {
      const ok = await ask(
        tn(entries, "This folder is not empty ({n} item). Open it as a vault as it is? No welcome note is added.", "This folder is not empty ({n} items). Open it as a vault as it is? No welcome note is added."),
        { title: t("Create vault"), kind: "warning", okLabel: t("Open as vault"), cancelLabel: t("Cancel") },
      );
      if (!ok) return;
    } else {
      await ipc.openVault(picked);
      if ((await inspectPath(picked, null, true)).entries !== 0) throw new Error(t("The folder is no longer empty."));
      await ipc.createNote("Welcome.md");
      await ipc.write(
        "Welcome.md",
        WELCOME_NOTE,
      );
    }
  } catch (e) {
    notify(String(e), "error");
    return;
  }
  await openVault(picked);
}

export default function Welcome() {
  const name = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
  return (
    <div class="welcome">
      <div class="welcome-glow" />
      <div class="welcome-card">
        <div class="welcome-brand">
          <Logo size={56} />
          <div>
            <h1>NoteZ</h1>
            <p>{t("Notes in Markdown & Typst · any language, any script · beautiful PDFs")}</p>
          </div>
        </div>

        <div class="welcome-actions">
          <button class="big-action" onClick={chooseVault}>
            <FolderOpen size={22} />
            <span>
              <b>{t("Open vault")}</b>
              <small>{t("Use an existing folder of notes (works with Obsidian vaults)")}</small>
            </span>
          </button>
          <button class="big-action" onClick={createVault}>
            <FolderPlus size={22} />
            <span>
              <b>{t("Create vault")}</b>
              <small>{t("Start fresh in a new folder with a welcome note")}</small>
            </span>
          </button>
        </div>

        <Show when={prefs.recentVaults.length}>
          <div class="recent">
            <h3>
              <Clock size={14} /> {t("Recent")}
            </h3>
            <For each={prefs.recentVaults}>
              {(p) => (
                <div class="recent-item">
                  <button class="recent-open" onClick={() => openVault(p)} title={p}>
                    <FileText size={16} />
                    <span class="recent-name" dir="auto">{name(p)}</span>
                    <span class="recent-path">{p}</span>
                  </button>
                  <button
                    class="icon-btn small"
                    title={t("Remove from list")}
                    aria-label={t("Remove from list")}
                    onClick={() => {
                      setPrefs("recentVaults", (r) => r.filter((x) => x !== p));
                    }}
                  >
                    <X size={14} />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <div class="welcome-features">
          <span><Languages size={15} /> {t("Every language & script, LTR and RTL")}</span>
          <span><Sparkles size={15} /> {t("Typst-powered PDF")}</span>
          <span><PenTool size={15} /> {t("Charts & diagrams")}</span>
        </div>
      </div>
    </div>
  );
}
