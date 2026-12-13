import { existsSync } from "node:fs";
import { latestRow, type RestoreRow } from "./wake";

/** Whether an ask's owner can still hear an answer. `unknown`: a lookup failed, so nothing may be done about it. */
export type Reach = { reachable: true } | { reachable: false; reason: string } | { reachable: "unknown"; reason: string };

/** `live`: a Paseo record that is not archived (running, idle or closed); `archived`: the record has archivedAt; `gone`: no record. */
export type PaseoPresence = "live" | "archived" | "gone";

/**
 * Decides reachability from the owner's Paseo record and its latest restore-list row (see the design's reachability
 * table). An archived owner is reachable only when its latest row is `paused` or `seeded` and that row's `cwd` still
 * exists. A failed Paseo lookup or a missing or unreadable restore list is `unknown`, never unreachable.
 */
export function ownerReach(
  presence: (agentId: string) => Promise<PaseoPresence>,
  restoreList: string,
  pathExists: (path: string) => boolean = existsSync,
): (agentId: string) => Promise<Reach> {
  return async (agentId) => {
    let seen: PaseoPresence;
    try {
      seen = await presence(agentId);
    } catch (error) {
      return { reachable: "unknown", reason: `owner lookup failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (seen === "gone") return { reachable: false, reason: "no Paseo record" };
    if (seen === "live") return { reachable: true };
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
