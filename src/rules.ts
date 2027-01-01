/**
 * Parsing of `.ai-review.md`.
 *
 * Every level-two heading is one rule. Bullet lines of the form
 * `- key: value` directly under the heading are settings; everything else is
 * the plain-English description of the rule.
 *
 *     ## No console.log in application code
 *     - paths: src/**
 *     - pattern: console\.log\(
 *     - confidence: 0.95
 *
 *     Debug logging must go through the logger so it can be filtered.
 *
 * A rule with a `pattern` is checked deterministically against added lines.
 * With `multiline: true` the pattern is matched against whole blocks of added
 * lines, so it can span line breaks.
 * With `removed: true` it is matched against deleted lines instead.
 * A rule with `requires-change` is reported only when no changed file matches
 * those globs; it does not need a pattern.
 * With `new-file: true` a rule only looks at files the diff adds; without a
 * pattern or `requires-change` it reports each of those files once.
 * A rule with none of these is only used by the optional model reviewer.
 */

import { suggestKey } from "./typos";

export interface Rule {
  name: string;
  /** Plain-English text of the rule, shown in comments and sent to the model. */
  description: string;
  /** Globs the rule applies to. Empty means every file. */
  paths: string[];
  /** Globs excluded from the rule. */
  exclude: string[];
  /** Compiled `pattern` setting, when present. */
  pattern?: RegExp;
  /** Lines that also match this are not reported by the rule's `pattern`. */
  unless?: RegExp;
  /** Match `pattern` against whole blocks of added lines instead of line by line. */
  multiline?: boolean;
  /** Match `pattern` against removed lines instead of added ones. */
  removed?: boolean;
  /** Globs of companion files; the rule is satisfied when one of them changed too. */
  requiresChange?: string[];
  /** Only look at files the diff adds; on its own, report each of them once. */
  newFile?: boolean;
  /** Replacement text for a suggested fix (supports $1 style groups). */
  replace?: string;
  /** Comment text; falls back to the description. */
  message?: string;
  /** Confidence assigned to deterministic matches of this rule (0 to 1). */
  confidence: number;
  /** Line of the heading in the rules file, for error messages. */
  line: number;
}

export class RuleError extends Error {
  constructor(message: string, readonly line: number) {
    super(`.ai-review.md line ${line}: ${message}`);
    this.name = "RuleError";
  }
}

const SETTING = /^\s*[-*]\s+([A-Za-z-]+)\s*:\s*(.*)$/;
/** Like SETTING, but also with spaces or underscores in the key, to recognise mistyped settings. */
const SETTING_LIKE = /^\s*[-*]\s+([A-Za-z][A-Za-z_ -]*?)\s*:/;
const KNOWN_KEYS = new Set([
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
  "confidence",
]);

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim().replace(/^`(.*)`$/, "$1"))
    .filter((item) => item.length > 0);
}

