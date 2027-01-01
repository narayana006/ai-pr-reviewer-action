/** The few GitHub REST calls the action needs, behind an interface tests can fake. */

import { MAX_LISTED_FILES, type PullRequestFile } from "./files";
import type { FetchLike } from "./model";

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

export interface ExistingComment {
  path: string;
  line: number | null;
  /** "LEFT" for a comment on a removed line. */
  side?: "LEFT" | "RIGHT";
  body: string;
}

export interface ReviewComment {
  path: string;
  line: number;
  /** First line of a multi-line comment. */
  startLine?: number;
  /** "LEFT" anchors the comment to a removed line, by its old line number. Default: "RIGHT". */
  side?: "LEFT" | "RIGHT";
  body: string;
}

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface GitHubClient {
  /** The whole diff. GitHub answers HTTP 406 when it is too large to return. */
  getPullRequestDiff(pr: PullRequestRef): Promise<string>;
  /** The changed files with one patch each, for diffs that are too large (at most 3000 files). */
  listPullRequestFiles(pr: PullRequestRef): Promise<PullRequestFile[]>;
  /** Raw content of a file at a commit, or null when the file does not exist there. */
  getFileContent(repo: RepoRef, path: string, ref: string): Promise<string | null>;
  listReviewComments(pr: PullRequestRef): Promise<ExistingComment[]>;
  createReview(
    pr: PullRequestRef,
    review: { commitId: string; body: string; comments: ReviewComment[] },
  ): Promise<void>;
  /** Posts one comment on its own, outside a review. */
  createReviewComment(pr: PullRequestRef, commitId: string, comment: ReviewComment): Promise<void>;
}

export class GitHubApiError extends Error {
  constructor(readonly status: number, action: string, detail: string) {
    super(`GitHub API ${action} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "GitHubApiError";
  }
}

/** The position and text of a comment, as both comment endpoints expect them. */
function commentPayload(c: ReviewComment) {
  return c.startLine === undefined
    ? { path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body }
    : {
        path: c.path,
        start_line: c.startLine,
        start_side: "RIGHT",
        line: c.line,
        side: "RIGHT",
        body: c.body,
      };
}

/** GitHub's `message`, plus the entries of `errors`, which name the actual problem on HTTP 422. */
function errorDetail(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown; errors?: unknown };
    const errors = (Array.isArray(parsed.errors) ? parsed.errors : [])
      .map((e: unknown) => (typeof e === "string" ? e : (e as { message?: unknown } | null)?.message))
      .filter((e): e is string => typeof e === "string" && e !== "");
    const message = String(parsed.message ?? "");
    return errors.length > 0 ? `${message} (${errors.join("; ")})` : message;
  } catch {
    // Non-JSON error body; the status code is enough.
    return "";
  }
}

export interface RestClientOptions {
  token: string;
  apiUrl?: string;
  fetch?: FetchLike;
}

export function createRestClient(options: RestClientOptions): GitHubClient {
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));

  async function call(
    action: string,
    method: string,
    path: string,
    accept: string,
    body?: unknown,
  ): Promise<string> {
    const headers: Record<string, string> = {
      accept,
      authorization: `Bearer ${options.token}`,
      "user-agent": "ai-pr-reviewer-action",
      "x-github-api-version": "2022-11-28",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await doFetch(`${apiUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new GitHubApiError(response.status, action, errorDetail(text));
    }
    return text;
  }

  const repoPath = (r: RepoRef) => `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;
  const base = (pr: PullRequestRef) => `${repoPath(pr)}/pulls/${pr.number}`;

  return {
    getPullRequestDiff(pr) {
      return call("fetching the pull request diff", "GET", base(pr), "application/vnd.github.diff");
    },

    async listPullRequestFiles(pr) {
      const files: PullRequestFile[] = [];
      const perPage = 100;
      for (let page = 1; page <= MAX_LISTED_FILES / perPage; page++) {
        const text = await call(
          "listing the pull request files",
          "GET",
          `${base(pr)}/files?per_page=${perPage}&page=${page}`,
          "application/vnd.github+json",
        );
        const batch = JSON.parse(text) as {
          filename: string;
          status: string;
          previous_filename?: string;
          changes?: number;
          patch?: string;
        }[];
        for (const item of batch) {
          files.push({
            filename: item.filename,
            status: item.status,
            changes: item.changes ?? 0,
            ...(item.previous_filename !== undefined ? { previousFilename: item.previous_filename } : {}),
            ...(item.patch !== undefined ? { patch: item.patch } : {}),
          });
        }
        if (batch.length < perPage) break;
      }
      return files;
    },

    async getFileContent(repo, path, ref) {
      const encodedPath = path.split("/").map(encodeURIComponent).join("/");
      try {
        return await call(
          `reading ${path} at ${ref}`,
          "GET",
          `${repoPath(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
          "application/vnd.github.raw+json",
        );
      } catch (err) {
        if (err instanceof GitHubApiError && err.status === 404) return null;
        throw err;
      }
    },

    async listReviewComments(pr) {
      const comments: ExistingComment[] = [];
      const perPage = 100;
      for (let page = 1; page <= 20; page++) {
        const text = await call(
          "listing review comments",
          "GET",
          `${base(pr)}/comments?per_page=${perPage}&page=${page}`,
          "application/vnd.github+json",
        );
        const batch = JSON.parse(text) as { path?: string; line?: number | null; side?: string; body?: string }[];
        for (const item of batch) {
          comments.push({
            path: item.path ?? "",
            line: item.line ?? null,
            ...(item.side === "LEFT" ? { side: "LEFT" as const } : {}),
            body: item.body ?? "",
          });
        }
        if (batch.length < perPage) break;
      }
      return comments;
    },

    async createReview(pr, review) {
      await call("creating the review", "POST", `${base(pr)}/reviews`, "application/vnd.github+json", {
        commit_id: review.commitId,
        event: "COMMENT",
        body: review.body,
        comments: review.comments.map(commentPayload),
      });
    },

    async createReviewComment(pr, commitId, comment) {
      await call("creating a review comment", "POST", `${base(pr)}/comments`, "application/vnd.github+json", {
        commit_id: commitId,
        ...commentPayload(comment),
      });
    },
  };
}
