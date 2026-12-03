import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitHubApiError } from "../src/github";
import { describeRules, excludeFiles, parseGlobList, repoRelativePath, run, settingsFromInputs } from "../src/main";
import { parseDiff } from "../src/diff";
import { FakeGitHub, fixture, FIXTURES } from "./helpers";

function actionEnv(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-test-"));
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  return {
    output,
    summary,
    env: {
      GITHUB_ACTIONS: "true",
      GITHUB_WORKSPACE: FIXTURES,
      GITHUB_EVENT_PATH: join(FIXTURES, "pull_request_event.json"),
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      INPUT_RULES: "rules.md",
      "INPUT_GITHUB-TOKEN": "fake-token",
      ...extra,
    } as Record<string, string>,
  };
}

function collect() {
  const lines: string[] = [];
  return { lines, log: (line: string) => void lines.push(line) };
}

test("reads inputs with defaults and validates numbers", () => {
  const defaults = settingsFromInputs({});
  assert.equal(defaults.rulesPath, ".ai-review.md");
  assert.equal(defaults.threshold, 0.8);
  assert.equal(defaults.maxComments, 20);
  assert.equal(defaults.dryRun, false);
  assert.equal(defaults.modelEndpoint, "");
  assert.equal(defaults.modelMaxRequests, 4);

  const custom = settingsFromInputs({
    "INPUT_CONFIDENCE-THRESHOLD": "0.5",
    "INPUT_MAX-COMMENTS": "3",
    "INPUT_DRY-RUN": "TRUE",
    "INPUT_MODEL-MAX-REQUESTS": "8",
  });
  assert.equal(custom.modelMaxRequests, 8);
  assert.throws(() => settingsFromInputs({ "INPUT_MODEL-MAX-REQUESTS": "0" }), /between 1 and 20/);
  assert.equal(custom.threshold, 0.5);
  assert.equal(custom.maxComments, 3);
  assert.equal(custom.dryRun, true);
  assert.throws(() => settingsFromInputs({ "INPUT_CONFIDENCE-THRESHOLD": "80%" }), /between 0 and 1/);
});

test("on a pull request event it posts a review through the GitHub client", async () => {
  const { env, output, summary } = actionEnv();
  const github = new FakeGitHub(fixture("sample.diff"));
  const { log, lines } = collect();
  const code = await run({ env, argv: [], log, github });

  assert.equal(code, 0);
  assert.equal(github.reviews.length, 1);
  assert.deepEqual(github.reviews[0]!.pr, { owner: "example-org", repo: "shop-service", number: 7 });
  assert.equal(github.reviews[0]!.commitId, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(github.reviews[0]!.comments.length, 4);
  assert.equal(readFileSync(output, "utf8"), "findings-count=4\ncomments-posted=4\n");
  assert.match(readFileSync(summary, "utf8"), /`docs\/setup\.md:3` \| Use the HTTPS API host \| 1\.00/);
  assert.ok(lines.some((l) => l.startsWith("Posted 4 comment(s)")));
});

test("dry-run and diff-file never post", async () => {
  const dry = actionEnv({ "INPUT_DRY-RUN": "true" });
  const github = new FakeGitHub(fixture("sample.diff"));
  await run({ env: dry.env, argv: [], log: collect().log, github });
  assert.equal(github.reviews.length, 0);
  assert.equal(readFileSync(dry.output, "utf8"), "findings-count=4\ncomments-posted=0\n");

  const fromFile = actionEnv({ "INPUT_DIFF-FILE": "sample.diff" });
  const untouched = new FakeGitHub("");
  untouched.getPullRequestDiff = async () => {
    throw new Error("should not be called");
  };
  const { log, lines } = collect();
  await run({ env: fromFile.env, argv: [], log, github: untouched });
  assert.equal(untouched.reviews.length, 0);
  assert.ok(lines.includes("Dry run: no comments were posted."));
});

test("does nothing on events that are not pull requests", async () => {
  const { env, output } = actionEnv();
  const dir = mkdtempSync(join(tmpdir(), "ai-review-event-"));
  env.GITHUB_EVENT_PATH = join(dir, "event.json");
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ ref: "refs/heads/main" }));
  const github = new FakeGitHub(fixture("sample.diff"));
  const { log, lines } = collect();
  assert.equal(await run({ env, argv: [], log, github }), 0);
  assert.equal(github.reviews.length, 0);
  assert.match(lines.join("\n"), /not triggered by a pull request/);
  assert.equal(readFileSync(output, "utf8"), "findings-count=0\ncomments-posted=0\n");
});

