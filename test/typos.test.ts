import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { run } from "../src/main";
import { parseRules } from "../src/rules";
import { editDistance, suggestKey } from "../src/typos";
import { FakeGitHub, fixture, FIXTURES } from "./helpers";

const KEYS = ["paths", "exclude", "pattern", "unless", "requires-change", "new-file", "removed", "confidence"];

function warningsFor(markdown: string) {
  const warnings: { message: string; line: number }[] = [];
  const rules = parseRules(markdown, (message, line) => void warnings.push({ message, line }));
  return { rules, warnings };
}

const MISTYPED = "## No debug output\n- path: src/**\n- pattern: console\\.log\n- multiline: ture\n\nUse the logger.\n";

/** Runs the tool with a temporary rules file in place. */
async function runWith(rulesText: string, options: (dir: string) => { env?: Record<string, string>; argv: string[] }) {
  const dir = mkdtempSync(join(tmpdir(), "ai-review-typos-"));
  try {
    writeFileSync(join(dir, "rules.md"), rulesText);
    writeFileSync(join(dir, "sample.diff"), fixture("sample.diff"));
    const lines: string[] = [];
    const { env = {}, argv } = options(dir);
    const github = new FakeGitHub(fixture("sample.diff"));
    const code = await run({
      env: { GITHUB_WORKSPACE: dir, ...env },
      argv,
      log: (line) => void lines.push(line),
      github,
    });
    return { code, lines };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("edit distance counts a swap of neighbours as one slip", () => {
  assert.equal(editDistance("paths", "paths"), 0);
  assert.equal(editDistance("path", "paths"), 1);
  assert.equal(editDistance("pahts", "paths"), 1);
  assert.equal(editDistance("", "abc"), 3);
});

test("mistyped settings are matched to the setting that was meant", () => {
  const cases: [string, string][] = [
    ["path", "paths"],
    ["Excludes", "exclude"],
    ["patern", "pattern"],
    ["new_file", "new-file"],
    ["New file", "new-file"],
    ["require-change", "requires-change"],
    ["confidance", "confidence"],
    ["include", "paths"],
  ];
  for (const [typed, meant] of cases) assert.equal(suggestKey(typed, KEYS), meant, typed);
});

test("bullets that are ordinary prose give no suggestion", () => {
  for (const word of ["Note", "Example", "Why", "Reason", "Good", "Bad", "See also", "Exception", "constructor"]) {
    assert.equal(suggestKey(word, KEYS), undefined, word);
  }
});

test("parsing warns with the line, and keeps the bullet as description", () => {
  const { rules, warnings } = warningsFor(MISTYPED);
  assert.deepEqual(rules[0]!.paths, []);
  assert.match(rules[0]!.description, /path: src/);
  assert.deepEqual(warnings.map((w) => w.line), [2, 4]);
  assert.match(warnings[0]!.message, /"path" in rule "No debug output" .* did you mean "paths"\?/);
  assert.match(warnings[1]!.message, /multiline should be true or false, got "ture"/);
});

test("correct files, prose, code blocks and text outside rules give no warnings", () => {
  assert.deepEqual(warningsFor(fixture("rules.md")).warnings, []);
  const text =
    "# Notes\n- path: not in a rule\n\n## Rule\n- pattern: x\n- removed: no\n- ignore-case: Yes\n\n" +
    "- Note: be kind\n\n```\n- path: in a code block\n```\n";
  assert.deepEqual(warningsFor(text).warnings, []);
});

test("--check-rules prints the warnings and still succeeds", async () => {
  const { code, lines } = await runWith(MISTYPED, () => ({ argv: ["--check-rules", "--rules", "rules.md"] }));
  assert.equal(code, 0);
  assert.equal(lines.filter((l) => l.startsWith("warning: rules file line ")).length, 2);
  assert.match(lines.at(-1)!, /^1 rule\(s\) OK: .* 2 warning\(s\)\.$/);
});

test("a command line review prints warnings, and --json keeps them inside the JSON", async () => {
  const argv = ["--rules", "rules.md", "--diff", "sample.diff"];
  const text = await runWith(MISTYPED, () => ({ argv }));
  assert.match(text.lines[0]!, /^warning: rules file line 2: /);
  const json = await runWith(MISTYPED, () => ({ argv: [...argv, "--json"] }));
  const parsed = JSON.parse(json.lines.join("\n")) as { ruleWarnings: string[] };
  assert.equal(parsed.ruleWarnings.length, 2);
});

test("the action reports them as workflow warnings, with special characters escaped", async () => {
  const { code, lines } = await runWith(MISTYPED.replace("ture", "100%"), () => ({
    env: {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_PATH: join(FIXTURES, "pull_request_event.json"),
      INPUT_RULES: "rules.md",
      "INPUT_GITHUB-TOKEN": "fake-token",
    },
    argv: [],
  }));
  assert.equal(code, 0);
  const warnings = lines.filter((l) => l.startsWith("::warning::rules file line "));
  assert.equal(warnings.length, 2);
  assert.match(warnings[1]!, /got "100%25"/);
});
