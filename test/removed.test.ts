import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toAnnotation } from "../src/annotations";
import { runRuleChecks } from "../src/checks";
import { parseDiff } from "../src/diff";
import { createRestClient } from "../src/github";
import { run } from "../src/main";
import type { ModelReviewer } from "../src/model";
import { postReview, reviewDiff } from "../src/review";
import { parseRules } from "../src/rules";
import { toSarif } from "../src/sarif";
import { fakeFetch, FakeGitHub } from "./helpers";

const RULE = "## Keep auth checks\n- pattern: `requireAuth\\(`\n- removed: true\n";

/** A diff of one hunk starting at line 10 of both sides; `body` lines carry their markers. */
const diffOf = (path: string, ...body: string[]) => {
  const count = (skip: string) => body.filter((l) => l[0] !== skip).length;
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -10,${count("+")} +10,${count("-")} @@`,
    ...body,
    "",
  ].join("\n");
};
const check = (diff: string, rules = RULE) => runRuleChecks(parseDiff(diff), parseRules(rules));
const REMOVAL = diffOf("src/api.ts", " a", "+new1", "+new2", "-  requireAuth(req);", " b");

test("a removed rule reports deleted lines by their old number and ignores added ones", () => {
  assert.deepEqual(check(REMOVAL), [
    {
      rule: "Keep auth checks",
      path: "src/api.ts",
      line: 11,
      side: "old",
      message: 'Removes a line that matches the rule "Keep auth checks".',
      confidence: 1,
      source: "rule",
    },
  ]);
  assert.deepEqual(check(diffOf("src/api.ts", " a", "+requireAuth(req);")), []);
});

test("moved or re-indented lines are not removals, but each added copy covers only one", () => {
  const moved = ["-requireAuth(req);", " a", "+    requireAuth(req);"];
  assert.deepEqual(check(diffOf("src/api.ts", ...moved)), []);
  assert.deepEqual(
    check(diffOf("src/api.ts", ...moved, "-requireAuth(req);")).map((f) => f.line),
    [12],
  );
});

test("deleted files are checked, and paths and unless still apply", () => {
  const deleted =
    "diff --git a/src/x.ts b/src/x.ts\ndeleted file mode 100644\n--- a/src/x.ts\n+++ /dev/null\n" +
    "@@ -1,2 +0,0 @@\n-requireAuth(a);\n-requireAuth(b); // legacy\n";
  assert.deepEqual(check(deleted).map((f) => f.line), [1, 2]);
  assert.deepEqual(check(deleted, `${RULE}- unless: legacy\n`).map((f) => f.line), [1]);
  assert.deepEqual(check(deleted, `${RULE}- paths: lib/**\n`), []);
  // An ordinary pattern rule still skips deleted files.
  assert.deepEqual(check(deleted, "## R\n- pattern: requireAuth\n"), []);
});

test("removed is refused without a pattern, or with multiline or replace", () => {
  assert.throws(() => parseRules("## R\n- removed: true\n"), /line 2: removed needs a pattern/);
  assert.throws(() => parseRules(`${RULE}- multiline: true\n`), /removed cannot be combined with multiline/);
  assert.throws(() => parseRules(`${RULE}- replace: x\n`), /removed cannot be combined with replace/);
  assert.equal(parseRules("## R\n- pattern: x\n- removed: false\n- replace: y\n")[0]!.removed, undefined);
});

test("a marker on the added line with the same number does not hide a removal", async () => {
  const diff = diffOf("src/api.ts", " a", "-requireAuth(req);", "+open(); // ai-review-ignore");
  const result = await reviewDiff({ files: parseDiff(diff), rules: parseRules(RULE), threshold: 0.8 });
  assert.deepEqual([result.findings.length, result.ignored.length], [1, 0]);
});

test("removed rules are not sent to the model", async () => {
  const sent: string[] = [];
  const reviewer: ModelReviewer = {
    async review({ rules }) {
      sent.push(...rules.map((r) => r.name));
      return [];
    },
  };
  const rules = parseRules(`${RULE}\n## Plain rule\nBe kind.\n`);
  await reviewDiff({ files: parseDiff(REMOVAL), rules, threshold: 0.8, reviewer });
  assert.deepEqual(sent, ["Plain rule"]);
});

test("comments go to the left side once, and a right-side comment is not a duplicate", async () => {
  const github = new FakeGitHub("");
  const pr = { owner: "example-org", repo: "shop-service", number: 7 };
  const old = check(REMOVAL)[0]!;
  const { side: _side, ...sameLineNewSide } = old;
  await postReview(github, pr, "abc", [sameLineNewSide], 20);
  assert.equal((await postReview(github, pr, "abc", [old], 20)).posted, 1);
  assert.equal(github.reviews[1]!.comments[0]!.side, "LEFT");
  assert.equal((await postReview(github, pr, "abc", [old], 20)).duplicates, 1);
});

test("the REST client sends and reads the comment side", async () => {
  const pr = { owner: "example-org", repo: "shop-service", number: 7 };
  const { fetch, calls } = fakeFetch([
    { body: "{}" },
    { body: JSON.stringify([{ path: "a", line: 3, side: "LEFT", body: "x" }, { path: "a", line: 3, body: "y" }]) },
  ]);
  const client = createRestClient({ token: "t", fetch });
  const comments = [
    { path: "a", line: 3, side: "LEFT" as const, body: "x" },
    { path: "a", line: 3, body: "y" },
  ];
  await client.createReview(pr, { commitId: "abc", body: "", comments });
  const payload = JSON.parse(calls[0]!.body!) as { comments: { side: string }[] };
  assert.deepEqual(payload.comments.map((c) => c.side), ["LEFT", "RIGHT"]);
  assert.deepEqual((await client.listReviewComments(pr)).map((c) => c.side), ["LEFT", undefined]);
});

test("SARIF and annotations never use the old line number as a location", () => {
  const findings = check(REMOVAL);
  assert.equal(
    toAnnotation(findings[0]!),
    "::error file=src/api.ts,title=Keep auth checks (confidence 1.00)::" +
      'Removes a line that matches the rule "Keep auth checks".%0A%0ARemoved line: 11 (old file).',
  );
  const sarif = JSON.stringify(toSarif({ rules: parseRules(RULE), findings, version: "0" }));
  assert.match(sarif, /"region":\{"startLine":1\}/);
  assert.match(sarif, /Removed line: 11 \(old file\)/);
});

test("the command line marks removed lines and --check-rules lists the setting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-removed-"));
  writeFileSync(join(dir, "c.diff"), REMOVAL);
  writeFileSync(join(dir, "rules.md"), RULE);
  const lines: string[] = [];
  const cli = (...args: string[]) =>
    run({
      env: { GITHUB_WORKSPACE: dir },
      argv: ["--diff", "c.diff", "--rules", "rules.md", ...args],
      log: (l) => void lines.push(l),
    });
  await cli();
  await cli("--check-rules");
  assert.match(lines.join("\n"), /^src\/api\.ts:11 \(removed\) {2}\[Keep auth checks\]/m);
  assert.match(lines.join("\n"), /\[pattern; confidence 1\.00; all files; removed lines\]/);
});
