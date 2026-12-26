/**
 * Optional model reviewer.
 *
 * The action talks to a model through one small interface, `ModelReviewer`.
 * The only implementation shipped here is a plain HTTP client that posts a
 * chat-completions style JSON request to an endpoint the user supplies, so
 * any service that accepts that request shape can be plugged in. Nothing in
 * this file runs unless an endpoint is configured.
 */

import type { Finding } from "./checks";
import { addedLineIndex, isCommentableRange, type DiffLine, type FileDiff, type Hunk } from "./diff";
import { ruleApplies, type Rule } from "./rules";

export interface ReviewRequest {
  rules: Rule[];
  files: FileDiff[];
}

export interface ModelReviewer {
  review(request: ReviewRequest): Promise<Finding[]>;
}

/** The subset of `fetch` this module needs; tests pass a fake. */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface HttpReviewerOptions {
  endpoint: string;
  apiKey?: string;
  model?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Upper bound on the diff text sent in one request. */
  maxDiffChars?: number;
  /** Upper bound on the number of requests made for one review. */
  maxRequests?: number;
}

const SYSTEM_PROMPT = [
  "You are a code reviewer. Review the pull request diff strictly against the numbered rules.",
  "Report only clear violations on added lines (marked with +). Do not report style opinions",
  "or anything the rules do not cover. Each line is prefixed with its line number in the new file.",
  'Reply with JSON only, in this shape: {"findings": [{"rule": "<rule name>", "path": "<file path>",',
  '"line": <new line number>, "message": "<one or two sentences>", "confidence": <0 to 1>,',
  '"suggestion": "<optional full replacement for that line>"}]}.',
  'When a violation spans several lines, add "start_line": <first new line number> and make "line"',
  "the last added line of the violation; both must be in the same hunk, and a suggestion then",
  "replaces every line from start_line to line.",
  'If nothing violates the rules reply with {"findings": []}.',
].join(" ");

