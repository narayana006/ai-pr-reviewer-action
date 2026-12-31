/**
 * GitHub Actions workflow-command annotations (`::warning file=...::text`).
 *
 * The runner turns these log lines into annotations on the "Files changed" tab
 * of a pull request. They need no API call and no write permission, so they
 * also work on pull requests from forks, where the token is read-only and
 * review comments cannot be posted.
 */

import type { Finding } from "./checks";
import { messageText, sarifLevel } from "./sarif";

export type AnnotationLevel = "error" | "warning" | "notice";

/** Same confidence bands as SARIF: 0.9+ error, 0.6+ warning, lower notice. */
export function annotationLevel(confidence: number): AnnotationLevel {
  const level = sarifLevel(confidence);
  return level === "note" ? "notice" : level;
}

/** Escapes the message part of a workflow command. */
export function escapeData(text: string): string {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Escapes a property value (file, title) of a workflow command. */
export function escapeProperty(text: string): string {
  return escapeData(text).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/** One workflow command for one finding. */
export function toAnnotation(finding: Finding): string {
  const start = finding.startLine ?? finding.line;
  const props = [
    `file=${escapeProperty(finding.path)}`,
    // A removed line has no number in the new file, so annotate the file itself.
    ...(finding.side === "old" ? [] : [`line=${start}`]),
    ...(finding.startLine !== undefined ? [`endLine=${finding.line}`] : []),
    `title=${escapeProperty(`${finding.rule} (confidence ${finding.confidence.toFixed(2)})`)}`,
  ];
  return `::${annotationLevel(finding.confidence)} ${props.join(",")}::${escapeData(messageText(finding))}`;
}

/** Workflow commands for all findings, in the order given. */
export function toAnnotations(findings: Finding[]): string[] {
  return findings.map(toAnnotation);
}
