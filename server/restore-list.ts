import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Reads the agent governor's restore list whole, for decisions that must not guess: one bad line makes the whole list
 * unusable, as it does for the governor's own reader (cc-workflows-plugin `src/agent-governor/src/restore-list.ts`).
 * Does not write the list or skip lines.
 */

/** The fields of a governor restore row the reachability check reads; the validator checks every field the governor's schema has. */
export interface GovernorRow {
  agentId: string;
  event: "paused" | "resumed" | "seeded";
  cwd: string;
}

/**
 * {@link readRestoreList}: every row of a list that passed validation with the {@link restoreListFingerprint} of the
 * bytes read, or why the list cannot be used.
 */
export type RestoreSnapshot = { usable: true; rows: GovernorRow[]; fingerprint: string } | { usable: false; reason: string };

const fingerprintOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The sha256 of the list's current bytes, or undefined when it cannot be read (missing too).
 * Contract: equal to a snapshot's `fingerprint` only while the file holds exactly the bytes that snapshot judged.
 */
export function restoreListFingerprint(path: string): string | undefined {
  try {
    return fingerprintOf(readFileSync(path));
  } catch {
    return undefined;
  }
}

/** The governor's `NonEmptyTrimmedString`: non-empty and without surrounding whitespace. */
const isText = (value: unknown): value is string => typeof value === "string" && value !== "" && value.trim() === value;
const absentOr = (check: (value: unknown) => boolean) => (value: unknown) => value === undefined || value === null || check(value);
const isString = (value: unknown): value is string => typeof value === "string";

/** Field checks of the governor's `FIELDS`, shared by every event. */
const FIELD_CHECKS: [string, (value: unknown) => boolean][] = [
  ["ts", (value) => isString(value) && Number.isFinite(Date.parse(value))],
  ...["agentId", "title", "provider", "cwd", "nextStep", "source"].map((name): [string, (value: unknown) => boolean] => [name, isText]),
  ["branch", isString],
  ["head", isString],
  // Effect's `Schema.int()` is `Number.isSafeInteger`: 2 ** 53 is an integer the governor rejects.
  ["dirtyFiles", (value) => Number.isSafeInteger(value) && (value as number) >= 0],
  ["parentAgentId", absentOr(isText)],
  ["workspaceId", absentOr(isText)],
  ["resumeNote", absentOr(isString)],
  ["pr", absentOr(isString)],
  ["openAsks", (value) => Array.isArray(value) && value.every(isText)],
];

/** Why the decoded value is not a row the governor's `RestoreRow` schema accepts, or undefined when it is one. */
function rowProblem(row: unknown): string | undefined {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return "not a JSON object";
  const fields = row as Record<string, unknown>;
  const bad = FIELD_CHECKS.find(([name, check]) => !check(fields[name]));
  if (bad) return `bad or missing ${bad[0]}`;
  const { event, sessionFile, nextStep } = fields;
  if (event === "seeded") return sessionFile === null || isText(sessionFile) ? undefined : "bad or missing sessionFile";
  if (event !== "paused" && event !== "resumed") return "event is not paused, resumed or seeded";
  if (!isText(sessionFile)) return `a ${event} row needs a sessionFile`;
  return nextStep === "unknown" ? `a ${event} row needs a known nextStep` : undefined;
}

/**
 * One read of the restore list, validated whole.
 * Contract: the list is usable only if it exists, is readable, and every non-blank line is JSON that the governor's
 * `RestoreRow` schema accepts; otherwise the reason names the cause (missing, unreadable, or the first bad line's
 * number and problem). A list being appended to may end in a partial line, so it is unusable until the write ends.
 * Contract: a usable snapshot's `fingerprint` hashes the very bytes its rows were parsed from.
 */
export function readRestoreList(path: string): RestoreSnapshot {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { usable: false, reason: `restore list ${path} is missing` };
    return { usable: false, reason: `cannot read restore list ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const rows: GovernorRow[] = [];
  const lines = bytes.toString("utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return { usable: false, reason: `restore list ${path} line ${index + 1} is not JSON` };
    }
    const problem = rowProblem(row);
    if (problem) return { usable: false, reason: `restore list ${path} line ${index + 1} is not a governor row: ${problem}` };
    rows.push(row as GovernorRow);
  }
  return { usable: true, rows, fingerprint: fingerprintOf(bytes) };
}
