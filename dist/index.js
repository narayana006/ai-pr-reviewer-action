"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key2 of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key2) && key2 !== except)
        __defProp(to, key2, { get: () => from[key2], enumerable: !(desc = __getOwnPropDesc(from, key2)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  USAGE: () => USAGE,
  VERSION: () => VERSION,
  describeRules: () => describeRules,
  excludeFiles: () => excludeFiles,
  parseGlobList: () => parseGlobList,
  repoRelativePath: () => repoRelativePath,
  run: () => run,
  settingsFromArgs: () => settingsFromArgs,
  settingsFromInputs: () => settingsFromInputs
});
module.exports = __toCommonJS(main_exports);
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");

// src/diff.ts
var HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;
function cleanPath(raw) {
  let path = raw.trim();
  const tab = path.indexOf("	");
  if (tab !== -1) path = path.slice(0, tab);
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    path = unquote(path.slice(1, -1));
  }
  if (path === "/dev/null") return null;
  if (path.startsWith("a/") || path.startsWith("b/")) path = path.slice(2);
  return path;
}
function unquote(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "\\") {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const next = text[++i] ?? "";
    if (/[0-7]/.test(next)) {
      const octal = text.slice(i, i + 3);
      bytes.push(parseInt(octal, 8));
      i += 2;
    } else if (next === "n") bytes.push(10);
    else if (next === "t") bytes.push(9);
    else for (const b of Buffer.from(next, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}
function pathsFromGitHeader(rest) {
  const quoted = rest.match(/^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/);
  if (quoted) {
    const a = cleanPath(quoted[1]);
    const b = cleanPath(quoted[2]);
    if (a && b) return [a, b];
  }
  const mid = (rest.length - 1) / 2;
  if (Number.isInteger(mid) && rest[mid] === " ") {
    const a = cleanPath(rest.slice(0, mid));
    const b = cleanPath(rest.slice(mid + 1));
    if (a && b && a === b) return [a, b];
  }
  return null;
}
function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  const startFile = (oldPath, path) => {
    const next = { path, oldPath, status: "modified", binary: false, hunks: [] };
    files.push(next);
    hunk = null;
    return next;
  };
  const lines = text.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const inHunk = hunk !== null && (oldRemaining > 0 || newRemaining > 0);
    if (inHunk && hunk) {
      const marker = line[0];
      if (marker === "+") {
        hunk.lines.push({ kind: "add", content: line.slice(1), newLine: newLine++ });
        newRemaining--;
        continue;
      }
      if (marker === "-") {
        hunk.lines.push({ kind: "del", content: line.slice(1), oldLine: oldLine++ });
        oldRemaining--;
        continue;
      }
      if (marker === " " || line === "") {
        hunk.lines.push({
          kind: "context",
          content: line.slice(1),
          oldLine: oldLine++,
          newLine: newLine++
        });
        oldRemaining--;
        newRemaining--;
        continue;
      }
      if (marker === "\\") continue;
      oldRemaining = 0;
      newRemaining = 0;
    }
    if (line.startsWith("diff --git ")) {
      const paths = pathsFromGitHeader(line.slice("diff --git ".length));
      file = startFile(paths?.[0] ?? "", paths?.[1] ?? "");
      continue;
    }
    if (line.startsWith("\\")) continue;
    if (line.startsWith("--- ")) {
      if (!file || file.hunks.length > 0) file = startFile("", "");
      const path = cleanPath(line.slice(4));
      if (path === null) file.status = "added";
      else file.oldPath = path;
      continue;
    }
    if (line.startsWith("+++ ") && file) {
      const path = cleanPath(line.slice(4));
      if (path === null) {
        file.status = "deleted";
        file.path = file.oldPath;
      } else {
        file.path = path;
        if (file.status === "added") file.oldPath = path;
      }
      continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.oldPath = cleanPath(line.slice("rename from ".length)) ?? file.oldPath;
    } else if (line.startsWith("rename to ")) {
      file.status = "renamed";
      file.path = cleanPath(line.slice("rename to ".length)) ?? file.path;
    } else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      file.binary = true;
    } else {
      const header = line.match(HUNK_HEADER);
      if (header) {
        oldLine = Number(header[1]);
        newLine = Number(header[3]);
        oldRemaining = header[2] === void 0 ? 1 : Number(header[2]);
        newRemaining = header[4] === void 0 ? 1 : Number(header[4]);
        hunk = {
          oldStart: oldLine,
          oldLines: oldRemaining,
          newStart: newLine,
          newLines: newRemaining,
          section: header[5] ?? "",
          lines: []
        };
        file.hunks.push(hunk);
      }
    }
  }
  return files.filter((f) => f.path !== "");
}
function addedLines(file) {
  return file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add"));
}
function removedLines(file) {
  const readded = /* @__PURE__ */ new Map();
  for (const line of addedLines(file)) {
    const text = line.content.trim();
    readded.set(text, (readded.get(text) ?? 0) + 1);
  }
  return file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "del")).filter((line) => {
    const text = line.content.trim();
    const copies = readded.get(text) ?? 0;
    if (copies > 0) readded.set(text, copies - 1);
    return copies === 0;
  });
}
function addedBlocks(file) {
  const blocks = [];
  for (const hunk of file.hunks) {
    let current = null;
    for (const line of hunk.lines) {
      if (line.kind === "context") current = null;
      if (line.kind !== "add") continue;
      if (!current) blocks.push(current = []);
      current.push(line);
    }
  }
  return blocks;
}
function addedLineIndex(files) {
  const index = /* @__PURE__ */ new Set();
  for (const file of files) {
    if (file.status === "deleted" || file.binary) continue;
    for (const line of addedLines(file)) index.add(`${file.path}:${line.newLine}`);
  }
  return index;
}
function isCommentableRange(files, path, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start >= end) return false;
  const file = files.find((f) => f.path === path && f.status !== "deleted" && !f.binary);
  if (!file) return false;
  return file.hunks.some((hunk) => {
    const newSide = hunk.lines.filter((l) => l.kind !== "del");
    const first = newSide.find((l) => l.newLine === start);
    const last = newSide.find((l) => l.newLine === end);
    return first !== void 0 && last !== void 0 && last.kind === "add";
  });
}

// src/files.ts
var MAX_LISTED_FILES = 3e3;
var STATUS = { added: "added", removed: "deleted", renamed: "renamed" };
function toFileDiff(file) {
  const parsed = file.patch === void 0 ? void 0 : parseDiff(`--- a/file
+++ b/file
${file.patch}`)[0];
  return {
    path: file.filename,
    oldPath: file.previousFilename ?? file.filename,
    status: STATUS[file.status] ?? "modified",
    binary: false,
    hunks: parsed?.hunks ?? []
  };
}
function diffFromFiles(listed) {
  return {
    files: listed.map(toFileDiff),
    // Binary files, pure renames and mode changes have no changed lines to miss.
    withoutPatch: listed.filter((f) => f.patch === void 0 && f.changes > 0).map((f) => f.filename)
  };
}

