export default {
  async onload(api) {
    const read = name => api.vault.read(".notez/plugins/english-proofreader/" + name);
    const [module, binary, script] = await Promise.all(["harper.js", "engine.txt", "check-worker.js"].map(read));
    const makeUrl = source => URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const moduleUrl = makeUrl(module), workerUrl = makeUrl(script);
    const worker = new Worker(workerUrl, { type: "module" });
    this.onunload = () => {
      worker.terminate();
      URL.revokeObjectURL(moduleUrl);
      URL.revokeObjectURL(workerUrl);
    };
    let notified = false;
    const report = message => {
      if (!notified) api.ui.notify("English proofreader: " + message, "error");
      notified = true;
    };
    worker.onerror = e => report(e.message);
    worker.onmessage = e => { if (e.data.error) report(e.data.error); };
    worker.postMessage({ moduleUrl, binary });

    const { StateEffect, StateField } = api.editor.cm.state;
    const { ViewPlugin, Decoration, hoverTooltip, EditorView } = api.editor.cm.view;
    const editable = state => !state.readOnly && state.facet(EditorView.editable);
    const results = StateEffect.define();
    const diagnostics = StateField.define({
      create: () => null,
      update(current, tr) {
        for (const effect of tr.effects) if (effect.is(results)) return effect.value;
        return tr.docChanged ? null : current;
      },
      provide: field => EditorView.decorations.from(field, data => data?.marks ?? Decoration.none)
    });
    let nextId = 0;
    const checker = ViewPlugin.fromClass(class {
      constructor(view) {
        this.view = view;
        this.receive = ({ data }) => {
          if (data.id !== this.id || !data.issues || this.doc !== view.state.doc) return;
          const mark = Decoration.mark({ class: "nz-english-issue" });
          const marks = Decoration.set(data.issues.map(i => mark.range(i.from, i.to)), true);
          view.dispatch({ effects: results.of({ issues: data.issues, marks }) });
        };
        worker.addEventListener("message", this.receive);
        this.schedule();
      }
      schedule() {
        clearTimeout(this.timer);
        this.id = ++nextId;
        this.doc = this.view.state.doc;
        this.timer = setTimeout(() => {
          worker.postMessage({ id: this.id, text: this.doc.toString(), typst: /\.typ$/i.test(api.notes.active()?.path ?? "") });
        }, 500);
      }
      update(update) {
        if (update.docChanged) this.schedule();
      }
      destroy() {
        clearTimeout(this.timer);
        worker.removeEventListener("message", this.receive);
      }
    });
    const tooltip = hoverTooltip((view, pos, side) => {
      const issue = view.state.field(diagnostics)?.issues.find(i =>
        (pos > i.from || pos === i.from && side >= 0) && (pos < i.to || pos === i.to && side <= 0));
      if (!issue) return null;
      const doc = view.state.doc;
      return { pos: issue.from, end: issue.to, above: true, create() {
        const dom = document.createElement("div");
        dom.className = "nz-english-tip";
        dom.dir = "ltr";
        const render = () => {
          dom.textContent = issue.message;
          if (!editable(view.state)) return;
          for (const choice of issue.choices) {
            const button = document.createElement("button");
            button.textContent = choice || "Remove";
            button.onclick = () => {
              if (editable(view.state) && view.state.doc === doc) view.dispatch({ changes: { from: issue.from, to: issue.to, insert: choice } });
              view.focus();
            };
            dom.append(button);
          }
        };
        render();
        return { dom, update(u) { if (editable(u.startState) !== editable(u.state)) render(); } };
      } };
    }, { hoverTime: 250 });
    api.editor.registerExtension([diagnostics, checker, tooltip, EditorView.baseTheme({
      ".nz-english-issue": { textDecoration: "underline wavy #d6a300", textUnderlineOffset: "3px" },
      ".nz-english-tip": { maxWidth: "32em", padding: "8px 12px", whiteSpace: "normal", textAlign: "left" },
      ".nz-english-tip button": { display: "block", marginTop: "5px", cursor: "pointer" }
    })]);
  }
};
