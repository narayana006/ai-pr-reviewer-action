# ai-pr-reviewer-action

A GitHub Action that reviews a pull request diff against rules your team writes in `.ai-review.md`, and leaves inline comments only for findings above a confidence threshold.

**Status: first working version (0.1).** Deterministic rule checks (line by line, across lines with `multiline`, or on deleted lines with `removed`), `requires-change` rules for files that must change together, `new-file` rules for files that should not be added, path scoping, a global `exclude` list, the confidence threshold, inline comments with suggested fixes (including multi-line ranges), splitting large diffs (and single large files) across several model requests, reviewing pull requests whose diff GitHub refuses to return in one piece, posting the remaining comments when GitHub refuses one of them, reading the rules from the pull request's base commit and inline `ai-review-ignore` markers, a dry-run/command-line mode, a `--check-rules` validator, warnings for mistyped rule settings, SARIF output for code scanning and workflow-command annotations all work today and are covered by tests. The model reviewer is implemented as an optional HTTP client and is off unless you configure an endpoint; it has only been tested against a fake endpoint, never against a real model service. Posting comments has been tested against a fake GitHub client, not yet on a live pull request. There is no `v1` tag yet, so pin to `main` or a commit SHA.

## How it works

1. You write rules in `.ai-review.md`. Each rule is a heading, a plain-English description and, optionally, a pattern.
2. On a pull request the action fetches the diff, splits it into hunks, and checks every **added** line against the rules that apply to that file (rules with `removed: true` check the deleted lines instead).
3. Rules with a `pattern`, `requires-change` or `new-file` setting are checked deterministically, with no model and no network calls beyond the GitHub API.
4. If (and only if) you configure a model endpoint, the rules (except `requires-change`, `removed` and `new-file` rules) and the diff are also sent there, and the model's findings are validated and merged in.
5. Findings below the confidence threshold are dropped. The rest are posted as one review with inline comments.

## Quick start

Add a rules file to your repository:

