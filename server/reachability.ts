import { statSync } from "node:fs";
import { readLatestRow } from "./wake";

/** Whether an ask's owner can still hear an answer. `unknown`: a lookup failed, so nothing may be done about it. */
export type Reach = { reachable: true } | { reachable: false; reason: string } | { reachable: "unknown"; reason: string };

/**
 * `live`: a Paseo record that is not archived (running, idle or closed); `archived`: the record has archivedAt (an ISO
 * time when Paseo gives one); `gone`: no record.
 */
export type PaseoPresence = { state: "live" } | { state: "gone" } | { state: "archived"; archivedAt?: string };

/** How long after an archive the owner is not judged: a governor pause archives first and may still be writing its row. */
export const ARCHIVE_GRACE_MS = 30 * 60_000;

/** Test seams for {@link ownerReach}; defaults are the real clock, the real directory check and {@link ARCHIVE_GRACE_MS}. */
export type OwnerReachOptions = { graceMs?: number; now?: () => number; isDirectory?: (path: string) => boolean };

/**
 * Decides reachability from the owner's Paseo record and its latest restore-list row (see the design's reachability
 * table). An archived owner is reachable only when its latest row is `paused` or `seeded` and that row's `cwd` is still
 * a directory (the resume command refuses anything else). A failed Paseo lookup or a missing, unreadable or torn restore list ({@link readLatestRow}) is `unknown`, never unreachable.
 * Contract: an owner archived less than `graceMs` ago, or with a missing or unparsable archive time, is `unknown`.
 * Contract: a malformed row (no non-empty agent id, or an event the governor does not write; see {@link readLatestRow})
 * or a `paused`/`seeded` row without a non-empty string `cwd` is `unknown`:
 * only a well-formed row naming a path that is not a directory proves the worktree is gone.
 */
/** Contract: a missing path, or one under a regular file (`ENOTDIR`), is not a directory; any other stat error throws (unknown). */
function directoryAt(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

export function ownerReach(
  presence: (agentId: string) => Promise<PaseoPresence>,
  restoreList: string,
  { graceMs = ARCHIVE_GRACE_MS, now = () => Date.now(), isDirectory = directoryAt }: OwnerReachOptions = {},
): (agentId: string) => Promise<Reach> {
  return async (agentId) => {
    let seen: PaseoPresence;
    try {
      seen = await presence(agentId);
    } catch (error) {
      return { reachable: "unknown", reason: `owner lookup failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (seen.state === "gone") return { reachable: false, reason: "no Paseo record" };
    if (seen.state === "live") return { reachable: true };
    // A pause archives first and writes its restore row after; judging inside that window would close a pausing owner's asks.
    const graceMin = Math.round(graceMs / 60_000);
    const archivedMs = seen.archivedAt === undefined ? NaN : Date.parse(seen.archivedAt);
    if (Number.isNaN(archivedMs)) {
      const what = seen.archivedAt === undefined ? "missing" : `unparsable (${seen.archivedAt})`;
      return { reachable: "unknown", reason: `archive time is ${what}; waiting ${graceMin} min for a restore row` };
    }
    if (archivedMs > now() - graceMs) {
      const agoMin = Math.max(0, Math.floor((now() - archivedMs) / 60_000));
      return { reachable: "unknown", reason: `archived ${agoMin} min ago; waiting ${graceMin} min for a restore row` };
    }
    // One read: a missing list (moved or not yet written) or a torn row proves nothing; reading it as empty or skipping
    // the torn row would close every archived owner's asks or judge by an older row.
    const read = readLatestRow(restoreList, agentId);
    if (read.kind === "unknown") return { reachable: "unknown", reason: read.reason };
    if (read.kind === "none") return { reachable: false, reason: "archived with no restore row" };
    const { row } = read;
    const { event } = row;
    // The waker (governorWaker) resumes only an owner whose latest row is paused or seeded.
    if (event !== "paused" && event !== "seeded") return { reachable: false, reason: `archived; latest restore row is ${event}` };
    if (typeof row.cwd !== "string" || !row.cwd.trim()) return { reachable: "unknown", reason: `latest restore row for ${agentId} (${event}) names no worktree` };
    if (!isDirectory(row.cwd)) return { reachable: false, reason: `restore row worktree ${row.cwd} is gone or not a directory` };
    return { reachable: true };
  };
}