/** Strips one pair of surrounding backticks, so regexes can be written as code. */
function stripCode(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Settings that are either on or off. */
const SWITCHES = ["ignore-case", "multiline", "removed", "new-file"];
const SWITCH_VALUE = /^(true|yes|on|false|no|off)$/i;

/** Called for settings that are valid but probably not what the author meant. */
export type RuleWarning = (message: string, line: number) => void;

const isOn = (value: string | undefined) => /^(true|yes|on)$/i.test(value?.trim() ?? "");

interface Draft {
  name: string;
  line: number;
  settings: Map<string, { value: string; line: number }>;
  prose: string[];
}

function finish(draft: Draft, warn: RuleWarning): Rule {
  const get = (key: string) => draft.settings.get(key);
  for (const key of SWITCHES) {
    const setting = get(key);
    if (setting && !SWITCH_VALUE.test(setting.value.trim())) {
      warn(`${key} should be true or false, got "${setting.value.trim()}"; it is treated as false`, setting.line);
    }
  }
  const rule: Rule = {
    name: draft.name,
    description: draft.prose.join("\n").trim(),
    paths: splitList(get("paths")?.value ?? ""),
    exclude: splitList(get("exclude")?.value ?? ""),
    confidence: 1,
    line: draft.line,
  };

  const confidence = get("confidence");
  if (confidence) {
    const value = Number(confidence.value);
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RuleError(
        `confidence must be a number between 0 and 1, got "${confidence.value}"`,
        confidence.line,
      );
    }
    rule.confidence = value;
  }

  const pattern = get("pattern");
  if (pattern) {
    const source = stripCode(pattern.value);
    if (source === "") throw new RuleError("pattern is empty", pattern.line);
    const multiline = isOn(get("multiline")?.value);
    // With "m", ^ and $ keep meaning the start and end of a line.
    const flags = (isOn(get("ignore-case")?.value) ? "i" : "") + (multiline ? "m" : "");
    if (multiline) rule.multiline = true;
    try {
      rule.pattern = new RegExp(source, flags);
    } catch (err) {
      throw new RuleError(`invalid pattern: ${(err as Error).message}`, pattern.line);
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
      // A deleted line cannot be rewritten, and multiline works on added blocks.
      const clash = rule.multiline ? "multiline" : get("replace") ? "replace" : undefined;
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
      throw new RuleError(`invalid unless pattern: ${(err as Error).message}`, unless.line);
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

export function parseRules(markdown: string, warn: RuleWarning = () => {}): Rule[] {
  const rules: Rule[] = [];
  let draft: Draft | null = null;
  let fence: string | null = null;

  const lines = markdown.split(/\r?\n/);
  lines.forEach((text, index) => {
    const lineNo = index + 1;
    const fenceMatch = text.match(/^\s*(```|~~~)/);
    if (fenceMatch) {
      if (fence === null) fence = fenceMatch[1]!;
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
      draft = { name: heading[1]!, line: lineNo, settings: new Map(), prose: [] };
      return;
    }
    if (/^#\s/.test(text)) {
      // A level-one heading ends the current rule; text under it is preamble.
      if (draft) rules.push(finish(draft, warn));
      draft = null;
      return;
    }
    if (!draft) return;

    const setting = text.match(SETTING);
    if (setting) {
      const key = setting[1]!.toLowerCase();
      if (KNOWN_KEYS.has(key)) {
        if (draft.settings.has(key)) {
          throw new RuleError(`"${key}" is set twice in rule "${draft.name}"`, lineNo);
        }
        draft.settings.set(key, { value: setting[2]!, line: lineNo });
        return;
      }
    }
    const key = text.match(SETTING_LIKE)?.[1];
    const meant = key === undefined ? undefined : suggestKey(key, KNOWN_KEYS);
    if (meant !== undefined) {
      warn(`"${key}" in rule "${draft.name}" is not a setting and was read as description; did you mean "${meant}"?`, lineNo);
    }
    draft.prose.push(text);
  });
  if (draft) rules.push(finish(draft, warn));

  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.name)) {
      throw new RuleError(`duplicate rule name "${rule.name}"`, rule.line);
    }
    seen.add(rule.name);
  }
  return rules;
}

/** Converts a glob (`*`, `**`, `?`) into an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  let pattern = glob.trim().replace(/^\.\//, "");
  // "src/" means everything under src; "*.md" means any markdown file.
  if (pattern.endsWith("/")) pattern += "**";
  if (!pattern.includes("/")) pattern = `**/${pattern}`;

  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const atSegmentStart = i === 0 || pattern[i - 1] === "/";
        if (atSegmentStart && pattern[i + 2] === "/") {
          out += "(?:.*/)?"; // "**/" also matches zero directories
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

/** True when the path matches at least one of the globs. */
export function matchesAny(globs: string[], path: string): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

/** True when the rule's `paths` and `exclude` settings select this file. */
export function ruleApplies(rule: Rule, path: string): boolean {
  if (matchesAny(rule.exclude, path)) return false;
  return rule.paths.length === 0 || matchesAny(rule.paths, path);
}

/** How a rule is checked: by its pattern, by which files changed or were added, or only by the model. */
export function ruleKind(rule: Rule): "pattern" | "requires-change" | "new-file" | "model" {
  if (rule.pattern) return "pattern";
  if (rule.requiresChange) return "requires-change";
  return rule.newFile ? "new-file" : "model";
}
