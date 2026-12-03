import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listen } from "../server/listener";
import { AskStore } from "../server/store";
import { SystemAsks } from "../server/system-asks";
import { SystemReportStore, systemReportRoutes } from "../server/system-report-store";
import { statusRows } from "../shared/system-report";

const WORKSPACE = "wks_upstream";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const RUN = {
  kind: "run",
  schemaVersion: 1,
  runId: "paseo:live:2026-12-03:1",
  seq: 1,
  repo: "paseo",
  mode: "live",
  pacificDate: "2026-12-03",
  surface: "status",
  state: "running",
  expectedAt: "2026-12-03T11:00:00Z",
  startedAt: "2026-12-03T11:00:05Z",
  lastProgressAt: "2026-12-03T11:01:00Z",
  stages: [{ stage: "fetch", status: "advanced", before: SHA_A, after: SHA_B }],
  next: { actor: "SYSTEM", retryAt: "2026-12-03T11:15:00Z" },
  desktopBuild: "not-produced",
  logPath: "/state/runs/paseo/paseo:live:2026-12-03:1.jsonl",
};
const ALERT = {
  kind: "alert",
  schemaVersion: 1,
  alertKey: "oh-my-pi:live:2026-12-02:missed-run",
  repo: "oh-my-pi",
  mode: "live",
  pacificDate: "2026-12-02",
  alertKind: "missed-run",
  detectedAt: "2026-12-02T11:35:00Z",
  evidencePath: "/state/receipts/live/oh-my-pi/2026-12-02.json",
  surface: "ask",
  next: { actor: "USER", command: "bun run upstream-sync run --repo oh-my-pi" },
  desktopBuild: "not-produced",
};

let dir: string;
let server: Server;
let store: SystemReportStore;
let clock: Date;

type Reply = { result?: string; key?: string; error?: string };

async function post(body: unknown): Promise<{ status: number; json: Reply }> {
  const { port, token } = JSON.parse(readFileSync(join(dir, "server.json"), "utf8"));
  const response = await fetch(`http://127.0.0.1:${port}/system-report`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  // The listener's own reply: a SystemReportResult or { error }.
  return { status: response.status, json: (await response.json()) as Reply };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "asks-system-report-"));
  clock = new Date("2026-12-03T12:00:00Z");
  store = new SystemReportStore(dir, () => clock);
  server = await listen(dir, systemReportRoutes(store, new SystemAsks(new AskStore(dir))));
});

afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /system-report", () => {
  it("Given a valid run report When it is posted Then it is stored and the status view shows its times, stages, next step and build", async () => {
    // Given
    const report = RUN;

    // When
    const { status, json } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(200);
    expect(json).toEqual({ result: "stored", key: RUN.runId });
    const [row] = statusRows(store.list(WORKSPACE));
    expect(row).toMatchObject({
      title: "paseo · live · 2026-12-03",
      state: "running",
      needsYou: false,
      times: ["expected 2026-12-03T11:00:00Z", "started 2026-12-03T11:00:05Z", "last progress 2026-12-03T11:01:00Z"],
      stages: ["fetch: advanced aaaaaaa → bbbbbbb"],
      next: "Next: the sync retries at 2026-12-03T11:15:00Z",
      build: "Desktop app: not built (source sync only)",
      path: RUN.logPath,
    });
  });

  it("Given a valid watchdog alert When it is posted Then the status view shows it as waiting on the human with its command and evidence", async () => {
    // Given
    const report = ALERT;

    // When
    const { status } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(200);
    expect(statusRows(store.list(WORKSPACE))).toEqual([
      expect.objectContaining({
        key: ALERT.alertKey,
        state: "alert: missed-run",
        needsYou: true,
        next: "Next: you run bun run upstream-sync run --repo oh-my-pi",
        path: ALERT.evidencePath,
      }),
    ]);
  });

  it("Given a report with a short commit id and no log path When it is posted Then it is refused with SystemReportInvalidError and nothing is stored", async () => {
    // Given
    const { logPath: _logPath, ...rest } = RUN;
    const report = { ...rest, stages: [{ stage: "fetch", status: "unchanged", at: "abc123" }] };

    // When
    const { status, json } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(400);
    expect(json.error).toMatch(/^SystemReportInvalidError: /);
    expect(json.error).toContain("40-character lowercase hex commit id");
    expect(store.list(WORKSPACE)).toEqual([]);
  });

  it("Given a run report on the ask surface whose next step is not the human's When it is posted Then it is refused by name", async () => {
    // Given
    const report = { ...RUN, surface: "ask", next: { actor: "SYSTEM", retryAt: "2026-12-03T11:15:00Z" } };

    // When
    const { status, json } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(400);
    expect(json.error).toMatch(/^SystemReportInvalidError: /);
    expect(json.error).toContain("surface ask needs a USER next step");
    expect(store.list(WORKSPACE)).toEqual([]);
  });

  it("Given an alert that also names a run id When it is posted Then it is refused, as the sync's own decoder refuses unknown keys", async () => {
    // Given
    const report = { ...ALERT, runId: "oh-my-pi:live:2026-12-02:1" };

    // When
    const { status, json } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(400);
    expect(json.error).toMatch(/^SystemReportInvalidError: /);
    expect(store.list(WORKSPACE)).toEqual([]);
  });

  it("Given a run report whose stage carries an unknown key When it is posted Then it is refused", async () => {
    // Given
    const report = { ...RUN, stages: [{ ...RUN.stages[0], note: "extra" }] };

    // When
    const { status } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(400);
    expect(store.list(WORKSPACE)).toEqual([]);
  });

  it("Given a run report marked synced whose checkout stage was blocked by a dirty checkout When it is posted Then it is refused, as the canonical schema refuses it", async () => {
    // Given
    const report = { ...RUN, state: "synced", stages: [{ stage: "fetch", status: "blocked", reason: "dirty-checkout" }] };

    // When
    const { status, json } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(400);
    expect(json.error).toContain("a checkout block requires a blocked or partial outcome");
    expect(store.list(WORKSPACE)).toEqual([]);
  });

  it("Given a run report marked partial whose checkout stage was blocked When it is posted Then it is stored", async () => {
    // Given
    const report = { ...RUN, state: "partial", stages: [{ stage: "fetch", status: "blocked", reason: "dirty-checkout" }] };

    // When
    const { status } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(200);
  });

  it("Given an alert that carries a run id instead of an alert key When it is posted Then it is refused", async () => {
    // Given
    const { alertKey: _alertKey, ...rest } = ALERT;
    const report = { ...rest, runId: "oh-my-pi:live:2026-12-02:1" };

    // When
    const { status, json } = await post({ workspaceId: WORKSPACE, report });

    // Then
    expect(status).toBe(400);
    expect(json.error).toMatch(/^SystemReportInvalidError: /);
    expect(store.list(WORKSPACE)).toEqual([]);
  });

  it("Given the outbox replays one report three times When each is posted Then the view holds exactly one card for it", async () => {
    // Given
    const input = { workspaceId: WORKSPACE, report: RUN };

    // When
    const results = [await post(input), await post(input), await post(input)];

    // Then
    expect(results.map(({ json }) => json.result)).toEqual(["stored", "duplicate", "duplicate"]);
    expect(statusRows(store.list(WORKSPACE))).toHaveLength(1);
  });

  it("Given a run's seq 2 report is shown When its seq 1 report arrives late Then it is dropped and the newer outcome stays", async () => {
    // Given
    const newer = { ...RUN, seq: 2, state: "synced", next: { actor: "none" } };
    await post({ workspaceId: WORKSPACE, report: newer });

    // When
    const { json } = await post({ workspaceId: WORKSPACE, report: RUN });

    // Then
    expect(json.result).toBe("stale");
    expect(statusRows(store.list(WORKSPACE)).map((row) => row.state)).toEqual(["synced"]);
  });

  it("Given a missed-run alert for a date When a run report for the same repo, mode and date arrives Then the alert leaves the view", async () => {
    // Given
    await post({ workspaceId: WORKSPACE, report: ALERT });
    const run = { ...RUN, runId: "oh-my-pi:live:2026-12-02:1", repo: "oh-my-pi", pacificDate: "2026-12-02" };

    // When
    await post({ workspaceId: WORKSPACE, report: run });

    // Then
    expect(statusRows(store.list(WORKSPACE)).map((row) => row.key)).toEqual(["oh-my-pi:live:2026-12-02:1"]);
  });

  it("Given a run report for a date When a stuck-lock alert detected after the run's last progress arrives Then the alert stays in the view", async () => {
    // Given
    await post({ workspaceId: WORKSPACE, report: RUN });
    const alert = {
      ...ALERT,
      alertKey: "paseo:live:2026-12-03:stuck-lock",
      repo: "paseo",
      pacificDate: "2026-12-03",
      alertKind: "stuck-lock",
      detectedAt: "2026-12-03T12:30:00Z",
    };

    // When
    const { json } = await post({ workspaceId: WORKSPACE, report: alert });

    // Then
    expect(json.result).toBe("stored");
    expect(statusRows(store.list(WORKSPACE)).map((row) => row.key)).toEqual(["paseo:live:2026-12-03:1", alert.alertKey]);
  });

  it("Given a missed-run alert at 11:35 When a retryable run report with no start or progress time arrives at 11:40 Then the alert leaves the view", async () => {
    // Given
    const alert = { ...ALERT, alertKey: "paseo:live:2026-12-03:missed-run", repo: "paseo", pacificDate: "2026-12-03", detectedAt: "2026-12-03T11:35:00Z" };
    await post({ workspaceId: WORKSPACE, report: alert });
    const { startedAt: _started, lastProgressAt: _progress, ...retryable } = { ...RUN, state: "retryable", stages: [] };

    // When
    clock = new Date("2026-12-03T11:40:00Z");
    const { json } = await post({ workspaceId: WORKSPACE, report: retryable });

    // Then
    expect(json.result).toBe("stored");
    expect(statusRows(store.list(WORKSPACE)).map((row) => row.key)).toEqual(["paseo:live:2026-12-03:1"]);
  });

  it("Given an alert detected at a whole second When the same alert is detected 100 ms later Then the later detection replaces it", async () => {
    // Given
    await post({ workspaceId: WORKSPACE, report: { ...ALERT, detectedAt: "2026-12-03T12:00:00Z" } });

    // When
    const { json } = await post({
      workspaceId: WORKSPACE,
      report: { ...ALERT, detectedAt: "2026-12-03T12:00:00.100Z", evidencePath: "/state/receipts/live/oh-my-pi/2026-12-02-b.json" },
    });

    // Then
    expect(json.result).toBe("stored");
    expect(statusRows(store.list(WORKSPACE)).map((row) => row.path)).toEqual(["/state/receipts/live/oh-my-pi/2026-12-02-b.json"]);
  });

  it("Given an alert detected at a whole second in Z form When the same alert is detected 100 ms later in +00:00 form Then it is accepted and replaces the earlier one", async () => {
    // Given
    await post({ workspaceId: WORKSPACE, report: { ...ALERT, detectedAt: "2026-12-03T12:00:00Z" } });

    // When
    const { status, json } = await post({
      workspaceId: WORKSPACE,
      report: { ...ALERT, detectedAt: "2026-12-03T12:00:00.100+00:00", evidencePath: "/state/receipts/live/oh-my-pi/2026-12-02-b.json" },
    });

    // Then
    expect(status).toBe(200);
    expect(json.result).toBe("stored");
    expect(statusRows(store.list(WORKSPACE)).map((row) => row.path)).toEqual(["/state/receipts/live/oh-my-pi/2026-12-02-b.json"]);
  });

  it("Given an alert detected at 12:00:00.100Z When the same alert detected at 12:00:00+00:00 arrives Then it is dropped as stale", async () => {
    // Given
    await post({ workspaceId: WORKSPACE, report: { ...ALERT, detectedAt: "2026-12-03T12:00:00.100Z" } });

    // When
    const { json } = await post({ workspaceId: WORKSPACE, report: { ...ALERT, detectedAt: "2026-12-03T12:00:00+00:00", evidencePath: "/x.json" } });

    // Then
    expect(json.result).toBe("stale");
    expect(statusRows(store.list(WORKSPACE)).map((row) => row.path)).toEqual([ALERT.evidencePath]);
  });

  it("Given reports for one workspace When another workspace's view is read Then it shows none of them", async () => {
    // Given
    await post({ workspaceId: WORKSPACE, report: RUN });

    // When
    const other = store.list("wks_other");

    // Then
    expect(other).toEqual([]);
  });
});
