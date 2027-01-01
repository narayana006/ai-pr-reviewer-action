/**
 * Entry point. Runs in two ways:
 *
 *  - as a GitHub Action (inputs arrive as INPUT_* environment variables), where
 *    it fetches the pull request diff and posts one review with inline comments;
 *  - from a terminal (`node dist/index.js --diff changes.diff`), where it only
 *    prints what it found.
 *
 * Comments are posted only when running inside GitHub Actions on a pull
 * request event, with no `diff-file` and with `dry-run` off.
 */

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseDiff, type FileDiff } from "./diff";
import { diffFromFiles, MAX_LISTED_FILES } from "./files";
import { createRestClient, GitHubApiError, type GitHubClient, type PullRequestRef } from "./github";
import { createHttpReviewer, type ModelReviewer } from "./model";
import { findingLocation, formatReport, postReview, reviewDiff, type ReviewResult } from "./review";
import { globToRegExp, parseRules, ruleKind, type Rule } from "./rules";
import { escapeData, toAnnotations } from "./annotations";
import { toSarif } from "./sarif";

/** Reported as the tool version in SARIF output. */
export const VERSION = "0.1.0";

export interface Settings {
  rulesPath: string;
  rulesFromBase: boolean;
  /** Globs for files that are never reviewed, whatever the rules say. */
  exclude: string[];
  threshold: number;
  maxComments: number;
  diffFile: string;
  dryRun: boolean;
  failOnFindings: boolean;
  json: boolean;
  /** Write findings at or above the threshold to this SARIF file (empty: off). */
  sarifFile: string;
  /** Print findings as GitHub workflow-command annotations (::warning file=...::). */
  annotations: boolean;
  /** CLI only: validate and list the rules file, then exit. */
  checkRules: boolean;
  githubToken: string;
  modelEndpoint: string;
  modelApiKey: string;
  modelName: string;
  modelMaxRequests: number;
}

type Env = Record<string, string | undefined>;

/** Splits a comma- or newline-separated list of globs, dropping blanks. */
export function parseGlobList(text: string): string[] {
  return text.split(/[,\n]/).map((g) => g.trim()).filter((g) => g !== "");
}

/** Removes files matching any of the globs from the diff to review. */
export function excludeFiles(files: FileDiff[], globs: string[]): FileDiff[] {
  if (globs.length === 0) return files;
  const patterns = globs.map((g) => globToRegExp(g));
  return files.filter((f) => !patterns.some((p) => p.test(f.path)));
}

function parseNumber(name: string, value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}, got "${value}"`);
  }
  return parsed;
}

const isTrue = (value: string) => /^(true|yes|on|1)$/i.test(value.trim());

/** Reads action inputs. GitHub exposes input `foo-bar` as `INPUT_FOO-BAR`. */
export function settingsFromInputs(env: Env): Settings {
  const input = (name: string, fallback = "") =>
    (env[`INPUT_${name.toUpperCase()}`] ?? "").trim() || fallback;
  return {
    rulesPath: input("rules", ".ai-review.md"),
    rulesFromBase: isTrue(input("rules-from-base", "false")),
    exclude: parseGlobList(input("exclude")),
    threshold: parseNumber("confidence-threshold", input("confidence-threshold", "0.8"), 0, 1),
    maxComments: Math.floor(parseNumber("max-comments", input("max-comments", "20"), 1, 100)),
    diffFile: input("diff-file"),
    dryRun: isTrue(input("dry-run", "false")),
    failOnFindings: isTrue(input("fail-on-findings", "false")),
    json: false,
    sarifFile: input("sarif-file"),
    annotations: isTrue(input("annotations", "false")),
    checkRules: false,
    githubToken: input("github-token"),
    modelEndpoint: input("model-endpoint"),
    modelApiKey: input("model-api-key"),
    modelName: input("model-name"),
    modelMaxRequests: Math.floor(
      parseNumber("model-max-requests", input("model-max-requests", "4"), 1, 20),
    ),
  };
}

export const USAGE = `Usage: node dist/index.js --diff <file|-> [options]