test("fail-on-findings sets the exit code; a read-only token only warns", async () => {
  const { env } = actionEnv({ "INPUT_FAIL-ON-FINDINGS": "true" });
  const github = new FakeGitHub(fixture("sample.diff"));
  github.failCreateWith = new GitHubApiError(403, "creating the review", "Resource not accessible by integration");
  const { log, lines } = collect();
  assert.equal(await run({ env, argv: [], log, github }), 1);
  assert.ok(lines.some((l) => l.startsWith("::warning::Could not post review comments")));
});

test("uses the model reviewer when one is supplied and masks the key", async () => {
  const { env } = actionEnv({ "INPUT_MODEL-API-KEY": "fake-model-key", "INPUT_DRY-RUN": "true" });
  const github = new FakeGitHub(fixture("sample.diff"));
  const { log, lines } = collect();
  await run({
    env,
    argv: [],
    log,
    github,
    reviewer: {
      review: async () => [
        {
          rule: "Money is never a float",
          path: "src/billing/invoice.ts",
          line: 17,
          message: "Float arithmetic on money.",
          confidence: 0.9,
          source: "model",
        },
      ],
    },
  });
  assert.equal(lines[0], "::add-mask::fake-model-key");
  assert.match(lines.join("\n"), /invoice\.ts:17 {2}\[Money is never a float\] {2}confidence 0\.90 {2}\(model\)/);
});

test("command line mode prints findings, supports JSON and stdin, and never posts", async () => {
  const rulesPath = join(FIXTURES, "rules.md");
  const text = collect();
  const code = await run({
    env: {},
    argv: ["--diff", join(FIXTURES, "sample.diff"), "--rules", rulesPath, "--fail-on-findings"],
    log: text.log,
  });
  assert.equal(code, 1);
  assert.match(text.lines.join("\n"), /4 findings at or above confidence 0\.80, 1 below the threshold not shown/);

  const json = collect();
  await run({
    env: {},
    argv: ["--diff", "-", "--rules", rulesPath, "--threshold", "0.5", "--json"],
    log: json.log,
    readStdin: () => fixture("sample.diff"),
  });
  const parsed = JSON.parse(json.lines.join("\n")) as { findings: unknown[]; belowThreshold: number };
  assert.equal(parsed.findings.length, 5);
  assert.equal(parsed.belowThreshold, 0);
});

test("command line mistakes are reported", async () => {
  const { log } = collect();
  await assert.rejects(run({ env: {}, argv: ["--nope"], log }), /unknown option --nope/);
  await assert.rejects(run({ env: {}, argv: ["--rules", "x"], log }), /--diff is required/);
  await assert.rejects(
    run({ env: {}, argv: ["--diff", join(FIXTURES, "sample.diff"), "--rules", "/nonexistent/rules.md"], log }),
    /rules file not found/,
  );
  const help = collect();
  assert.equal(await run({ env: {}, argv: ["--help"], log: help.log }), 0);
  assert.match(help.lines[0]!, /^Usage:/);
});

const BASE_SHA = "fedcba9876543210fedcba9876543210fedcba98";

test("rules-from-base reads the rules from the base commit, not the workspace", async () => {
  const { env } = actionEnv({ "INPUT_RULES-FROM-BASE": "true", INPUT_RULES: "./config/rules.md" });
  const github = new FakeGitHub(fixture("sample.diff"));
  // Only one rule on the base commit, so only its findings are reported.
  github.files.set(
    `${BASE_SHA}:config/rules.md`,
    "## No console.log\n- paths: src/**\n- exclude: src/**/*.test.ts\n- pattern: `console\\.log\\(`\n\nUse the logger.\n",
  );
  const { log, lines } = collect();
  const code = await run({ env, argv: [], log, github });

  assert.equal(code, 0);
  assert.deepEqual(github.fileRequests, [
    { repo: { owner: "example-org", repo: "shop-service" }, path: "config/rules.md", ref: BASE_SHA },
  ]);
  assert.equal(github.reviews[0]!.comments.length, 1);
  assert.equal(github.reviews[0]!.comments[0]!.path, "src/billing/invoice.ts");
  assert.ok(lines.includes("Read 1 rule(s) from config/rules.md on the base commit fedcba987654."));
});

test("rules-from-base fails clearly when the base commit has no rules file", async () => {
  const { env } = actionEnv({ "INPUT_RULES-FROM-BASE": "true" });
  const github = new FakeGitHub(fixture("sample.diff"));
  await assert.rejects(
    run({ env, argv: [], log: collect().log, github }),
    /rules file rules\.md does not exist on the base commit fedcba987654/,
  );
  assert.equal(github.reviews.length, 0);
});

