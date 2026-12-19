import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Finding } from "../src/checks";
import { run } from "../src/main";
import { parseRules } from "../src/rules";
import { ruleId, sarifLevel, toSarif } from "../src/sarif";
import { FIXTURES } from "./helpers";

interface SarifLog {
  version: string;
  runs: {
    tool: { driver: { name: string; version: string; rules: { id: string; name: string; fullDescription?: { text: string } }[] } };
    results: {
      ruleId: string;
      ruleIndex?: number;
      level: string;
      message: { text: string };
      locations: { physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number; endLine?: number } } }[];
      properties: { confidence: number; source: string };
    }[];
  }[];
}

test("builds rule ids from rule names", () => {
  assert.equal(ruleId("No console.log in application code"), "no-console-log-in-application-code");
  assert.equal(ruleId("  Use the HTTPS API host! "), "use-the-https-api-host");
  assert.equal(ruleId("***"), "rule");
});

test("maps confidence to SARIF levels", () => {
  assert.equal(sarifLevel(1), "error");
  assert.equal(sarifLevel(0.9), "error");
  assert.equal(sarifLevel(0.85), "warning");
  assert.equal(sarifLevel(0.6), "warning");
  assert.equal(sarifLevel(0.59), "note");
});

test("converts findings, including multi-line ones and suggestions", () => {
  const rules = parseRules(
    "## Use HTTPS\n- pattern: http://\n- message: Use https.\n\n## Money is never a float\n\nUse integer cents.\n",
  );
  const findings: Finding[] = [
    { rule: "Use HTTPS", path: "src/a.ts", line: 4, message: "Use https.", confidence: 1, suggestion: "https://x", source: "rule" },
    { rule: "money is never a float", path: "src/b.ts", startLine: 10, line: 12, message: "Float price.", confidence: 0.7, source: "model" },
  ];
  const log = toSarif({ rules, findings, version: "9.9.9" }) as SarifLog;
  assert.equal(log.version, "2.1.0");
  const [run0] = log.runs;
  assert.equal(run0!.tool.driver.version, "9.9.9");
  assert.deepEqual(run0!.tool.driver.rules.map((r) => r.id), ["use-https", "money-is-never-a-float"]);
  assert.equal(run0!.tool.driver.rules[1]!.fullDescription!.text, "Use integer cents.");

  const [first, second] = run0!.results;
  assert.equal(first!.ruleId, "use-https");
  assert.equal(first!.ruleIndex, 0);
  assert.equal(first!.level, "error");
  assert.equal(first!.message.text, "Use https.\n\nSuggested fix:\nhttps://x");
  assert.deepEqual(first!.locations[0]!.physicalLocation.region, { startLine: 4 });

  // The model may spell the rule name with different case; it still maps to the rule.
  assert.equal(second!.ruleId, "money-is-never-a-float");
  assert.equal(second!.ruleIndex, 1);
  assert.equal(second!.level, "warning");
  assert.deepEqual(second!.locations[0]!.physicalLocation.region, { startLine: 10, endLine: 12 });
  assert.deepEqual(second!.properties, { confidence: 0.7, source: "model" });
});

test("keeps rule ids unique when two names slug alike", () => {
  const rules = parseRules("## No TODO\n- pattern: TODO\n\n## No-TODO!\n- pattern: FIXME\n");
  const findings: Finding[] = [
    { rule: "No-TODO!", path: "a.ts", line: 1, message: "m", confidence: 1, source: "rule" },
  ];
  const log = toSarif({ rules, findings, version: "1" }) as SarifLog;
  assert.deepEqual(log.runs[0]!.tool.driver.rules.map((r) => r.id), ["no-todo", "no-todo-2"]);
  assert.equal(log.runs[0]!.results[0]!.ruleId, "no-todo-2");
  assert.equal(log.runs[0]!.results[0]!.ruleIndex, 1);
});

test("--sarif writes the reported findings to a file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-sarif-"));
  const out = join(dir, "review.sarif");
  const lines: string[] = [];
  const code = await run({
    env: {},
    argv: ["--diff", join(FIXTURES, "sample.diff"), "--rules", join(FIXTURES, "rules.md"), "--sarif", out],
    log: (line) => void lines.push(line),
  });
  assert.equal(code, 0);
  const log = JSON.parse(readFileSync(out, "utf8")) as SarifLog;
  const results = log.runs[0]!.results;
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.properties.confidence >= 0.8));
  assert.ok(lines.some((l) => l.includes(`Wrote 4 finding(s) to ${out} (SARIF).`)));
});

test("sarif-file input writes inside the workspace in the action", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-sarif-ws-"));
  const { cpSync } = await import("node:fs");
  cpSync(FIXTURES, dir, { recursive: true });
  const lines: string[] = [];
  const code = await run({
    env: {
      GITHUB_ACTIONS: "true",
      GITHUB_WORKSPACE: dir,
      INPUT_RULES: "rules.md",
      "INPUT_DIFF-FILE": "sample.diff",
      "INPUT_SARIF-FILE": "out.sarif",
    },
    argv: [],
    log: (line) => void lines.push(line),
  });
  assert.equal(code, 0);
  const log = JSON.parse(readFileSync(join(dir, "out.sarif"), "utf8")) as SarifLog;
  assert.equal(log.runs[0]!.tool.driver.name, "ai-pr-reviewer-action");
  assert.equal(log.runs[0]!.results.length, 4);
});