// src/github.ts
var GitHubApiError = class extends Error {
  constructor(status, action, detail) {
    super(`GitHub API ${action} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.name = "GitHubApiError";
  }
};
function commentPayload(c) {
  return c.startLine === void 0 ? { path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body } : {
    path: c.path,
    start_line: c.startLine,
    start_side: "RIGHT",
    line: c.line,
    side: "RIGHT",
    body: c.body
  };
}
function errorDetail(text) {
  try {
    const parsed = JSON.parse(text);
    const errors = (Array.isArray(parsed.errors) ? parsed.errors : []).map((e) => typeof e === "string" ? e : e?.message).filter((e) => typeof e === "string" && e !== "");
    const message = String(parsed.message ?? "");
    return errors.length > 0 ? `${message} (${errors.join("; ")})` : message;
  } catch {
    return "";
  }
}
function createRestClient(options) {
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  async function call(action, method, path, accept, body) {
    const headers = {
      accept,
      authorization: `Bearer ${options.token}`,
      "user-agent": "ai-pr-reviewer-action",
      "x-github-api-version": "2022-11-28"
    };
    if (body !== void 0) headers["content-type"] = "application/json";
    const response = await doFetch(`${apiUrl}${path}`, {
      method,
      headers,
      body: body === void 0 ? void 0 : JSON.stringify(body)
    });
    const text = await response.text();
    if (!response.ok) {
      throw new GitHubApiError(response.status, action, errorDetail(text));
    }
    return text;
  }
  const repoPath = (r) => `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;
  const base = (pr) => `${repoPath(pr)}/pulls/${pr.number}`;
  return {
    getPullRequestDiff(pr) {
      return call("fetching the pull request diff", "GET", base(pr), "application/vnd.github.diff");
    },
    async listPullRequestFiles(pr) {
      const files = [];
      const perPage = 100;
      for (let page = 1; page <= MAX_LISTED_FILES / perPage; page++) {
        const text = await call(
          "listing the pull request files",
          "GET",
          `${base(pr)}/files?per_page=${perPage}&page=${page}`,
          "application/vnd.github+json"
        );
        const batch = JSON.parse(text);
        for (const item of batch) {
          files.push({
            filename: item.filename,
            status: item.status,
            changes: item.changes ?? 0,
            ...item.previous_filename !== void 0 ? { previousFilename: item.previous_filename } : {},
            ...item.patch !== void 0 ? { patch: item.patch } : {}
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
          "application/vnd.github.raw+json"
        );
      } catch (err) {
        if (err instanceof GitHubApiError && err.status === 404) return null;
        throw err;
      }
    },
    async listReviewComments(pr) {
      const comments = [];
      const perPage = 100;
      for (let page = 1; page <= 20; page++) {
        const text = await call(
          "listing review comments",
          "GET",
          `${base(pr)}/comments?per_page=${perPage}&page=${page}`,
          "application/vnd.github+json"
        );
        const batch = JSON.parse(text);
        for (const item of batch) {
          comments.push({
            path: item.path ?? "",
            line: item.line ?? null,
            ...item.side === "LEFT" ? { side: "LEFT" } : {},
            body: item.body ?? ""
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
        comments: review.comments.map(commentPayload)
      });
    },
    async createReviewComment(pr, commitId, comment) {
      await call("creating a review comment", "POST", `${base(pr)}/comments`, "application/vnd.github+json", {
        commit_id: commitId,
        ...commentPayload(comment)
      });
    }
  };
}

// src/typos.ts
var ALIASES = /* @__PURE__ */ new Map([["include", "paths"], ["includes", "paths"]]);
function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2][j - 2] + 1);
      }
      rows[i][j] = best;
    }
  }
  return rows[a.length][b.length];
}
function suggestKey(key2, known) {
  const normal = key2.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const alias = ALIASES.get(normal);
  if (alias !== void 0) return alias;
  let best;
  let bestDistance = Infinity;
  for (const candidate of known) {
    const distance = editDistance(normal, candidate);
    const allowed = candidate.length <= 6 ? 1 : 2;
    if (distance <= allowed && distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

// src/rules.ts
var RuleError = class extends Error {
  constructor(message, line) {
    super(`.ai-review.md line ${line}: ${message}`);
    this.line = line;
    this.name = "RuleError";
  }
};
var SETTING = /^\s*[-*]\s+([A-Za-z-]+)\s*:\s*(.*)$/;
var SETTING_LIKE = /^\s*[-*]\s+([A-Za-z][A-Za-z_ -]*?)\s*:/;
var KNOWN_KEYS = /* @__PURE__ */ new Set([
  "paths",
  "exclude",
  "pattern",
  "unless",
  "requires-change",
  "new-file",
  "ignore-case",
  "multiline",
  "removed",
  "replace",
  "message",
  "confidence"
]);
function splitList(value) {
  return value.split(",").map((item) => item.trim().replace(/^`(.*)`$/, "$1")).filter((item) => item.length > 0);
}
function stripCode(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
var SWITCHES = ["ignore-case", "multiline", "removed", "new-file"];
var SWITCH_VALUE = /^(true|yes|on|false|no|off)$/i;
var isOn = (value) => /^(true|yes|on)$/i.test(value?.trim() ?? "");
function finish(draft, warn) {
  const get = (key2) => draft.settings.get(key2);
  for (const key2 of SWITCHES) {
    const setting = get(key2);
    if (setting && !SWITCH_VALUE.test(setting.value.trim())) {
      warn(`${key2} should be true or false, got "${setting.value.trim()}"; it is treated as false`, setting.line);
    }
  }
  const rule = {
    name: draft.name,
    description: draft.prose.join("\n").trim(),
    paths: splitList(get("paths")?.value ?? ""),
    exclude: splitList(get("exclude")?.value ?? ""),
    confidence: 1,
    line: draft.line
  };
  const confidence = get("confidence");
  if (confidence) {
    const value = Number(confidence.value);
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RuleError(
        `confidence must be a number between 0 and 1, got "${confidence.value}"`,
        confidence.line
      );
    }
    rule.confidence = value;
  }
  const pattern = get("pattern");
  if (pattern) {
    const source = stripCode(pattern.value);
    if (source === "") throw new RuleError("pattern is empty", pattern.line);
    const multiline2 = isOn(get("multiline")?.value);
    const flags = (isOn(get("ignore-case")?.value) ? "i" : "") + (multiline2 ? "m" : "");
    if (multiline2) rule.multiline = true;
    try {
      rule.pattern = new RegExp(source, flags);
    } catch (err) {
      throw new RuleError(`invalid pattern: ${err.message}`, pattern.line);
    }
  }
  const multiline = get("multiline");
  if (multiline && !rule.pattern) {
    throw new RuleError("multiline needs a pattern in the same rule", multiline.line);
  }
  const removed = get("removed");
  if (removed) {
    if (!rule.pattern) throw new RuleError("removed needs a pattern in the same rule", removed.line);
    if (isOn(removed.value)) {
      const clash = rule.multiline ? "multiline" : get("replace") ? "replace" : void 0;
      if (clash) throw new RuleError(`removed cannot be combined with ${clash}`, removed.line);
      rule.removed = true;
    }
  }
  const unless = get("unless");
  if (unless) {
    if (!rule.pattern) {
      throw new RuleError("unless needs a pattern in the same rule", unless.line);
    }
    const source = stripCode(unless.value);
    if (source === "") throw new RuleError("unless is empty", unless.line);
    try {
      rule.unless = new RegExp(source, rule.pattern.flags);
    } catch (err) {
      throw new RuleError(`invalid unless pattern: ${err.message}`, unless.line);
    }
  }
  const requiresChange = get("requires-change");
  if (requiresChange) {
    const globs = splitList(requiresChange.value);
    if (globs.length === 0) throw new RuleError("requires-change is empty", requiresChange.line);
    rule.requiresChange = globs;
  }
  const newFile = get("new-file");
  if (newFile && isOn(newFile.value)) {
    if (rule.removed) {
      throw new RuleError("new-file cannot be combined with removed (a new file has no removed lines)", newFile.line);
    }
    rule.newFile = true;
  }
  const replace = get("replace");
  if (replace) {
    if (!rule.pattern) {
      throw new RuleError("replace needs a pattern in the same rule", replace.line);
    }
    rule.replace = stripCode(replace.value);
  }
  const message = get("message");
  if (message && message.value.trim() !== "") rule.message = message.value.trim();
  return rule;
}
function parseRules(markdown, warn = () => {
}) {
  const rules = [];
  let draft = null;
  let fence = null;
  const lines = markdown.split(/\r?\n/);
  lines.forEach((text, index) => {
    const lineNo = index + 1;
    const fenceMatch = text.match(/^\s*(```|~~~)/);
    if (fenceMatch) {
      if (fence === null) fence = fenceMatch[1];
      else if (fence === fenceMatch[1]) fence = null;
      draft?.prose.push(text);
      return;
    }
    if (fence !== null) {
      draft?.prose.push(text);
      return;
    }
    const heading = text.match(/^##\s+(.+?)\s*#*\s*$/);
    if (heading) {
      if (draft) rules.push(finish(draft, warn));
      draft = { name: heading[1], line: lineNo, settings: /* @__PURE__ */ new Map(), prose: [] };
      return;
    }
    if (/^#\s/.test(text)) {
      if (draft) rules.push(finish(draft, warn));
      draft = null;
      return;
    }
    if (!draft) return;
    const setting = text.match(SETTING);
    if (setting) {
      const key3 = setting[1].toLowerCase();
      if (KNOWN_KEYS.has(key3)) {
        if (draft.settings.has(key3)) {
          throw new RuleError(`"${key3}" is set twice in rule "${draft.name}"`, lineNo);
        }
        draft.settings.set(key3, { value: setting[2], line: lineNo });
        return;
      }
    }
    const key2 = text.match(SETTING_LIKE)?.[1];
    const meant = key2 === void 0 ? void 0 : suggestKey(key2, KNOWN_KEYS);
    if (meant !== void 0) {
      warn(`"${key2}" in rule "${draft.name}" is not a setting and was read as description; did you mean "${meant}"?`, lineNo);
    }
    draft.prose.push(text);
  });
  if (draft) rules.push(finish(draft, warn));
  const seen = /* @__PURE__ */ new Set();
  for (const rule of rules) {
    if (seen.has(rule.name)) {
      throw new RuleError(`duplicate rule name "${rule.name}"`, rule.line);
    }
    seen.add(rule.name);
  }
  return rules;
}
function globToRegExp(glob) {
  let pattern = glob.trim().replace(/^\.\//, "");
  if (pattern.endsWith("/")) pattern += "**";
  if (!pattern.includes("/")) pattern = `**/${pattern}`;
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const atSegmentStart = i === 0 || pattern[i - 1] === "/";
        if (atSegmentStart && pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}
function matchesAny(globs, path) {
  return globs.some((g) => globToRegExp(g).test(path));
}
function ruleApplies(rule, path) {
  if (matchesAny(rule.exclude, path)) return false;
  return rule.paths.length === 0 || matchesAny(rule.paths, path);
}
function ruleKind(rule) {
  if (rule.pattern) return "pattern";
  if (rule.requiresChange) return "requires-change";
  return rule.newFile ? "new-file" : "model";
}

// src/model.ts
var SYSTEM_PROMPT = [
  "You are a code reviewer. Review the pull request diff strictly against the numbered rules.",
  "Report only clear violations on added lines (marked with +). Do not report style opinions",
  "or anything the rules do not cover. Each line is prefixed with its line number in the new file.",
  'Reply with JSON only, in this shape: {"findings": [{"rule": "<rule name>", "path": "<file path>",',
  '"line": <new line number>, "message": "<one or two sentences>", "confidence": <0 to 1>,',
  '"suggestion": "<optional full replacement for that line>"}]}.',
  'When a violation spans several lines, add "start_line": <first new line number> and make "line"',
  "the last added line of the violation; both must be in the same hunk, and a suggestion then",
  "replaces every line from start_line to line.",
  'If nothing violates the rules reply with {"findings": []}.'
].join(" ");
function validateEndpoint(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`model-endpoint is not a valid URL: ${endpoint}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("model-endpoint must use https (http is allowed only for localhost)");
  }
  return url;
}
function isReviewable(file) {
  return !file.binary && file.status !== "deleted" && file.hunks.length > 0;
}
function renderLine(line) {
  if (line.kind === "del") return `      - ${line.content}
`;
  const marker = line.kind === "add" ? "+" : " ";
  return `${String(line.newLine).padStart(5)} ${marker} ${line.content}
`;
}
var hunkHeader = (first, last) => `@@ new lines ${first}-${last} @@
`;
function renderHunk(hunk) {
  const last = hunk.newStart + Math.max(hunk.newLines - 1, 0);
  return hunkHeader(hunk.newStart, last) + hunk.lines.map(renderLine).join("");
}
function renderFileForModel(file) {
  return `### ${file.path}
${file.hunks.map(renderHunk).join("")}
`;
}
function splitHunk(hunk, room) {
  const pieces = [];
  let incomplete = false;
  let body = "";
  let lines = [];
  const budget = room - hunkHeader(hunk.newStart + hunk.newLines, hunk.newStart + hunk.newLines).length;
  const flush = () => {
    const numbers = lines.flatMap((l) => l.newLine === void 0 ? [] : [l.newLine]);
    if (numbers.length > 0) {
      pieces.push({
        text: hunkHeader(numbers[0], numbers[numbers.length - 1]) + body,
        hasAdded: lines.some((l) => l.kind === "add")
      });
    }
    body = "";
    lines = [];
  };
  for (const line of hunk.lines) {
    const text = renderLine(line);
    if (body.length + text.length > budget) flush();
    if (text.length > budget) {
      if (line.kind === "add") incomplete = true;
      continue;
    }
    body += text;
    lines.push(line);
  }
  flush();
  return { pieces, incomplete };
}
function splitFileForModel(file, maxChars) {
  const head = `### ${file.path}
(one part of a larger diff of this file)
`;
  const room = maxChars - head.length - 1;
  const blocks = [];
  let incomplete = false;
  let body = "";
  let hasAdded = false;
  const flush = () => {
    if (hasAdded) blocks.push(`${head}${body}
`);
    body = "";
    hasAdded = false;
  };
  for (const hunk of file.hunks) {
    const whole = renderHunk(hunk);
    let pieces = [{ text: whole, hasAdded: hunk.lines.some((l) => l.kind === "add") }];
    if (whole.length > room) {
      const split = splitHunk(hunk, room);
      pieces = split.pieces;
      incomplete ||= split.incomplete;
    }
    for (const piece of pieces) {
      if (body.length + piece.text.length > room) flush();
      body += piece.text;
      hasAdded ||= piece.hasAdded;
    }
  }
  flush();
  return { blocks, incomplete };
}
function splitDiffForModel(files, maxChars, maxBatches) {
  const batches = [];
  let current = "";
  const pack = (block) => {
    if (current.length + block.length <= maxChars) {
      current += block;
    } else if (batches.length + 1 < maxBatches) {
      batches.push(current);
      current = block;
    } else {
      return false;
    }
    return true;
  };
  const omitted = /* @__PURE__ */ new Set();
  const partial = /* @__PURE__ */ new Set();
  const oversized = [];
  for (const file of files.filter(isReviewable)) {
    const block = renderFileForModel(file);
    if (block.length > maxChars) oversized.push(file);
    else if (!pack(block)) omitted.add(file);
  }
  for (const file of oversized) {
    const { blocks, incomplete } = splitFileForModel(file, maxChars);
    if (blocks.length === 0 && !incomplete) continue;
    const sent = blocks.filter(pack).length;
    if (sent === 0) omitted.add(file);
    else if (incomplete || sent < blocks.length) partial.add(file);
  }
  if (current !== "") batches.push(current);
  const pathsOf = (set) => files.filter((f) => set.has(f)).map((f) => f.path);
  return { batches, omittedFiles: pathsOf(omitted), partialFiles: pathsOf(partial) };
}
function renderRules(rules) {
  return rules.map((rule, i) => {
    const scope = rule.paths.length > 0 ? ` (applies to: ${rule.paths.join(", ")})` : "";
    const except = rule.exclude.length > 0 ? ` (except: ${rule.exclude.join(", ")})` : "";
    const body = rule.description || rule.message || "";
    return `${i + 1}. ${rule.name}${scope}${except}
${body}`.trim();
  }).join("\n\n");
}
function extractJson(reply) {
  const fenced = reply.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : reply).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
    if (start !== -1 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error("model reply did not contain JSON");
  }
}
function parseModelFindings(reply, request) {
  const parsed = extractJson(reply);
  const list = Array.isArray(parsed) ? parsed : parsed?.findings;
  if (!Array.isArray(list)) throw new Error('model reply has no "findings" array');
  const rulesByName = new Map(request.rules.map((r) => [r.name.toLowerCase(), r]));
  const added = addedLineIndex(request.files);
  const findings = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item;
    const rule = typeof raw.rule === "string" ? rulesByName.get(raw.rule.toLowerCase()) : void 0;
    const path = typeof raw.path === "string" ? raw.path : "";
    const line = Number(raw.line);
    const message = typeof raw.message === "string" ? raw.message.trim() : "";
    const confidence = Number(raw.confidence);
    if (!rule || !message || !Number.isInteger(line)) continue;
    if (!Number.isFinite(confidence)) continue;
    if (!added.has(`${path}:${line}`) || !ruleApplies(rule, path)) continue;
    const finding = {
      rule: rule.name,
      path,
      line,
      message,
      confidence: Math.min(1, Math.max(0, confidence)),
      source: "model"
    };
    if (typeof raw.suggestion === "string" && raw.suggestion.trim() !== "") {
      finding.suggestion = raw.suggestion.replace(/\r?\n$/, "");
    }
    const rawStart = raw.start_line ?? raw.startLine;
    if (rawStart !== void 0 && rawStart !== null && Number(rawStart) !== line) {
      const start = Number(rawStart);
      if (isCommentableRange(request.files, path, start, line)) {
        finding.startLine = start;
      } else {
        delete finding.suggestion;
      }
    }
    findings.push(finding);
  }
  return findings;
}
function createHttpReviewer(options) {
  const url = validateEndpoint(options.endpoint);
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 6e4;
  const maxDiffChars = options.maxDiffChars ?? 6e4;
  const maxRequests = Math.max(1, Math.floor(options.maxRequests ?? 4));
  async function reviewBatch(rules, text, files) {
    const body = {
      temperature: 0,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `Rules:

${renderRules(rules)}

Diff:

${text}` }
      ]
    };
    if (options.model) body.model = options.model;
    const headers = { "content-type": "application/json" };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    const response = await doFetch(url.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const responseText = await response.text();
    if (!response.ok) {
      throw new Error(`model endpoint returned HTTP ${response.status}`);
    }
    let payload;
    try {
      payload = JSON.parse(responseText);
    } catch {
      throw new Error("model endpoint did not return JSON");
    }
    const content = payload.choices?.[0]?.message?.content;
    const reply = typeof content === "string" ? content : responseText;
    return parseModelFindings(reply, { rules, files });
  }
  return {
    async review(request) {
      const rules = request.rules.filter((r) => r.description || r.message);
      const { batches, omittedFiles, partialFiles } = splitDiffForModel(
        request.files,
        maxDiffChars,
        maxRequests
      );
      if (rules.length === 0 || batches.length === 0) return [];
      const findings = [];
      const errors = [];
      for (const [i, text] of batches.entries()) {
        try {
          findings.push(...await reviewBatch(rules, text, request.files));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (batches.length === 1) throw err;
          errors.push(`request ${i + 1} of ${batches.length}: ${message}`);
        }
      }
      if (errors.length === batches.length) {
        throw new Error(`all ${batches.length} model requests failed (${errors[0]})`);
      }
      if (errors.length > 0) {
        console.log(`Model review lost part of the diff: ${errors.join("; ")}`);
      }
      if (omittedFiles.length > 0) {
        console.log(
          `Model review skipped ${omittedFiles.length} file(s) that did not fit in ${maxRequests} request(s): ${omittedFiles.join(", ")}`
        );
      }
      if (partialFiles.length > 0) {
        console.log(
          `Model review covered only part of ${partialFiles.length} large file(s): ${partialFiles.join(", ")}`
        );
      }
      return findings;
    }
  };
}

// src/checks.ts
function companionMissing(rule, changed) {
  const globs = rule.requiresChange;
  if (globs === void 0) return true;
  return !changed.some((file) => file.status !== "deleted" && matchesAny(globs, file.path));
}
var inScope = (rule, file) => (!rule.newFile || file.status === "added") && ruleApplies(rule, file.path);
var commentText = (rule, fallback) => rule.message ?? (rule.description || fallback);
function fileFindings(rule, files, fallback) {
  const findings = [];
  for (const file of files) {
    if (file.binary || file.status === "deleted" || !inScope(rule, file)) continue;
    const first = addedLines(file)[0];
    if (!first) continue;
    findings.push({
      rule: rule.name,
      path: file.path,
      line: first.newLine,
      message: commentText(rule, fallback),
      confidence: rule.confidence,
      source: "rule"
    });
  }
  return findings;
}
function patternFinding(rule, path, lines) {
  const text = lines.map((l) => l.content).join("\n");
  if (rule.unless?.test(text)) return void 0;
  const first = lines[0].newLine;
  const last = lines[lines.length - 1].newLine;
  const finding = {
    rule: rule.name,
    path,
    line: last,
    message: commentText(rule, `Matches the rule "${rule.name}".`),
    confidence: rule.confidence,
    source: "rule"
  };
  if (first !== last) finding.startLine = first;
  if (rule.replace !== void 0) {
    const everyMatch = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
    const fixed = text.replace(everyMatch, rule.replace);
    if (fixed !== text) finding.suggestion = fixed;
  }
  return finding;
}
function removedFindings(rule, file) {
  return removedLines(file).filter((line) => rule.pattern.test(line.content) && !rule.unless?.test(line.content)).map((line) => ({
    rule: rule.name,
    path: file.path,
    line: line.oldLine,
    side: "old",
    message: commentText(rule, `Removes a line that matches the rule "${rule.name}".`),
    confidence: rule.confidence,
    source: "rule"
  }));
}
function matchedRanges(pattern, block) {
  const text = block.map((l) => l.content).join("\n");
  const ranges = [];
  let line = 0;
  let lineEnd = block[0].content.length;
  const lineAt = (offset) => {
    while (offset > lineEnd) lineEnd += block[++line].content.length + 1;
    return line;
  };
  for (const match of text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
    const start = lineAt(match.index);
    const end = lineAt(match.index + Math.max(match[0].length, 1) - 1);
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous[1]) previous[1] = end;
    else ranges.push([start, end]);
  }
  return ranges;
}
function runRuleChecks(files, rules, changed = files) {
  const findings = [];
  const active = rules.filter((rule) => companionMissing(rule, changed));
  const patternRules = active.filter((rule) => rule.pattern !== void 0);
  for (const rule of active) {
    const kind = ruleKind(rule);
    if (kind === "requires-change") {
      const fallback = `This change also needs a change to ${rule.requiresChange.join(" or ")}.`;
      findings.push(...fileFindings(rule, files, fallback).slice(0, 1));
    } else if (kind === "new-file") {
      findings.push(...fileFindings(rule, files, `Adds a file covered by the rule "${rule.name}".`));
    }
  }
  for (const file of files) {
    if (file.binary) continue;
    const applicable = patternRules.filter((rule) => inScope(rule, file));
    if (applicable.length === 0) continue;
    for (const rule of applicable) {
      if (rule.removed) {
        findings.push(...removedFindings(rule, file));
        continue;
      }
      if (file.status === "deleted") continue;
      const pattern = rule.pattern;
      const matches = rule.multiline ? addedBlocks(file).flatMap(
        (block) => matchedRanges(pattern, block).map(([start, end]) => block.slice(start, end + 1))
      ) : addedLines(file).filter((line) => pattern.test(line.content)).map((line) => [line]);
      for (const lines of matches) {
        const finding = patternFinding(rule, file.path, lines);
        if (finding) findings.push(finding);
      }
    }
  }
  return findings;
}

// src/ignore.ts
var DIRECTIVE = /ai-review-ignore(?::[ \t]*([^\r\n]*))?/;
function parseIgnore(line) {
  const match = DIRECTIVE.exec(line);
  if (!match) return null;
  const list = (match[1] ?? "").replace(/\s*(\*\/|-->)\s*$/, "").split(",").map((name) => name.trim().toLowerCase()).filter((name) => name !== "");
  return list.length === 0 ? "all" : new Set(list);
}
function applyIgnores(findings, files) {
  const ignores = /* @__PURE__ */ new Map();
  for (const file of files) {
    if (file.binary) continue;
    for (const line of addedLines(file)) {
      const parsed = parseIgnore(line.content);
      if (parsed) ignores.set(`${file.path}:${line.newLine}`, parsed);
    }
  }
  const kept = [];
  const ignored = [];
  for (const finding of findings) {
    if (finding.side === "old") {
      kept.push(finding);
      continue;
    }
    const lines = [finding.line, finding.startLine ?? finding.line];
    const suppressed = lines.some((n) => {
      const entry = ignores.get(`${finding.path}:${n}`);
      return entry === "all" || entry !== void 0 && entry.has(finding.rule.toLowerCase());
    });
    (suppressed ? ignored : kept).push(finding);
  }
  return { kept, ignored };
}

// src/review.ts
var key = (f) => `${f.path}:${f.side ?? "new"}:${f.line}:${f.rule.toLowerCase()}`;
async function reviewDiff(options) {
  const all = runRuleChecks(options.files, options.rules, options.changedFiles);
  let modelError;
  const modelRules = options.rules.filter(
    (rule) => rule.requiresChange === void 0 && !rule.removed && !rule.newFile
  );
  if (options.reviewer && modelRules.length > 0) {
    try {
      const seen = new Set(all.map(key));
      const fromModel = await options.reviewer.review({
        rules: modelRules,
        files: options.files
      });
      for (const finding of fromModel) {
        if (seen.has(key(finding))) continue;
        seen.add(key(finding));
        all.push(finding);
      }
    } catch (err) {
      modelError = err instanceof Error ? err.message : String(err);
    }
  }
  const { kept, ignored } = applyIgnores(all, options.files);
  all.length = 0;
  all.push(...kept);
  all.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule));
  const result = {
    findings: all.filter((f) => f.confidence >= options.threshold),
    belowThreshold: all.filter((f) => f.confidence < options.threshold),
    ignored
  };
  if (modelError !== void 0) result.modelError = modelError;
  return result;
}
function commentMarker(finding) {
  const rule = finding.rule.replace(/--+/g, "-").replace(/[<>]/g, "");
  return `<!-- ai-pr-reviewer rule="${rule}" -->`;
}
function formatComment(finding) {
  const percent = Math.round(finding.confidence * 100);
  const origin = finding.source === "model" ? "model review" : "rule check";
  const parts = [`**${finding.rule}** (${origin}, confidence ${percent}%)`, finding.message];
  if (finding.suggestion !== void 0) {
    const fence = finding.suggestion.includes("```") ? "````" : "```";
    parts.push(`${fence}suggestion
${finding.suggestion}
${fence}`);
  }
  parts.push(commentMarker(finding));
  return parts.join("\n\n");
}
async function postSeparately(client, pr, commitId, findings, comments, result) {
  for (const [i, comment] of comments.entries()) {
    try {
      await client.createReviewComment(pr, commitId, comment);
      result.posted++;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (err instanceof GitHubApiError && err.status === 422) {
        result.rejected.push({ finding: findings[i], reason });
        continue;
      }
      if (result.posted === 0) throw err;
      result.rejected.push(...findings.slice(i).map((finding) => ({ finding, reason })));
      return;
    }
  }
}
async function postReview(client, pr, commitId, findings, maxComments) {
  const result = { posted: 0, duplicates: 0, overLimit: 0, rejected: [] };
  if (findings.length === 0) return result;
  const existing = await client.listReviewComments(pr);
  const already = (f) => existing.some(
    (c) => c.path === f.path && c.line === f.line && c.side === "LEFT" === (f.side === "old") && c.body.includes(commentMarker(f))
  );
  const fresh = findings.filter((f) => !already(f));
  result.duplicates = findings.length - fresh.length;
  const chosen = [...fresh].sort((a, b) => b.confidence - a.confidence).slice(0, maxComments);
  result.overLimit = fresh.length - chosen.length;
  if (chosen.length === 0) return result;
  const comments = chosen.map((f) => {
    const comment = { path: f.path, line: f.line, body: formatComment(f) };
    if (f.startLine !== void 0) comment.startLine = f.startLine;
    if (f.side === "old") comment.side = "LEFT";
    return comment;
  });
  const noun = comments.length === 1 ? "finding" : "findings";
  let body = `Automated review against \`.ai-review.md\`: ${comments.length} ${noun}.`;
  if (result.overLimit > 0) {
    body += ` ${result.overLimit} more not shown (comment limit reached).`;
  }
  try {
    await client.createReview(pr, { commitId, body, comments });
    result.posted = comments.length;
  } catch (err) {
    if (!(err instanceof GitHubApiError) || err.status !== 422) throw err;
    await postSeparately(client, pr, commitId, chosen, comments, result);
  }
  return result;
}
function findingLocation(f) {
  if (f.side === "old") return `${f.path}:${f.line} (removed)`;
  return f.startLine === void 0 ? `${f.path}:${f.line}` : `${f.path}:${f.startLine}-${f.line}`;
}
function formatReport(result, threshold) {
  const lines = [];
  for (const f of result.findings) {
    lines.push(`${findingLocation(f)}  [${f.rule}]  confidence ${f.confidence.toFixed(2)}  (${f.source})`);
    lines.push(`    ${f.message.split("\n").join("\n    ")}`);
    if (f.suggestion !== void 0) {
      lines.push(`    suggested fix: ${f.suggestion.trim().split("\n").join("\n                   ")}`);
    }
  }
  const count = result.findings.length;
  lines.push(
    `${count} finding${count === 1 ? "" : "s"} at or above confidence ${threshold.toFixed(2)}` + (result.belowThreshold.length > 0 ? `, ${result.belowThreshold.length} below the threshold not shown` : "") + (result.ignored.length > 0 ? `, ${result.ignored.length} skipped by ai-review-ignore` : "")
  );
  if (result.modelError !== void 0) {
    lines.push(`model review failed and was skipped: ${result.modelError}`);
  }
  return lines.join("\n");
}

