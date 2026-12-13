import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WakeResult } from "./outbox";

/** `<dataDir>/wake.json`: how to resume an owner the agent governor paused. `{agentId}` in command is replaced. */
export interface WakeConfig {
  restoreList: string;
  command: string[];
  cwd?: string;
  timeoutMs?: number;
}

export type Runner = (command: string[], options: { cwd?: string; timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

/** wake.json exists but is not valid JSON or lacks a restoreList string and a non-empty command array. */
export class WakeConfigError extends Error {
  override readonly name = "WakeConfigError";
  constructor(detail: string) {
    super(`WakeConfigError: ${detail}`);
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;

/** Reads <dataDir>/wake.json; null when absent. Throws a named error (WakeConfigError) when present but malformed. */
export function loadWakeConfig(dataDir: string): WakeConfig | null {
  const path = join(dataDir, "wake.json");
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new WakeConfigError(`${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const config = raw as Partial<WakeConfig> | null;
  const valid =
    typeof config === "object" && config !== null &&
    typeof config.restoreList === "string" &&
    Array.isArray(config.command) && config.command.length > 0 && config.command.every((part) => typeof part === "string") &&
    (config.cwd === undefined || typeof config.cwd === "string") &&
    (config.timeoutMs === undefined || typeof config.timeoutMs === "number");
  if (!valid) throw new WakeConfigError(`${path} needs { restoreList: string, command: string[], cwd?: string, timeoutMs?: number }`);
  return config as WakeConfig;
}

/** Runs a command without a shell. A non-zero exit, a timeout or a spawn error is a result, never a throw. */
const execRunner: Runner = (command, { cwd, timeoutMs }) =>
  new Promise((resolve) => {
    const [file, ...args] = command;
    execFile(file!, args, { cwd, timeout: timeoutMs }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      const code = typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr: stderr || error.message });
    });
  });

/** A restore-list row as far as the plugin reads it; other fields are ignored. */
export interface RestoreRow {
  agentId?: unknown;
  event?: unknown;
  ts?: unknown;
  cwd?: unknown;
}

/**
 * The latest restore-list row for the agent (last line wins), or undefined when it has no row or there is no list.
 * Lines that are not JSON objects are skipped. Throws when the list exists but cannot be read (a directory, no access).
 */
export function latestRow(restoreList: string, agentId: string): RestoreRow | undefined {
  if (!existsSync(restoreList)) return undefined;
  return readFileSync(restoreList, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        const row: unknown = JSON.parse(line);
        return typeof row === "object" && row !== null ? [row as RestoreRow] : [];
      } catch {
        return [];
      }
    })
    .filter((row) => row.agentId === agentId)
    .at(-1);
}

/** The events the agent governor writes to its restore list (`src/agent-governor/src/restore-list.ts`). */
export const RESTORE_EVENTS = ["paused", "resumed", "seeded"] as const;

/**
 * A restore row the governor could have written: a trimmed non-empty agent id, one of {@link RESTORE_EVENTS} exactly,
 * and a trimmed non-empty `cwd` (the governor's schema requires one on every event, and `agent-governor resume` reads it).
 */
export interface WellFormedRow {
  agentId: string;
  event: (typeof RESTORE_EVENTS)[number];
  cwd: string;
}

/** {@link readLatestRow}: the agent's latest row, no row, or `unknown` when the list cannot be trusted. */
export type RestoreRead = { kind: "row"; row: WellFormedRow } | { kind: "none" } | { kind: "unknown"; reason: string };

/** A string the governor's schema accepts as text: non-empty and without surrounding whitespace. */
const isText = (value: unknown): value is string => typeof value === "string" && value !== "" && value.trim() === value;

/**
 * The agent id a line decodes to, trimmed, if it is a JSON object with a non-blank string `agentId` (a blank one names
 * no agent; a padded one names the agent it pads, so its bad row is never read as another agent's).
 */
function decodedAgentId(line: string): string | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return typeof row === "object" && row !== null && !Array.isArray(row) && "agentId" in row && typeof row.agentId === "string" && row.agentId.trim() ? row.agentId.trim() : undefined;
  } catch {
    return undefined;
  }
}

function wellFormed(row: unknown): row is WellFormedRow {
  if (typeof row !== "object" || row === null || Array.isArray(row) || !("agentId" in row) || !("event" in row) || !("cwd" in row)) return false;
  const { agentId, event, cwd } = row;
  return isText(agentId) && RESTORE_EVENTS.some((known) => known === event) && isText(cwd);
}

/** The line as a {@link WellFormedRow}, or undefined when it is not JSON or not a row the governor could have written. */
function parsedRow(line: string): WellFormedRow | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return wellFormed(row) ? row : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why the restore list cannot be trusted at all: its last non-blank line is not a {@link WellFormedRow} (a write in
 * progress, maybe a pause of any agent). Undefined otherwise, including a missing or unreadable list, which proves
 * nothing about a write in progress ({@link readLatestRow} judges those for an archived owner).
 */
export function tornTail(restoreList: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(restoreList, "utf8");
  } catch {
    return undefined;
  }
  const last = text.split("\n").filter((line) => line.trim()).at(-1);
  return last !== undefined && !parsedRow(last) ? `restore list ${restoreList} ends in a line that is not a row` : undefined;
}

/**
 * The agent's latest restore-list row, read and checked in one file read, for decisions that must not guess.
 * Contract: a missing or unreadable list, a last line that is not a well-formed row ({@link WellFormedRow}: a write in
 * progress, a truncated row, no or a padded agent id, an event the governor does not write such as `" "`, a missing,
 * blank or non-string `cwd`), any such line naming the agent (by its decoded, trimmed id or its raw text), or any such
 * line naming no agent at all, is `unknown`; skipping it could select an older row, and a bad last row of another
 * agent may be a pause the governor has not finished writing.
 */
export function readLatestRow(restoreList: string, agentId: string): RestoreRead {
  let text: string;
  try {
    text = readFileSync(restoreList, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "unknown", reason: `restore list ${restoreList} is missing` };
    return { kind: "unknown", reason: `cannot read restore list ${restoreList}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const lines = text.split("\n").filter((line) => line.trim());
  const rows = lines.map(parsedRow);
  if (lines.length && !rows.at(-1)) return { kind: "unknown", reason: `restore list ${restoreList} ends in a line that is not a row` };
  // A bad line is skipped only when it decodes to an object naming another agent: a raw text match misses an escaped id.
  const owners = lines.map((line, index) => (rows[index] ? rows[index]!.agentId : decodedAgentId(line)));
  const broken = lines.findIndex((line, index) => !rows[index] && (line.includes(agentId) || owners[index] === agentId));
  if (broken >= 0) return { kind: "unknown", reason: `restore list ${restoreList} line ${broken + 1} names ${agentId} but is not a row` };
  const unattributed = owners.findIndex((owner) => owner === undefined);
  if (unattributed >= 0) return { kind: "unknown", reason: `restore list ${restoreList} line ${unattributed + 1} is not a row and names no agent` };
  const row = rows.filter((row) => row?.agentId === agentId).at(-1);
  return row ? { kind: "row", row } : { kind: "none" };
}

function latestEvent(restoreList: string, agentId: string): string | undefined {
  const event = latestRow(restoreList, agentId)?.event;
  return event === undefined ? undefined : String(event);
}

/**
 * Whether the governor verified the agent resumed after `since` (ISO time): its latest restore row is `resumed`, with a
 * later `ts`. The governor appends that row only after its checks pass. False with no config or an unreadable list.
 */
export function governorVerified(config: WakeConfig | null): (agentId: string, since: string) => Promise<boolean> {
  return async (agentId, since) => {
    if (!config) return false;
    let row: RestoreRow | undefined;
    try {
      row = latestRow(config.restoreList, agentId);
    } catch {
      return false;
    }
    if (row?.event !== "resumed" || typeof row.ts !== "string") return false;
    const at = Date.parse(row.ts);
    return !Number.isNaN(at) && at > Date.parse(since);
  };
}

function lastLine(text: string): string | undefined {
  return text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
}

/**
 * Wakes an archived owner through the configured command, only when its latest restore-list row is `paused` or
 * `seeded` (a governor row for an agent archived before the governor existed); `agent-governor resume` accepts both.
 */
export function governorWaker(config: WakeConfig | null, run: Runner = execRunner): (agentId: string) => Promise<WakeResult> {
  return async (agentId) => {
    if (!config) return { kind: "not_paused", reason: "no wake command configured" };
    let event: string | undefined;
    try {
      event = latestEvent(config.restoreList, agentId);
    } catch (error) {
      return { kind: "failed", reason: `cannot read restore list ${config.restoreList}: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (event === undefined) return { kind: "not_paused", reason: "no governor restore row" };
    if (event !== "paused" && event !== "seeded") return { kind: "not_paused", reason: `latest restore event is ${event}` };
    const command = config.command.map((part) => part.replaceAll("{agentId}", agentId));
    try {
      const { code, stdout, stderr } = await run(command, { cwd: config.cwd, timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS });
      if (code === 0) return { kind: "woken" };
      return { kind: "failed", reason: `resume exited ${code}: ${lastLine(stderr) ?? lastLine(stdout) ?? ""}` };
    } catch (error) {
      return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  };
}
