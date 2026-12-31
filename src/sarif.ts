/**
 * SARIF 2.1.0 output, so findings can be uploaded to GitHub code scanning
 * (github/codeql-action/upload-sarif) or read by any other SARIF viewer.
 */

import type { Finding } from "./checks";
import { ruleKind, type Rule } from "./rules";

export const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const TOOL_URI = "https://github.com/narayana006/ai-pr-reviewer-action";

/** Stable rule id built from the rule name: "No console.log!" -> "no-console-log". */
export function ruleId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "rule" : slug;
}

/** Maps a confidence (0 to 1) to a SARIF level. */
export function sarifLevel(confidence: number): "error" | "warning" | "note" {
  if (confidence >= 0.9) return "error";
  if (confidence >= 0.6) return "warning";
  return "note";
}

/** Finding text for formats that can only point at the new version of a file. */
export function messageText(finding: Finding): string {
  if (finding.side === "old") return `${finding.message}\n\nRemoved line: ${finding.line} (old file).`;
  if (finding.suggestion === undefined) return finding.message;
  return `${finding.message}\n\nSuggested fix:\n${finding.suggestion}`;
}

export interface SarifOptions {
  rules: Rule[];
  findings: Finding[];
  version: string;
}

/** Builds a SARIF log with one run. Rule ids are unique even if two names slug alike. */
export function toSarif(options: SarifOptions): object {
  const ids = new Map<string, string>();
  const used = new Set<string>();
  const driverRules = options.rules.map((rule) => {
    let id = ruleId(rule.name);
    for (let n = 2; used.has(id); n++) id = `${ruleId(rule.name)}-${n}`;
    used.add(id);
    ids.set(rule.name.toLowerCase(), id);
    const descriptor: Record<string, unknown> = {
      id,
      name: rule.name,
      shortDescription: { text: rule.name },
      defaultConfiguration: { level: sarifLevel(rule.confidence) },
      properties: { confidence: rule.confidence, kind: ruleKind(rule) },
    };
    const full = rule.message ?? rule.description;
    if (full) descriptor.fullDescription = { text: full };
    return descriptor;
  });

  const results = options.findings.map((finding) => {
    const id = ids.get(finding.rule.toLowerCase()) ?? ruleId(finding.rule);
    // SARIF describes the new version of the file, where a removed line has no
    // number: point at the top of the file and name the old line in the text.
    const region: Record<string, number> = {
      startLine: finding.side === "old" ? 1 : (finding.startLine ?? finding.line),
    };
    if (finding.startLine !== undefined && finding.startLine !== finding.line) {
      region.endLine = finding.line;
    }
    const result: Record<string, unknown> = {
      ruleId: id,
      level: sarifLevel(finding.confidence),
      message: { text: messageText(finding) },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: finding.path, uriBaseId: "%SRCROOT%" },
            region,
          },
        },
      ],
      properties: { confidence: finding.confidence, source: finding.source },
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
            rules: driverRules,
          },
        },
        results,
      },
    ],
  };
}
