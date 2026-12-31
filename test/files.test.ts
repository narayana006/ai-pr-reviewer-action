import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { parseDiff } from "../src/diff";
import { diffFromFiles, MAX_LISTED_FILES, type PullRequestFile } from "../src/files";
import { createRestClient, GitHubApiError } from "../src/github";
import { run } from "../src/main";
import { FakeGitHub, fakeFetch, fixture, FIXTURES } from "./helpers";

const pr = { owner: "example-org", repo: "shop-service", number: 7 };
const tooLarge = () => new GitHubApiError(406, "fetching the pull request diff", "diff exceeded the maximum number of files");

/** What the files API would list for a recorded diff. */
function listing(diff: string): PullRequestFile[] {
  return diff.split(/^(?=diff --git )/m).filter(Boolean).map((part) => {
    const file = parseDiff(part)[0]!;
    const patch = part.slice(part.indexOf("\n@@") + 1).replace(/\n$/, "");
    const changes = file.hunks.flatMap((h) => h.lines).filter((l) => l.kind !== "context").length;
    const status = file.status === "deleted" ? "removed" : file.status;
    return { filename: file.path, status, changes, patch };
  });
}

async function review(github: FakeGitHub, extra: Record<string, string> = {}) {
  const lines: string[] = [];
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_WORKSPACE: FIXTURES,
    GITHUB_EVENT_PATH: join(FIXTURES, "pull_request_event.json"),
    INPUT_RULES: "rules.md",
    "INPUT_GITHUB-TOKEN": "fake-token",
    ...extra,
  };
  await run({ env, argv: [], log: (l) => void lines.push(l), github });
  return lines;
}

test("listed files give the same result as the full diff", () => {
  const diff = fixture("sample.diff");
  const { files, withoutPatch } = diffFromFiles(listing(diff));
  assert.deepEqual(files, parseDiff(diff));
  assert.deepEqual(withoutPatch, []);
});

test("maps statuses and keeps unusual file names as they are", () => {
  const patch = "@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file";
  const { files } = diffFromFiles([
    { filename: "b/new name.ts", previousFilename: "a/old.ts", status: "renamed", changes: 2, patch },
    { filename: 'a "b"\tc.ts', status: "changed", changes: 2, patch },
    { filename: "gone.ts", status: "removed", changes: 1, patch: "@@ -1 +0,0 @@\n-a" },
    { filename: "new.ts", status: "added", changes: 1, patch: "@@ -0,0 +1 @@\n+++ b/other.ts" },
  ]);
  assert.deepEqual(files.map((f) => [f.path, f.oldPath, f.status]), [
    ["b/new name.ts", "a/old.ts", "renamed"],
    ['a "b"\tc.ts', 'a "b"\tc.ts', "modified"],
    ["gone.ts", "gone.ts", "deleted"],
    ["new.ts", "new.ts", "added"],
  ]);
  assert.equal(files[3]!.hunks[0]!.lines[0]!.content, "++ b/other.ts");
});

test("only files with changed lines count as missing a patch", () => {
  const { files, withoutPatch } = diffFromFiles([
    { filename: "logo.png", status: "added", changes: 0 },
    { filename: "huge.json", status: "modified", changes: 90000 },
  ]);
  assert.deepEqual(withoutPatch, ["huge.json"]);
  assert.deepEqual(files.map((f) => f.hunks.length), [0, 0]);
});

test("the client pages through the files API and stops at its limit", async () => {
  const page = (n: number) =>
    JSON.stringify(Array.from({ length: n }, (_, i) => ({ filename: `f${i}`, status: "added", changes: 1, patch: "@@ -0,0 +1 @@\n+x" })));
  const short = fakeFetch([
    { body: page(100) },
    { body: '[{"filename":"b","previous_filename":"a","status":"renamed","changes":0}]' },
  ]);
  const files = await createRestClient({ token: "t", fetch: short.fetch }).listPullRequestFiles(pr);
  assert.equal(files.length, 101);
  assert.deepEqual(files[100], { filename: "b", previousFilename: "a", status: "renamed", changes: 0 });
  assert.ok(short.calls[1]!.url.endsWith("/repos/example-org/shop-service/pulls/7/files?per_page=100&page=2"));

  const full = fakeFetch(Array.from({ length: 31 }, () => ({ body: page(100) })));
  const capped = await createRestClient({ token: "t", fetch: full.fetch }).listPullRequestFiles(pr);
  assert.equal(capped.length, MAX_LISTED_FILES);
  assert.equal(full.calls.length, 30);
});

test("a refused diff is reviewed and posted from the listed files", async () => {
  const github = new FakeGitHub("");
  github.failDiffWith = tooLarge();
  github.listed = listing(fixture("sample.diff"));
  const lines = await review(github);
  assert.equal(github.reviews[0]!.comments.length, 4);
  assert.ok(lines.some((l) => l.includes("(HTTP 406); read")));
  assert.ok(!lines.some((l) => l.startsWith("::warning::")));
});

test("warns about files without a patch, except excluded ones", async () => {
  const github = new FakeGitHub("");
  github.failDiffWith = tooLarge();
  github.listed = ["huge.json", "odd\n::error::x", "dist/app.js"].map((filename) => ({ filename, status: "modified", changes: 9 }));
  const lines = await review(github, { INPUT_EXCLUDE: "dist/**" });
  const warning = lines.find((l) => l.startsWith("::warning::"))!;
  assert.match(warning, /no patch for 2 file\(s\).*: "huge\.json", "odd\\n::error::x"$/);
});

test("warns when the listing reaches GitHub's limit", async () => {
  const github = new FakeGitHub("");
  github.failDiffWith = tooLarge();
  github.listed = Array.from({ length: MAX_LISTED_FILES }, (_, i) => ({ filename: `f${i}`, status: "added", changes: 0 }));
  assert.ok((await review(github)).some((l) => l.startsWith("::warning::GitHub lists at most 3000 files")));
});

test("other errors while fetching the diff still fail the run", async () => {
  const github = new FakeGitHub("");
  github.failDiffWith = new GitHubApiError(404, "fetching the pull request diff", "Not Found");
  await assert.rejects(review(github), /HTTP 404/);
});
