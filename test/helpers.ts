import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExistingComment, GitHubClient, PullRequestRef, RepoRef, ReviewComment } from "../src/github";
import type { PullRequestFile } from "../src/files";
import type { FetchLike } from "../src/model";

// Compiled tests live in build/test, fixtures stay in the source tree.
export const FIXTURES = join(__dirname, "..", "..", "test", "fixtures");
export const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

/** In-memory stand-in for the GitHub API. */
export class FakeGitHub implements GitHubClient {
  reviews: { pr: PullRequestRef; commitId: string; body: string; comments: ReviewComment[] }[] = [];
  existing: ExistingComment[] = [];
  failCreateWith: Error | null = null;
  failDiffWith: Error | null = null;
  /** Comments posted outside a review. */
  single: { commitId: string; comment: ReviewComment }[] = [];
  /** Decides whether a comment posted on its own fails. */
  failCommentWith: (comment: ReviewComment) => Error | null = () => null;
  /** Served by listPullRequestFiles. */
  listed: PullRequestFile[] = [];
  /** Files by "ref:path", served by getFileContent. */
  files = new Map<string, string>();
  fileRequests: { repo: RepoRef; path: string; ref: string }[] = [];

  constructor(readonly diff: string) {}

  async getPullRequestDiff(): Promise<string> {
    if (this.failDiffWith) throw this.failDiffWith;
    return this.diff;
  }
  async listPullRequestFiles(): Promise<PullRequestFile[]> {
    return this.listed;
  }
  async getFileContent(repo: RepoRef, path: string, ref: string): Promise<string | null> {
    this.fileRequests.push({ repo, path, ref });
    return this.files.get(`${ref}:${path}`) ?? null;
  }
  async listReviewComments(): Promise<ExistingComment[]> {
    return this.existing;
  }
  async createReview(
    pr: PullRequestRef,
    review: { commitId: string; body: string; comments: ReviewComment[] },
  ): Promise<void> {
    if (this.failCreateWith) throw this.failCreateWith;
    this.reviews.push({ pr, ...review });
    for (const c of review.comments) this.existing.push({ ...c });
  }
  async createReviewComment(_pr: PullRequestRef, commitId: string, comment: ReviewComment): Promise<void> {
    const failure = this.failCommentWith(comment);
    if (failure) throw failure;
    this.single.push({ commitId, comment });
    this.existing.push({ ...comment });
  }
}

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** A fetch that records calls and answers from a queue of canned responses. */
export function fakeFetch(responses: { status?: number; body: string }[]) {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    const status = next.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => next.body };
  };
  return { fetch, calls };
}
