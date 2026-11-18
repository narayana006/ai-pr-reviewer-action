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
import { addedLineIndex, isCommentableRange, type FileDiff } from "./diff";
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

function renderFileForModel(file: FileDiff): string | null {
  if (file.binary || file.status === "deleted" || file.hunks.length === 0) return null;
  let block = `### ${file.path}\n`;
  for (const hunk of file.hunks) {
    block += `@@ new lines ${hunk.newStart}-${hunk.newStart + Math.max(hunk.newLines - 1, 0)} @@\n`;
    for (const line of hunk.lines) {
      if (line.kind === "del") block += `      - ${line.content}\n`;
      else {
        const marker = line.kind === "add" ? "+" : " ";
        block += `${String(line.newLine).padStart(5)} ${marker} ${line.content}\n`;
      }
    }
  }
  return `${block}\n`;
}

/** Renders hunks with new-side line numbers, stopping at the size budget. */
export function renderDiffForModel(
  files: FileDiff[],
  maxChars: number,
): { text: string; omittedFiles: string[] } {
  const { batches, omittedFiles } = splitDiffForModel(files, maxChars, 1);
  return { text: batches[0] ?? "", omittedFiles };
}

/**
 * Packs whole files into at most `maxBatches` chunks of at most `maxChars`
 * characters each, keeping the diff order. A file is never split, so every
 * finding can be checked against the hunks it came from. Files larger than
 * one chunk, and files that do not fit once every chunk is used, are listed
 * in `omittedFiles`.
 */
export function splitDiffForModel(
  files: FileDiff[],
  maxChars: number,
  maxBatches: number,
): { batches: string[]; omittedFiles: string[] } {
  const batches: string[] = [];
  const omittedFiles: string[] = [];
  let current = "";
  for (const file of files) {
    const block = renderFileForModel(file);
    if (block === null) continue;
    if (block.length > maxChars) {
      omittedFiles.push(file.path);
      continue;
    }
    if (current.length + block.length <= maxChars) {
      current += block;
    } else if (batches.length + 1 < maxBatches) {
      batches.push(current);
      current = block;
    } else {
      omittedFiles.push(file.path);
    }
  }
  if (current !== "") batches.push(current);
  return { batches, omittedFiles };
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
      const { batches, omittedFiles } = splitDiffForModel(request.files, maxDiffChars, maxRequests);
      if (rules.length === 0 || batches.length === 0) return [];

      // Requests are sent one after another to stay friendly to rate limits.
      // A failed request loses only its own files; the review fails only when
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
      return findings;
    },
  };
}
