import { parseDocument, isMap } from "yaml";
import { t } from "../../core/i18n";
import { loadKatex } from "../previewInlineHtml";

export async function renderFormula(tex: string, display: boolean, reportErrors = false) {
  const katex = await loadKatex();
  return katex.renderToString(tex, { displayMode: display, throwOnError: reportErrors, output: "html" });
}

function label(field: HTMLElement, name: string) {
  const wrapper = document.createElement("label");
  wrapper.className = "nz-technical-field";
  wrapper.append(name, field);
  return wrapper;
}

function chartFields(form: HTMLElement, source: string): (() => string) | null {
  const doc = parseDocument(source);
  if (doc.errors.length || !isMap(doc.contents)) return null;
  const rawType = doc.get("type");
  const rawTitle = doc.get("title");
  const type = document.createElement("select");
  type.className = "input";
  const types = new Set(["bar", "column", "hbar", "line", "area", "scatter", "pie", "donut"]);
  if (typeof rawType === "string") types.add(rawType);
  for (const value of types) type.add(new Option(value, value));
  type.value = String(rawType ?? "bar");
  const title = document.createElement("input");
  title.className = "input";
  title.dir = "auto";
  title.value = String(rawTitle ?? "");
  form.append(label(type, t("Chart type")), label(title, t("Title")));

  const data = doc.get("data");
  const pairs = data && isMap(data) ? Object.entries(data.toJSON()) : [];
  const simpleData = (!data && !doc.has("series") && !doc.has("values") && !doc.has("x") && !doc.has("y")) ||
    (isMap(data) && pairs.every(([, value]) => typeof value === "number"));
  const rows: { name: HTMLInputElement; value: HTMLInputElement; originalName: string; originalValue: string }[] = [];
  if (simpleData) {
    const grid = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = t("Chart data");
    grid.append(legend);
    const addRow = (initialName: string, initialValue: string) => {
      const row = document.createElement("div");
      const name = document.createElement("input");
      const value = document.createElement("input");
      name.className = value.className = "input";
      name.value = initialName;
      name.dir = "auto";
      name.setAttribute("aria-label", t("Label"));
      value.value = initialValue;
      value.type = "number";
      value.step = "any";
      value.setAttribute("aria-label", t("Value"));
      row.append(name, value);
      grid.insertBefore(row, add);
      rows.push({ name, value, originalName: initialName, originalValue: initialValue });
    };
    const add = document.createElement("button");
    add.type = "button";
    add.className = "btn";
    add.textContent = t("Add row");
    add.addEventListener("click", () => addRow("", ""));
    grid.append(add);
    for (const [name, value] of pairs) addRow(name, String(value));
    if (!pairs.length) addRow("", "");
    form.append(grid);
  } else {
    const dataSource = document.createElement("textarea");
    dataSource.className = "input";
    dataSource.rows = 6;
    dataSource.dir = "ltr";
    const keys = ["data", "series", "labels", "values", "x", "y"];
    const dataDoc = parseDocument("{}");
    for (const key of keys) if (doc.has(key)) dataDoc.set(key, doc.get(key, true));
    const initial = dataDoc.toString();
    dataSource.value = initial;
    form.append(label(dataSource, t("Chart data")));
    return () => {
      const next = doc.clone();
      if (type.value !== String(rawType ?? "bar")) next.set("type", type.value);
      if (title.value !== String(rawTitle ?? "")) next.set("title", title.value);
      if (dataSource.value !== initial) {
        const edited = parseDocument(dataSource.value);
        if (edited.errors.length) throw edited.errors[0];
        if (!isMap(edited.contents)) throw new Error(t("Expected chart data fields"));
        for (const key of keys) {
          if (edited.has(key)) next.set(key, edited.get(key, true));
          else next.delete(key);
        }
      }
      return next.toString().trimEnd() === doc.toString().trimEnd() ? source : next.toString().trimEnd();
    };
  }
  return () => {
    const changed = rows.some(row => row.name.value !== row.originalName || row.value.value !== row.originalValue);
    const titleChanged = title.value !== String(rawTitle ?? "");
    const typeChanged = type.value !== String(rawType ?? "bar");
    if (!changed && !titleChanged && !typeChanged) return source;
    const next = doc.clone();
    if (typeChanged) next.set("type", type.value);
    if (titleChanged) next.set("title", title.value);
    if (changed) for (const row of rows) {
      if (row.originalName && row.originalName !== row.name.value.trim()) next.deleteIn(["data", row.originalName]);
      const name = row.name.value.trim();
      if (!name) continue;
      if (!row.value.value || !Number.isFinite(Number(row.value.value))) throw new Error(t("Enter a number for every label"));
      if (!next.has("data")) next.set("data", {});
      if (name !== row.originalName || row.value.value !== row.originalValue) next.setIn(["data", name], Number(row.value.value));
    }
    return next.toString().trimEnd();
  };
}

export function editTechnicalBlock(title: string, source: string, options: {
  multiline?: boolean;
  direction?: "auto" | "ltr";
  chart?: boolean;
  preview?: (source: string) => Promise<string>;
} = {}): Promise<string | null> {
  return new Promise(resolve => {
    const dialog = document.createElement("dialog");
    dialog.className = "nz-technical-dialog";
    const heading = document.createElement("h2");
    heading.textContent = title;
    dialog.setAttribute("aria-label", title);
    const form = document.createElement("form");
    const chart = options.chart ? chartFields(form, source) : null;
    const input = options.multiline === false ? document.createElement("input") : document.createElement("textarea");
    input.className = "input";
    input.dir = options.direction ?? "ltr";
    input.value = source;
    if (!chart) form.append(label(input, t("Content")));
    const read = chart ?? (() => input.value);
    const feedback = document.createElement("div");
    feedback.className = "nz-technical-feedback";
    feedback.setAttribute("aria-live", "polite");
    const preview = document.createElement("div");
    preview.className = "nz-technical-preview";
    const buttons = document.createElement("footer");
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn";
    cancel.textContent = t("Cancel");
    const apply = document.createElement("button");
    apply.type = "submit";
    apply.className = "btn primary";
    apply.textContent = t("Apply");
    buttons.append(cancel, apply);
    form.append(feedback, preview, buttons);
    dialog.append(heading, form);
    let timer = 0;
    let version = 0;
    let closed = false;
    const close = (value: string | null) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    const check = async (value: string) => options.preview ? options.preview(value) : "";
    function schedulePreview() {
      clearTimeout(timer);
      const request = ++version;
      timer = window.setTimeout(async () => {
        try {
          const html = await check(read());
          if (request !== version || closed) return;
          feedback.textContent = "";
          preview.innerHTML = html;
        } catch (error) {
          if (request !== version || closed) return;
          feedback.textContent = String(error);
          preview.replaceChildren();
        }
      }, 150);
    }
    cancel.addEventListener("click", () => close(null));
    dialog.addEventListener("cancel", event => { event.preventDefault(); close(null); });
    form.addEventListener("input", schedulePreview);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const request = version;
      try {
        const value = read();
        await check(value);
        if (request === version) close(value);
      } catch (error) {
        if (request === version) feedback.textContent = String(error);
      }
    });
    document.body.append(dialog);
    dialog.showModal();
    if (!chart) input.focus();
    schedulePreview();
  });
}
