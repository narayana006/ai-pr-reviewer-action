import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDiff } from "../src/diff";
import {
  createHttpReviewer,
  parseModelFindings,
  renderDiffForModel,
  splitDiffForModel,
  validateEndpoint,
} from "../src/model";
import { parseRules } from "../src/rules";
import { fakeFetch, fixture } from "./helpers";

const files = parseDiff(fixture("sample.diff"));
const rules = parseRules(fixture("rules.md"));
const envelope = (content: string) => JSON.stringify({ choices: [{ message: { role: "assistant", content } }] });

const floatFinding = {
  rule: "Money is never a float",
  path: "src/billing/invoice.ts",
  line: 17,
  message: "unitCents is divided by 100, which turns the subtotal into a float.",
  confidence: 0.9,
  suggestion: "  const subtotal = order.lines.reduce((sum, l) => sum + l.quantity * l.unitCents, 0);\n",
};

test("sends rules and a numbered diff to the configured endpoint", async () => {
  const { fetch, calls } = fakeFetch([{ body: envelope(JSON.stringify({ findings: [floatFinding] })) }]);
  const reviewer = createHttpReviewer({
    endpoint: "https://models.example.com/v1/chat/completions",
    apiKey: "test-key",
    model: "example-model",
    fetch,
  });
  const findings = await reviewer.review({ rules, files });

  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, "https://models.example.com/v1/chat/completions");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.authorization, "Bearer test-key");
  const body = JSON.parse(call.body!) as { model: string; messages: { role: string; content: string }[] };
  assert.equal(body.model, "example-model");
  assert.deepEqual(body.messages.map((m) => m.role), ["system", "user"]);
  const prompt = body.messages[1]!.content;
  assert.match(prompt, /5\. Money is never a float \(applies to: src\/billing\/\*\*\)/);
  assert.match(prompt, /### src\/billing\/invoice\.ts/);
  assert.match(prompt, / {3}17 \+ {3}const subtotal = order\.lines/);

  assert.deepEqual(findings, [
    { ...floatFinding, suggestion: floatFinding.suggestion.trimEnd(), source: "model" },
  ]);
});

test("omits the authorization header and model when they are not configured", async () => {
  const { fetch, calls } = fakeFetch([{ body: '{"findings": []}' }]);
  const reviewer = createHttpReviewer({ endpoint: "http://localhost:8080/review", fetch });
  assert.deepEqual(await reviewer.review({ rules, files }), []);
  assert.equal(calls[0]!.headers.authorization, undefined);
  assert.equal("model" in JSON.parse(calls[0]!.body!), false);
});

test("drops findings that are not anchored to a known rule and an added line", () => {
  const reply = JSON.stringify({
    findings: [
      floatFinding,
      { ...floatFinding, rule: "Made-up rule" },
      { ...floatFinding, line: 14 }, // context line, not added
      { ...floatFinding, path: "src/other.ts" },
      { ...floatFinding, path: "docs/setup.md", line: 3 }, // rule is scoped to src/billing
      { ...floatFinding, line: 18, confidence: "very" },
      { ...floatFinding, line: 18, message: "" },
      "not an object",
    ],
  });
  const findings = parseModelFindings(reply, { rules, files });
  assert.deepEqual(findings.map((f) => f.line), [17]);
});

test("accepts fenced JSON, bare arrays and clamps confidence", () => {
  const fenced = "Here you go:\n```json\n" + JSON.stringify([{ ...floatFinding, confidence: 7 }]) + "\n```";
  const findings = parseModelFindings(fenced, { rules, files });
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.confidence, 1);
  assert.equal(findings[0]!.rule, "Money is never a float");
});

test("fails clearly on HTTP errors and unusable replies", async () => {
  const endpoint = "https://models.example.com/review";
  const bad = fakeFetch([{ status: 500, body: "upstream exploded" }]);
  await assert.rejects(
    createHttpReviewer({ endpoint, fetch: bad.fetch }).review({ rules, files }),
    /model endpoint returned HTTP 500/,
  );
  const prose = fakeFetch([{ body: envelope("I could not find anything worth mentioning.") }]);
  await assert.rejects(
    createHttpReviewer({ endpoint, fetch: prose.fetch }).review({ rules, files }),
    /did not contain JSON/,
  );
  const html = fakeFetch([{ body: "<html>gateway</html>" }]);
  await assert.rejects(
    createHttpReviewer({ endpoint, fetch: html.fetch }).review({ rules, files }),
    /did not return JSON/,
  );
});

