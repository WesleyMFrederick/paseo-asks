import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Outbox, type AgentState, type Courier, type WakeResult } from "../server/outbox";
import { ownerReach, type PaseoPresence } from "../server/reachability";
import { AsksService, type ActLogEntry, type AdminLogEntry } from "../server/service";
import { AskStore } from "../server/store";
import { undeliveredHooks } from "../server/undelivered";
import { stillListed } from "../shared/asks";

const WS = "wks_1";
const AGENT = "agent-1";

class FakeCourier implements Courier {
  states = new Map<string, AgentState>();
  sent: string[] = [];
  async state(agentId: string) {
    return this.states.get(agentId) ?? "idle";
  }
  async send(agentId: string) {
    this.sent.push(agentId);
  }
  async wake(): Promise<WakeResult> {
    return { kind: "not_paused", reason: "no governor restore row" };
  }
}

describe("ownerReach", () => {
  let dir: string;
  let restoreList: string;
  const rows = (...lines: object[]) => writeFileSync(restoreList, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const presenceOf = (presence: PaseoPresence) => async () => presence;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-reach-"));
    restoreList = join(dir, "agent-hydration.jsonl");
  });

  it("Given an owner with no Paseo record, When its reach is checked, Then it is unreachable", async () => {
    // Given
    const reach = ownerReach(presenceOf("gone"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: "no Paseo record" });
  });

  it("Given a live owner, When its reach is checked, Then it is reachable", async () => {
    // Given
    const reach = ownerReach(presenceOf("live"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: true });
  });

  it.each(["paused", "seeded"])("Given an archived owner whose latest row is %s with an existing cwd, When its reach is checked, Then it is reachable", async (event) => {
    // Given
    rows({ agentId: AGENT, event: "resumed", cwd: dir }, { agentId: AGENT, event, cwd: dir });
    const reach = ownerReach(presenceOf("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: true });
  });

  it("Given an archived owner whose paused row names a missing cwd, When its reach is checked, Then it is unreachable", async () => {
    // Given
    const gone = join(dir, "deleted-worktree");
    rows({ agentId: AGENT, event: "paused", cwd: gone });
    const reach = ownerReach(presenceOf("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: `restore row worktree ${gone} is gone` });
  });

  it("Given an archived owner with no restore row, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows({ agentId: "agent-2", event: "paused", cwd: dir });
    const reach = ownerReach(presenceOf("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived with no restore row" });
  });

  it("Given an archived owner whose latest row is resumed, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows({ agentId: AGENT, event: "paused", cwd: dir }, { agentId: AGENT, event: "resumed", cwd: dir });
    const reach = ownerReach(presenceOf("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived; latest restore row is resumed" });
  });

  it("Given an archived owner and a restore list that does not exist, When its reach is checked, Then it is unknown", async () => {
    // Given
    const reach = ownerReach(presenceOf("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} is missing` });
  });

  it("Given the Paseo lookup throws, When its reach is checked, Then it is unknown", async () => {
    // Given
    const reach = ownerReach(async () => {
      throw new Error("No daemon session yet");
    }, restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: "owner lookup failed: No daemon session yet" });
  });
});

describe("sweepUnreachable", () => {
  let dir: string;
  let restoreList: string;
  let store: AskStore;
  let courier: FakeCourier;
  let outbox: Outbox;
  let service: AsksService;
  let log: (ActLogEntry | AdminLogEntry)[];
  let presence: () => Promise<PaseoPresence>;
  const reach = () => ownerReach(() => presence(), restoreList);
  const question = { kind: "question", title: "Which region?" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-sweep-"));
    restoreList = join(dir, "agent-hydration.jsonl");
    writeFileSync(restoreList, "");
    store = new AskStore(dir);
    courier = new FakeCourier();
    outbox = new Outbox(dir, courier, undeliveredHooks(store));
    log = [];
    presence = async () => "live";
    // As the plugin maps it: an archived or unknown owner is "gone" to close().
    service = new AsksService(store, outbox, async () => WS, (entry) => log.push(entry), () => {}, async () => (courier.states.get(AGENT) === "archived" ? "gone" : "idle"));
  });

  /** A1 closed (done) by the human while its owner is archived and not paused: the answer is held on the ask. */
  const heldDoneAsk = async () => {
    await service.callTool(AGENT, "ask_create", question);
    courier.states.set(AGENT, "archived");
    await service.act({ workspaceId: WS, id: "A1", verb: "done", note: "eu-central" });
    presence = async () => "archived";
  };

  it("Given a done ask whose answer is held for an owner archived with no restore row, When the sweep runs, Then the answer is dropped for good and the ask is no longer listed", async () => {
    // Given
    await heldDoneAsk();
    expect(outbox.held(AGENT)).toHaveLength(1);
    expect(stillListed(store.get(WS, "A1")!)).toBe(true);
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [`${WS}/A1`] });
    expect(outbox.held()).toEqual([]);
    const ask = store.get(WS, "A1")!;
    expect(ask.undelivered).toBeUndefined();
    expect(stillListed(ask)).toBe(false);
    expect(log.at(-1)).toMatchObject({
      verb: "clear_undelivered",
      workspaceId: WS,
      id: "A1",
      by: "asks-reachability-sweep",
      reason: `owner ${AGENT} can never be woken: archived with no restore row`,
      before: "done",
      after: "done",
      dropped: 1,
    });

    // When: the plugin restarts
    const revivedStore = new AskStore(dir);
    await new Outbox(dir, courier, undeliveredHooks(revivedStore)).reconcile();
    // Then
    expect(revivedStore.get(WS, "A1")?.undelivered).toBeUndefined();
  });

  it("Given an open ask whose owner has no Paseo record, When the sweep runs, Then the ask is done with the reason as its outcome and the close is logged", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", question);
    courier.states.set(AGENT, "archived");
    presence = async () => "gone";
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [`${WS}/A1`], cleared: [] });
    const ask = store.get(WS, "A1")!;
    expect(ask.status).toBe("done");
    expect(ask.outcome?.note).toBe(
      `Owner ${AGENT} can never hear an answer (no Paseo record); closed by the reachability sweep. Re-raise or queue the work if it is still wanted.`,
    );
    expect(log).toContainEqual(expect.objectContaining({ verb: "close", id: "A1", by: "asks-reachability-sweep", after: "done" }));
  });

  it("Given an open ask and a held answer for an owner archived with a paused row whose cwd exists, When the sweep runs, Then both stay as they are", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", question);
    await service.callTool(AGENT, "ask_create", { kind: "question", title: "Which zone?" });
    courier.states.set(AGENT, "archived");
    await service.act({ workspaceId: WS, id: "A2", verb: "reply", note: "zone b" });
    writeFileSync(restoreList, JSON.stringify({ agentId: AGENT, event: "paused", cwd: dir }) + "\n");
    presence = async () => "archived";
    const before = store.list();
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(store.list()).toEqual(before);
    expect(store.get(WS, "A2")?.undelivered?.messages).toHaveLength(1);
    expect(outbox.held(AGENT)).toHaveLength(1);
  });

  it("Given an open ask of a live owner, When the sweep runs, Then it stays open", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", question);
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
  });

  it("Given an open ask of an archived owner and a restore list that does not exist, When the sweep runs, Then it stays open", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", question);
    courier.states.set(AGENT, "archived");
    presence = async () => "archived";
    restoreList = join(dir, "moved-away.jsonl");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
  });

  it("Given the Paseo lookup throws, When the sweep runs, Then nothing changes", async () => {
    // Given
    await heldDoneAsk();
    await service.callTool(AGENT, "ask_create", { kind: "question", title: "Which zone?" });
    presence = async () => {
      throw new Error("No daemon session yet");
    };
    const before = store.list();
    const logged = log.length;
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(store.list()).toEqual(before);
    expect(outbox.held(AGENT)).toHaveLength(1);
    expect(log).toHaveLength(logged);
  });
});
