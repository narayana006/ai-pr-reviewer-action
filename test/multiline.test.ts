import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runRuleChecks } from "../src/checks";
import { addedBlocks, isCommentableRange, parseDiff } from "../src/diff";
import { run } from "../src/main";
import { postReview, reviewDiff } from "../src/review";
import { parseRules } from "../src/rules";
import { FakeGitHub } from "./helpers";

/** One-hunk diff for src/a.ts from body lines that already carry their +, - or space marker. */
const diffOf = (...body: string[]) => {
  const count = (skip: string) => body.filter((l) => l[0] !== skip).length;
  return [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${count("+")} +1,${count("-")} @@`,
    ...body,
    "",
  ].join("\n");
};

const EMPTY_CATCH = "## No empty catch\n- pattern: `catch\\s*(\\(\\w+\\))?\\s*\\{\\s*\\}`\n- multiline: true\n";
const check = (diff: string, rules = EMPTY_CATCH) => runRuleChecks(parseDiff(diff), parseRules(rules));
const ranges = (diff: string, rules?: string) => check(diff, rules).map((f) => [f.startLine ?? f.line, f.line]);

test("a multiline pattern reports the range of lines it matched", () => {
  const diff = diffOf(" start();", "+try {", "+  work();", "+} catch (err) {", "+", "+}", "+done();");
  assert.deepEqual(check(diff), [
    {
      rule: "No empty catch",
      path: "src/a.ts",
      line: 6,
      startLine: 4,
      message: 'Matches the rule "No empty catch".',
      confidence: 1,
      source: "rule",
    },
  ]);
  assert.ok(isCommentableRange(parseDiff(diff), "src/a.ts", 4, 6));
  assert.deepEqual(check(diff, EMPTY_CATCH.replace("- multiline: true\n", "")), []);
});

test("a match on one line has no startLine, and every match is reported", () => {
  const found = check(diffOf("+a(() => { try {} catch {} });", "+ok();", "+try { b(); } catch {", "+}"));
  assert.deepEqual(found.map((f) => [f.startLine, f.line]), [[undefined, 1], [3, 4]]);
});

test("unchanged lines break a block, removed lines do not", () => {
  assert.deepEqual(ranges(diffOf("+} catch {", " // why", "+}")), []);
  assert.deepEqual(ranges(diffOf("+} catch {", "-  log();", "+}")), [[1, 2]]);
  const [file] = parseDiff(diffOf("+a", "-b", "+c", " d", "+e"));
  assert.deepEqual(addedBlocks(file!).map((b) => b.map((l) => l.content)), [["a", "c"], ["e"]]);
});

test("^ and $ match at line breaks, and a trailing newline does not extend the range", () => {
  const rules = "## R\n- pattern: `^begin$\\n`\n- multiline: true\n";
  assert.deepEqual(ranges(diffOf("+x", "+begin", "+y"), rules), [[2, 2]]);
});

test("matches that share a line are merged into one finding", () => {
  const rules = "## R\n- pattern: `<\\n>`\n- multiline: true\n";
  assert.deepEqual(ranges(diffOf("+<", "+><", "+>", "+<", "+>"), rules), [[1, 3], [4, 5]]);
});

test("replace rewrites the whole range and unless is tested against it", () => {
  const rules =
    "## Use optional chaining\n- pattern: `(\\w+) &&\\n\\s*\\1\\.`\n- replace: `$1?.`\n- unless: `legacy`\n- multiline: true\n";
  const [finding] = check(diffOf("+return user &&", "+  user.name;", "+end();"), rules);
  assert.deepEqual([finding!.startLine, finding!.line], [1, 2]);
  assert.equal(finding!.suggestion, "return user?.name;");
  assert.deepEqual(check(diffOf("+return user &&", "+  user.name; // legacy"), rules), []);
});

test("multiline works with ignore-case and needs a pattern", () => {
  const rules = "## R\n- pattern: `a\\nb`\n- ignore-case: true\n- multiline: true\n";
  assert.deepEqual(ranges(diffOf("+A", "+B"), rules), [[1, 2]]);
  assert.throws(() => parseRules("## R\n- multiline: true\n"), /line 2: multiline needs a pattern/);
});

test("ranges are posted as multi-line comments and honour ignore markers", async () => {
  const review = (diff: string) =>
    reviewDiff({ files: parseDiff(diff), rules: parseRules(EMPTY_CATCH), threshold: 0.8 });
  const github = new FakeGitHub("");
  const { findings } = await review(diffOf("+try { b(); } catch {", "+}"));
  await postReview(github, { owner: "o", repo: "r", number: 1 }, "sha", findings, 20);
  const [comment] = github.reviews[0]!.comments;
  assert.deepEqual([comment!.startLine, comment!.line], [1, 2]);

  const marked = await review(diffOf("+try { b(); } catch {", "+} // ai-review-ignore: No empty catch"));
  assert.deepEqual([marked.findings.length, marked.ignored.length], [0, 1]);
});

test("the command line prints the range and --check-rules lists the setting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-multiline-"));
  writeFileSync(join(dir, "c.diff"), diffOf("+try { b(); } catch {", "+}"));
  writeFileSync(join(dir, "rules.md"), EMPTY_CATCH);
  const cli = async (...args: string[]) => {
    const lines: string[] = [];
    await run({ env: { GITHUB_WORKSPACE: dir }, argv: ["--rules", "rules.md", ...args], log: (l) => void lines.push(l) });
    return lines.join("\n");
  };
  assert.match(await cli("--diff", "c.diff"), /^src\/a\.ts:1-2 {2}\[No empty catch\]/);
  assert.match(await cli("--check-rules"), /all files; multiline\]/);
});
