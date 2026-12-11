import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Outbox, type AgentState, type Courier } from "../server/outbox";
import { RunStatus, type FlipLogEntry, type OwnerState } from "../server/run-status";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { visibleActions } from "../shared/asks";

const WS = "wks_1";
const OWNER = "agent-1";
const OTHER = "agent-2";

const idleCourier: Courier = {
  async state() {
    return "idle";
  },
  async send() {},
  async wake() {
    return { kind: "not_paused", reason: "not paused" };
  },
};

describe("status follows the owner", () => {
  let store: AskStore;
  let service: AsksService;
  let runStatus: RunStatus;
  let flips: FlipLogEntry[];

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "asks-run-status-"));
    store = new AskStore(dir);
    flips = [];
    const log = (entry: FlipLogEntry) => flips.push(entry);
    runStatus = new RunStatus(store, log);
    service = new AsksService(store, new Outbox(dir, idleCourier, {}), async () => WS, () => {}, log);
  });

  const raise = (ownerAgentId: string, title = "Review") =>
    store.create({ workspaceId: WS, ownerAgentId, kind: "followup", title, links: [], actions: [] });
  const statusOf = (id: string) => store.get(WS, id)!;

  it("turn start flips the owner's open ask and leaves other owners alone", async () => {
    const mine = await raise(OWNER);
    const theirs = await raise(OTHER);
    await runStatus.turnStarted(OWNER);
    expect(statusOf(mine.id)).toMatchObject({ status: "in_progress", autoStatus: true });
    expect(statusOf(theirs.id).status).toBe("open");
    expect(flips).toMatchObject([{ cause: "turn_started", askId: mine.id, ownerAgentId: OWNER, workspaceId: WS, from: "open", to: "in_progress" }]);
  });

  const withSend = (title = "sent") =>
    store.create({ workspaceId: WS, ownerAgentId: OWNER, kind: "pr", title, links: [], actions: [{ label: "Merge", kind: "send", prompt: "Merge it" }] });

  it("Given a send while the owner is idle, When its turn starts and ends, Then the ask is open again with the send cleared", async () => {
    // Given
    const auto = await raise(OWNER, "auto");
    const sent = await withSend();
    const { delivery } = await service.act({ workspaceId: WS, id: sent.id, verb: "action", actionId: "a1" });
    expect(delivery).toBe("sent");
    expect(statusOf(sent.id)).toMatchObject({ status: "in_progress", autoStatus: true, sentAt: expect.any(String) });
    expect(visibleActions(statusOf(sent.id))).toEqual([]);
    // When
    await runStatus.turnStarted(OWNER);
    flips.length = 0;
    await runStatus.turnEnded(OWNER);
    // Then
    expect(statusOf(auto.id)).toMatchObject({ status: "open", autoStatus: false });
    expect(statusOf(sent.id)).toMatchObject({ status: "open", autoStatus: false });
    expect(statusOf(sent.id).sentAt).toBeUndefined();
    expect(visibleActions(statusOf(sent.id)).map((action) => action.label)).toEqual(["Merge"]);
    expect(flips).toMatchObject([
      { cause: "turn_ended", askId: auto.id, from: "in_progress", to: "open" },
      { cause: "turn_ended", askId: sent.id, from: "in_progress", to: "open" },
    ]);
  });

  it("Given a send while the owner is running, When that turn ends, Then it stays in progress until the owner got the message and its next turn ends", async () => {
    // Given
    const dir = mkdtempSync(join(tmpdir(), "asks-run-status-"));
    let ownerState: AgentState = "running";
    const courier: Courier = { ...idleCourier, async state() { return ownerState; } };
    const outbox = new Outbox(dir, courier, {});
    store = new AskStore(dir);
    runStatus = new RunStatus(store, (entry) => flips.push(entry), (ask) => outbox.awaitingDelivery(ask.ownerAgentId, ask.id));
    service = new AsksService(store, outbox, async () => WS);
    const sent = await withSend();
    await runStatus.turnStarted(OWNER);
    const { delivery } = await service.act({ workspaceId: WS, id: sent.id, verb: "action", actionId: "a1" });
    expect(delivery).toBe("queued");
    // When
    await runStatus.turnEnded(OWNER);
    // Then
    expect(statusOf(sent.id)).toMatchObject({ status: "in_progress", autoStatus: true, sentAt: expect.any(String) });
    expect(visibleActions(statusOf(sent.id))).toEqual([]);
    // When
    ownerState = "idle";
    await outbox.flush(OWNER);
    expect(outbox.pending(OWNER)).toEqual([]);
    await runStatus.turnStarted(OWNER);
    await runStatus.turnEnded(OWNER);
    // Then
    expect(statusOf(sent.id)).toMatchObject({ status: "open", autoStatus: false });
    expect(statusOf(sent.id).sentAt).toBeUndefined();
  });

  it("Given a queued send that a flush delivers before the earlier turn's end is reported, When that late turn end arrives, Then the ask stays in progress until the handling turn ends", async () => {
    // Given
    const dir = mkdtempSync(join(tmpdir(), "asks-run-status-"));
    let ownerState: AgentState = "running";
    const courier: Courier = { ...idleCourier, async state() { return ownerState; } };
    const outbox = new Outbox(dir, courier, {});
    store = new AskStore(dir);
    runStatus = new RunStatus(store, (entry) => flips.push(entry), (ask) => outbox.awaitingDelivery(ask.ownerAgentId, ask.id));
    service = new AsksService(store, outbox, async () => WS);
    const sent = await withSend();
    await runStatus.turnStarted(OWNER);
    expect((await service.act({ workspaceId: WS, id: sent.id, verb: "action", actionId: "a1" })).delivery).toBe("queued");
    ownerState = "idle";
    await outbox.flush(OWNER);
    expect(outbox.pending(OWNER)).toEqual([]);
    // When
    await runStatus.turnEnded(OWNER);
    // Then
    expect(statusOf(sent.id)).toMatchObject({ status: "in_progress", autoStatus: true, sentAt: expect.any(String) });
    expect(visibleActions(statusOf(sent.id))).toEqual([]);
    await expect(service.act({ workspaceId: WS, id: sent.id, verb: "action", actionId: "a1" })).rejects.toThrow(/already sent/);
    // When
    await runStatus.turnStarted(OWNER);
    await runStatus.turnEnded(OWNER);
    // Then
    expect(statusOf(sent.id)).toMatchObject({ status: "open", autoStatus: false });
    expect(statusOf(sent.id).sentAt).toBeUndefined();
  });

  it("Given a delivered send held in progress, When reconcile sees the owner idle, Then the ask opens", async () => {
    // Given
    const sent = await withSend();
    await service.act({ workspaceId: WS, id: sent.id, verb: "action", actionId: "a1" });
    flips.length = 0;
    // When
    await runStatus.reconcile(async () => "idle");
    // Then
    expect(statusOf(sent.id)).toMatchObject({ status: "open", autoStatus: false });
    expect(statusOf(sent.id).sentAt).toBeUndefined();
    expect(flips).toMatchObject([{ cause: "reconcile", askId: sent.id, from: "in_progress", to: "open" }]);
  });

  it("Given a send held because the owner is gone, When reconcile runs, Then the ask stays in progress and a second send is refused", async () => {
    // Given
    const dir = mkdtempSync(join(tmpdir(), "asks-run-status-"));
    const goneCourier: Courier = { ...idleCourier, async state() { return "gone"; } };
    const outbox = new Outbox(dir, goneCourier, {});
    store = new AskStore(dir);
    runStatus = new RunStatus(store, (entry) => flips.push(entry), (ask) => outbox.awaitingDelivery(ask.ownerAgentId, ask.id));
    service = new AsksService(store, outbox, async () => WS);
    const sent = await withSend();
    const { delivery } = await service.act({ workspaceId: WS, id: sent.id, verb: "action", actionId: "a1" });
    expect(delivery).toBe("held");
    // When
    await runStatus.reconcile(async () => "gone");
    // Then
    expect(statusOf(sent.id)).toMatchObject({ status: "in_progress", autoStatus: true, sentAt: expect.any(String) });
    await expect(service.act({ workspaceId: WS, id: sent.id, verb: "action", actionId: "a1" })).rejects.toThrow(/already sent/);
    expect(outbox.held(OWNER)).toHaveLength(1);
  });

  it("never touches done or dropped asks", async () => {
    const done = await raise(OWNER, "done");
    const dropped = await raise(OWNER, "dropped");
    await store.update(WS, done.id, { status: "done" });
    await store.update(WS, dropped.id, { status: "dropped", autoStatus: true });
    await runStatus.turnStarted(OWNER);
    await runStatus.turnEnded(OWNER);
    await runStatus.reconcile(async () => "running");
    expect(statusOf(done.id).status).toBe("done");
    expect(statusOf(dropped.id).status).toBe("dropped");
    expect(flips).toEqual([]);
  });

  it("ask_create stores in_progress auto, and the next turn end opens it", async () => {
    const result = await service.callTool(OWNER, "ask_create", { kind: "followup", title: "Look at this" });
    expect(result.text).toMatch(/^A1 \[in_progress\]/);
    expect(statusOf("A1")).toMatchObject({ status: "in_progress", autoStatus: true });
    expect(flips).toMatchObject([{ cause: "owner_call", askId: "A1", from: "open", to: "in_progress" }]);

    await runStatus.turnEnded(OWNER);
    expect(statusOf("A1").status).toBe("open");
    expect(flips.at(-1)).toMatchObject({ cause: "turn_ended", from: "in_progress", to: "open" });
  });

  it("an owner's ask_update to open mid-turn stores in_progress auto; its in_progress is sticky", async () => {
    await service.callTool(OWNER, "ask_create", { kind: "followup", title: "Look at this" });
    await runStatus.turnEnded(OWNER);
    flips.length = 0;

    await service.callTool(OWNER, "ask_update", { id: "A1", status: "open" });
    expect(statusOf("A1")).toMatchObject({ status: "in_progress", autoStatus: true });
    expect(flips).toMatchObject([{ cause: "owner_call", from: "open", to: "in_progress" }]);

    await service.callTool(OWNER, "ask_update", { id: "A1", status: "in_progress" });
    expect(statusOf("A1")).toMatchObject({ status: "in_progress", autoStatus: false });
    await runStatus.turnEnded(OWNER);
    expect(statusOf("A1").status).toBe("in_progress");
  });

  it("a non-owner's ask_update keeps today's behavior", async () => {
    const ask = await raise(OWNER);
    await service.callTool(OTHER, "ask_update", { id: ask.id, status: "in_progress" });
    expect(statusOf(ask.id).autoStatus).toBeUndefined();
    expect(flips).toEqual([]);
  });

  it("reconcile reverts an auto ask whose owner is idle and flips an open ask whose owner is running", async () => {
    const stale = await raise(OWNER, "stale");
    const missed = await raise(OTHER, "missed");
    await runStatus.turnStarted(OWNER);
    flips.length = 0;
    const lookups: string[] = [];
    const state = async (agentId: string): Promise<OwnerState> => {
      lookups.push(agentId);
      return agentId === OTHER ? "running" : "idle";
    };

    await runStatus.reconcile(state);
    expect(statusOf(stale.id)).toMatchObject({ status: "open", autoStatus: false });
    expect(statusOf(missed.id)).toMatchObject({ status: "in_progress", autoStatus: true });
    expect([...lookups].sort()).toEqual([OWNER, OTHER]);
    expect(flips).toMatchObject([
      { cause: "reconcile", askId: stale.id, from: "in_progress", to: "open" },
      { cause: "reconcile", askId: missed.id, from: "open", to: "in_progress" },
    ]);
  });
});
