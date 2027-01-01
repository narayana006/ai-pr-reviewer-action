/** Ties the pieces together: collect findings, filter, format and post. */

import { runRuleChecks, type Finding } from "./checks";
import type { FileDiff } from "./diff";
import { applyIgnores } from "./ignore";
import { GitHubApiError, type GitHubClient, type PullRequestRef, type ReviewComment } from "./github";
import type { ModelReviewer } from "./model";
import type { Rule } from "./rules";

export interface ReviewResult {
  /** Findings at or above the threshold, ordered by file and line. */
  findings: Finding[];
  /** Findings dropped for being below the threshold. */
  belowThreshold: Finding[];
  /** Findings skipped because the line carries an `ai-review-ignore` marker. */
  ignored: Finding[];
  /** Set when the model reviewer was configured but failed. */
  modelError?: string;
}

export interface ReviewOptions {
  files: FileDiff[];
  /** Every file in the diff, before `exclude`; used by `requires-change`. Default: `files`. */
  changedFiles?: FileDiff[];
  rules: Rule[];
  threshold: number;
  reviewer?: ModelReviewer;
}

const key = (f: Finding) => `${f.path}:${f.side ?? "new"}:${f.line}:${f.rule.toLowerCase()}`;

export async function reviewDiff(options: ReviewOptions): Promise<ReviewResult> {
  const all = runRuleChecks(options.files, options.rules, options.changedFiles);
  let modelError: string | undefined;

  // Whether a companion file changed is a fact about the whole diff. The model
  // sees the diff in parts, so those rules are left to the deterministic check.
  // So are `removed` rules, because model findings must be on added lines, and
  // `new-file` rules, because the model is not told which files are new.
  const modelRules = options.rules.filter(
    (rule) => rule.requiresChange === undefined && !rule.removed && !rule.newFile,
  );
  if (options.reviewer && modelRules.length > 0) {
    try {
      const seen = new Set(all.map(key));
      const fromModel = await options.reviewer.review({
        rules: modelRules,
        files: options.files,
      });
      // A deterministic match for the same rule and line wins over the model's.
      for (const finding of fromModel) {
        if (seen.has(key(finding))) continue;
        seen.add(key(finding));
        all.push(finding);
      }
    } catch (err) {
      // A failing model must not hide the deterministic findings.
      modelError = err instanceof Error ? err.message : String(err);
    }
  }

  const { kept, ignored } = applyIgnores(all, options.files);
  all.length = 0;
  all.push(...kept);
  all.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule));
  const result: ReviewResult = {
    findings: all.filter((f) => f.confidence >= options.threshold),
    belowThreshold: all.filter((f) => f.confidence < options.threshold),
    ignored,
  };
  if (modelError !== undefined) result.modelError = modelError;
  return result;
}

/** Hidden marker used to recognise comments this action already posted. */
export function commentMarker(finding: Finding): string {
  const rule = finding.rule.replace(/--+/g, "-").replace(/[<>]/g, "");
  return `<!-- ai-pr-reviewer rule="${rule}" -->`;
}

export function formatComment(finding: Finding): string {
  const percent = Math.round(finding.confidence * 100);
  const origin = finding.source === "model" ? "model review" : "rule check";
  const parts = [`**${finding.rule}** (${origin}, confidence ${percent}%)`, finding.message];
  if (finding.suggestion !== undefined) {
    // A longer fence keeps suggestions containing ``` from breaking out.
    const fence = finding.suggestion.includes("```") ? "````" : "```";
    parts.push(`${fence}suggestion\n${finding.suggestion}\n${fence}`);
  }
  parts.push(commentMarker(finding));
  return parts.join("\n\n");
}

export interface PostResult {
  posted: number;
  /** Already commented on an earlier run. */
  duplicates: number;
  /** Left out because of the max-comments limit. */
  overLimit: number;
  /** Comments GitHub refused, with its reason. */
  rejected: { finding: Finding; reason: string }[];
}

/**
 * GitHub accepts or refuses a review as a whole, so one comment on a line it
 * cannot place loses all of them. This posts the comments one at a time and
 * collects the refused ones. Any other failure after the first success (a rate
 * limit, for example) ends the loop: the rest counts as refused, and a later
 * run picks up where this one stopped.
 */