test("makes no request when there is nothing to review", async () => {
  const { fetch, calls } = fakeFetch([]);
  const reviewer = createHttpReviewer({ endpoint: "https://models.example.com/review", fetch });
  assert.deepEqual(await reviewer.review({ rules, files: [] }), []);
  assert.equal(calls.length, 0);
});

test("refuses endpoints that would send the key in clear text", () => {
  assert.throws(() => validateEndpoint("http://models.example.com/v1"), /must use https/);
  assert.throws(() => validateEndpoint("not a url"), /not a valid URL/);
  assert.equal(validateEndpoint("http://127.0.0.1:9000/v1").port, "9000");
  assert.equal(validateEndpoint("https://models.example.com/v1").hostname, "models.example.com");
});

test("reports a file that fits the size budget only in part", () => {
  const { text, omittedFiles, partialFiles } = renderDiffForModel(files, 900);
  assert.deepEqual(omittedFiles, []);
  assert.deepEqual(partialFiles, ["src/billing/invoice.ts"]);
  assert.match(text, /### src\/billing\/invoice\.ts\n\(one part of a larger diff/);
  assert.match(text, /### docs\/setup\.md/);
  assert.ok(text.length <= 900);
  assert.deepEqual(renderDiffForModel(files, 60_000).omittedFiles, []);
});

test("keeps multi-line findings whose range fits in one hunk", () => {
  const multi = {
    ...floatFinding,
    start_line: 16,
    line: 17,
    suggestion: "  const rates = await fetchRates(RATES_URL);\n  const subtotalCents = sumCents(order.lines);",
  };
  const [finding] = parseModelFindings(JSON.stringify({ findings: [multi] }), { rules, files });
  assert.equal(finding!.startLine, 16);
  assert.equal(finding!.line, 17);
  assert.equal(finding!.suggestion, multi.suggestion);

  // start_line equal to line is an ordinary single-line finding.
  const [single] = parseModelFindings(JSON.stringify([{ ...floatFinding, start_line: 17 }]), { rules, files });
  assert.equal(single!.startLine, undefined);
  assert.ok(single!.suggestion);
});

test("falls back to one line and drops the suggestion when the range is unusable", () => {
  const reply = JSON.stringify([
    { ...floatFinding, start_line: 3 }, // crosses into another hunk
    { ...floatFinding, start_line: 20 }, // after the end line
  ]);
  const findings = parseModelFindings(reply, { rules, files });
  assert.equal(findings.length, 2);
  for (const f of findings) {
    assert.equal(f.line, 17);
    assert.equal(f.startLine, undefined);
    assert.equal(f.suggestion, undefined);
  }
});

test("tells the model how to report multi-line findings", async () => {
  const { fetch, calls } = fakeFetch([{ body: '{"findings": []}' }]);
  await createHttpReviewer({ endpoint: "https://models.example.com/review", fetch }).review({ rules, files });
  const system = (JSON.parse(calls[0]!.body!) as { messages: { content: string }[] }).messages[0]!.content;
  assert.match(system, /"start_line"/);
});

// In the sample diff invoice.ts renders to about 1,040 characters and the two
// other files to about 450 together, so a 1,100 character budget needs two requests.
const docsFinding = {
  rule: "Use the HTTPS API host",
  path: "docs/setup.md",
  line: 3,
  message: "The docs point at the plain HTTP host.",
  confidence: 0.9,
};

test("splits the diff by file into several chunks within the budget", () => {
  const { batches, omittedFiles } = splitDiffForModel(files, 1100, 4);
  assert.equal(batches.length, 2);
  assert.deepEqual(omittedFiles, []);
  for (const batch of batches) assert.ok(batch.length <= 1100);
  assert.match(batches[0]!, /### src\/billing\/invoice\.ts/);
  assert.doesNotMatch(batches[0]!, /### docs\/setup\.md/);
  assert.match(batches[1]!, /### src\/billing\/invoice\.test\.ts/);
  assert.match(batches[1]!, /### docs\/setup\.md/);

  // With room for only one request the files that do not fit are reported.
  const capped = splitDiffForModel(files, 1100, 1);
  assert.equal(capped.batches.length, 1);
  assert.deepEqual(capped.omittedFiles, ["src/billing/invoice.test.ts", "docs/setup.md"]);

  // With one request, a file larger than it does not displace the smaller ones.
  const small = splitDiffForModel(files, 900, 1);
  assert.deepEqual([small.omittedFiles, small.partialFiles], [[], ["src/billing/invoice.ts"]]);
  assert.equal(small.batches.length, 1);
  assert.match(small.batches[0]!, /### src\/billing\/invoice\.test\.ts/);
  assert.match(small.batches[0]!, /### docs\/setup\.md/);

  // With more requests the large file is split and sent completely.
  const roomy = splitDiffForModel(files, 900, 4);
  assert.deepEqual([roomy.omittedFiles, roomy.partialFiles], [[], []]);
});

test("sends one request per chunk and merges the findings", async () => {
  const { fetch, calls } = fakeFetch([
    { body: envelope(JSON.stringify({ findings: [floatFinding] })) },
    { body: envelope(JSON.stringify({ findings: [docsFinding] })) },
  ]);
  const reviewer = createHttpReviewer({
    endpoint: "https://models.example.com/review",
    fetch,
    maxDiffChars: 1100,
  });
  const findings = await reviewer.review({ rules, files });

  assert.equal(calls.length, 2);
  const prompts = calls.map((c) => (JSON.parse(c.body!) as { messages: { content: string }[] }).messages[1]!.content);
  for (const prompt of prompts) assert.match(prompt, /Money is never a float/);
  assert.match(prompts[0]!, /### src\/billing\/invoice\.ts/);
  assert.doesNotMatch(prompts[1]!, /### src\/billing\/invoice\.ts\n/);
  assert.match(prompts[1]!, /### docs\/setup\.md/);
  assert.deepEqual(findings.map((f) => `${f.path}:${f.line}`), ["src/billing/invoice.ts:17", "docs/setup.md:3"]);
});

test("respects the request cap", async () => {
  const { fetch, calls } = fakeFetch([{ body: '{"findings": []}' }]);
  const reviewer = createHttpReviewer({
    endpoint: "https://models.example.com/review",
    fetch,
    maxDiffChars: 1100,
    maxRequests: 1,
  });
  assert.deepEqual(await reviewer.review({ rules, files }), []);
  assert.equal(calls.length, 1);
});

test("keeps findings from chunks that succeeded and fails only when all fail", async () => {
  const endpoint = "https://models.example.com/review";
  const partial = fakeFetch([
    { status: 503, body: "busy" },
    { body: JSON.stringify({ findings: [docsFinding] }) },
  ]);
  const findings = await createHttpReviewer({ endpoint, fetch: partial.fetch, maxDiffChars: 1100 }).review({
    rules,
    files,
  });
  assert.deepEqual(findings.map((f) => f.path), ["docs/setup.md"]);

  const down = fakeFetch([
    { status: 503, body: "busy" },
    { status: 503, body: "busy" },
  ]);
  await assert.rejects(
    createHttpReviewer({ endpoint, fetch: down.fetch, maxDiffChars: 1100 }).review({ rules, files }),
    /all 2 model requests failed \(request 1 of 2: model endpoint returned HTTP 503\)/,
  );
});

/** A diff that adds one new file made of the given lines. */
const newFileDiff = (path: string, lines: string[]) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n` +
  `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}\n`).join("")}`;

/** New-side line numbers of the added lines rendered in the batches, in order. */
const sentLines = (batches: string[]) =>
  batches.flatMap((b) => [...b.matchAll(/^ *(\d+) \+ /gm)].map((m) => Number(m[1])));

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test("splits a large file between hunks when the hunks fit", () => {
  const hunk = (start: number) =>
    `@@ -${start},2 +${start},3 @@\n before ${start}\n+added ${start}\n after ${start}\n`;
  const big = parseDiff(
    `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n${[10, 20, 30, 40].map(hunk).join("")}`,
  );
  const { batches, omittedFiles, partialFiles } = splitDiffForModel(big, 230, 4);
  assert.equal(batches.length, 2);
  assert.deepEqual([omittedFiles, partialFiles], [[], []]);
  assert.deepEqual(sentLines(batches), [11, 21, 31, 41]);
  for (const batch of batches) {
    assert.ok(batch.length <= 230);
    assert.match(batch, /^### a\.ts\n\(one part of a larger diff of this file\)\n@@/);
    // Every hunk is complete: as many leading as trailing context lines.
    assert.equal(batch.match(/before/g)!.length, batch.match(/after/g)!.length);
  }
});

test("cuts a hunk that is too large between lines, sending every line once", () => {
  const big = parseDiff(newFileDiff("src/new.ts", range(50).map((n) => `const v${n} = ${n};`)));
  const { batches, omittedFiles, partialFiles } = splitDiffForModel(big, 400, 10);
  assert.ok(batches.length > 1);
  assert.deepEqual([omittedFiles, partialFiles], [[], []]);
  assert.deepEqual(sentLines(batches), range(50));
  for (const batch of batches) {
    assert.ok(batch.length <= 400);
    const sent = sentLines([batch]);
    assert.ok(batch.includes(`@@ new lines ${sent[0]}-${sent[sent.length - 1]} @@`));
  }
});

test("reports files that were sent only in part", () => {
  const lines = range(50).map((n) => `const v${n} = ${n};`);
  const capped = splitDiffForModel(parseDiff(newFileDiff("src/new.ts", lines)), 400, 2);
  assert.equal(capped.batches.length, 2);
  assert.deepEqual([capped.omittedFiles, capped.partialFiles], [[], ["src/new.ts"]]);

  // One line that can never fit is left out; the lines around it are sent.
  const minified = parseDiff(newFileDiff("src/new.ts", ["one", "x".repeat(500), "three"]));
  const around = splitDiffForModel(minified, 400, 4);
  assert.deepEqual(sentLines(around.batches), [1, 3]);
  assert.deepEqual([around.omittedFiles, around.partialFiles], [[], ["src/new.ts"]]);

  const onlyLong = splitDiffForModel(parseDiff(newFileDiff("a.min.js", ["x".repeat(500)])), 400, 4);
  assert.deepEqual(onlyLong, { batches: [], omittedFiles: ["a.min.js"], partialFiles: [] });
});

test("does not spend requests on parts of a file that add nothing", () => {
  const removed = range(40).map((n) => `-old line ${n}\n`).join("");
  const diff = parseDiff(
    `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,41 +1,1 @@\n${removed} kept\n` +
      "@@ -60,1 +20,2 @@\n kept too\n+new line\n",
  );
  const { batches, omittedFiles, partialFiles } = splitDiffForModel(diff, 300, 9);
  assert.equal(batches.length, 1);
  assert.deepEqual(sentLines(batches), [21]);
  assert.deepEqual([omittedFiles, partialFiles], [[], []]);
});

test("merges findings from the parts of one large file", async () => {
  const big = parseDiff(newFileDiff("src/billing/new.ts", range(30).map((n) => `const v${n} = ${n} / 100;`)));
  const at = (line: number) => ({ ...floatFinding, path: "src/billing/new.ts", line });
  const { fetch, calls } = fakeFetch([
    { body: JSON.stringify({ findings: [at(2)] }) },
    { body: JSON.stringify({ findings: [at(29)] }) },
  ]);
  const findings = await createHttpReviewer({
    endpoint: "https://models.example.com/review",
    fetch,
    maxDiffChars: 700,
  }).review({ rules, files: big });
  assert.equal(calls.length, 2);
  assert.deepEqual(findings.map((f) => f.line), [2, 29]);
});
