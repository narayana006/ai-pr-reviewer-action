/**
 * Fallback for pull requests whose diff GitHub refuses to return in one piece.
 *
 * The "list pull request files" API is paginated and carries one patch per
 * file. This turns its entries into the same structure `parseDiff` produces,
 * so the rest of the review does not need to know where the diff came from.
 */

import { parseDiff, type FileDiff, type FileStatus } from "./diff";

/** The API never lists more files than this for one pull request. */
export const MAX_LISTED_FILES = 3000;

export interface PullRequestFile {
  filename: string;
  /** added, removed, modified, renamed, copied, changed or unchanged. */
  status: string;
  previousFilename?: string;
  /** Added plus deleted lines, also known when the patch is left out. */
  changes: number;
  /** Hunks of the file, without the "diff --git" and "---"/"+++" headers. */
  patch?: string;
}

const STATUS: Record<string, FileStatus> = { added: "added", removed: "deleted", renamed: "renamed" };

/** Converts one entry. Names come from the entry, so unusual file names need no unquoting. */
function toFileDiff(file: PullRequestFile): FileDiff {
  // The header only makes the hunks parseable; its placeholder path is not used.
  const parsed = file.patch === undefined ? undefined : parseDiff(`--- a/file\n+++ b/file\n${file.patch}`)[0];
  return {
    path: file.filename,
    oldPath: file.previousFilename ?? file.filename,
    status: STATUS[file.status] ?? "modified",
    binary: false,
    hunks: parsed?.hunks ?? [],
  };
}

export interface ListedDiff {
  files: FileDiff[];
  /** Files with changed lines but no patch in the response; their content cannot be reviewed. */
  withoutPatch: string[];
}

export function diffFromFiles(listed: PullRequestFile[]): ListedDiff {
  return {
    files: listed.map(toFileDiff),
    // Binary files, pure renames and mode changes have no changed lines to miss.
    withoutPatch: listed.filter((f) => f.patch === undefined && f.changes > 0).map((f) => f.filename),
  };
}
