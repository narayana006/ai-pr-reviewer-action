/** The few GitHub REST calls the action needs, behind an interface tests can fake. */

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
  getPullRequestDiff(pr: PullRequestRef): Promise<string>;
  /** Raw content of a file at a commit, or null when the file does not exist there. */
  getFileContent(repo: RepoRef, path: string, ref: string): Promise<string | null>;
  listReviewComments(pr: PullRequestRef): Promise<ExistingComment[]>;
  createReview(
    pr: PullRequestRef,
    review: { commitId: string; body: string; comments: ReviewComment[] },
  ): Promise<void>;
}

export class GitHubApiError extends Error {
  constructor(readonly status: number, action: string, detail: string) {
    super(`GitHub API ${action} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "GitHubApiError";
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
      let detail = "";
      try {
        detail = String((JSON.parse(text) as { message?: unknown }).message ?? "");
      } catch {
        // Non-JSON error body; the status code is enough.
      }
      throw new GitHubApiError(response.status, action, detail);
    }
    return text;
  }

  const repoPath = (r: RepoRef) => `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;
  const base = (pr: PullRequestRef) => `${repoPath(pr)}/pulls/${pr.number}`;

  return {
    getPullRequestDiff(pr) {
      return call("fetching the pull request diff", "GET", base(pr), "application/vnd.github.diff");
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
        comments: review.comments.map((c) =>
          c.startLine === undefined
            ? { path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body }
            : {
                path: c.path,
                start_line: c.startLine,
                start_side: "RIGHT",
                line: c.line,
                side: "RIGHT",
                body: c.body,
              },
        ),
      });
    },
  };
}
