import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listen } from "../server/listener";
import { Outbox, type AgentState, type Courier } from "../server/outbox";
import { RunStatus } from "../server/run-status";
import { AsksService, handBackUndelivered } from "../server/service";
import { AskStore } from "../server/store";
import { SYSTEM_OWNER, SystemAsks } from "../server/system-asks";
import { SystemReportStore, systemReportRoutes } from "../server/system-report-store";

const WORKSPACE = "wks_upstream";
const AGENT = "agent-in-upstream";
const SHA_A = "a".repeat(40);
const ALERT = {
  kind: "alert",
  schemaVersion: 1,
  alertKey: "paseo:live:2026-12-03:missed-run",
  repo: "paseo",
  mode: "live",
  pacificDate: "2026-12-03",
  alertKind: "missed-run",
  detectedAt: "2026-12-03T11:35:00Z",
  evidencePath: "/state/receipts/live/paseo/2026-12-03.json",
  surface: "ask",
  next: { actor: "USER", command: "bun run upstream-sync run --repo paseo" },
  desktopBuild: "not-produced",
};
const RUN = {
  kind: "run",
  schemaVersion: 1,
  runId: "paseo:live:2026-12-03:1",
  seq: 1,
  repo: "paseo",
  mode: "live",
  pacificDate: "2026-12-03",
  surface: "status",
  state: "synced",
  expectedAt: "2026-12-03T11:00:00Z",
  startedAt: "2026-12-03T11:40:00Z",
  lastProgressAt: "2026-12-03T11:45:00Z",
  stages: [{ stage: "fetch", status: "unchanged", at: SHA_A }],
  next: { actor: "none" },
  desktopBuild: "not-produced",
  logPath: "/state/runs/paseo/paseo:live:2026-12-03:1.jsonl",
};
const AWAITING_REVIEW = {
  ...RUN,
  surface: "ask",
  state: "awaiting-review",
  next: { actor: "USER", command: "bun run upstream-sync approve paseo:live:2026-12-03:1" },
};

class SilentCourier implements Courier {
  sent: string[] = [];
  async state(): Promise<AgentState> {
    return "idle";
  }
  async send(agentId: string) {
    this.sent.push(agentId);
  }
}

let dir: string;
let server: Server;
let asks: AskStore;
let courier: SilentCourier;
let outbox: Outbox;
let service: AsksService;

async function post(report: unknown): Promise<number> {
  const { port, token } = JSON.parse(readFileSync(join(dir, "server.json"), "utf8"));
  const response = await fetch(`http://127.0.0.1:${port}/system-report`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ workspaceId: WORKSPACE, report }),
  });
  return response.status;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "asks-system-asks-"));
  asks = new AskStore(dir);
  courier = new SilentCourier();
  outbox = new Outbox(dir, courier, async () => {});
  // The system owner is no Paseo agent, so the host reports it gone: exactly what let admin routes through before.
  service = new AsksService(asks, outbox, async (agentId) => (agentId === AGENT ? WORKSPACE : null), undefined, undefined, undefined, async (agentId) => (agentId === AGENT ? "idle" : "gone"));
  server = await listen(dir, systemReportRoutes(new SystemReportStore(dir), new SystemAsks(asks)));
});

afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("asks raised by upstream sync reports", () => {
  it("Given a watchdog alert When it is posted Then one open system-owned ask names it and its command, and no agent is messaged", async () => {
    // When
    expect(await post(ALERT)).toBe(200);

    // Then
    const [ask, ...rest] = asks.list(WORKSPACE);
    expect(rest).toEqual([]);
    expect(ask).toMatchObject({ status: "open", ownerAgentId: SYSTEM_OWNER, systemKey: ALERT.alertKey, actions: [] });
    expect(ask!.title).toContain("missed-run");
    expect(ask!.body).toContain(ALERT.next.command);
    expect(courier.sent).toEqual([]);
  });

  it("Given a routine run report on the status surface When it is posted Then no ask is raised", async () => {
    // When
    await post({ ...RUN, state: "running", next: { actor: "SYSTEM", retryAt: "2026-12-03T12:00:00Z" } });

    // Then
    expect(asks.list(WORKSPACE)).toEqual([]);
  });

  it("Given an open ask for an alert When the same alert is detected again later Then the same ask is updated in place", async () => {
    // Given
    await post(ALERT);
    const [first] = asks.list(WORKSPACE);

    // When
    await post({ ...ALERT, detectedAt: "2026-12-03T11:50:00Z" });

    // Then
    const [ask, ...rest] = asks.list(WORKSPACE);
    expect(rest).toEqual([]);
    expect(ask!.id).toBe(first!.id);
    expect(ask!.status).toBe("open");
    expect(ask!.body).toContain("2026-12-03T11:50:00Z");
  });

  it("Given an open ask for a missed-run alert When a run report for the same repo, mode and date arrives Then the ask closes itself with a note naming that run", async () => {
    // Given
    await post(ALERT);

    // When
    await post(RUN);

    // Then
    const [ask] = asks.list(WORKSPACE);
    expect(ask!.status).toBe("done");
    expect(ask!.outcome).toMatchObject({ by: "system" });
    expect(ask!.outcome!.note).toContain(RUN.runId);
    expect(courier.sent).toEqual([]);
  });

  it("Given an ask for a run awaiting review When a newer report of that run no longer waits on the human Then the ask closes itself", async () => {
    // Given
    await post(AWAITING_REVIEW);
    expect(asks.list(WORKSPACE)[0]!.status).toBe("open");

    // When
    await post({ ...RUN, seq: 2 });

    // Then
    const [ask, ...rest] = asks.list(WORKSPACE);
    expect(rest).toEqual([]);
    expect(ask!.status).toBe("done");
    expect(ask!.outcome!.note).toContain("synced");
  });

  it("Given an ask for a run awaiting review When a newer report of that run still awaits review Then the ask stays open", async () => {
    // Given
    await post(AWAITING_REVIEW);

    // When
    await post({ ...AWAITING_REVIEW, seq: 2, lastProgressAt: "2026-12-03T11:55:00Z" });

    // Then
    const [ask, ...rest] = asks.list(WORKSPACE);
    expect(rest).toEqual([]);
    expect(ask!.status).toBe("open");
  });

  it("Given the human marked an alert's ask done When the same alert is reported again Then the ask stays done, no new ask appears and nobody is messaged", async () => {
    // Given
    await post(ALERT);
    const [raised] = asks.list(WORKSPACE);
    const { delivery } = await service.act({ workspaceId: WORKSPACE, id: raised!.id, verb: "done" });

    // When
    await post({ ...ALERT, detectedAt: "2026-12-03T11:50:00Z" });

    // Then
    expect(delivery).toBe("nobody");
    const [ask, ...rest] = asks.list(WORKSPACE);
    expect(rest).toEqual([]);
    expect(ask!.status).toBe("done");
    expect(ask!.outcome!.by).toBe("human");
    expect(courier.sent).toEqual([]);
  });

  it("Given the human dropped a run's ask When an alert with a new key arrives Then a new ask is raised for it", async () => {
    // Given
    await post(AWAITING_REVIEW);
    await service.act({ workspaceId: WORKSPACE, id: asks.list(WORKSPACE)[0]!.id, verb: "drop" });

    // When
    await post({ ...ALERT, alertKey: "paseo:live:2026-12-03:stale-candidate", alertKind: "stale-candidate", detectedAt: "2026-12-03T12:30:00Z" });

    // Then
    const open = asks.list(WORKSPACE).filter((ask) => ask.status === "open");
    expect(open.map((ask) => ask.systemKey)).toEqual(["paseo:live:2026-12-03:stale-candidate"]);
  });

  it("Given the human marks an alert's ask done while a newer report is applied from an earlier read When the update lands Then the ask stays done with the human's outcome", async () => {
    // Given
    await post(ALERT);
    const stale = asks.list(WORKSPACE);
    const { ask: closed } = await service.act({ workspaceId: WORKSPACE, id: stale[0]!.id, verb: "done" });
    const list = asks.list.bind(asks);
    asks.list = (workspaceId) => (workspaceId === WORKSPACE ? stale : list(workspaceId));

    // When
    await post({ ...ALERT, detectedAt: "2026-12-03T11:50:00Z" });

    // Then
    asks.list = list;
    const [ask] = asks.list(WORKSPACE);
    expect(ask!.status).toBe("done");
    expect(ask!.outcome).toEqual(closed.outcome);
  });

  it("Given the human drops an alert's ask while a clearing run is applied from an earlier read When the close lands Then the ask stays dropped with the human's outcome", async () => {
    // Given
    await post(ALERT);
    const stale = asks.list(WORKSPACE);
    const { ask: dropped } = await service.act({ workspaceId: WORKSPACE, id: stale[0]!.id, verb: "drop" });
    const list = asks.list.bind(asks);
    asks.list = (workspaceId) => (workspaceId === WORKSPACE ? stale : list(workspaceId));

    // When
    await post(RUN);

    // Then
    asks.list = list;
    const [ask] = asks.list(WORKSPACE);
    expect(ask!.status).toBe("dropped");
    expect(ask!.outcome).toEqual(dropped.outcome);
  });

  it("Given an open ask for an active alert When an agent in the workspace resolves it Then the call is refused and the ask stays open", async () => {
    // Given
    await post(ALERT);
    const [raised] = asks.list(WORKSPACE);

    // When
    const result = await service.callTool(AGENT, "ask_resolve", { id: raised!.id, note: "looks fine" });

    // Then
    expect(result.isError).toBe(true);
    expect(result.text).toContain("upstream sync");
    expect(asks.get(WORKSPACE, raised!.id)).toEqual(raised);
  });

  it("Given the human marked an alert's ask done When an agent reopens it with ask_update Then the call is refused and the ask stays done", async () => {
    // Given
    await post(ALERT);
    const { ask: closed } = await service.act({ workspaceId: WORKSPACE, id: asks.list(WORKSPACE)[0]!.id, verb: "done" });

    // When
    const result = await service.callTool(AGENT, "ask_update", { id: closed.id, status: "open" });

    // Then
    expect(result.isError).toBe(true);
    expect(asks.get(WORKSPACE, closed.id)).toEqual(closed);
  });

  it("Given an open ask for an active alert When an admin closes it Then the close is refused and the ask stays open", async () => {
    // Given
    await post(ALERT);
    const [raised] = asks.list(WORKSPACE);

    // When
    const closing = service.close({ workspaceId: WORKSPACE, id: raised!.id, reason: "owner gone", by: "cos-1" });

    // Then
    await expect(closing).rejects.toThrow("AskSystemOwnedError");
    expect(asks.get(WORKSPACE, raised!.id)).toEqual(raised);
  });

  it("Given an open ask for an active alert When an admin reassigns it to a live agent Then the move is refused, no ask is created and nobody is messaged", async () => {
    // Given
    await post(ALERT);
    const before = asks.list();

    // When
    const moving = service.reassign({ workspaceId: WORKSPACE, id: before[0]!.id, toAgentId: AGENT, reason: "take it", by: "cos-1" });

    // Then
    await expect(moving).rejects.toThrow("AskSystemOwnedError");
    expect(asks.list()).toEqual(before);
    expect(outbox.pending(AGENT)).toEqual([]);
    expect(courier.sent).toEqual([]);
  });

  it("Given an open ask for an active alert When its owner id starts and ends a turn Then the ask stays open", async () => {
    // Given
    await post(ALERT);
    const [raised] = asks.list(WORKSPACE);
    const runStatus = new RunStatus(asks, () => {});

    // When
    await runStatus.turnStarted(SYSTEM_OWNER);
    await runStatus.turnEnded(SYSTEM_OWNER);

    // Then
    expect(asks.get(WORKSPACE, raised!.id)).toEqual(raised);
  });

  it("Given a system ask in progress When its owner is released or stale asks are reopened Then it is unchanged", async () => {
    // Given
    const held = await asks.create({ workspaceId: WORKSPACE, ownerAgentId: SYSTEM_OWNER, systemKey: "k", kind: "action", title: "Alert", links: [], actions: [], status: "in_progress" });

    // When
    await service.releaseOwner(SYSTEM_OWNER);
    await service.reopenStale(async () => false, new Date(Date.parse(held.updatedAt) + 7 * 86_400_000));

    // Then
    expect(asks.get(WORKSPACE, held.id)).toEqual(held);
  });

  it("Given an open ask for an active alert When a message naming it cannot be delivered Then the ask is not orphaned or changed", async () => {
    // Given
    await post(ALERT);
    const [raised] = asks.list(WORKSPACE);

    // When
    await handBackUndelivered(asks)([{ id: "m1", agentId: SYSTEM_OWNER, workspaceId: WORKSPACE, askId: raised!.id, text: "x", createdAt: raised!.createdAt, state: "failed", attempts: 1 }], "gone");

    // Then
    expect(asks.get(WORKSPACE, raised!.id)).toEqual(raised);
  });

  it("Given an open ask for an active alert When the human marks it done and drops it at the same time Then one is refused and the first saved outcome stays", async () => {
    // Given
    await post(ALERT);
    const [raised] = asks.list(WORKSPACE);

    // When
    const results = await Promise.allSettled([
      service.act({ workspaceId: WORKSPACE, id: raised!.id, verb: "done", note: "fixed" }),
      service.act({ workspaceId: WORKSPACE, id: raised!.id, verb: "drop", note: "ignore" }),
    ]);

    // Then
    const saved = results.flatMap((result) => (result.status === "fulfilled" ? [result.value.ask] : []));
    expect(saved).toHaveLength(1);
    expect(asks.get(WORKSPACE, raised!.id)).toEqual(saved[0]);
  });
});
