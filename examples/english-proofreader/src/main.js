export default {
  async onload(api) {
    const read = name => api.vault.read(".notez/plugins/english-proofreader/" + name);
    const [module, binary, script, sentence] = await Promise.all(["harper.js", "engine.txt", "check-worker.js", "sentence.js"].map(read));
    const makeUrl = source => URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const sentenceUrl = makeUrl(sentence);
    let sentenceOptions, aiSentenceOptions;
    try { ({ sentenceOptions, aiSentenceOptions } = await import(sentenceUrl)); }
    finally { URL.revokeObjectURL(sentenceUrl); }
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
    const { ViewPlugin, Decoration, hoverTooltip, EditorView, showPanel } = api.editor.cm.view;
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
          view.dispatch({ effects: results.of({ issues: data.issues, targets: data.targets, marks }) });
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
    function selectionPanel(view) {
      const dom = document.createElement("section");
      dom.dir = "ltr";
      dom.className = "nz-sentence-review";
      dom.setAttribute("aria-label", "Sentence suggestions");
      let controller, timer;
      function cancel() { clearTimeout(timer); controller?.abort(); }
      function render() {
        cancel();
        dom.replaceChildren();
        const { state } = view;
        const { from, to } = state.selection.main;
        const text = state.sliceDoc(from, to);
        const heading = document.createElement("strong");
        heading.textContent = "Sentence suggestions";
        dom.append(heading);
        const data = state.field(diagnostics);
        if (!data) { dom.append(" · Checking…"); return; }
        const overlapsTarget = data.targets.some(t => from < t.to && t.from < to);
        let plain = !overlapsTarget && !/[\[\]<>#`*_{}=$|\\]/.test(text);
        if (plain) api.editor.cm.language.syntaxTree(state).iterate({ from, to, enter(node) {
          if (/Code|URL|LinkDestination|String|Comment|ProcessingInstruction/.test(node.name)) plain = false;
        } });
        const options = sentenceOptions(text, from, data.issues, plain);
        function appendOption(parent, option) {
          const row = document.createElement("div");
          const label = document.createElement("b");
          label.textContent = option.label;
          const preview = document.createElement("p");
          preview.textContent = option.text;
          const reason = document.createElement("small");
          reason.textContent = option.reason;
          reason.dir = "auto";
          row.append(label, preview, reason);
          if (editable(state)) {
            const apply = document.createElement("button");
            apply.className = "btn small";
            apply.textContent = "Apply";
            apply.onclick = () => {
              const now = view.state;
              if (!editable(now) || now.doc !== state.doc || !now.selection.eq(state.selection)) return;
              view.dispatch({ changes: { from, to, insert: option.text }, selection: { anchor: from + option.text.length }, userEvent: "input.complete" });
              view.focus();
            };
            row.append(apply);
          }
          parent.append(row);
        }
        if (plain) {
          const ai = document.createElement("section");
          ai.className = "nz-ai-review";
          dom.append(ai);
          ai.textContent = "Reviewing with local AI…";
          const request = controller = new AbortController();
          timer = setTimeout(async () => {
            try {
              const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120000)]);
              const proposals = await aiSentenceOptions(text, signal, document.documentElement.lang);
              if (request.signal.aborted) return;
              ai.replaceChildren();
              if (!proposals.length) ai.textContent = "AI · No further changes suggested.";
              for (const option of proposals) appendOption(ai, option);
            } catch (error) {
              if (request.signal.aborted) return;
              ai.textContent = error instanceof TypeError ? "AI unavailable. Start Ollama locally with Gemma 4." :
                error.name === "TimeoutError" ? "AI review timed out." : "AI unavailable. " + error.message;
              const retry = document.createElement("button");
              retry.textContent = "Retry";
              retry.className = "btn small";
              retry.onclick = render;
              ai.append(retry);
            }
          }, 550);
        }
        if (!plain && !options.length) dom.append(" · No suggested changes.");
        for (const option of options) appendOption(dom, option);
      }
      render();
      return { dom, destroy: cancel, update(u) {
        if (u.selectionSet || u.docChanged || u.startState.field(diagnostics) !== u.state.field(diagnostics) || editable(u.startState) !== editable(u.state)) render();
      } };
    }
    const review = showPanel.compute(["selection", "doc"], state => {
      const { from, to } = state.selection.main;
      if (state.selection.ranges.length !== 1 || to - from > 1000 || to === from) return null;
      const text = state.sliceDoc(from, to);
      return !text.includes("\n") && /[A-Za-z]+\s+\S/.test(text) ? selectionPanel : null;
    });
    api.editor.registerExtension([diagnostics, checker, tooltip, review, EditorView.baseTheme({
      ".nz-english-issue": { textDecoration: "underline wavy #d6a300", textUnderlineOffset: "3px" },
      ".nz-english-tip": { maxWidth: "32em", padding: "8px 12px", whiteSpace: "normal", textAlign: "left" },
      ".nz-english-tip button": { display: "block", marginTop: "5px", cursor: "pointer" },
      ".nz-sentence-review": { padding: "8px 12px", backgroundColor: "var(--surface)", color: "var(--fg)", fontFamily: "var(--font-ui)", textAlign: "left", maxHeight: "min(32vh, 230px)", overflow: "auto" },
      ".nz-sentence-review > div, .nz-ai-review > div": { padding: "6px 0", borderTop: "1px solid var(--border)", marginTop: "5px" },
      ".nz-sentence-review p": { margin: "3px 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
      ".nz-sentence-review small": { color: "var(--fg-muted)" },
      ".nz-sentence-review button": { marginInlineStart: "8px" }
    })]);
  }
};