test("rules-from-base refuses paths outside the repository", async () => {
  assert.equal(repoRelativePath("./.github//ai-review.md"), ".github/ai-review.md");
  assert.throws(() => repoRelativePath("../rules.md"), /inside the repository/);
  assert.throws(() => repoRelativePath("/etc/rules.md"), /inside the repository/);
  const { env } = actionEnv({ "INPUT_RULES-FROM-BASE": "true", INPUT_RULES: "../rules.md" });
  const github = new FakeGitHub(fixture("sample.diff"));
  await assert.rejects(run({ env, argv: [], log: collect().log, github }), /inside the repository/);
  assert.equal(github.fileRequests.length, 0);
});

test("rules-from-base falls back to the workspace when reviewing a diff file", async () => {
  const { env, output } = actionEnv({ "INPUT_RULES-FROM-BASE": "true", "INPUT_DIFF-FILE": "sample.diff" });
  const github = new FakeGitHub("");
  const { log, lines } = collect();
  assert.equal(await run({ env, argv: [], log, github }), 0);
  assert.equal(github.fileRequests.length, 0);
  assert.ok(lines.some((l) => l.startsWith("rules-from-base has no effect with diff-file")));
  assert.match(readFileSync(output, "utf8"), /findings-count=4/);
});

test("exclude globs are parsed from commas and newlines", () => {
  assert.deepEqual(parseGlobList(" dist/**, *.lock\n docs/ ,,"), ["dist/**", "*.lock", "docs/"]);
  assert.deepEqual(settingsFromInputs({ INPUT_EXCLUDE: "a/**\nb.md" }).exclude, ["a/**", "b.md"]);
  assert.deepEqual(settingsFromInputs({}).exclude, []);
});

test("excludeFiles drops matching files and keeps the rest", () => {
  const files = parseDiff(fixture("sample.diff"));
  const kept = excludeFiles(files, ["docs/**", "src/**/*.test.ts"]).map((f) => f.path);
  assert.deepEqual(kept, ["src/billing/invoice.ts"]);
  assert.equal(excludeFiles(files, []).length, files.length);
});

test("--exclude removes a file from the CLI report", async () => {
  const rulesPath = join(FIXTURES, "rules.md");
  const diffPath = join(FIXTURES, "sample.diff");
  const out = collect();
  await run({ env: {}, argv: ["--diff", diffPath, "--rules", rulesPath, "--exclude", "docs/**"], log: out.log });
  const text = out.lines.join("\n");
  assert.match(text, /Skipped 1 file\(s\) matching exclude/);
  assert.doesNotMatch(text, /docs\/setup\.md:/);
  assert.match(text, /src\/billing\/invoice\.ts:18/);
});

test("--check-rules lists the rules without needing a diff", async () => {
  const { lines, log } = collect();
  const code = await run({
    env: { GITHUB_WORKSPACE: FIXTURES },
    argv: ["--check-rules", "--rules", "rules.md"],
    log,
  });
  assert.equal(code, 0);
  assert.match(lines[lines.length - 1]!, /^\d+ rule\(s\) OK: \d+ with a pattern, \d+ model only\.$/);
  assert.ok(lines.length > 1);
  assert.ok(lines.slice(0, -1).every((l) => /^line \d+: .+\[.+\]$/.test(l)));
});

test("--check-rules fails on an invalid rules file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-test-"));
  writeFileSync(join(dir, "bad.md"), "## Broken\n- pattern: (unclosed\n");
  const { log } = collect();
  await assert.rejects(
    run({ env: { GITHUB_WORKSPACE: dir }, argv: ["--check-rules", "--rules", "bad.md"], log }),
    /line 2: invalid pattern/,
  );
  writeFileSync(join(dir, "empty.md"), "# nothing here\n");
  await assert.rejects(
    run({ env: { GITHUB_WORKSPACE: dir }, argv: ["--check-rules", "--rules", "empty.md"], log }),
    /no rules/,
  );
  await assert.rejects(
    run({ env: { GITHUB_WORKSPACE: dir }, argv: ["--check-rules", "--rules", "missing.md"], log }),
    /not found/,
  );
});

test("describeRules summarises scope and options", () => {
  const lines = describeRules([
    {
      name: "A", description: "", paths: ["src/**"], exclude: ["*.test.ts"], pattern: /x/,
      replace: "y", confidence: 0.9, line: 3,
    },
    { name: "B", description: "text", paths: [], exclude: [], confidence: 1, line: 9 },
  ]);
  assert.equal(lines[0], "line 3: A  [pattern; confidence 0.90; src/**; exclude *.test.ts; suggests fix]");
  assert.equal(lines[1], "line 9: B  [model only; confidence 1.00; all files]");
});
