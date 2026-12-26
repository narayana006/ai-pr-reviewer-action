import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { annotationLevel, escapeData, escapeProperty, toAnnotation } from "../src/annotations";
import type { Finding } from "../src/checks";
import { run, settingsFromInputs } from "../src/main";
import { FIXTURES } from "./helpers";

const base: Finding = {
  rule: "No console.log in application code",
  path: "src/app.ts",
  line: 12,
  message: "Use the shared logger.",
  confidence: 0.95,
  source: "rule",
};

test("maps confidence to annotation levels", () => {
  assert.equal(annotationLevel(1), "error");
  assert.equal(annotationLevel(0.9), "error");
  assert.equal(annotationLevel(0.85), "warning");
  assert.equal(annotationLevel(0.6), "warning");
  assert.equal(annotationLevel(0.59), "notice");
});

test("escapes workflow command data and properties", () => {
  assert.equal(escapeData("50% done\r\nnext"), "50%25 done%0D%0Anext");
  assert.equal(escapeProperty("a: b, c%"), "a%3A b%2C c%25");
});

test("builds a single-line annotation", () => {
  assert.equal(
    toAnnotation(base),
    "::error file=src/app.ts,line=12,title=No console.log in application code (confidence 0.95)::Use the shared logger.",
  );
});

test("multi-line findings get endLine and suggestions are appended", () => {
  const line = toAnnotation({
    ...base,
    rule: "Money is never a float, ever",
    startLine: 10,
    line: 11,
    confidence: 0.7,
    suggestion: "const a = 1;\nconst b = 2;",
    source: "model",
  });
  assert.equal(
    line,
    "::warning file=src/app.ts,line=10,endLine=11,title=Money is never a float%2C ever (confidence 0.70)::" +
      "Use the shared logger.%0A%0ASuggested fix:%0Aconst a = 1;%0Aconst b = 2;",
  );
});

test("annotations input defaults to off", () => {
  assert.equal(settingsFromInputs({}).annotations, false);
  assert.equal(settingsFromInputs({ INPUT_ANNOTATIONS: "true" }).annotations, true);
});

test("--annotations prints one workflow command per reported finding", async () => {
  const lines: string[] = [];
  const argv = ["--diff", join(FIXTURES, "sample.diff"), "--rules", join(FIXTURES, "rules.md"), "--annotations"];
  assert.equal(await run({ env: {}, argv, log: (l) => void lines.push(l) }), 0);
  const commands = lines.filter((l) => l.startsWith("::"));
  assert.equal(commands.length, 4);
  assert.ok(commands.includes(
    "::error file=src/billing/invoice.ts,line=18,title=No console.log in application code (confidence 0.95)::" +
      "Use the shared logger instead of console.log so output can be filtered by level.",
  ));
  assert.ok(commands.some((l) => l.startsWith("::warning file=src/billing/invoice.ts,line=22,title=No hard-coded credentials")));
});

test("without the option no annotations are printed", async () => {
  const lines: string[] = [];
  const argv = ["--diff", join(FIXTURES, "sample.diff"), "--rules", join(FIXTURES, "rules.md")];
  await run({ env: {}, argv, log: (l) => void lines.push(l) });
  assert.equal(lines.filter((l) => l.startsWith("::")).length, 0);
});

test("--annotations and --json are refused together", async () => {
  const argv = ["--diff", join(FIXTURES, "sample.diff"), "--annotations", "--json"];
  await assert.rejects(run({ env: {}, argv, log: () => {} }), /cannot be combined with --json/);
});
