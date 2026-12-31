import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runRuleChecks } from "../src/checks";
import { parseDiff } from "../src/diff";
import { run } from "../src/main";
import type { ModelReviewer } from "../src/model";
import { reviewDiff } from "../src/review";
import { parseRules } from "../src/rules";

const added = (path: string, ...lines: string[]) =>
  [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    "",
  ].join("\n");

const edited = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n existing\n+${line}\n`;

const renamed = (from: string, to: string, line: string) =>
  `diff --git a/${from} b/${to}\nsimilarity index 90%\nrename from ${from}\nrename to ${to}\n` +
  `--- a/${from}\n+++ b/${to}\n@@ -1 +1,2 @@\n existing\n+${line}\n`;

const ENV_RULE = "## No environment files\n- paths: .env, .env.*\n- exclude: .env.example\n- new-file: true\n";
const check = (diff: string, rules = ENV_RULE) => runRuleChecks(parseDiff(diff), parseRules(rules));
const places = (diff: string, rules?: string) => check(diff, rules).map((f) => `${f.path}:${f.line}`);

test("new-file reports every matching added file once, on its first line", () => {
  const diff = added("api/.env", "A=1", "B=2") + added(".env.local", "C=3") + added(".env.example", "A=") + added("a.ts", "x");
  const found = check(diff);
  assert.deepEqual(found.map((f) => `${f.path}:${f.line}`), ["api/.env:1", ".env.local:1"]);
  assert.equal(found[0]!.message, 'Adds a file covered by the rule "No environment files".');
});

test("edited and renamed files are not new", () => {
  assert.deepEqual(places(edited(".env", "A=1") + renamed("old/.env", "new/.env", "A=1")), []);
});

test("binary and empty new files have no line to report on", () => {
  const rules = "## Frozen\n- paths: legacy/**\n- new-file: true\n";
  const binary =
    "diff --git a/legacy/x.jar b/legacy/x.jar\nnew file mode 100644\nBinary files /dev/null and b/legacy/x.jar differ\n";
  const empty = "diff --git a/legacy/y b/legacy/y\nnew file mode 100644\nindex 0000000..e69de29\n";
  assert.deepEqual(places(binary + empty + added("legacy/z.ts", "x"), rules), ["legacy/z.ts:1"]);
});

test("with a pattern, only lines of new files are checked", () => {
  const rules = "## No any in new code\n- pattern: `: any`\n- new-file: true\n";
  assert.deepEqual(places(edited("old.ts", "let a: any;") + added("new.ts", "ok();", "let b: any;"), rules), ["new.ts:2"]);
});

test("with requires-change, only new files need the companion", () => {
  const rules = "## Document migrations\n- paths: migrations/**\n- requires-change: docs/**\n- new-file: true\n";
  assert.deepEqual(places(edited("migrations/1.sql", "x"), rules), []);
  const two = edited("migrations/1.sql", "x") + added("migrations/2.sql", "y") + added("migrations/3.sql", "z");
  assert.deepEqual(places(two, rules), ["migrations/2.sql:1"]);
  assert.deepEqual(places(two + edited("docs/db.md", "x"), rules), []);
});

test("new-file cannot be combined with removed, and false leaves it off", () => {
  assert.throws(
    () => parseRules("## R\n- pattern: x\n- removed: true\n- new-file: true\n"),
    /line 4: new-file cannot be combined with removed/,
  );
  assert.equal(parseRules("## R\n- new-file: false\n")[0]!.newFile, undefined);
});

test("new-file rules are not sent to the model", async () => {
  const sent: string[][] = [];
  const reviewer: ModelReviewer = {
    async review({ rules }) {
      sent.push(rules.map((r) => r.name));
      return [];
    },
  };
  const rules = parseRules(ENV_RULE + "\n## Plain rule\nBe kind.\n");
  const result = await reviewDiff({ files: parseDiff(added(".env", "A=1")), rules, threshold: 0.8, reviewer });
  assert.deepEqual(sent, [["Plain rule"]]);
  assert.equal(result.findings.length, 1);
});

test("the command line reports new files, honours ignores and describes the rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-new-file-"));
  const cli = async (diff: string, ...args: string[]) => {
    writeFileSync(join(dir, "c.diff"), diff);
    const lines: string[] = [];
    const argv = ["--diff", "c.diff", "--rules", "rules.md", ...args];
    await run({ env: { GITHUB_WORKSPACE: dir }, argv, log: (l) => void lines.push(l) });
    return lines.join("\n");
  };
  writeFileSync(join(dir, "rules.md"), ENV_RULE + "\n## No any\n- pattern: any\n- new-file: true\n");
  assert.match(await cli(added(".env", "A=1")), /^\.env:1 {2}\[No environment files\]/);
  assert.match(await cli(added(".env", "A=1 # ai-review-ignore")), /1 skipped by ai-review-ignore/);
  const listed = await cli("", "--check-rules");
  assert.match(listed, /No environment files {2}\[new files; /);
  assert.match(listed, /No any {2}\[pattern; .*; new files only\]/);
  assert.match(listed, /2 rule\(s\) OK: 1 with a pattern, 1 on new files, 0 model only\./);
});
