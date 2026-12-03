// The plugin supplies a local module URL and a bundled WASM data URL.
let engine;

// SplitWords can mask SpellCheck at the same span. Ask for unsuppressed
// diagnostics only on the ambiguous token, not on the entire note again.
function competingSpelling(word, linter, language, replaceKind) {
  let best;
  for (const lint of linter.lint(word, language, false, undefined, false, false)) {
    if (lint.lint_kind() === "Spelling" && lint.get_problem_text() === word) {
      const suggestions = lint.suggestions();
      if (suggestions[0]?.kind() === replaceKind) best = suggestions[0].get_replacement_text();
      for (const suggestion of suggestions) suggestion.free();
    }
    lint.free();
  }
  if (!best || !/^[a-z]+$/i.test(best)) return null;
  const typed = word.toLowerCase();
  const candidate = best.toLowerCase();
  // A trailing keystroke or doubled letter is stronger evidence than an
  // arbitrary substitution. Otherwise leave Harper's missing-space fix first.
  for (let i = 0; i < typed.length; i++) {
    if (i !== typed.length - 1 && typed[i] !== typed[i + 1]) continue;
    if (typed.slice(0, i) + typed.slice(i + 1) === candidate) {
      return { word: word === word.toUpperCase() ? best.toUpperCase() : best, extra: word[i] };
    }
  }
  return null;
}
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
    const spellings = new Map();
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
      if (lint.lint_kind() === "Typo" && /^[a-z]{3,48}$/i.test(original) &&
          choices.length && choices.every(c => c.includes(" ") && c.replaceAll(" ", "").toLowerCase() === original.toLowerCase())) {
        if (!spellings.has(original)) spellings.set(original, competingSpelling(original, linter, Language.Plain, SuggestionKind.Replace));
        const spelling = spellings.get(original);
        if (spelling) {
          choices.unshift(spelling.word);
          message = `Did you mean “${spelling.word}”? Removing the extra “${spelling.extra}” gives this spelling.`;
        }
      }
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
