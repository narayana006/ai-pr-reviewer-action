/**
 * Deterministic rule checks: each rule's `pattern` against added lines
 * (or removed ones, with `removed`), `requires-change` against the list of
 * changed files, and `new-file` against the files the diff adds.
 */

import { addedBlocks, addedLines, removedLines, type DiffLine, type FileDiff } from "./diff";
import { matchesAny, ruleApplies, ruleKind, type Rule } from "./rules";

export interface Finding {
  rule: string;
  path: string;
  /** Line number on the new side of the diff (the last line for a multi-line finding). */
  line: number;
  /** Set when the finding is about a removed line; `line` is then its number in the old file. */
  side?: "old";
  /** First line of a multi-line finding; absent when the finding covers one line. */
  startLine?: number;
  message: string;
  /** 0 to 1. */
  confidence: number;
  /** Full replacement text for the line (or the whole range), when a fix can be suggested. */
  suggestion?: string;
  source: "rule" | "model";
}

/**
 * True when the rule has no `requires-change`, or no changed file satisfies it.
 * A deleted companion does not count: removing the docs is not updating them.
 */
function companionMissing(rule: Rule, changed: FileDiff[]): boolean {
  const globs = rule.requiresChange;
  if (globs === undefined) return true;
  return !changed.some((file) => file.status !== "deleted" && matchesAny(globs, file.path));
}

/** True when the rule's globs select the file and, with `new-file`, the diff adds it. */
const inScope = (rule: Rule, file: FileDiff) =>
  (!rule.newFile || file.status === "added") && ruleApplies(rule, file.path);

const commentText = (rule: Rule, fallback: string) => rule.message ?? (rule.description || fallback);

/** One finding on the first added line of each file the rule applies to. */
function fileFindings(rule: Rule, files: FileDiff[], fallback: string): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.binary || file.status === "deleted" || !inScope(rule, file)) continue;
    const first = addedLines(file)[0];
    if (!first) continue;
    findings.push({
      rule: rule.name,
      path: file.path,
      line: first.newLine!,
      message: commentText(rule, fallback),
      confidence: rule.confidence,
      source: "rule",
    });
  }
  return findings;
}

/** The finding for a match on `lines` (one line, or a run of consecutive added lines). */
function patternFinding(rule: Rule, path: string, lines: DiffLine[]): Finding | undefined {
  const text = lines.map((l) => l.content).join("\n");
  if (rule.unless?.test(text)) return undefined;
  const first = lines[0]!.newLine!;
  const last = lines[lines.length - 1]!.newLine!;
  const finding: Finding = {
    rule: rule.name,
    path,
    line: last,
    message: commentText(rule, `Matches the rule "${rule.name}".`),
    confidence: rule.confidence,
    source: "rule",
  };
  if (first !== last) finding.startLine = first;
  if (rule.replace !== undefined) {
    const everyMatch = new RegExp(rule.pattern!.source, `${rule.pattern!.flags}g`);
    const fixed = text.replace(everyMatch, rule.replace);
    if (fixed !== text) finding.suggestion = fixed;
  }
  return finding;
}

/** Findings of a `removed` rule: its pattern against the lines deleted from the file. */
function removedFindings(rule: Rule, file: FileDiff): Finding[] {
  return removedLines(file)
    .filter((line) => rule.pattern!.test(line.content) && !rule.unless?.test(line.content))
    .map((line) => ({
      rule: rule.name,
      path: file.path,
      line: line.oldLine!,
      side: "old",
      message: commentText(rule, `Removes a line that matches the rule "${rule.name}".`),
      confidence: rule.confidence,
      source: "rule",
    }));
}

/**
 * Line ranges (indexes into `block`, both inclusive) covered by matches of a
 * multiline pattern. Matches that share a line are merged into one range, so
 * two findings of a rule never comment on, or rewrite, the same line.
 */
function matchedRanges(pattern: RegExp, block: DiffLine[]): [number, number][] {
  const text = block.map((l) => l.content).join("\n");
  const ranges: [number, number][] = [];
  let line = 0;
  let lineEnd = block[0]!.content.length; // offset of the newline that ends `line`
  const lineAt = (offset: number) => {
    while (offset > lineEnd) lineEnd += block[++line]!.content.length + 1;
    return line;
  };
  for (const match of text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
    const start = lineAt(match.index);
    // The last matched character; a trailing newline belongs to the line it ends.
    const end = lineAt(match.index + Math.max(match[0].length, 1) - 1);
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous[1]) previous[1] = end;
    else ranges.push([start, end]);
  }
  return ranges;
}

/**
 * `files` are reviewed. `changed` is every file in the diff, including ones
 * left out of the review, so an excluded file still satisfies `requires-change`.
 */
export function runRuleChecks(files: FileDiff[], rules: Rule[], changed: FileDiff[] = files): Finding[] {
  const findings: Finding[] = [];
  const active = rules.filter((rule) => companionMissing(rule, changed));
  const patternRules = active.filter((rule) => rule.pattern !== undefined);

  for (const rule of active) {
    const kind = ruleKind(rule);
    if (kind === "requires-change") {
      // The missing companion is one problem, so it is reported once per run.
      const fallback = `This change also needs a change to ${rule.requiresChange!.join(" or ")}.`;
      findings.push(...fileFindings(rule, files, fallback).slice(0, 1));
    } else if (kind === "new-file") {
      findings.push(...fileFindings(rule, files, `Adds a file covered by the rule "${rule.name}".`));
    }
  }

  for (const file of files) {
    if (file.binary) continue;
    const applicable = patternRules.filter((rule) => inScope(rule, file));
    if (applicable.length === 0) continue;

    for (const rule of applicable) {
      if (rule.removed) {
        findings.push(...removedFindings(rule, file));
        continue;
      }
      if (file.status === "deleted") continue;
      const pattern = rule.pattern!;
      const matches = rule.multiline
        ? addedBlocks(file).flatMap((block) =>
            matchedRanges(pattern, block).map(([start, end]) => block.slice(start, end + 1)),
          )
        : addedLines(file)
            .filter((line) => pattern.test(line.content))
            .map((line) => [line]);
      for (const lines of matches) {
        const finding = patternFinding(rule, file.path, lines);
        if (finding) findings.push(finding);
      }
    }
  }
  return findings;
}
