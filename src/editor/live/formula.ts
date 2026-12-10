import type { EditorView } from "@codemirror/view";
import { t } from "../../core/i18n";
import { inlineComposer } from "../inlineComposer";
import { loadKatex } from "../previewInlineHtml";

export async function renderFormula(tex: string, display: boolean, reportErrors = false) {
  const katex = await loadKatex();
  return katex.renderToString(tex, { displayMode: display, throwOnError: reportErrors, output: "html" });
}

export function composeFormula(view: EditorView, options: {
  anchor: number | HTMLElement;
  initial: string;
  display: boolean;
  commit: (tex: string) => void;
  cancel: () => void;
  showPreview?: (html: string) => void;
  preview?: (tex: string) => Promise<string>;
}) {
  const composer = view.plugin(inlineComposer);
  if (!composer) {
    options.cancel();
    return;
  }
  composer.open({
    ...options,
    kind: "formula",
    title: t("Edit formula"),
    placeholder: t("LaTeX formula"),
    multiline: options.display,
    preview: options.preview ?? (tex => renderFormula(tex, options.display, true)),
  });
}
