// Optional edits with deliberately narrow meanings. No network or language model.
const shorter = new Map([
  ["in order to", "to"], ["due to the fact that", "because"],
  ["at this point in time", "now"], ["in the event that", "if"],
  ["in spite of the fact that", "although"], ["each and every", "every"],
]);
const contractions = new Map([
  ["I am", "I'm"], ["we are", "we're"], ["they are", "they're"], ["you are", "you're"],
  ["do not", "don't"], ["does not", "doesn't"],
  ["did not", "didn't"], ["cannot", "can't"], ["will not", "won't"],
  ["is not", "isn't"], ["are not", "aren't"], ["was not", "wasn't"], ["were not", "weren't"],
]);
function replacements(pairs) {
  const words = new Map(Array.from(pairs, ([a, b]) => [a.toLowerCase(), b]));
  const pattern = new RegExp("\\b(?:" + [...words.keys()].join("|").replaceAll("'", "['’]") + ")\\b", "gi");
  return text => text.replace(pattern, (match, offset) => {
    const replacement = words.get(match.toLowerCase().replaceAll("’", "'"));
    // Don't contract an auxiliary at the end of a clause ("Yes, I am.").
    if (pairs === contractions && !/^\s+[A-Za-z]/.test(text.slice(offset + match.length))) return match;
    if (match.length > 1 && match === match.toUpperCase()) return replacement.toUpperCase();
    return /^[A-Z]/.test(match) ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;
  });
}
const simplify = replacements(shorter);
const contract = replacements(contractions);
const expand = replacements(new Map([...contractions].map(([a, b]) => [b, a])));

export function sentenceOptions(text, from, issues, allowStyle) {
  const inside = issues.filter(i => i.from >= from && i.to <= from + text.length && i.choices.length)
    .sort((a, b) => a.from - b.from || b.to - a.to);
  let cursor = 0, corrected = "";
  const reasons = new Set();
  for (const issue of inside) {
    if (issue.from - from < cursor) continue;
    corrected += text.slice(cursor, issue.from - from) + issue.choices[0];
    cursor = issue.to - from;
    reasons.add(issue.message);
  }
  corrected += text.slice(cursor);
  const options = [];
  if (corrected !== text) options.push({ label: "Grammar & spelling", text: corrected, reason: [...reasons].join(" ") });
  if (allowStyle) {
    for (const [label, rewrite, reason] of [
      ["More concise", simplify, "Shortens a wordy phrase while keeping its meaning."],
      ["Conversational", contract, "Uses contractions for a more conversational tone."],
      ["Full forms", expand, "Spells out contractions for a less conversational tone."],
    ]) {
      const revised = rewrite(corrected);
      if (revised !== corrected && revised !== text) options.push({ label, text: revised, reason });
    }
  }
  return options;
}
