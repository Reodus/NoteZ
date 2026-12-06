import { markdownLanguage } from "@codemirror/lang-markdown";
import type { Text } from "@codemirror/state";

type Range = { from: number; to: number };
const cache = new WeakMap<Text, { code: Range[]; comments: Range[] }>();

export function markdownRanges(doc: Text) {
  const cached = cache.get(doc);
  if (cached) return cached;
  const source = doc.toString();
  const code: Range[] = [];
  markdownLanguage.parser.parse(source).iterate({
    enter(node) {
      if (!/^(FencedCode|CodeBlock|InlineCode)$/.test(node.name)) return;
      code.push({ from: node.from, to: node.to });
      return false;
    },
  });
  const comments: Range[] = [];
  let start: number | undefined, i = 0;
  for (const match of source.matchAll(/(?<!\\)%%/g)) {
    const from = match.index;
    while (code[i] && code[i].to <= from) i++;
    if (start === undefined && code[i] && code[i].from <= from) continue;
    if (start === undefined) start = from;
    else {
      comments.push({ from: start, to: from + 2 });
      start = undefined;
    }
  }
  const result = { code, comments };
  cache.set(doc, result);
  return result;
}
