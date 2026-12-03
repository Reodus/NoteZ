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
    // NoteZ resolves everything before the first pipe (including #headings)
    // as the destination. The optional label after the pipe is ordinary prose.
    const targets = Array.from(text.matchAll(/\[\[[^\]|\n]*/g),
      match => ({ from: match.index, to: match.index + match[0].length }));
    const issues = [];
    for (const lint of linter.lint(text, typst ? Language.Typst : Language.Markdown, false, undefined, true, true)) {
      const span = lint.span();
      const from = span.start, to = span.end;
      if (targets.some(target => from < target.to && target.from < to)) {
        span.free();
        lint.free();
        continue;
      }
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
    self.postMessage({ id, issues, targets });
  } catch (err) {
    self.postMessage({ id: data.id, error: String(err) });
  }
};
