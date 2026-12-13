import { existsSync } from "node:fs";
import { latestRow, type RestoreRow } from "./wake";

/** Whether an ask's owner can still hear an answer. `unknown`: a lookup failed, so nothing may be done about it. */
export type Reach = { reachable: true } | { reachable: false; reason: string } | { reachable: "unknown"; reason: string };

/**
 * `live`: a Paseo record that is not archived (running, idle or closed); `archived`: the record has archivedAt (an ISO
 * time when Paseo gives one); `gone`: no record.
 */
export type PaseoPresence = { state: "live" } | { state: "gone" } | { state: "archived"; archivedAt?: string };

/** How long after an archive the owner is not judged: a governor pause archives first and may still be writing its row. */
export const ARCHIVE_GRACE_MS = 30 * 60_000;

/** Test seams for {@link ownerReach}; defaults are the real clock, the real file check and {@link ARCHIVE_GRACE_MS}. */
export type OwnerReachOptions = { graceMs?: number; now?: () => number; pathExists?: (path: string) => boolean };

/**
 * Decides reachability from the owner's Paseo record and its latest restore-list row (see the design's reachability
 * table). An archived owner is reachable only when its latest row is `paused` or `seeded` and that row's `cwd` still
 * exists. A failed Paseo lookup or a missing or unreadable restore list is `unknown`, never unreachable.
 * Contract: an owner archived less than `graceMs` ago, or with a missing or unparsable archive time, is `unknown`.
 */
export function ownerReach(
  presence: (agentId: string) => Promise<PaseoPresence>,
  restoreList: string,
  { graceMs = ARCHIVE_GRACE_MS, now = () => Date.now(), pathExists = existsSync }: OwnerReachOptions = {},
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
    // A missing list (moved or not yet written) proves nothing; reading it as empty would close every archived owner's asks.
    if (!pathExists(restoreList)) return { reachable: "unknown", reason: `restore list ${restoreList} is missing` };
    let row: RestoreRow | undefined;
    try {
      row = latestRow(restoreList, agentId);
    } catch (error) {
      return { reachable: "unknown", reason: `cannot read restore list ${restoreList}: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!row) return { reachable: false, reason: "archived with no restore row" };
    const event = String(row.event);
    // `agent-governor resume` brings back only an owner whose latest row is paused or seeded.
    if (event !== "paused" && event !== "seeded") return { reachable: false, reason: `archived; latest restore row is ${event}` };
    if (typeof row.cwd !== "string" || !row.cwd || !pathExists(row.cwd)) {
      return { reachable: false, reason: `restore row worktree ${typeof row.cwd === "string" && row.cwd ? row.cwd : "(none)"} is gone` };
    }
    return { reachable: true };
  };
}