```markdown
# Review rules

## No console.log in application code
- paths: src/**
- exclude: src/**/*.test.ts
- pattern: `console\.log\(`
- confidence: 0.95

Use the shared logger instead of console.log so output can be filtered by level.

## Use the HTTPS API host
- pattern: `http://api\.example\.com`
- replace: `https://api.example.com`
- message: Call the API over HTTPS; the plain HTTP host is being retired.
```

And a workflow:

```yaml
name: Review
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: narayana006/ai-pr-reviewer-action@main
        with:
          rules: .ai-review.md
          confidence-threshold: "0.8"
```

The checkout step is needed because the rules file is read from the workspace.

## Try it locally

The same code runs from a terminal and only prints what it finds. You need Node.js 20 or newer; there is nothing to install because the bundled `dist/index.js` has no dependencies.

```bash
git clone https://github.com/narayana006/ai-pr-reviewer-action
cd ai-pr-reviewer-action
node dist/index.js --diff examples/sample.diff --rules examples/.ai-review.md
```

Output:

```text
docs/setup.md:3  [Use the HTTPS API host]  confidence 1.00  (rule)
    Call the API over HTTPS; the plain HTTP host is being retired.
    suggested fix: Point the client at https://api.example.com while developing.
src/billing/invoice.ts:16  [Use the HTTPS API host]  confidence 1.00  (rule)
    Call the API over HTTPS; the plain HTTP host is being retired.
    suggested fix: const rates = await fetchRates("https://api.example.com/v2/rates");
src/billing/invoice.ts:18  [No console.log in application code]  confidence 0.95  (rule)
    Use the shared logger instead of console.log so output can be filtered by level.
src/billing/invoice.ts:22  [No hard-coded credentials]  confidence 0.85  (rule)
    Credentials belong in the secret store, never in source files.
4 findings at or above confidence 0.80, 1 below the threshold not shown
```

The dropped finding is a `TODO` rule with confidence 0.6; add `--threshold 0.5` to see it. The `console.log` added to `invoice.test.ts` is not reported because that rule excludes test files. To review your own work: `git diff main... | node dist/index.js --diff - --rules .ai-review.md`.

Before committing a rules file, check it without any diff:

```bash
node dist/index.js --check-rules --rules examples/.ai-review.md
```

```text
line 6: No console.log in application code  [pattern; confidence 0.95; src/**; exclude src/**/*.test.ts]
line 14: Use the HTTPS API host  [pattern; confidence 1.00; all files; suggests fix]
line 19: No hard-coded credentials  [pattern; confidence 0.85; all files]
line 26: TODO comments need an issue reference  [pattern; confidence 0.60; all files]
line 31: Money is never a float  [model only; confidence 1.00; src/billing/**]
5 rule(s) OK: 4 with a pattern, 1 model only.
```

An invalid regular expression, a bad confidence, a duplicate name, a missing file or a file with no rules prints the error (with the line number) and exits with status 1.

Other options: `--exclude 'docs/**,*.lock'` to skip files, `--json` for machine-readable output, `--sarif review.sarif` to also write a SARIF file (see [SARIF output](#sarif-output-for-code-scanning)), `--annotations` to also print GitHub annotation commands (see [Annotations](#annotations-on-the-files-changed-tab)), `--fail-on-findings` for a non-zero exit status, `--help` for the full list.

## Writing rules

Every `## ` heading starts a rule. Bullets of the form `- key: value` under the heading are settings; all other text is the description. Text before the first rule, and anything under a `# ` heading, is ignored, so you can add notes for humans.

| Setting | Meaning |
| --- | --- |
| `paths` | Comma-separated globs the rule applies to. Default: every file. |
| `exclude` | Comma-separated globs to skip. Wins over `paths`. |
| `pattern` | JavaScript regular expression tested against each added line. Backticks around it are optional. |
| `multiline` | `true` to match the pattern against whole blocks of added lines, so it can span line breaks. Needs `pattern`. See [Patterns that span lines](#patterns-that-span-lines). |
| `removed` | `true` to match the pattern against deleted lines instead of added ones. Needs `pattern`; cannot be combined with `multiline` or `replace`. See [Lines that must not be removed](#lines-that-must-not-be-removed). |
| `unless` | Regular expression (same flags as `pattern`). A line that matches `pattern` but also matches `unless` is not reported, for example `pattern: TODO` with `unless: TODO\(#\d+\)`. Needs `pattern`. Applies to pattern checks only. |
| `requires-change` | Comma-separated globs. The rule is reported only when no changed file matches any of them. See [Files that must change together](#files-that-must-change-together). |
| `new-file` | `true` to apply the rule only to files the pull request adds. Without `pattern` or `requires-change`, each such file is reported once. Cannot be combined with `removed`. See [Files that must not be added](#files-that-must-not-be-added). |
| `ignore-case` | `true` to match the pattern case-insensitively. |
| `replace` | Replacement for the matched text (`$1` groups work). Produces a GitHub suggestion the author can apply with one click. Needs `pattern`. |
| `message` | Comment text. Default: the rule's description. |
| `confidence` | 0 to 1, assigned to pattern matches of this rule. Default: 1. |

Globs support `*`, `**` and `?`. A glob without a slash (`*.md`) matches in any directory; a glob ending in a slash (`src/`) matches everything below it.

A rule without `pattern`, `requires-change` or `new-file` is plain English only. It is skipped by the deterministic checks and used only by the model reviewer. Mistakes in the file (an invalid regular expression, a confidence outside 0 to 1, a duplicate rule name) fail the run with the line number.

See [examples/.ai-review.md](examples/.ai-review.md) for a complete file.

### Mistyped settings

A bullet whose key is not a setting is part of the description, so `- Note: ...` is fine. That also means a slip such as `- path: src/**` would leave the rule applying to every file. Keys that are close to a real setting, and on/off settings with a value other than `true` or `false` (`yes`/`no` and `on`/`off` also work), therefore give a warning:

```markdown
## No debug output
- path: src/**
- pattern: console\.log
- ignore-case: ture

Use the logger.
```

`--check-rules` prints for this file:

```text
line 1: No debug output  [pattern; confidence 1.00; all files]
warning: rules file line 2: "path" in rule "No debug output" is not a setting and was read as description; did you mean "paths"?
warning: rules file line 4: ignore-case should be true or false, got "ture"; it is treated as false
1 rule(s) OK: 1 with a pattern, 0 model only. 2 warning(s).
```

- Warnings never change the exit status or the findings; the rule runs as it was read.
- Reviews print them too: as `::warning::` lines in the action, and under `ruleWarnings` with `--json`.
- Only near misses are caught (a letter or two off, a wrong separator as in `new_file`, or `include` for `paths`). Any other unknown key is taken as prose without a warning.

## Patterns that span lines

By default a pattern sees one added line at a time. With `multiline: true` it is matched against each block of consecutive added lines joined by newlines, which covers constructs such as an empty `catch` block:

```markdown
## No empty catch blocks
- paths: src/**
- pattern: `catch\s*(\(\w+\))?\s*\{\s*\}`
- multiline: true
- confidence: 0.9

Handle the error or log it; an empty catch hides failures.
```

For a diff that adds `} catch (err) {` on line 4 and `}` on line 5 this prints:

```text
src/load.ts:4-5  [No empty catch blocks]  confidence 0.90  (rule)
    Handle the error or log it; an empty catch hides failures.
1 finding at or above confidence 0.80
```

- The finding covers every line the match touches and is posted as one comment over that range.
- Use `\s` or `\n` to cross a line break; `.` does not match one. `^` and `$` match at the start and end of each line.
- Unchanged lines end a block, so a construct that is only partly new is not matched. Removed lines do not end a block.
- `unless` is tested against all the lines of the range, and `replace` produces a suggestion that rewrites the whole range.
- Matches of one rule that share a line are reported as one finding.

## Lines that must not be removed

With `removed: true` a pattern is matched against the lines a pull request deletes, for things that should not disappear unnoticed, such as an authentication check:

```markdown
## Keep authentication checks
- paths: src/**
- pattern: `requireAuth\(`
- removed: true
- confidence: 0.9

This change removes an authentication check. Explain why it is safe.
```

For a diff that deletes `requireAuth(req);` from line 12 of `src/routes.ts` this prints:

```text
src/routes.ts:12 (removed)  [Keep authentication checks]  confidence 0.90  (rule)
    This change removes an authentication check. Explain why it is safe.
1 finding at or above confidence 0.80
```

- The line number is the one in the old file. The pull request comment is placed on the deleted line (the left side of the diff). In `--json` output these findings have `"side": "old"`.
- A line that is added back in the same file with only its leading or trailing whitespace changed counts as moved, not removed. A line that is edited, or moved to another file, is reported.
- Lines of deleted files are checked too.
- `unless` is tested against the deleted line.
- `ai-review-ignore` markers have no effect on these findings, because they are read from added lines only.
- SARIF and annotations can only point at the new version of a file, so there the finding is placed on the file (line 1 in SARIF) and its text names the old line.
- These rules are never sent to the model reviewer. Posting on deleted lines has been tested against a fake GitHub client only.

## Files that must change together

`requires-change` covers rules such as "a migration needs a docs update" or "a new dependency needs the lockfile":

```markdown
## Document schema changes
- paths: migrations/**
- requires-change: docs/schema.md
- confidence: 0.9

Update docs/schema.md when a migration changes the database.
```

A diff that adds a migration without touching `docs/schema.md` gives:

```text
migrations/007_add_email.sql:1  [Document schema changes]  confidence 0.90  (rule)
    Update docs/schema.md when a migration changes the database.
1 finding at or above confidence 0.80
```

- The rule is reported once per run, on the first added line of the first file it applies to. If those files only have removed lines, there is no line to comment on and nothing is reported.
- With several globs, a change to any one matching file is enough. Deleting that file does not count.
- Files skipped by the global `exclude` still count as changed, so you can exclude `package-lock.json` from review and also require it.
- Together with `pattern`, every matching line is reported, but only while the required change is missing.
- Only the fact that a file changed is checked, not what changed in it. These rules are never sent to the model reviewer.

## Files that must not be added

`new-file: true` limits a rule to files the pull request creates. On its own it reports each of those files, for things such as committed environment files or a folder that is closed to new code:

```markdown
## No environment files
- paths: .env, .env.*
- exclude: .env.example
- new-file: true
- confidence: 0.95

Environment files hold secrets. Commit .env.example instead.
```

For a diff that creates `services/api/.env` this prints:

```text
services/api/.env:1  [No environment files]  confidence 0.95  (rule)
    Environment files hold secrets. Commit .env.example instead.
1 finding at or above confidence 0.80
```

- Each new file is reported once, on its first line. Editing a file that already exists is not reported, and neither is renaming or moving one.
- With `pattern`, only the added lines of new files are checked, so old files are left alone when you introduce a stricter rule.
- With `requires-change`, only new files need the companion change, for example a new migration but not an edited one.
- New files that are binary or empty have no line to comment on, so they are not reported.
- These rules are never sent to the model reviewer.

## Suppressing a finding on one line

Put `ai-review-ignore` in a comment on an added line and no rule is reported there. To exempt only some rules, list them after a colon (names are compared ignoring case):

```ts
console.log(banner); // ai-review-ignore
const token = "dev-only"; // ai-review-ignore: No hard-coded credentials, TODO comments need an issue reference
```

The marker works with any comment style (`#`, `//`, `/* ... */`, `<!-- ... -->`). It applies to pattern findings and to model findings; a multi-line finding is skipped if its first or last line is marked. Only lines added in the pull request are looked at. Skipped findings are counted in the report (`3 skipped by ai-review-ignore`) and in the `--json` output, so they stay visible. Note that the author of a pull request can add the marker, so it is a convenience for known exceptions, not a security control.

## Inputs and outputs

| Input | Default | Description |
| --- | --- | --- |
| `rules` | `.ai-review.md` | Path to the rules file. |
| `rules-from-base` | `false` | Read the rules file from the pull request's base commit through the GitHub API instead of the workspace. See [Protecting the rules](#protecting-the-rules). |
| `exclude` | | Comma- or newline-separated globs of files that are never reviewed (for example `dist/**, package-lock.json`). Applies to every rule and to the model reviewer, so excluded files are also not sent to the model. Same glob syntax as in rules. |
| `confidence-threshold` | `0.8` | Findings below this are not reported. |
| `max-comments` | `20` | Cap on inline comments per run; the most confident findings are kept. |
| `github-token` | `${{ github.token }}` | Used to read the diff and post the review. |
| `dry-run` | `false` | Log findings and post nothing. |
| `fail-on-findings` | `false` | Fail the step when any finding meets the threshold. |
| `sarif-file` | | Also write the reported findings to this SARIF 2.1.0 file (relative to the workspace). See [SARIF output](#sarif-output-for-code-scanning). |
| `annotations` | `false` | Also print each reported finding as a workflow-command annotation. See [Annotations](#annotations-on-the-files-changed-tab). |
| `diff-file` | | Review a diff file from the workspace instead of the pull request. Nothing is posted. |
| `model-endpoint` | | Optional URL of a model endpoint. Empty means no model is called. |
| `model-api-key` | | Bearer token for the endpoint. |
| `model-name` | | Model name sent in the request. |
| `model-max-requests` | `4` | Most model requests one run may make when a large diff is split (1 to 20). |

Outputs: `findings-count` and `comments-posted`. A table of findings is also written to the job summary.

Comments are posted only when the action runs inside GitHub Actions on a `pull_request` event with `dry-run` off and no `diff-file`. Each comment carries a hidden marker, so re-running on the same pull request does not repeat a comment that is already on that line.

## When GitHub refuses a comment

GitHub accepts or refuses a review as a whole, so a single comment on a line it cannot place (HTTP 422) would lose all the others. When that happens the action posts the comments one at a time instead, and names each refused one in a warning:

```text
Posted 3 comment(s); 0 already posted earlier, 0 over the max-comments limit.
::warning::Comment on src/billing/invoice.ts:16 [Use the HTTPS API host] was not posted: GitHub API creating a review comment failed with HTTP 422: Validation Failed (line must be part of the diff)
```

- Refused comments do not fail the step. The findings are still in the log, the job summary, and the SARIF file and annotations if those are on.
- Comments posted this way appear individually, without the review's summary line.
- If posting stops part-way for another reason, such as a rate limit, the comments not posted are listed in the same way. Re-running posts only the ones that are missing.
- This has been tested against fake GitHub responses only, not on a live pull request.

## Very large pull requests

GitHub refuses to return the diff of a very large pull request (roughly more than 300 files) and answers with HTTP 406. The action then lists the changed files through `GET /repos/{owner}/{repo}/pulls/{number}/files`, 100 per request, and reviews the patch of each file. There is nothing to configure, and rules, comments and outputs work the same way. The log says when this happened:

```text
GitHub did not return the diff in one piece (HTTP 406); read 412 file(s) from the files API instead.
::warning::GitHub returned no patch for 1 file(s), so their lines were not reviewed: "data/huge.json"
```

- GitHub can leave out the patch of a file, for example when it is very large. Such files are named in a warning (the first 10) unless `exclude` covers them. They still count as changed for `requires-change`.
- The API lists at most 3000 files per pull request. When that limit is reached, a warning says that further files were not reviewed.
- The fallback has been tested against fake GitHub responses only, not on a live pull request.

## Protecting the rules

By default the rules file is read from the workspace, which on a `pull_request` event is the pull request's own code. A pull request can therefore weaken or delete the rules it is reviewed against. Set `rules-from-base: "true"` to read the file from the pull request's base commit instead:

```yaml
      - uses: narayana006/ai-pr-reviewer-action@main
        with:
          rules: .ai-review.md
          rules-from-base: "true"
```

- The file is fetched with the job's token from `GET /repos/{owner}/{repo}/contents/{rules}?ref={base sha}`, so the checkout step is not needed for the rules (it is harmless to keep).
- `rules` must then be a path inside the repository; absolute paths and `..` are refused.
- If the base commit has no such file, the run fails. A pull request that adds the rules file for the first time is reviewed only after the file is on the base branch.
- Changes to the rules in the pull request itself take effect for later pull requests, once merged.
- With `diff-file` there is no pull request, so the rules are read from the workspace and a log line says so.

## SARIF output for code scanning

Set `sarif-file` (or `--sarif <file>` on the command line) to also write the findings at or above the threshold as a SARIF 2.1.0 file. It can be uploaded to GitHub code scanning, which then shows the findings in the Security tab and on the pull request:

```yaml
name: Review
on: pull_request

permissions:
  contents: read
  pull-requests: write
  security-events: write   # needed by upload-sarif

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: narayana006/ai-pr-reviewer-action@main
        with:
          sarif-file: ai-review.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: ai-review.sarif
```

- Every rule in `.ai-review.md` becomes a SARIF rule. Its id is the rule name in lower case with other characters turned into dashes (`No console.log in application code` becomes `no-console-log-in-application-code`); `-2`, `-3` are added if two names give the same id.
- The level follows the confidence: 0.9 and above is `error`, 0.6 and above is `warning`, anything lower is `note`. The confidence and the source (`rule` or `model`) are kept in each result's `properties`.
- Multi-line findings keep their range (`startLine` and `endLine`). A suggested fix is added to the message text; it is not written as a SARIF `fix` object.
- The file is written whenever `sarif-file` is set, with or without posting comments, so it also works in `dry-run` and with `diff-file`.
- The file has been checked against the format by tests only; uploading it to code scanning has not been tried yet. Code scanning is available on public repositories and on private ones with GitHub Advanced Security.

## Annotations on the "Files changed" tab

Set `annotations: "true"` (or `--annotations` on the command line) to also print every finding at or above the threshold as a GitHub workflow command. When the action runs in GitHub Actions, the runner turns these lines into annotations on the pull request's "Files changed" tab and on the run's summary page. They need no API call and no write permission, so they also work on pull requests from forks, where review comments cannot be posted.

```yaml
      - uses: narayana006/ai-pr-reviewer-action@main
        with:
          annotations: "true"
```

From the sample diff, `node dist/index.js --diff examples/sample.diff --rules examples/.ai-review.md --annotations` adds lines like these after the normal report:

```text
::error file=src/billing/invoice.ts,line=18,title=No console.log in application code (confidence 0.95)::Use the shared logger instead of console.log so output can be filtered by level.
::warning file=src/billing/invoice.ts,line=22,title=No hard-coded credentials (confidence 0.85)::Credentials belong in the secret store, never in source files.
```

- The level uses the same bands as SARIF: confidence 0.9 and above is `error`, 0.6 and above is `warning`, lower is `notice`.
- Multi-line findings set `line` and `endLine`. A suggested fix is appended to the message text.
- Newlines, `%`, and in the file and title also `:` and `,`, are escaped as GitHub's workflow-command format requires.
- GitHub itself shows at most 10 annotations of each level per step and 50 per job; any beyond that are still in the log.
- `--annotations` cannot be combined with `--json`, because both write to standard output.
- The command format is covered by tests; how the annotations look on a live pull request has not been checked yet.

## Optional model reviewer

The model reviewer is off by default. To turn it on, point the action at any HTTP endpoint that accepts an OpenAI-compatible chat completions request, and keep the key in a repository secret:

```yaml
      - uses: narayana006/ai-pr-reviewer-action@main
        with:
          model-endpoint: https://models.example.com/v1/chat/completions
          model-api-key: ${{ secrets.REVIEW_MODEL_API_KEY }}
          model-name: your-model-name
```

What happens when it is on:

- The request is a `POST` with `{"model", "temperature": 0, "messages": [system, user]}`; the user message contains your rules (except `requires-change`, `removed` and `new-file` rules) and the diff with line numbers. **Your diff leaves GitHub and goes to that endpoint.**
- The reply must contain JSON of the form `{"findings": [{"rule", "path", "line", "message", "confidence", "suggestion"}]}`, either as the message content of a chat completions response or as the response body itself.
- A finding is kept only if it names one of your rules, points at an added line in the diff, and the rule's `paths` cover that file. Everything else is discarded.
- If the endpoint fails or returns something unusable, a warning is logged and the deterministic findings are still reported.
- The endpoint must be `https` (plain `http` is accepted for `localhost` only).

### Large diffs

Each model request carries at most about 60,000 characters of diff. A larger diff is split into several requests, sent one after another, each with the same rule list; their findings are merged.

- Files that fit in one request are packed first and never cut.
- A single file larger than one request is then split over the requests that are left, between hunks where possible. Only a hunk that is too large by itself (a big new file, for example) is cut between lines. The model sees each part separately, so it can miss a problem that is only visible across two parts.
- Parts that contain no added lines are not sent, because no finding could be reported there.
- `model-max-requests` (default 4, `--model-max-requests` on the command line) caps how many requests one run makes. Files that do not fit are listed in the log, separately for files skipped completely and files covered only in part. A single line longer than a whole request (minified code) is never sent.

If one request fails, only its part of the diff loses model review and a log line says so; the review fails (and falls back to the deterministic findings) only when every request fails. More requests mean more cost with your model service.

### Multi-line findings

A model finding may cover several lines. It adds `"start_line"` (the first line) and sets `"line"` to the last line. Both lines must be in the same hunk of the diff, and the last one must be an added line. Such a finding is posted as one comment over the whole range, and its suggestion replaces every line in the range. The text report shows it as `path:16-17`. If the range is not valid (for example it spans two hunks), the finding is kept on its last line and the suggestion is dropped, because a fix written for several lines would break the file if applied to one. Pattern rules report a range only with [`multiline`](#patterns-that-span-lines).

## Features

- [x] Rules written in plain English in `.ai-review.md` (with optional patterns for deterministic checks)
- [x] Confidence threshold to keep comments high-signal
- [x] Inline PR comments with suggested fixes (built from a rule's `replace`, or supplied by the model)
- [x] Path-based rule scoping (`paths` and `exclude` globs)
- [x] Provider-agnostic model configuration (one HTTP endpoint, off by default)
- [ ] Verified against a live pull request and a real model endpoint
- [ ] Tagged `v1` release
- [x] Multi-line findings and suggestions (from the model reviewer and from `multiline` pattern rules)
- [x] `multiline` setting for patterns that span several added lines
- [x] `removed` setting for patterns that check deleted lines
- [x] `unless` setting to exempt lines from a pattern rule
- [x] `requires-change` setting to report a change that is missing its companion file (docs, lockfile, changelog)
- [x] `new-file` setting to report added files, or to limit a rule to them
- [x] Reviewing pull requests whose diff is too large for GitHub to return, file by file through the files API
- [x] Posting comments one at a time when GitHub refuses the review as a whole, with a warning for each refused comment
- [x] Splitting large diffs across several model requests (by file, capped by `model-max-requests`)
- [x] Splitting a single file that is larger than one model request, between hunks or, if needed, between lines
- [x] Reading the rules from the pull request's base commit (`rules-from-base`)
- [x] `--check-rules` command to validate a rules file and list what it contains
- [x] Warnings for rule settings that look mistyped (`path` for `paths`, `multiline: ture`)
- [x] Inline `ai-review-ignore` markers to skip a finding on one line (all rules or named rules)
- [x] Global `exclude` input to skip generated or vendored files for all rules and the model
- [x] SARIF 2.1.0 output (`sarif-file` input, `--sarif` option) for upload to code scanning
- [x] Workflow-command annotations on the "Files changed" tab (`annotations` input, `--annotations` option), which also work for forks

## Limitations

- Plain-English rules without a `pattern`, `requires-change` or `new-file` do nothing unless a model endpoint is configured.
- Patterns see changed lines only: added lines one at a time, a block of consecutive added lines with `multiline`, or single deleted lines with `removed`. They cannot see unchanged lines.
- The model path has been exercised only with fakes. Reply quality, token limits and cost with a real service are untested. Each request carries at most about 60,000 characters of diff and one run makes at most `model-max-requests` requests (default 4); whatever does not fit is not reviewed by the model, and the affected files are listed in the log.
- Diff content is untrusted input to the model. Findings are validated against your rules and the diff, but a model can still be wrong or be steered by text in the diff.
- On [very large pull requests](#very-large-pull-requests) GitHub lists at most 3000 files and may leave out the patch of some; whatever is missing is not reviewed, and the log warns about it.
- Pull requests from forks get a read-only token, so comments cannot be posted; the action logs a warning and still reports findings in the log and job summary, and as annotations when `annotations` is on.
- On `pull_request` events the rules file comes from the pull request's own checkout unless `rules-from-base` is on, so by default a pull request can change the rules it is reviewed against. Reading from the base commit has been tested against a fake GitHub client only.

## Development

```bash
npm ci
npm run typecheck
npm test          # compiles to build/ and runs the tests with node --test
npm run build     # bundles src/ into dist/index.js
```

Development needs Node.js 22 or newer. `dist/index.js` is committed because GitHub runs actions straight from the repository; CI rebuilds it and fails if the committed copy is out of date. Tests use recorded diffs and a fake GitHub client, and never call GitHub or a model service.

## Contributing

Issues and pull requests are welcome. Good first contributions: a rule that behaved unexpectedly (include the rule and a small diff), diff formats the parser gets wrong, or reports from trying a model endpoint. Please run `npm test` and `npm run build` before opening a pull request.

Built and maintained by [Narayana Vemburaj](https://github.com/narayana006).

## License

[MIT](LICENSE)
