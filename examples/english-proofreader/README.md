# English proofreader

An optional NoteZ vault plugin that checks English spelling and grammar while editing Markdown and Typst notes. It runs Harper in a local worker and keeps note contents on the device.

1. Run `python build.py` in this folder with Python 3.8 or later. This downloads and verifies harper.js 3.2.0. Only this build step needs internet access.
2. Copy the resulting `dist/english-proofreader` folder into `.notez/plugins/` in your vault.
3. Open the vault and enable **English proofreader** in **Settings → Plugins**.

Try typing **She ate a apple for lunch.** Pause, hover over the yellow underline under **a**, and click **an**. Undo restores the original text. The engine uses American English.

Harper is distributed under the Apache License 2.0. Its license is included in the generated plugin.