/** Rejects endpoints that would send the key over an unencrypted connection. */
export function validateEndpoint(endpoint: string): URL {
  let url: URL;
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

function isReviewable(file: FileDiff): boolean {
  return !file.binary && file.status !== "deleted" && file.hunks.length > 0;
}

function renderLine(line: DiffLine): string {
  if (line.kind === "del") return `      - ${line.content}\n`;
  const marker = line.kind === "add" ? "+" : " ";
  return `${String(line.newLine).padStart(5)} ${marker} ${line.content}\n`;
}

const hunkHeader = (first: number, last: number) => `@@ new lines ${first}-${last} @@\n`;

function renderHunk(hunk: Hunk): string {
  const last = hunk.newStart + Math.max(hunk.newLines - 1, 0);
  return hunkHeader(hunk.newStart, last) + hunk.lines.map(renderLine).join("");
}

function renderFileForModel(file: FileDiff): string {
  return `### ${file.path}\n${file.hunks.map(renderHunk).join("")}\n`;
}

/**
 * Cuts one hunk between lines into rendered pieces of at most `room`
 * characters. A line that is too long for a piece of its own is left out.
 */
function splitHunk(hunk: Hunk, room: number): { pieces: RenderedPiece[]; incomplete: boolean } {
  const pieces: RenderedPiece[] = [];
  let incomplete = false;
  let body = "";
  let lines: DiffLine[] = [];
  // No piece of this hunk can have a longer header than this one.
  const budget = room - hunkHeader(hunk.newStart + hunk.newLines, hunk.newStart + hunk.newLines).length;

  const flush = () => {
    const numbers = lines.flatMap((l) => (l.newLine === undefined ? [] : [l.newLine]));
    if (numbers.length > 0) {
      pieces.push({
        text: hunkHeader(numbers[0]!, numbers[numbers.length - 1]!) + body,
        hasAdded: lines.some((l) => l.kind === "add"),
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

interface RenderedPiece {
  text: string;
  hasAdded: boolean;
}

/**
 * Renders a file that is larger than one chunk as several blocks of at most
 * `maxChars` characters. Cuts fall between hunks where possible; only a hunk
 * that is too large by itself is cut between lines. Blocks without an added
 * line are dropped, because no finding could be anchored in them.
 */
function splitFileForModel(file: FileDiff, maxChars: number): { blocks: string[]; incomplete: boolean } {
  const head = `### ${file.path}\n(one part of a larger diff of this file)\n`;
  const room = maxChars - head.length - 1;
  const blocks: string[] = [];
  let incomplete = false;
  let body = "";
  let hasAdded = false;

  const flush = () => {
    if (hasAdded) blocks.push(`${head}${body}\n`);
    body = "";
    hasAdded = false;
  };

  for (const hunk of file.hunks) {
    const whole = renderHunk(hunk);
    let pieces: RenderedPiece[] = [{ text: whole, hasAdded: hunk.lines.some((l) => l.kind === "add") }];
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

export interface SplitDiff {
  batches: string[];
  /** Files of which nothing is sent. */
  omittedFiles: string[];
  /** Files of which some added lines are sent and some are not. */
  partialFiles: string[];
}

/** Renders hunks with new-side line numbers, stopping at the size budget. */
export function renderDiffForModel(
  files: FileDiff[],
  maxChars: number,
): { text: string; omittedFiles: string[]; partialFiles: string[] } {
  const { batches, omittedFiles, partialFiles } = splitDiffForModel(files, maxChars, 1);
  return { text: batches[0] ?? "", omittedFiles, partialFiles };
}

/**
 * Packs the diff into at most `maxBatches` chunks of at most `maxChars`
 * characters each. Files that fit in one chunk are packed first, whole and in
 * diff order. Files larger than one chunk are then split over the requests
 * that are left, so one huge file cannot crowd out the smaller ones.
 */
export function splitDiffForModel(files: FileDiff[], maxChars: number, maxBatches: number): SplitDiff {
  const batches: string[] = [];
  let current = "";
  const pack = (block: string): boolean => {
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

  const omitted = new Set<FileDiff>();
  const partial = new Set<FileDiff>();
  const oversized: FileDiff[] = [];
  for (const file of files.filter(isReviewable)) {
    const block = renderFileForModel(file);
    if (block.length > maxChars) oversized.push(file);
    else if (!pack(block)) omitted.add(file);
  }
  for (const file of oversized) {
    const { blocks, incomplete } = splitFileForModel(file, maxChars);
    // A file whose blocks were all dropped adds nothing that could be reviewed.
    if (blocks.length === 0 && !incomplete) continue;
    const sent = blocks.filter(pack).length;
    if (sent === 0) omitted.add(file);
    else if (incomplete || sent < blocks.length) partial.add(file);
  }
  if (current !== "") batches.push(current);
  const pathsOf = (set: Set<FileDiff>) => files.filter((f) => set.has(f)).map((f) => f.path);
  return { batches, omittedFiles: pathsOf(omitted), partialFiles: pathsOf(partial) };
}

function renderRules(rules: Rule[]): string {
  return rules
    .map((rule, i) => {
      const scope = rule.paths.length > 0 ? ` (applies to: ${rule.paths.join(", ")})` : "";
      const except = rule.exclude.length > 0 ? ` (except: ${rule.exclude.join(", ")})` : "";
      const body = rule.description || rule.message || "";
      return `${i + 1}. ${rule.name}${scope}${except}\n${body}`.trim();
    })
    .join("\n\n");
}

/** Pulls the first JSON value out of a reply that may be wrapped in a code fence. */
function extractJson(reply: string): unknown {
  const fenced = reply.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1]! : reply).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
    if (start !== -1 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error("model reply did not contain JSON");
  }
}

/**
 * Validates raw findings from a model reply. Anything that does not name a
 * known rule and an added line of a file that rule covers is dropped: a
 * comment on a line outside the diff cannot be posted, and a finding for an
 * unknown rule is not something the team asked for.
 */
export function parseModelFindings(reply: string, request: ReviewRequest): Finding[] {
  const parsed = extractJson(reply);
  const list: unknown = Array.isArray(parsed)
    ? parsed
    : (parsed as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(list)) throw new Error('model reply has no "findings" array');

  const rulesByName = new Map(request.rules.map((r) => [r.name.toLowerCase(), r]));
  const added = addedLineIndex(request.files);
  const findings: Finding[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as Record<string, unknown>;
    const rule = typeof raw.rule === "string" ? rulesByName.get(raw.rule.toLowerCase()) : undefined;
    const path = typeof raw.path === "string" ? raw.path : "";
    const line = Number(raw.line);
    const message = typeof raw.message === "string" ? raw.message.trim() : "";
    const confidence = Number(raw.confidence);
    if (!rule || !message || !Number.isInteger(line)) continue;
    if (!Number.isFinite(confidence)) continue;
    if (!added.has(`${path}:${line}`) || !ruleApplies(rule, path)) continue;

    const finding: Finding = {
      rule: rule.name,
      path,
      line,
      message,
      confidence: Math.min(1, Math.max(0, confidence)),
      source: "model",
    };
    if (typeof raw.suggestion === "string" && raw.suggestion.trim() !== "") {
      finding.suggestion = raw.suggestion.replace(/\r?\n$/, "");
    }
    const rawStart = raw.start_line ?? raw.startLine;
    if (rawStart !== undefined && rawStart !== null && Number(rawStart) !== line) {
      const start = Number(rawStart);
      if (isCommentableRange(request.files, path, start, line)) {
        finding.startLine = start;
      } else {
        // The range cannot be commented on as given. Keep the finding on its
        // last line, but drop the suggestion: it was written to replace the
        // whole range and would corrupt the file if applied to one line.
        delete finding.suggestion;
      }
    }
    findings.push(finding);
  }
  return findings;
}

export function createHttpReviewer(options: HttpReviewerOptions): ModelReviewer {
  const url = validateEndpoint(options.endpoint);
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxDiffChars = options.maxDiffChars ?? 60_000;

  const maxRequests = Math.max(1, Math.floor(options.maxRequests ?? 4));

  async function reviewBatch(rules: Rule[], text: string, files: FileDiff[]): Promise<Finding[]> {
    const body: Record<string, unknown> = {
      temperature: 0,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `Rules:\n\n${renderRules(rules)}\n\nDiff:\n\n${text}` },
      ],
    };
    if (options.model) body.model = options.model;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;

    const response = await doFetch(url.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const responseText = await response.text();
    if (!response.ok) {
      throw new Error(`model endpoint returned HTTP ${response.status}`);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(responseText);
    } catch {
      throw new Error("model endpoint did not return JSON");
    }
    const content = (payload as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]
      ?.message?.content;
    // Accept either a chat-completions envelope or the findings object itself.
    const reply = typeof content === "string" ? content : responseText;
    return parseModelFindings(reply, { rules, files });
  }

  return {
    async review(request) {
      const rules = request.rules.filter((r) => r.description || r.message);
      const { batches, omittedFiles, partialFiles } = splitDiffForModel(
        request.files,
        maxDiffChars,
        maxRequests,
      );
      if (rules.length === 0 || batches.length === 0) return [];

      // Requests are sent one after another to stay friendly to rate limits.
      // A failed request loses only its own part of the diff; the review fails only when
      // every request failed.
      const findings: Finding[] = [];
      const errors: string[] = [];
      for (const [i, text] of batches.entries()) {
        try {
          findings.push(...(await reviewBatch(rules, text, request.files)));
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
          `Model review skipped ${omittedFiles.length} file(s) that did not fit in ` +
            `${maxRequests} request(s): ${omittedFiles.join(", ")}`,
        );
      }
      if (partialFiles.length > 0) {
        console.log(
          `Model review covered only part of ${partialFiles.length} large file(s): ${partialFiles.join(", ")}`,
        );
      }
      return findings;
    },
  };
}
