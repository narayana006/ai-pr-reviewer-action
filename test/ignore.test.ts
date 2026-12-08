import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDiff } from "../src/diff";
import { applyIgnores, parseIgnore } from "../src/ignore";
import { formatReport, reviewDiff } from "../src/review";
import { parseRules } from "../src/rules";

const rules = parseRules(`## No console.log
- pattern: \`console\\.log\\(\`

## No TODO
- pattern: TODO
`);

const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,1 +1,6 @@
 const x = 1;
+console.log(x); // ai-review-ignore
+console.log(x); // ai-review-ignore: no todo
+console.log(x); // TODO ai-review-ignore: No console.log, other
+console.log(x); /* ai-review-ignore: NO CONSOLE.LOG */
+console.log(x);
`;

test("parseIgnore reads bare markers, rule lists and comment terminators", () => {
  assert.equal(parseIgnore("foo()"), null);
  assert.equal(parseIgnore("foo() // ai-review-ignore"), "all");
  assert.equal(parseIgnore("foo() // ai-review-ignore:"), "all");
  assert.deepEqual([...(parseIgnore("# ai-review-ignore: A, b ,") as Set<string>)], ["a", "b"]);
  assert.deepEqual([...(parseIgnore("/* ai-review-ignore: Rule */") as Set<string>)], ["rule"]);
  assert.deepEqual([...(parseIgnore("<!-- ai-review-ignore: Rule -->") as Set<string>)], ["rule"]);
});

test("findings on marked lines are skipped, scoped by rule name", async () => {
  const files = parseDiff(diff);
  const result = await reviewDiff({ files, rules, threshold: 0 });
  // line 2: all ignored; line 3: wrong rule named so still reported;
  // line 4 and 5: named rule ignored (TODO on line 4 is not named so stays); line 6: no marker.
  assert.deepEqual(
    result.findings.map((f) => `${f.line}:${f.rule}`),
    ["3:No console.log", "4:No TODO", "6:No console.log"],
  );
  assert.deepEqual(
    result.ignored.map((f) => `${f.line}:${f.rule}`).sort(),
    ["2:No console.log", "4:No console.log", "5:No console.log"].sort(),
  );
  assert.match(formatReport(result, 0), /3 skipped by ai-review-ignore/);
});

test("a multi-line model finding is skipped when its first or last line is marked", () => {
  const files = parseDiff(diff);
  const base = { rule: "R", path: "src/a.ts", message: "m", confidence: 1, source: "model" as const };
  const { kept, ignored } = applyIgnores(
    [
      { ...base, startLine: 2, line: 6 },
      { ...base, startLine: 5, line: 6 },
      { ...base, startLine: 6, line: 6 },
      { ...base, path: "other.ts", line: 2 },
    ],
    files,
  );
  assert.equal(ignored.length, 1);
  assert.equal(kept.length, 3);
});
