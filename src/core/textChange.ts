/** Replace the differing middle so editor offsets outside the edit can be mapped. */
export function textChange(before: string, after: string) {
  let from = 0;
  while (from < before.length && from < after.length && before[from] === after[from]) from++;
  let suffix = 0;
  while (suffix < before.length - from && suffix < after.length - from && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  return { from, to: before.length - suffix, insert: after.slice(from, after.length - suffix) };
}

/** Rebase a range only if the differing span did not touch it. */
export function mapUnchangedRange(before: string, after: string, from: number, to: number) {
  if (before === after) return { from, to };
  const change = textChange(before, after);
  if (change.to <= from) {
    const shift = change.insert.length - (change.to - change.from);
    return { from: from + shift, to: to + shift };
  }
  if (change.from >= to) return { from, to };
  return null;
}
