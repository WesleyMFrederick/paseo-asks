import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  compareInstants,
  reportKey,
  StoredReportSchema,
  SystemReportInputSchema,
  type StoredReport,
  type SystemReportInput,
  type SystemReportResult,
} from "../shared/system-report";
import type { Route } from "./listener";
import type { SystemAsks } from "./system-asks";

/** A report that does not decode as the upstream sync's `Report`. The listener answers 400; nothing is stored. */
export class SystemReportInvalidError extends Error {
  override readonly name = "SystemReportInvalidError";
  readonly status = 400;
  constructor(detail: string) {
    super(`SystemReportInvalidError: ${detail}`);
  }
}

/**
 * Status reports from the upstream sync, one JSON file per workspace. Storing a report never messages, creates or
 * starts an agent. Writes are synchronous, so one process never interleaves two of them.
 */
export class SystemReportStore {
  private readonly dir: string;

  constructor(root: string, private readonly now: () => Date = () => new Date()) {
    this.dir = join(root, "system-reports");
    mkdirSync(this.dir, { recursive: true });
  }

  list(workspaceId: string): StoredReport[] {
    const path = this.path(workspaceId);
    return existsSync(path) ? z.array(StoredReportSchema).parse(JSON.parse(readFileSync(path, "utf8"))) : [];
  }

  /**
   * Upserts by run id or alert key. A run report replaces its run's only when its `seq` is higher; an alert replaces
   * the same key's unless it was detected earlier. So a replayed or delayed report never overwrites a newer one.
   */
  accept(input: unknown): SystemReportResult {
    const parsed = SystemReportInputSchema.safeParse(input);
    if (!parsed.success) throw new SystemReportInvalidError(z.prettifyError(parsed.error));
    const { workspaceId, report } = parsed.data;
    const key = reportKey(report);
    const reports = this.list(workspaceId);
    const index = reports.findIndex((entry) => reportKey(entry.report) === key);
    const current = reports[index]?.report;
    if (current) {
      if (JSON.stringify(current) === JSON.stringify(report)) return { result: "duplicate", key };
      const older =
        current.kind === "run" && report.kind === "run"
          ? report.seq <= current.seq
          : current.kind === "alert" && report.kind === "alert" && compareInstants(report.detectedAt, current.detectedAt) < 0;
      if (older) return { result: "stale", key };
    }
    const entry = { report, receivedAt: this.now().toISOString() };
    if (index < 0) reports.push(entry);
    else reports[index] = entry;
    const path = this.path(workspaceId);
    writeFileSync(`${path}.tmp`, JSON.stringify(reports, null, 2));
    renameSync(`${path}.tmp`, path);
    return { result: "stored", key };
  }

  private path(workspaceId: string): string {
    return join(this.dir, `${encodeURIComponent(workspaceId)}.json`);
  }
}

/**
 * The listener route the upstream sync's `report-flush` posts to. After every accepted post, duplicates included so a
 * replay repairs a sync a crash cut short, the workspace's asks follow its reports (`SystemAsks`).
 */
export function systemReportRoutes(store: SystemReportStore, asks: SystemAsks): Record<string, Route> {
  return {
    "/system-report": async (input) => {
      const result = store.accept(input);
      // accept() decoded it, so the workspace id is there.
      const { workspaceId } = input as SystemReportInput;
      await asks.sync(workspaceId, store.list(workspaceId));
      return result;
    },
  };
}
