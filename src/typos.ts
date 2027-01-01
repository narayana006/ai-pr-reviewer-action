/**
 * Spots settings in `.ai-review.md` that were probably mistyped.
 *
 * A bullet with an unknown key is legitimate prose ("- Note: ..."), so it can
 * not be an error. But `- path: src/**` would silently become part of the
 * description and leave the rule applying to every file, so keys that are close
 * to a real setting are worth a warning.
 */

/** Wrong names that are further from the right one than a typo, or closer to a wrong one. */
const ALIASES = new Map([["include", "paths"], ["includes", "paths"]]);

/** Number of inserted, deleted, replaced or swapped neighbouring characters between two words. */
export function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) rows[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      }
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/** The setting an unknown key was probably meant to be, or undefined when it looks like prose. */
export function suggestKey(key: string, known: Iterable<string>): string | undefined {
  // "new_file" and "New file" are the same mistake: a wrong separator.
  const normal = key.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const alias = ALIASES.get(normal);
  if (alias !== undefined) return alias;
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of known) {
    const distance = editDistance(normal, candidate);
    // Two slips in a short word make it a different word.
    const allowed = candidate.length <= 6 ? 1 : 2;
    if (distance <= allowed && distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}