// src/sarif.ts
var SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
var TOOL_URI = "https://github.com/narayana006/ai-pr-reviewer-action";
function ruleId(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug === "" ? "rule" : slug;
}
function sarifLevel(confidence) {
  if (confidence >= 0.9) return "error";
  if (confidence >= 0.6) return "warning";
  return "note";
}
function messageText(finding) {
  if (finding.side === "old") return `${finding.message}

Removed line: ${finding.line} (old file).`;
  if (finding.suggestion === void 0) return finding.message;
  return `${finding.message}

Suggested fix:
${finding.suggestion}`;
}
function toSarif(options) {
  const ids = /* @__PURE__ */ new Map();
  const used = /* @__PURE__ */ new Set();
  const driverRules = options.rules.map((rule) => {
    let id = ruleId(rule.name);
    for (let n = 2; used.has(id); n++) id = `${ruleId(rule.name)}-${n}`;
    used.add(id);
    ids.set(rule.name.toLowerCase(), id);
    const descriptor = {
      id,
      name: rule.name,
      shortDescription: { text: rule.name },
      defaultConfiguration: { level: sarifLevel(rule.confidence) },
      properties: { confidence: rule.confidence, kind: ruleKind(rule) }
    };
    const full = rule.message ?? rule.description;
    if (full) descriptor.fullDescription = { text: full };
    return descriptor;
  });
  const results = options.findings.map((finding) => {
    const id = ids.get(finding.rule.toLowerCase()) ?? ruleId(finding.rule);
    const region = {
      startLine: finding.side === "old" ? 1 : finding.startLine ?? finding.line
    };
    if (finding.startLine !== void 0 && finding.startLine !== finding.line) {
      region.endLine = finding.line;
    }
    const result = {
      ruleId: id,
      level: sarifLevel(finding.confidence),
      message: { text: messageText(finding) },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: finding.path, uriBaseId: "%SRCROOT%" },
            region
          }
        }
      ],
      properties: { confidence: finding.confidence, source: finding.source }
    };
    const index = driverRules.findIndex((r) => r.id === id);
    if (index >= 0) result.ruleIndex = index;
    return result;
  });
  return {
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "ai-pr-reviewer-action",
            informationUri: TOOL_URI,
            version: options.version,
            rules: driverRules
          }
        },
        results
      }
    ]
  };
}

