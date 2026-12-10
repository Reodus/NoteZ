import { Facet } from "@codemirror/state";
import { app } from "../core/app";
import { ipc } from "../core/ipc";

const renderable = new Set([
  "chart", "plot", "flow", "flowchart", "diagram", "fletcher", "mindmap", "timeline",
  "draw", "cetz", "math", "latex", "tex",
]);

export const previewsEnabled = Facet.define<boolean, boolean>({ combine: values => values.at(-1) ?? true });
export const darkFacet = Facet.define<boolean, boolean>({ combine: values => values.at(-1) ?? false });

export function blockPreviews(enabled: boolean, dark: boolean) {
  return [previewsEnabled.of(enabled), darkFacet.of(dark)];
}

export function canRender(language: string) {
  return renderable.has(language) || !!app.blocks.get(language)?.preview;
}

const drawings = new Map<string, Promise<string>>();
export function renderBlock(language: string, code: string, dark: boolean) {
  const key = JSON.stringify([language, code, dark]);
  const cached = drawings.get(key);
  if (cached) return cached;
  const renderer = app.blocks.get(language)?.preview;
  const drawing = Promise.resolve().then(() => renderer ? renderer(code, { dark }) : ipc.renderBlock(language, code));
  drawings.set(key, drawing);
  if (drawings.size > 300) drawings.delete(drawings.keys().next().value!);
  return drawing;
}

export function clearPreviewCache() { drawings.clear(); }
