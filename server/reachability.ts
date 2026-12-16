import { statSync } from "node:fs";
import { readRestoreList, restoreListFingerprint } from "./restore-list";
import type { GovernorRow } from "./restore-list";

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
 * One {@link ReachAll} answer: each owner's reach in the order asked, and whether the restore list still holds the
 * bytes they were judged against. `listUnchanged` is synchronous so a write can call it inside the store lock.
 */
export type ReachCheck = { reaches: Reach[]; listUnchanged: () => boolean };

/** Looks up several owners against one read of the restore list. */
export type ReachAll = (agentIds: readonly string[]) => Promise<ReachCheck>;

/** Contract: a missing path, or one under a regular file (`ENOTDIR`), is not a directory; any other stat error throws (unknown). */
function directoryAt(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Decides reachability from each owner's Paseo record and its latest restore-list row (see the design's reachability
 * table). An archived owner is reachable only when its latest row is `paused` or `seeded` and that row's `cwd` is still
 * a directory (the resume command refuses anything else). A failed Paseo lookup is `unknown`, never unreachable.
 * Contract: one call looks up every owner's Paseo record first, then reads the restore list once ({@link readRestoreList})
 * and judges all of them against that one snapshot, so an append between two owners' lookups cannot split a decision.
 * Contract: a missing or unreadable list, or one with any line the governor's schema rejects, makes every owner of the
 * call `unknown` (gone and live ones too), with the list's reason: nothing is closed, marked, relisted or cleared.
 * Contract: an owner archived less than `graceMs` ago, or with a missing or unparsable archive time, is `unknown`.
 * Contract: `listUnchanged` re-reads the list and is true only while its bytes hash to those judged; a list that was
 * unusable, or is unreadable now, is never unchanged.
 */
export function ownerReach(
  presence: (agentId: string) => Promise<PaseoPresence>,
  restoreList: string,
  { graceMs = ARCHIVE_GRACE_MS, now = () => Date.now(), isDirectory = directoryAt }: OwnerReachOptions = {},
): ReachAll {
  const judge = (seen: PaseoPresence | Reach, rows: GovernorRow[], agentId: string): Reach => {
    if ("reachable" in seen) return seen;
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
    const row = rows.filter((row) => row.agentId === agentId).at(-1);
    if (!row) return { reachable: false, reason: "archived with no restore row" };
    // The waker (governorWaker) resumes only an owner whose latest row is paused or seeded.
    if (row.event !== "paused" && row.event !== "seeded") return { reachable: false, reason: `archived; latest restore row is ${row.event}` };
    if (!isDirectory(row.cwd)) return { reachable: false, reason: `restore row worktree ${row.cwd} is gone or not a directory` };
    return { reachable: true };
  };
  return async (agentIds) => {
    const seen = await Promise.all(
      agentIds.map((agentId) =>
        presence(agentId).catch((error): Reach => ({ reachable: "unknown", reason: `owner lookup failed: ${error instanceof Error ? error.message : String(error)}` })),
      ),
    );
    // Read last, once: a list that is missing, unreadable or has any bad line (maybe a pause still being written) proves nothing.
    const list = readRestoreList(restoreList);
    if (!list.usable) return { reaches: agentIds.map((): Reach => ({ reachable: "unknown", reason: list.reason })), listUnchanged: () => false };
    return {
      reaches: agentIds.map((agentId, index) => judge(seen[index]!, list.rows, agentId)),
      listUnchanged: () => restoreListFingerprint(restoreList) === list.fingerprint,
    };
  };
}
