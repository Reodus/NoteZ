// The plugin supplies a local module URL and a bundled WASM data URL.
let engine;
self.onmessage = async ({ data }) => {
  try {
    if (data.moduleUrl) {
      engine = (async () => {
        const { createBinaryModuleFromUrl, Language, SuggestionKind } = await import(data.moduleUrl);
        const binary = createBinaryModuleFromUrl(data.binary, "full");
        await binary.setup();
        return { linter: await binary.createLinter(), Language, SuggestionKind };
      })();
      await engine;
      return;
    }
    const { linter, Language, SuggestionKind } = await engine;
    const { text, id, typst } = data;
    // Harper spans count Unicode scalar values. CodeMirror positions count UTF-16 units.
    const offsets = [0];
    for (const c of text) offsets.push(offsets[offsets.length - 1] + c.length);
    const issues = [];
    for (const lint of linter.lint(text, typst ? Language.Typst : Language.Markdown, false, undefined, true, true)) {
      const span = lint.span();
      const from = offsets[span.start], to = offsets[span.end];
      const original = text.slice(from, to);
      const choices = lint.suggestions().map(s => {
        const value = s.get_replacement_text();
        const replacement = s.kind() === SuggestionKind.InsertAfter ? original + value : value;
        s.free();
        return replacement;
      });
      let message = lint.message();
      if (/^[aA]n?$/.test(original) && choices.some(s => /^(a|an)$/i.test(s))) {
        message += ' Use “an” before a vowel sound and “a” before a consonant sound.';
      }
      if (to > from) issues.push({ from, to, message, choices });
      span.free();
      lint.free();
    }
    self.postMessage({ id, issues });
  } catch (err) {
    self.postMessage({ id: data.id, error: String(err) });
  }
};
