import { OPEN_STATUSES, type Ask } from "../shared/asks";
import { closingRuns, reportKey, statusRows, type StoredReport } from "../shared/system-report";
import type { AskStore } from "./store";

/** Owner of the asks raised for upstream sync reports. No agent has this id, so nobody is messaged about them. */
export const SYSTEM_OWNER = "system:upstream-sync";

/**
 * The one guard on asks the upstream sync raised: only its later reports (SystemAsks) and the human's Mark done or
 * Drop change their status or owner (A30). Request routes refuse with `checkNotSystemOwned`; background sweeps skip
 * the asks `isSystemOwned` names.
 */
export function isSystemOwned(ask: Ask): boolean {
  return Boolean(ask.systemKey);
}

/** The ask came from the upstream sync; an agent, admin or sweep tried to change it. */
export class AskSystemOwnedError extends Error {
  override readonly name = "AskSystemOwnedError";
  constructor(ask: Ask) {
    super(`AskSystemOwnedError: ${ask.id} was raised by the upstream sync: a later report or the human closes it. Leave it as it is. Nothing was changed.`);
  }
}

export function checkNotSystemOwned(ask: Ask): void {
  if (isSystemOwned(ask)) throw new AskSystemOwnedError(ask);
}

/**
 * One ask per upstream sync report that needs the human (an alert, or a run report on the `ask` surface), keyed by the
 * report's run id or alert key. Routine reports stay in the status view only. The ask closes itself once the status
 * view no longer shows the report as needing the human: a run closed the alert, or a newer report of the run left the
 * `ask` surface (so a run awaiting review closes only on its approval or clearing report). An ask the human closed is
 * never reopened; one the plugin closed reopens when its key needs the human again. Never starts or
 * messages an agent.
 */
export class SystemAsks {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: AskStore) {}

  /** Serialized, so two reports arriving together cannot both raise an ask for one key. */
  sync(workspaceId: string, stored: readonly StoredReport[]): Promise<void> {
    const run = this.queue.then(() => this.apply(workspaceId, stored));
    this.queue = run.catch(() => {});
    return run;
  }

  private async apply(workspaceId: string, stored: readonly StoredReport[]): Promise<void> {
    const waiting = new Map(statusRows(stored).filter((row) => row.needsYou).map((row) => [row.key, row]));
    const asks = this.store.list(workspaceId).filter((ask) => ask.systemKey);
    for (const [key, row] of waiting) {
      const ask = asks.find((candidate) => candidate.systemKey === key);
      const content = {
        title: `Upstream sync: ${row.title} · ${row.state}`,
        body: [row.next, "", ...[...row.times, ...row.stages].map((line) => `- ${line}`), "", row.build, `Details: \`${row.path}\``].join("\n"),
      };
      if (!ask) {
        await this.store.create({ workspaceId, ownerAgentId: SYSTEM_OWNER, systemKey: key, kind: "action", ...content, links: [], actions: [], status: "open" });
        continue;
      }
      // Decided under the store lock: a human closing the ask meanwhile must win over this report.
      await this.store.updateWith(workspaceId, ask.id, (current) => {
        const open = OPEN_STATUSES.includes(current.status);
        if (!open && current.outcome?.by !== "system") return null;
        if (open && current.title === content.title && current.body === content.body) return null;
        return { ...content, status: "open", outcome: undefined };
      });
    }
    const closing = closingRuns(stored);
    for (const ask of asks) {
      if (!OPEN_STATUSES.includes(ask.status) || waiting.has(ask.systemKey!)) continue;
      const runId = closing.get(ask.systemKey!);
      const report = stored.find((entry) => reportKey(entry.report) === ask.systemKey)?.report;
      const note = runId
        ? `Cleared by run ${runId} for the same repo, mode and date.`
        : report?.kind === "run"
          ? `Cleared: run report ${report.seq} is ${report.state} and no longer waits on you.`
          : "Cleared: its report no longer waits on you.";
      const outcome = { note, by: "system" as const, at: new Date().toISOString() };
      await this.store.updateWith(workspaceId, ask.id, (current) => (OPEN_STATUSES.includes(current.status) ? { status: "done", outcome } : null));
    }
  }
}
