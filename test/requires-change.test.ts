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

const edit = (path: string, ...added: string[]) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,1 +1,${added.length + 1} @@`,
    " existing",
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");

const deletion = (path: string) =>
  `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n`;

const SCHEMA_RULE =
  "## Document schema changes\n- paths: migrations/**\n- requires-change: docs/schema.md, docs/db/**\n";
const check = (diff: string, rules = SCHEMA_RULE) => runRuleChecks(parseDiff(diff), parseRules(rules));

test("requires-change reports once, on the first added line of the first matching file", () => {
  const found = check(edit("src/a.ts", "x") + edit("migrations/1.sql", "one", "two") + edit("migrations/2.sql", "three"));
  assert.deepEqual(found, [
    {
      rule: "Document schema changes",
      path: "migrations/1.sql",
      line: 2,
      message: "This change also needs a change to docs/schema.md or docs/db/**.",
      confidence: 1,
      source: "rule",
    },
  ]);
});

test("requires-change is satisfied by any one companion, and silent when no scoped file changed", () => {
  assert.deepEqual(check(edit("migrations/1.sql", "x") + edit("docs/db/users.md", "y")), []);
  assert.deepEqual(check(edit("src/a.ts", "x")), []);
});

test("deleting the companion does not satisfy requires-change", () => {
  assert.equal(check(edit("migrations/1.sql", "x") + deletion("docs/schema.md")).length, 1);
});

test("a scoped file with no added lines gives nothing to comment on", () => {
  assert.deepEqual(check(deletion("migrations/1.sql")), []);
});

test("with a pattern, matching lines are reported only when the companion is missing", () => {
  const rules = "## Env vars are documented\n- pattern: `process\\.env\\.`\n- requires-change: README.md\n";
  const code = edit("src/a.ts", "ok();", "process.env.PORT;");
  assert.deepEqual(check(code, rules).map((f) => f.line), [3]);
  assert.deepEqual(check(code + edit("README.md", "PORT"), rules), []);
});

test("an empty requires-change is refused with its line number", () => {
  assert.throws(() => parseRules("## R\n- requires-change:\n"), /line 2: requires-change is empty/);
});

test("requires-change rules are not sent to the model", async () => {
  const sent: string[][] = [];
  const reviewer: ModelReviewer = {
    async review({ rules }) {
      sent.push(rules.map((r) => r.name));
      return [];
    },
  };
  const files = parseDiff(edit("migrations/1.sql", "x"));
  const plain = "\n## Plain rule\nBe kind.\n";
  await reviewDiff({ files, rules: parseRules(SCHEMA_RULE + plain), threshold: 0.8, reviewer });
  await reviewDiff({ files, rules: parseRules(SCHEMA_RULE), threshold: 0.8, reviewer });
  assert.deepEqual(sent, [["Plain rule"]]);
});

test("the command line honours ignores, counts excluded companions and describes the rule", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-companion-"));
  const cli = async (diff: string, ...args: string[]) => {
    writeFileSync(join(dir, "c.diff"), diff);
    const lines: string[] = [];
    const argv = ["--diff", "c.diff", "--rules", "rules.md", ...args];
    await run({ env: { GITHUB_WORKSPACE: dir }, argv, log: (l) => void lines.push(l) });
    return lines.join("\n");
  };
  writeFileSync(
    join(dir, "rules.md"),
    "## Update the lockfile\n- paths: package.json\n- requires-change: package-lock.json\n",
  );
  const manifest = edit("package.json", "dep");
  assert.match(await cli(manifest), /package\.json:2 {2}\[Update the lockfile\]/);
  assert.match(await cli(edit("package.json", "dep // ai-review-ignore")), /1 skipped by ai-review-ignore/);
  const both = await cli(manifest + edit("package-lock.json", "dep"), "--exclude", "package-lock.json");
  assert.match(both, /Skipped 1 file/);
  assert.match(both, /^0 findings/m);

  const listed = await cli(manifest, "--check-rules");
  assert.match(listed, /\[changed files; .*requires change in package-lock\.json\]/);
  assert.match(listed, /1 rule\(s\) OK: 0 with a pattern, 1 on changed files, 0 model only\./);
});