// src/annotations.ts
function annotationLevel(confidence) {
  const level = sarifLevel(confidence);
  return level === "note" ? "notice" : level;
}
function escapeData(text) {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function escapeProperty(text) {
  return escapeData(text).replace(/:/g, "%3A").replace(/,/g, "%2C");
}
function toAnnotation(finding) {
  const start = finding.startLine ?? finding.line;
  const props = [
    `file=${escapeProperty(finding.path)}`,
    // A removed line has no number in the new file, so annotate the file itself.
    ...finding.side === "old" ? [] : [`line=${start}`],
    ...finding.startLine !== void 0 ? [`endLine=${finding.line}`] : [],
    `title=${escapeProperty(`${finding.rule} (confidence ${finding.confidence.toFixed(2)})`)}`
  ];
  return `::${annotationLevel(finding.confidence)} ${props.join(",")}::${escapeData(messageText(finding))}`;
}
function toAnnotations(findings) {
  return findings.map(toAnnotation);
}

// src/main.ts
var VERSION = "0.1.0";
function parseGlobList(text) {
  return text.split(/[,\n]/).map((g) => g.trim()).filter((g) => g !== "");
}
function excludeFiles(files, globs) {
  if (globs.length === 0) return files;
  const patterns = globs.map((g) => globToRegExp(g));
  return files.filter((f) => !patterns.some((p) => p.test(f.path)));
}
function parseNumber(name, value, min, max) {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}, got "${value}"`);
  }
  return parsed;
}
var isTrue = (value) => /^(true|yes|on|1)$/i.test(value.trim());
function settingsFromInputs(env) {
  const input = (name, fallback = "") => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim() || fallback;
  return {
    rulesPath: input("rules", ".ai-review.md"),
    rulesFromBase: isTrue(input("rules-from-base", "false")),
    exclude: parseGlobList(input("exclude")),
    threshold: parseNumber("confidence-threshold", input("confidence-threshold", "0.8"), 0, 1),
    maxComments: Math.floor(parseNumber("max-comments", input("max-comments", "20"), 1, 100)),
    diffFile: input("diff-file"),
    dryRun: isTrue(input("dry-run", "false")),
    failOnFindings: isTrue(input("fail-on-findings", "false")),
    json: false,
    sarifFile: input("sarif-file"),
    annotations: isTrue(input("annotations", "false")),
    checkRules: false,
    githubToken: input("github-token"),
    modelEndpoint: input("model-endpoint"),
    modelApiKey: input("model-api-key"),
    modelName: input("model-name"),
    modelMaxRequests: Math.floor(
      parseNumber("model-max-requests", input("model-max-requests", "4"), 1, 20)
    )
  };
}
var USAGE = `Usage: node dist/index.js --diff <file|-> [options]

Reviews a unified diff against the rules in .ai-review.md and prints the
findings. Nothing is posted anywhere in this mode.

Options:
  --diff <file>             unified diff to review, "-" for standard input
  --rules <file>            rules file (default: .ai-review.md)
  --check-rules             only validate the rules file and list its rules
                            (no diff needed; exit 1 if the file is invalid)
  --exclude <globs>         comma-separated globs of files to skip (repeatable)
  --threshold <0..1>        minimum confidence to report (default: 0.8)
  --json                    print findings as JSON
  --sarif <file>            also write the findings to a SARIF 2.1.0 file
  --annotations             also print GitHub workflow-command annotations
                            (::error/::warning/::notice file=...,line=...::)
  --fail-on-findings        exit with status 1 when there are findings
  --model-endpoint <url>    also ask a model at this HTTP endpoint
  --model-name <name>       model name sent in the request
  --model-max-requests <n>  split a large diff over at most n requests (default: 4)
  --help                    show this help

The model API key, if the endpoint needs one, is read from the
AI_REVIEW_MODEL_API_KEY environment variable.`;
function settingsFromArgs(argv, env) {
  const settings = {
    rulesPath: ".ai-review.md",
    rulesFromBase: false,
    exclude: [],
    threshold: 0.8,
    maxComments: 20,
    diffFile: "",
    dryRun: true,
    failOnFindings: false,
    json: false,
    sarifFile: "",
    annotations: false,
    checkRules: false,
    githubToken: "",
    modelEndpoint: "",
    modelApiKey: env.AI_REVIEW_MODEL_API_KEY ?? "",
    modelName: "",
    modelMaxRequests: 4
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === void 0) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--diff") settings.diffFile = value();
    else if (arg === "--rules") settings.rulesPath = value();
    else if (arg === "--exclude") settings.exclude.push(...parseGlobList(value()));
    else if (arg === "--threshold") settings.threshold = parseNumber("--threshold", value(), 0, 1);
    else if (arg === "--check-rules") settings.checkRules = true;
    else if (arg === "--json") settings.json = true;
    else if (arg === "--sarif") settings.sarifFile = value();
    else if (arg === "--annotations") settings.annotations = true;
    else if (arg === "--fail-on-findings") settings.failOnFindings = true;
    else if (arg === "--model-endpoint") settings.modelEndpoint = value();
    else if (arg === "--model-name") settings.modelName = value();
    else if (arg === "--model-max-requests") {
      settings.modelMaxRequests = Math.floor(parseNumber(arg, value(), 1, 20));
    } else throw new Error(`unknown option ${arg}`);
  }
  if (settings.diffFile === "" && !settings.checkRules) throw new Error("--diff is required");
  if (settings.annotations && settings.json) {
    throw new Error("--annotations cannot be combined with --json (both write to standard output)");
  }
  return settings;
}
function describeRules(rules) {
  return rules.map((r) => {
    const kind = {
      pattern: "pattern",
      "requires-change": "changed files",
      "new-file": "new files",
      model: "model only"
    }[ruleKind(r)];
    const scope = r.paths.length > 0 ? r.paths.join(", ") : "all files";
    const extras = [
      r.exclude.length > 0 ? `exclude ${r.exclude.join(", ")}` : "",
      r.multiline ? "multiline" : "",
      r.removed ? "removed lines" : "",
      r.newFile && ruleKind(r) !== "new-file" ? "new files only" : "",
      r.unless ? "unless" : "",
      r.requiresChange ? `requires change in ${r.requiresChange.join(", ")}` : "",
      r.replace !== void 0 ? "suggests fix" : ""
    ].filter((x) => x !== "");
    return `line ${r.line}: ${r.name}  [${kind}; confidence ${r.confidence.toFixed(2)}; ${scope}${extras.length > 0 ? "; " + extras.join("; ") : ""}]`;
  });
}
function loadRules(path, warnings) {
  let text;
  try {
    text = (0, import_node_fs.readFileSync)(path, "utf8");
  } catch {
    throw new Error(`rules file not found: ${path}`);
  }
  return parseRuleText(text, path, warnings);
}
function parseRuleText(text, path, warnings) {
  const rules = parseRules(text, (message, line) => warnings.push(`rules file line ${line}: ${message}`));
  if (rules.length === 0) {
    throw new Error(`${path} has no rules (each rule starts with a "## " heading)`);
  }
  return rules;
}
function repoRelativePath(path) {
  const parts = path.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (path.startsWith("/") || parts.length === 0 || parts.includes("..")) {
    throw new Error(`rules must be a path inside the repository when rules-from-base is on, got "${path}"`);
  }
  return parts.join("/");
}
function buildReviewer(settings) {
  if (settings.modelEndpoint === "") return void 0;
  return createHttpReviewer({
    endpoint: settings.modelEndpoint,
    apiKey: settings.modelApiKey || void 0,
    model: settings.modelName || void 0,
    maxRequests: settings.modelMaxRequests
  });
}
async function fetchPullRequestFiles(github, pr, exclude, log) {
  try {
    return parseDiff(await github.getPullRequestDiff(pr));
  } catch (err) {
    if (!(err instanceof GitHubApiError) || err.status !== 406) throw err;
  }
  const listed = await github.listPullRequestFiles(pr);
  log(`GitHub did not return the diff in one piece (HTTP 406); read ${listed.length} file(s) from the files API instead.`);
  if (listed.length >= MAX_LISTED_FILES) {
    log(`::warning::GitHub lists at most ${MAX_LISTED_FILES} files; any further files in this pull request were not reviewed.`);
  }
  const { files, withoutPatch } = diffFromFiles(listed);
  const patterns = exclude.map((g) => globToRegExp(g));
  const missed = withoutPatch.filter((path) => !patterns.some((p) => p.test(path)));
  if (missed.length > 0) {
    const names = missed.slice(0, 10).map((path) => JSON.stringify(path)).join(", ");
    const more = missed.length > 10 ? ` and ${missed.length - 10} more` : "";
    log(`::warning::GitHub returned no patch for ${missed.length} file(s), so their lines were not reviewed: ${escapeData(names)}${more}`);
  }
  return files;
}
async function run(deps) {
  const { env, argv, log } = deps;
  const inActions = env.GITHUB_ACTIONS === "true";
  const cli = argv.length > 0 || !inActions;
  if (cli && (argv.length === 0 || argv.includes("--help") || argv.includes("-h"))) {
    log(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  const settings = cli ? settingsFromArgs(argv, env) : settingsFromInputs(env);
  const ruleWarnings = [];
  if (settings.checkRules) {
    const path = (0, import_node_path.resolve)(env.GITHUB_WORKSPACE ?? process.cwd(), settings.rulesPath);
    const rules2 = loadRules(path, ruleWarnings);
    const count = (kind) => rules2.filter((r) => ruleKind(r) === kind).length;
    const companions = count("requires-change");
    const newFiles = count("new-file");
    for (const line of describeRules(rules2)) log(line);
    for (const warning of ruleWarnings) log(`warning: ${warning}`);
    log(
      `${rules2.length} rule(s) OK: ${count("pattern")} with a pattern, ` + (companions > 0 ? `${companions} on changed files, ` : "") + (newFiles > 0 ? `${newFiles} on new files, ` : "") + `${count("model")} model only.` + (ruleWarnings.length > 0 ? ` ${ruleWarnings.length} warning(s).` : "")
    );
    return 0;
  }
  if (settings.modelApiKey !== "" && inActions) log(`::add-mask::${settings.modelApiKey}`);
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
  let rules;
  const reviewer = deps.reviewer ?? buildReviewer(settings);
  let allFiles;
  let target = null;
  let github;
  if (settings.diffFile !== "") {
    const diffText = settings.diffFile === "-" ? (deps.readStdin ?? (() => (0, import_node_fs.readFileSync)(0, "utf8")))() : (0, import_node_fs.readFileSync)((0, import_node_path.resolve)(workspace, settings.diffFile), "utf8");
    allFiles = parseDiff(diffText);
    if (settings.rulesFromBase) {
      log("rules-from-base has no effect with diff-file; reading rules from the workspace.");
    }
  } else {
    const event = JSON.parse(
      env.GITHUB_EVENT_PATH ? (0, import_node_fs.readFileSync)(env.GITHUB_EVENT_PATH, "utf8") : "{}"
    );
    const number = event.pull_request?.number;
    const sha = event.pull_request?.head?.sha;
    const owner = event.repository?.owner?.login;
    const repo = event.repository?.name;
    if (!number || !sha || !owner || !repo) {
      log("This run was not triggered by a pull request event; nothing to review.");
      setOutputs(env, 0, 0);
      return 0;
    }
    if (settings.githubToken === "" && !deps.github) {
      throw new Error("github-token is empty; it is needed to read the pull request diff");
    }
    github = deps.github ?? createRestClient({ token: settings.githubToken, apiUrl: env.GITHUB_API_URL || void 0 });
    target = { pr: { owner, repo, number }, sha };
    if (settings.rulesFromBase) {
      const baseSha = event.pull_request?.base?.sha;
      if (!baseSha) throw new Error("rules-from-base is on but the event has no pull_request.base.sha");
      const path = repoRelativePath(settings.rulesPath);
      const text = await github.getFileContent({ owner, repo }, path, baseSha);
      if (text === null) {
        throw new Error(`rules file ${path} does not exist on the base commit ${baseSha.slice(0, 12)}`);
      }
      rules = parseRuleText(text, `${path} (base commit ${baseSha.slice(0, 12)})`, ruleWarnings);
      log(`Read ${rules.length} rule(s) from ${path} on the base commit ${baseSha.slice(0, 12)}.`);
    }
    allFiles = await fetchPullRequestFiles(github, target.pr, settings.exclude, log);
  }
  rules ??= loadRules((0, import_node_path.resolve)(workspace, settings.rulesPath), ruleWarnings);
  if (!settings.json) {
    for (const warning of ruleWarnings) log(cli ? `warning: ${warning}` : `::warning::${escapeData(warning)}`);
  }
  const files = excludeFiles(allFiles, settings.exclude);
  if (files.length < allFiles.length) {
    log(`Skipped ${allFiles.length - files.length} file(s) matching exclude.`);
  }
  const result = await reviewDiff({ files, changedFiles: allFiles, rules, threshold: settings.threshold, reviewer });
  if (settings.json) {
    log(JSON.stringify({ findings: result.findings, belowThreshold: result.belowThreshold.length, ignored: result.ignored.length, ruleWarnings }, null, 2));
  } else {
    log(formatReport(result, settings.threshold));
  }
  if (settings.sarifFile !== "") {
    const sarifPath = (0, import_node_path.resolve)(workspace, settings.sarifFile);
    const sarif = toSarif({ rules, findings: result.findings, version: VERSION });
    (0, import_node_fs.writeFileSync)(sarifPath, JSON.stringify(sarif, null, 2) + "\n");
    if (!settings.json) log(`Wrote ${result.findings.length} finding(s) to ${settings.sarifFile} (SARIF).`);
  }
  if (settings.annotations) {
    for (const line of toAnnotations(result.findings)) log(line);
  }
  if (result.modelError !== void 0 && inActions) {
    log(`::warning::Model review failed and was skipped: ${result.modelError}`);
  }
  let posted = 0;
  if (target && github && !settings.dryRun) {
    try {
      const outcome = await postReview(github, target.pr, target.sha, result.findings, settings.maxComments);
      posted = outcome.posted;
      log(
        `Posted ${outcome.posted} comment(s); ${outcome.duplicates} already posted earlier, ${outcome.overLimit} over the max-comments limit.`
      );
      for (const { finding, reason } of outcome.rejected) {
        log(
          `::warning::${escapeData(`Comment on ${findingLocation(finding)} [${finding.rule}] was not posted: ${reason}`)}`
        );
      }
    } catch (err) {
      if (err instanceof GitHubApiError && (err.status === 403 || err.status === 404)) {
        log(
          `::warning::Could not post review comments (${err.message}). The workflow needs \`pull-requests: write\` permission.`
        );
      } else {
        throw err;
      }
    }
  } else if (!cli) {
    log("Dry run: no comments were posted.");
  }
  if (!cli) {
    setOutputs(env, result.findings.length, posted);
    writeSummary(env, result, settings.threshold);
  }
  return settings.failOnFindings && result.findings.length > 0 ? 1 : 0;
}
function setOutputs(env, findings, posted) {
  if (!env.GITHUB_OUTPUT) return;
  (0, import_node_fs.appendFileSync)(env.GITHUB_OUTPUT, `findings-count=${findings}
comments-posted=${posted}
`);
}
function writeSummary(env, result, threshold) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  const cell = (text) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const rows = result.findings.map(
    (f) => `| \`${findingLocation(f)}\` | ${cell(f.rule)} | ${f.confidence.toFixed(2)} | ${cell(f.message)} |`
  );
  const summary = [
    "### Rule review",
    "",
    `${result.findings.length} finding(s) at or above confidence ${threshold.toFixed(2)}; ${result.belowThreshold.length} below the threshold.`,
    "",
    ...rows.length > 0 ? ["| Location | Rule | Confidence | Message |", "| --- | --- | --- | --- |", ...rows, ""] : []
  ];
  (0, import_node_fs.appendFileSync)(env.GITHUB_STEP_SUMMARY, summary.join("\n"));
}
if (require.main === module) {
  run({ env: process.env, argv: process.argv.slice(2), log: (line) => console.log(line) }).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error::${message}`);
    else console.error(`error: ${message}`);
    process.exitCode = 1;
  });
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  USAGE,
  VERSION,
  describeRules,
  excludeFiles,
  parseGlobList,
  repoRelativePath,
  run,
  settingsFromArgs,
  settingsFromInputs
});
