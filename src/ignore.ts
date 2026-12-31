/**
 * Inline suppression. An added line that contains `ai-review-ignore` is
 * exempt from every rule; `ai-review-ignore: Rule A, Rule B` exempts it from
 * the named rules only (names are compared ignoring case).
 */

import type { Finding } from "./checks";
import { addedLines, type FileDiff } from "./diff";

export const IGNORE_MARKER = "ai-review-ignore";

const DIRECTIVE = /ai-review-ignore(?::[ \t]*([^\r\n]*))?/;

/** Rule names exempted by a line, `"all"` for a bare marker, or null when there is no marker. */
export function parseIgnore(line: string): "all" | Set<string> | null {
  const match = DIRECTIVE.exec(line);
  if (!match) return null;
  const list = (match[1] ?? "")
    // Close a trailing block comment so `/* ai-review-ignore: X */` works.
    .replace(/\s*(\*\/|-->)\s*$/, "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
  return list.length === 0 ? "all" : new Set(list);
}

/** Drops findings whose first or last line carries an ignore marker for their rule. */
export function applyIgnores(
  findings: Finding[],
  files: FileDiff[],
): { kept: Finding[]; ignored: Finding[] } {
  const ignores = new Map<string, "all" | Set<string>>();
  for (const file of files) {
    if (file.binary) continue;
    for (const line of addedLines(file)) {
      const parsed = parseIgnore(line.content);
      if (parsed) ignores.set(`${file.path}:${line.newLine}`, parsed);
    }
  }
  const kept: Finding[] = [];
  const ignored: Finding[] = [];
  for (const finding of findings) {
    // Markers sit on added lines; a removed line's number is from the old file.
    if (finding.side === "old") {
      kept.push(finding);
      continue;
    }
    const lines = [finding.line, finding.startLine ?? finding.line];
    const suppressed = lines.some((n) => {
      const entry = ignores.get(`${finding.path}:${n}`);
      return entry === "all" || (entry !== undefined && entry.has(finding.rule.toLowerCase()));
    });
    (suppressed ? ignored : kept).push(finding);
  }
  return { kept, ignored };
}
