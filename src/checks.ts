/**
 * Deterministic rule checks: each rule's `pattern` against added lines, and
 * `requires-change` against the list of changed files.
 */

import { addedLines, type FileDiff } from "./diff";
import { matchesAny, ruleApplies, type Rule } from "./rules";

export interface Finding {
  rule: string;
  path: string;
  /** Line number on the new side of the diff (the last line for a multi-line finding). */
  line: number;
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

const commentText = (rule: Rule, fallback: string) => rule.message ?? (rule.description || fallback);

/** One finding on the first added line of the first file the rule applies to. */
function missingChangeFinding(rule: Rule, files: FileDiff[]): Finding | undefined {
  for (const file of files) {
    if (file.binary || file.status === "deleted" || !ruleApplies(rule, file.path)) continue;
    const first = addedLines(file)[0];
    if (!first) continue;
    return {
      rule: rule.name,
      path: file.path,
      line: first.newLine!,
      message: commentText(rule, `This change also needs a change to ${rule.requiresChange!.join(" or ")}.`),
      confidence: rule.confidence,
      source: "rule",
    };
  }
  return undefined;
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
    if (rule.pattern !== undefined || rule.requiresChange === undefined) continue;
    const finding = missingChangeFinding(rule, files);
    if (finding) findings.push(finding);
  }

  for (const file of files) {
    if (file.binary || file.status === "deleted") continue;
    const applicable = patternRules.filter((rule) => ruleApplies(rule, file.path));
    if (applicable.length === 0) continue;

    for (const line of addedLines(file)) {
      for (const rule of applicable) {
        const pattern = rule.pattern!;
        if (!pattern.test(line.content)) continue;
        if (rule.unless?.test(line.content)) continue;
        const finding: Finding = {
          rule: rule.name,
          path: file.path,
          line: line.newLine!,
          message: commentText(rule, `Matches the rule "${rule.name}".`),
          confidence: rule.confidence,
          source: "rule",
        };
        if (rule.replace !== undefined) {
          const everyMatch = new RegExp(pattern.source, `${pattern.flags}g`);
          const fixed = line.content.replace(everyMatch, rule.replace);
          if (fixed !== line.content) finding.suggestion = fixed;
        }
        findings.push(finding);
      }
    }
  }
  return findings;
}