Reviews a unified diff against the rules in .ai-review.md and prints the
findings. Nothing is posted anywhere in this mode.

Options:
  --diff <file>             unified diff to review, "-" for standard input
  --rules <file>            rules file (default: .ai-review.md)
  --check-rules             only validate the rules file and list its rules
                            (no diff needed; exit 1 if the file is invalid)
  --exclude <globs>         comma-separated globs of files to skip (repeatable)
  --threshold <0..1>        minimum confidence to report (default: 0.8)
  --json                    print findings as JSON
  --sarif <file>            also write the findings to a SARIF 2.1.0 file
  --annotations             also print GitHub workflow-command annotations
                            (::error/::warning/::notice file=...,line=...::)
  --fail-on-findings        exit with status 1 when there are findings
  --model-endpoint <url>    also ask a model at this HTTP endpoint
  --model-name <name>       model name sent in the request
  --model-max-requests <n>  split a large diff over at most n requests (default: 4)
  --help                    show this help

The model API key, if the endpoint needs one, is read from the
AI_REVIEW_MODEL_API_KEY environment variable.`;

export function settingsFromArgs(argv: string[], env: Env): Settings {
  const settings: Settings = {
    rulesPath: ".ai-review.md",
    rulesFromBase: false,
    exclude: [],
    threshold: 0.8,
    maxComments: 20,
    diffFile: "",
    dryRun: true,
    failOnFindings: false,
    json: false,
    sarifFile: "",
    annotations: false,
    checkRules: false,
    githubToken: "",
    modelEndpoint: "",
    modelApiKey: env.AI_REVIEW_MODEL_API_KEY ?? "",
    modelName: "",
    modelMaxRequests: 4,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--diff") settings.diffFile = value();
    else if (arg === "--rules") settings.rulesPath = value();
    else if (arg === "--exclude") settings.exclude.push(...parseGlobList(value()));
    else if (arg === "--threshold") settings.threshold = parseNumber("--threshold", value(), 0, 1);
    else if (arg === "--check-rules") settings.checkRules = true;
    else if (arg === "--json") settings.json = true;
    else if (arg === "--sarif") settings.sarifFile = value();
    else if (arg === "--annotations") settings.annotations = true;
    else if (arg === "--fail-on-findings") settings.failOnFindings = true;
    else if (arg === "--model-endpoint") settings.modelEndpoint = value();
    else if (arg === "--model-name") settings.modelName = value();
    else if (arg === "--model-max-requests") {
      settings.modelMaxRequests = Math.floor(parseNumber(arg, value(), 1, 20));
    }
    else throw new Error(`unknown option ${arg}`);
  }
  if (settings.diffFile === "" && !settings.checkRules) throw new Error("--diff is required");
  if (settings.annotations && settings.json) {
    throw new Error("--annotations cannot be combined with --json (both write to standard output)");
  }
  return settings;
}

/** One line per rule, for `--check-rules`. */
export function describeRules(rules: Rule[]): string[] {
  return rules.map((r) => {
    const kind = {
      pattern: "pattern",
      "requires-change": "changed files",
      "new-file": "new files",
      model: "model only",
    }[ruleKind(r)];
    const scope = r.paths.length > 0 ? r.paths.join(", ") : "all files";
    const extras = [
      r.exclude.length > 0 ? `exclude ${r.exclude.join(", ")}` : "",
      r.multiline ? "multiline" : "",
      r.removed ? "removed lines" : "",
      r.newFile && ruleKind(r) !== "new-file" ? "new files only" : "",
      r.unless ? "unless" : "",
      r.requiresChange ? `requires change in ${r.requiresChange.join(", ")}` : "",
      r.replace !== undefined ? "suggests fix" : "",
    ].filter((x) => x !== "");
    return `line ${r.line}: ${r.name}  [${kind}; confidence ${r.confidence.toFixed(2)}; ${scope}${
      extras.length > 0 ? "; " + extras.join("; ") : ""
    }]`;
  });
}

function loadRules(path: string, warnings: string[]): Rule[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`rules file not found: ${path}`);
  }
  return parseRuleText(text, path, warnings);
}

/** Parses the rules; likely mistakes that do not stop the run are added to `warnings`. */
function parseRuleText(text: string, path: string, warnings: string[]): Rule[] {
  const rules = parseRules(text, (message, line) => warnings.push(`rules file line ${line}: ${message}`));
  if (rules.length === 0) {
    throw new Error(`${path} has no rules (each rule starts with a "## " heading)`);
  }
  return rules;
}

/**
 * Turns the `rules` input into a path inside the repository, for reading it
 * through the GitHub contents API. Absolute paths and `..` are refused because
 * they cannot name a file in the repository.
 */
export function repoRelativePath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (path.startsWith("/") || parts.length === 0 || parts.includes("..")) {
    throw new Error(`rules must be a path inside the repository when rules-from-base is on, got "${path}"`);
  }
  return parts.join("/");
}

function buildReviewer(settings: Settings): ModelReviewer | undefined {
  if (settings.modelEndpoint === "") return undefined;
  return createHttpReviewer({
    endpoint: settings.modelEndpoint,
    apiKey: settings.modelApiKey || undefined,
    model: settings.modelName || undefined,
    maxRequests: settings.modelMaxRequests,
  });
}

interface PullRequestEvent {
  pull_request?: { number?: number; head?: { sha?: string }; base?: { sha?: string } };
  repository?: { name?: string; owner?: { login?: string } };
}

export interface RunDeps {
  env: Env;
  argv: string[];
  log: (line: string) => void;
  /** Overrides for tests; the real ones are built from settings. */
  github?: GitHubClient;
  reviewer?: ModelReviewer;
  readStdin?: () => string;
}

/**
 * The changed files of the pull request. When GitHub refuses to return the
 * diff because it is too large (HTTP 406), the files are listed page by page
 * instead, and anything that way cannot cover is reported as a warning.
 */
async function fetchPullRequestFiles(
  github: GitHubClient,
  pr: PullRequestRef,
  exclude: string[],
  log: (line: string) => void,
): Promise<FileDiff[]> {
  try {
    return parseDiff(await github.getPullRequestDiff(pr));
  } catch (err) {
    if (!(err instanceof GitHubApiError) || err.status !== 406) throw err;
  }
  const listed = await github.listPullRequestFiles(pr);
  log(`GitHub did not return the diff in one piece (HTTP 406); read ${listed.length} file(s) from the files API instead.`);
  if (listed.length >= MAX_LISTED_FILES) {
    log(`::warning::GitHub lists at most ${MAX_LISTED_FILES} files; any further files in this pull request were not reviewed.`);
  }
  const { files, withoutPatch } = diffFromFiles(listed);
  const patterns = exclude.map((g) => globToRegExp(g));
  const missed = withoutPatch.filter((path) => !patterns.some((p) => p.test(path)));
  if (missed.length > 0) {
    // Quoted, so a line break in a file name cannot start a workflow command.
    const names = missed.slice(0, 10).map((path) => JSON.stringify(path)).join(", ");
    const more = missed.length > 10 ? ` and ${missed.length - 10} more` : "";
    log(`::warning::GitHub returned no patch for ${missed.length} file(s), so their lines were not reviewed: ${escapeData(names)}${more}`);
  }
  return files;
}

/** Runs one review and returns the process exit code. */
export async function run(deps: RunDeps): Promise<number> {
  const { env, argv, log } = deps;
  const inActions = env.GITHUB_ACTIONS === "true";
  const cli = argv.length > 0 || !inActions;

  if (cli && (argv.length === 0 || argv.includes("--help") || argv.includes("-h"))) {
    log(USAGE);
    return argv.length === 0 ? 2 : 0;
  }

  const settings = cli ? settingsFromArgs(argv, env) : settingsFromInputs(env);
  const ruleWarnings: string[] = [];
  if (settings.checkRules) {
    const path = resolve(env.GITHUB_WORKSPACE ?? process.cwd(), settings.rulesPath);
    const rules = loadRules(path, ruleWarnings);
    const count = (kind: string) => rules.filter((r) => ruleKind(r) === kind).length;
    const companions = count("requires-change");
    const newFiles = count("new-file");
    for (const line of describeRules(rules)) log(line);
    for (const warning of ruleWarnings) log(`warning: ${warning}`);
    log(
      `${rules.length} rule(s) OK: ${count("pattern")} with a pattern, ` +
        (companions > 0 ? `${companions} on changed files, ` : "") +
        (newFiles > 0 ? `${newFiles} on new files, ` : "") +
        `${count("model")} model only.` +
        (ruleWarnings.length > 0 ? ` ${ruleWarnings.length} warning(s).` : ""),
    );
    return 0;
  }
  if (settings.modelApiKey !== "" && inActions) log(`::add-mask::${settings.modelApiKey}`);

  const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
  let rules: Rule[] | undefined;
  const reviewer = deps.reviewer ?? buildReviewer(settings);

  let allFiles: FileDiff[];
  let target: { pr: { owner: string; repo: string; number: number }; sha: string } | null = null;
  let github: GitHubClient | undefined;

  if (settings.diffFile !== "") {
    const diffText =
      settings.diffFile === "-"
        ? (deps.readStdin ?? (() => readFileSync(0, "utf8")))()
        : readFileSync(resolve(workspace, settings.diffFile), "utf8");
    allFiles = parseDiff(diffText);
    if (settings.rulesFromBase) {
      log("rules-from-base has no effect with diff-file; reading rules from the workspace.");
    }
  } else {
    const event = JSON.parse(
      env.GITHUB_EVENT_PATH ? readFileSync(env.GITHUB_EVENT_PATH, "utf8") : "{}",
    ) as PullRequestEvent;
    const number = event.pull_request?.number;
    const sha = event.pull_request?.head?.sha;
    const owner = event.repository?.owner?.login;
    const repo = event.repository?.name;
    if (!number || !sha || !owner || !repo) {
      log("This run was not triggered by a pull request event; nothing to review.");
      setOutputs(env, 0, 0);
      return 0;
    }
    if (settings.githubToken === "" && !deps.github) {
      throw new Error("github-token is empty; it is needed to read the pull request diff");
    }
    github =
      deps.github ??
      createRestClient({ token: settings.githubToken, apiUrl: env.GITHUB_API_URL || undefined });
    target = { pr: { owner, repo, number }, sha };
    if (settings.rulesFromBase) {
      const baseSha = event.pull_request?.base?.sha;
      if (!baseSha) throw new Error("rules-from-base is on but the event has no pull_request.base.sha");
      const path = repoRelativePath(settings.rulesPath);
      const text = await github.getFileContent({ owner, repo }, path, baseSha);
      if (text === null) {
        throw new Error(`rules file ${path} does not exist on the base commit ${baseSha.slice(0, 12)}`);
      }
      rules = parseRuleText(text, `${path} (base commit ${baseSha.slice(0, 12)})`, ruleWarnings);
      log(`Read ${rules.length} rule(s) from ${path} on the base commit ${baseSha.slice(0, 12)}.`);
    }
    allFiles = await fetchPullRequestFiles(github, target.pr, settings.exclude, log);
  }
  rules ??= loadRules(resolve(workspace, settings.rulesPath), ruleWarnings);
  // With --json they are part of the JSON, which must be the only output.
  if (!settings.json) {
    for (const warning of ruleWarnings) log(cli ? `warning: ${warning}` : `::warning::${escapeData(warning)}`);
  }

  const files = excludeFiles(allFiles, settings.exclude);
  if (files.length < allFiles.length) {
    log(`Skipped ${allFiles.length - files.length} file(s) matching exclude.`);
  }
  const result = await reviewDiff({ files, changedFiles: allFiles, rules, threshold: settings.threshold, reviewer });

  if (settings.json) {
    log(JSON.stringify({ findings: result.findings, belowThreshold: result.belowThreshold.length, ignored: result.ignored.length, ruleWarnings }, null, 2));
  } else {
    log(formatReport(result, settings.threshold));
  }
  if (settings.sarifFile !== "") {
    const sarifPath = resolve(workspace, settings.sarifFile);
    const sarif = toSarif({ rules, findings: result.findings, version: VERSION });
    writeFileSync(sarifPath, JSON.stringify(sarif, null, 2) + "\n");
    // Keep standard output pure JSON when --json is on.
    if (!settings.json) log(`Wrote ${result.findings.length} finding(s) to ${settings.sarifFile} (SARIF).`);
  }
  if (settings.annotations) {
    for (const line of toAnnotations(result.findings)) log(line);
  }
  if (result.modelError !== undefined && inActions) {
    log(`::warning::Model review failed and was skipped: ${result.modelError}`);
  }

  let posted = 0;
  if (target && github && !settings.dryRun) {
    try {
      const outcome = await postReview(github, target.pr, target.sha, result.findings, settings.maxComments);
      posted = outcome.posted;
      log(
        `Posted ${outcome.posted} comment(s); ${outcome.duplicates} already posted earlier, ` +
          `${outcome.overLimit} over the max-comments limit.`,
      );
      for (const { finding, reason } of outcome.rejected) {
        log(
          `::warning::${escapeData(`Comment on ${findingLocation(finding)} [${finding.rule}] was not posted: ${reason}`)}`,
        );
      }
    } catch (err) {
      if (err instanceof GitHubApiError && (err.status === 403 || err.status === 404)) {
        // Typical for pull requests from forks, where the token is read-only.
        log(
          `::warning::Could not post review comments (${err.message}). ` +
            "The workflow needs `pull-requests: write` permission.",
        );
      } else {
        throw err;
      }
    }
  } else if (!cli) {
    log("Dry run: no comments were posted.");
  }

  if (!cli) {
    setOutputs(env, result.findings.length, posted);
    writeSummary(env, result, settings.threshold);
  }
  return settings.failOnFindings && result.findings.length > 0 ? 1 : 0;
}

function setOutputs(env: Env, findings: number, posted: number): void {
  if (!env.GITHUB_OUTPUT) return;
  appendFileSync(env.GITHUB_OUTPUT, `findings-count=${findings}\ncomments-posted=${posted}\n`);
}

function writeSummary(env: Env, result: ReviewResult, threshold: number): void {
  if (!env.GITHUB_STEP_SUMMARY) return;
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const rows = result.findings.map(
    (f) => `| \`${findingLocation(f)}\` | ${cell(f.rule)} | ${f.confidence.toFixed(2)} | ${cell(f.message)} |`,
  );
  const summary = [
    "### Rule review",
    "",
    `${result.findings.length} finding(s) at or above confidence ${threshold.toFixed(2)}; ` +
      `${result.belowThreshold.length} below the threshold.`,
    "",
    ...(rows.length > 0 ? ["| Location | Rule | Confidence | Message |", "| --- | --- | --- | --- |", ...rows, ""] : []),
  ];
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join("\n"));
}

if (require.main === module) {
  run({ env: process.env, argv: process.argv.slice(2), log: (line) => console.log(line) })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (process.env.GITHUB_ACTIONS === "true") console.log(`::error::${message}`);
      else console.error(`error: ${message}`);
      process.exitCode = 1;
    });
}