async function postSeparately(
  client: GitHubClient,
  pr: PullRequestRef,
  commitId: string,
  findings: Finding[],
  comments: ReviewComment[],
  result: PostResult,
): Promise<void> {
  for (const [i, comment] of comments.entries()) {
    try {
      await client.createReviewComment(pr, commitId, comment);
      result.posted++;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (err instanceof GitHubApiError && err.status === 422) {
        result.rejected.push({ finding: findings[i]!, reason });
        continue;
      }
      if (result.posted === 0) throw err;
      result.rejected.push(...findings.slice(i).map((finding) => ({ finding, reason })));
      return;
    }
  }
}

export async function postReview(
  client: GitHubClient,
  pr: PullRequestRef,
  commitId: string,
  findings: Finding[],
  maxComments: number,
): Promise<PostResult> {
  const result: PostResult = { posted: 0, duplicates: 0, overLimit: 0, rejected: [] };
  if (findings.length === 0) return result;

  const existing = await client.listReviewComments(pr);
  const already = (f: Finding) =>
    existing.some(
      (c) =>
        c.path === f.path &&
        c.line === f.line &&
        (c.side === "LEFT") === (f.side === "old") &&
        c.body.includes(commentMarker(f)),
    );

  const fresh = findings.filter((f) => !already(f));
  result.duplicates = findings.length - fresh.length;
  // Most confident first, so the limit drops the weakest findings.
  const chosen = [...fresh].sort((a, b) => b.confidence - a.confidence).slice(0, maxComments);
  result.overLimit = fresh.length - chosen.length;
  if (chosen.length === 0) return result;

  const comments: ReviewComment[] = chosen.map((f) => {
    const comment: ReviewComment = { path: f.path, line: f.line, body: formatComment(f) };
    if (f.startLine !== undefined) comment.startLine = f.startLine;
    if (f.side === "old") comment.side = "LEFT";
    return comment;
  });
  const noun = comments.length === 1 ? "finding" : "findings";
  let body = `Automated review against \`.ai-review.md\`: ${comments.length} ${noun}.`;
  if (result.overLimit > 0) {
    body += ` ${result.overLimit} more not shown (comment limit reached).`;
  }
  try {
    await client.createReview(pr, { commitId, body, comments });
    result.posted = comments.length;
  } catch (err) {
    if (!(err instanceof GitHubApiError) || err.status !== 422) throw err;
    await postSeparately(client, pr, commitId, chosen, comments, result);
  }
  return result;
}

/** "path:line", "path:start-end" for a multi-line finding, "path:line (removed)" for a deleted line. */
export function findingLocation(f: Finding): string {
  if (f.side === "old") return `${f.path}:${f.line} (removed)`;
  return f.startLine === undefined ? `${f.path}:${f.line}` : `${f.path}:${f.startLine}-${f.line}`;
}

/** Plain-text report used by the CLI, dry runs and the action log. */
export function formatReport(result: ReviewResult, threshold: number): string {
  const lines: string[] = [];
  for (const f of result.findings) {
    lines.push(`${findingLocation(f)}  [${f.rule}]  confidence ${f.confidence.toFixed(2)}  (${f.source})`);
    lines.push(`    ${f.message.split("\n").join("\n    ")}`);
    if (f.suggestion !== undefined) {
      lines.push(`    suggested fix: ${f.suggestion.trim().split("\n").join("\n                   ")}`);
    }
  }
  const count = result.findings.length;
  lines.push(
    `${count} finding${count === 1 ? "" : "s"} at or above confidence ${threshold.toFixed(2)}` +
      (result.belowThreshold.length > 0
        ? `, ${result.belowThreshold.length} below the threshold not shown`
        : "") +
      (result.ignored.length > 0 ? `, ${result.ignored.length} skipped by ai-review-ignore` : ""),
  );
  if (result.modelError !== undefined) {
    lines.push(`model review failed and was skipped: ${result.modelError}`);
  }
  return lines.join("\n");
}
