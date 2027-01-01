import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parseDiff } from "../src/diff";
import { createRestClient, GitHubApiError } from "../src/github";
import { run } from "../src/main";
import { postReview, reviewDiff } from "../src/review";
import { parseRules } from "../src/rules";
import { FakeGitHub, fakeFetch, fixture, FIXTURES } from "./helpers";

const pr = { owner: "example-org", repo: "shop-service", number: 7 };
const unplaceable = () =>
  new GitHubApiError(422, "creating a review comment", "Validation Failed (line could not be resolved)");

async function sampleFindings() {
  const files = parseDiff(fixture("sample.diff"));
  return (await reviewDiff({ files, rules: parseRules(fixture("rules.md")), threshold: 0.8 })).findings;
}

function refusingGitHub() {
  const github = new FakeGitHub(fixture("sample.diff"));
  github.failCreateWith = new GitHubApiError(422, "creating the review", "Unprocessable Entity");
  return github;
}

test("when the review is refused, the comments GitHub accepts are still posted", async () => {
  const github = refusingGitHub();
  github.failCommentWith = (c) => (c.line === 16 ? unplaceable() : null);
  const findings = await sampleFindings();
  const outcome = await postReview(github, pr, "abc123", findings, 20);

  assert.equal(outcome.posted, 3);
  assert.deepEqual(outcome.rejected.map((r) => r.finding.line), [16]);
  assert.match(outcome.rejected[0]!.reason, /line could not be resolved/);
  assert.deepEqual(github.single.map((s) => s.comment.line).sort((a, b) => a - b), [3, 18, 22]);
  assert.ok(github.single.every((s) => s.commitId === "abc123"));

  // The next run retries only the refused comment.
  github.failCommentWith = () => null;
  const again = await postReview(github, pr, "abc123", findings, 20);
  assert.equal(again.duplicates, 3);
  assert.equal(again.posted, 1);
});

test("a rate limit part-way stops posting and reports the rest", async () => {
  const github = refusingGitHub();
  let attempts = 0;
  github.failCommentWith = () =>
    ++attempts > 1 ? new GitHubApiError(403, "creating a review comment", "secondary rate limit") : null;
  const outcome = await postReview(github, pr, "abc123", await sampleFindings(), 20);
  assert.equal(outcome.posted, 1);
  assert.equal(outcome.rejected.length, 3);
  assert.equal(attempts, 2);
});

test("failures other than 422 are not retried comment by comment", async () => {
  const github = refusingGitHub();
  github.failCreateWith = new GitHubApiError(403, "creating the review", "Resource not accessible");
  await assert.rejects(postReview(github, pr, "abc123", await sampleFindings(), 20), /HTTP 403/);
  assert.equal(github.single.length, 0);
});

test("the action warns about each refused comment and does not fail", async () => {
  const github = refusingGitHub();
  github.failCommentWith = (c) => (c.line === 16 ? unplaceable() : null);
  const lines: string[] = [];
  const code = await run({
    env: {
      GITHUB_ACTIONS: "true",
      GITHUB_WORKSPACE: FIXTURES,
      GITHUB_EVENT_PATH: join(FIXTURES, "pull_request_event.json"),
      INPUT_RULES: "rules.md",
      "INPUT_GITHUB-TOKEN": "fake-token",
    },
    argv: [],
    log: (line) => void lines.push(line),
    github,
  });
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.startsWith("Posted 3 comment(s)")));
  const warnings = lines.filter((l) => l.startsWith("::warning::"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /Comment on src\/billing\/invoice\.ts:16 \[Use the HTTPS API host\] was not posted: .*HTTP 422/);
});

test("the REST client posts a single comment and includes GitHub's error entries", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 201, body: "{}" },
    { status: 422, body: '{"message":"Validation Failed","errors":[{"message":"line must be part of the diff"}]}' },
    { status: 422, body: '{"message":"Unprocessable Entity","errors":["Line could not be resolved"]}' },
  ]);
  const client = createRestClient({ token: "t", fetch });
  const comment = { path: "src/a.ts", startLine: 10, line: 12, body: "note" };
  await client.createReviewComment(pr, "abc123", comment);
  assert.equal(calls[0]!.method, "POST");
  assert.ok(calls[0]!.url.endsWith("/repos/example-org/shop-service/pulls/7/comments"));
  assert.deepEqual(JSON.parse(calls[0]!.body!), {
    commit_id: "abc123",
    path: "src/a.ts",
    start_line: 10,
    start_side: "RIGHT",
    line: 12,
    side: "RIGHT",
    body: "note",
  });
  await assert.rejects(
    client.createReviewComment(pr, "abc123", comment),
    /HTTP 422: Validation Failed \(line must be part of the diff\)/,
  );
  await assert.rejects(
    client.createReview(pr, { commitId: "abc123", body: "", comments: [comment] }),
    /HTTP 422: Unprocessable Entity \(Line could not be resolved\)/,
  );
});
