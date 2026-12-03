# English proofreader

An optional NoteZ vault plugin that checks English spelling and grammar while editing Markdown and Typst notes. It runs Harper in a local worker and keeps note contents on the device.

1. Run `python build.py` in this folder with Python 3.8 or later. This downloads and verifies harper.js 3.2.0. Only this build step needs internet access.
2. Copy the resulting `dist/english-proofreader` folder into `.notez/plugins/` in your vault.
3. Open the vault and enable **English proofreader** in **Settings → Plugins**.

Try typing **She ate a apple for lunch.** Pause, hover over the yellow underline under **a**, and click **an**. Undo restores the original text. The engine uses American English.

Select a single-line English sentence to open **Sentence suggestions** below the editor. For example, select **I am writing in order to explain the change.** The panel previews a shorter version and a conversational version, with a reason for each. Click **Apply** to replace the selection in one undoable edit. The offline style rules offer alternatives when they recognize a phrase. Selections of up to 1,000 UTF-16 code units are supported.

Wiki link destinations are protected, including heading fragments and embedded note targets. Read-only mode keeps explanations and previews visible. To run the regression tests after building, run `node --test test.mjs` with Node.js 22 or later.

### AI sentence suggestions

With [Ollama](https://ollama.com/) running on your machine, install the local model once with `ollama pull gemma4`. Select a plain English sentence and pause briefly. **AI** suggestions appear above the quick rule-based edits, with a preview and a reason for each change. Review the proposed meaning before clicking **Apply**. Changing the selection cancels its pending review.

The plugin contacts Ollama at `127.0.0.1:11434` and sends only the selected sentence to the chat endpoint. It checks that Gemma 4 is installed locally and rejects cloud aliases. After installing the model, inference works offline. Without Ollama, Harper and the instant style rules still work.

Harper is distributed under the Apache License 2.0. Its license is included in the generated plugin.
