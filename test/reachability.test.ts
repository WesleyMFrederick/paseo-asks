import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Outbox, type AgentState, type Courier, type WakeResult } from "../server/outbox";
import { ownerReach, type PaseoPresence, type Reach } from "../server/reachability";
import { timerTick } from "../server/timer-tick";
import { AsksService, type ActLogEntry, type AdminLogEntry } from "../server/service";
import { AskStore } from "../server/store";
import { undeliveredHooks } from "../server/undelivered";
import { stillListed } from "../shared/asks";

const WS = "wks_1";
const AGENT = "agent-1";
/** An archive time far older than the grace period, so the restore list is judged. */
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const presenceOf = (state: PaseoPresence["state"], archivedAt = LONG_AGO): PaseoPresence =>
  state === "archived" ? { state, archivedAt } : { state };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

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
  const seen = (state: PaseoPresence["state"], archivedAt?: string) => async () => presenceOf(state, archivedAt);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-reach-"));
    restoreList = join(dir, "agent-hydration.jsonl");
  });

  it("Given an owner with no Paseo record, When its reach is checked, Then it is unreachable", async () => {
    // Given
    const reach = ownerReach(seen("gone"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: "no Paseo record" });
  });

  it("Given a live owner, When its reach is checked, Then it is reachable", async () => {
    // Given
    const reach = ownerReach(seen("live"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: true });
  });

  it.each(["paused", "seeded"])("Given an archived owner whose latest row is %s with an existing cwd, When its reach is checked, Then it is reachable", async (event) => {
    // Given
    rows({ agentId: AGENT, event: "resumed", cwd: dir }, { agentId: AGENT, event, cwd: dir });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: true });
  });

  it("Given an archived owner whose paused row names a missing cwd, When its reach is checked, Then it is unreachable", async () => {
    // Given
    const gone = join(dir, "deleted-worktree");
    rows({ agentId: AGENT, event: "paused", cwd: gone });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: `restore row worktree ${gone} is gone` });
  });

  it.each([
    ["a paused row with no cwd", { event: "paused" }, `latest restore row for ${AGENT} (paused) names no worktree`],
    ["a paused row with a blank cwd", { event: "paused", cwd: " " }, `latest restore row for ${AGENT} (paused) names no worktree`],
    ["a seeded row whose cwd is not a string", { event: "seeded", cwd: 42 }, `latest restore row for ${AGENT} (seeded) names no worktree`],
    ["a row with no event", { cwd: "/no/such/worktree" }, `latest restore row for ${AGENT} has no event`],
  ])("Given an archived owner whose latest row is %s, When its reach is checked, Then it is unknown", async (_name, fields, reason) => {
    // Given
    rows({ agentId: AGENT, ...fields });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason });
  });

  it("Given an archived owner with no restore row, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows({ agentId: "agent-2", event: "paused", cwd: dir });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived with no restore row" });
  });

  it("Given an archived owner whose latest row is resumed, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows({ agentId: AGENT, event: "paused", cwd: dir }, { agentId: AGENT, event: "resumed", cwd: dir });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived; latest restore row is resumed" });
  });

  it("Given an archived owner and a restore list that does not exist, When its reach is checked, Then it is unknown", async () => {
    // Given
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} is missing` });
  });

  it("Given an archived owner and a restore list that vanishes after an existence check would pass, When its reach is checked, Then it is unknown", async () => {
    // Given: every path check says it exists, but the list is gone by the time it is read
    const reach = ownerReach(seen("archived"), restoreList, { pathExists: () => true });
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} is missing` });
  });

  it("Given an archived owner whose latest restore row is truncated after an older resumed row, When its reach is checked, Then it is unknown", async () => {
    // Given
    rows({ agentId: AGENT, event: "resumed", cwd: dir });
    appendFileSync(restoreList, `{"agentId":"${AGENT}","event":"pau`);
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} ends in a line that is not a row` });
  });

  it("Given an undecodable restore row naming the owner before another agent's row, When its reach is checked, Then it is unknown", async () => {
    // Given
    rows({ agentId: AGENT, event: "resumed", cwd: dir });
    appendFileSync(restoreList, `{"agentId":"${AGENT}","event":"pau\n${JSON.stringify({ agentId: "agent-2", event: "paused", cwd: dir })}\n`);
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} line 2 names ${AGENT} but is not a row` });
  });

  it("Given an owner archived 1 minute ago with no restore row, When its reach is checked, Then it is unknown", async () => {
    // Given
    rows({ agentId: "agent-2", event: "paused", cwd: dir });
    const reach = ownerReach(seen("archived", minutesAgo(1)), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: "archived 1 min ago; waiting 30 min for a restore row" });
  });

  it("Given an owner archived 31 minutes ago with no restore row, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows({ agentId: "agent-2", event: "paused", cwd: dir });
    const reach = ownerReach(seen("archived", minutesAgo(31)), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived with no restore row" });
  });

  it("Given an archived owner with no archive time, When its reach is checked, Then it is unknown", async () => {
    // Given
    rows({ agentId: "agent-2", event: "paused", cwd: dir });
    const reach = ownerReach(async () => ({ state: "archived" }), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: "archive time is missing; waiting 30 min for a restore row" });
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
    presence = async () => presenceOf("live");
    // As the plugin maps it: an archived or unknown owner is "gone" to close().
    service = new AsksService(store, outbox, async () => WS, (entry) => log.push(entry), () => {}, async () => (courier.states.get(AGENT) === "archived" ? "gone" : "idle"));
  });

  /** A1 closed (done) by the human while its owner is archived and not paused: the answer is held on the ask. */
  const heldDoneAsk = async () => {
    await service.callTool(AGENT, "ask_create", question);
    courier.states.set(AGENT, "archived");
    await service.act({ workspaceId: WS, id: "A1", verb: "done", note: "eu-central" });
    presence = async () => presenceOf("archived");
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
    expect(log.filter((entry) => entry.verb === "clear_undelivered").map((entry) => [(entry as AdminLogEntry).dropping, (entry as AdminLogEntry).dropped])).toEqual([
      [1, undefined],
      [undefined, 1],
    ]);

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
    presence = async () => presenceOf("gone");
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
    presence = async () => presenceOf("archived");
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

  it("Given an open ask of an owner archived 1 minute ago with no restore row, When the sweep runs, Then it stays open", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", question);
    courier.states.set(AGENT, "archived");
    presence = async () => presenceOf("archived", minutesAgo(1));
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
    presence = async () => presenceOf("archived");
    restoreList = join(dir, "moved-away.jsonl");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
  });

  it("Given a held answer whose owner becomes reachable before the drop runs, When the sweep runs, Then the answer and its record are kept", async () => {
    // Given: the first lookup (choosing candidates) says unreachable; the recheck inside the drop says reachable
    await heldDoneAsk();
    const answers: Reach[] = [{ reachable: false, reason: "archived with no restore row" }, { reachable: true }];
    // When
    const result = await service.sweepUnreachable(async () => answers.shift() ?? { reachable: true });
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(outbox.held(AGENT)).toHaveLength(1);
    expect(store.get(WS, "A1")?.undelivered?.messages).toHaveLength(1);
    expect(log.filter((entry) => entry.verb === "clear_undelivered")).toEqual([]);
  });

  it("Given the act log throws, When the sweep would drop a held answer, Then the answer and its undelivered record are kept", async () => {
    // Given
    await heldDoneAsk();
    const failing = new AsksService(store, outbox, async () => WS, (entry) => {
      if (entry.verb === "clear_undelivered") throw new Error("disk full");
    }, () => {}, async () => "gone");
    // When
    const result = await failing.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(outbox.held(AGENT)).toHaveLength(1);
    expect(store.get(WS, "A1")?.undelivered?.messages).toHaveLength(1);
  });

  it("Given a held answer for an owner whose latest paused row names no worktree, When the sweep runs, Then the answer and its undelivered record are kept", async () => {
    // Given
    await heldDoneAsk();
    writeFileSync(restoreList, JSON.stringify({ agentId: AGENT, event: "paused" }) + "\n");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(outbox.held(AGENT)).toHaveLength(1);
    expect(store.get(WS, "A1")?.undelivered?.messages).toHaveLength(1);
    expect(log.filter((entry) => entry.verb === "clear_undelivered")).toEqual([]);
  });

  it("Given an open ask whose owner gets a usable paused row while the close looks the owner up, When the sweep runs, Then the ask stays open and the refusal is logged", async () => {
    // Given: the sweep picks the ask (archived, no restore row); the governor writes a paused row during close()'s owner lookup
    await service.callTool(AGENT, "ask_create", question);
    presence = async () => presenceOf("archived");
    const pausing = new AsksService(store, outbox, async () => WS, (entry) => log.push(entry), () => {}, async () => {
      writeFileSync(restoreList, JSON.stringify({ agentId: AGENT, event: "paused", cwd: dir }) + "\n");
      return "gone";
    });
    // When
    const result = await pausing.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
    expect(log).toContainEqual(expect.objectContaining({ verb: "close", id: "A1", error: expect.stringContaining("AskOwnerReachableError") }));
  });

  it("Given the ask file cannot be written, When the sweep would drop a held answer, Then nothing is dropped and no log line counts a drop", async () => {
    // Given: a directory where the store writes its temp file makes the ask write fail
    await heldDoneAsk();
    mkdirSync(join(dir, "workspaces", `${encodeURIComponent(WS)}.json.tmp`));
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(outbox.held(AGENT)).toHaveLength(1);
    expect(store.get(WS, "A1")?.undelivered?.messages).toHaveLength(1);
    const lines = log.filter((entry) => entry.verb === "clear_undelivered") as AdminLogEntry[];
    expect(lines.filter((entry) => entry.dropped !== undefined)).toEqual([]);
    expect(lines.at(-1)?.error).toBeDefined();
  });

  it("Given a competing flush delivers the held answer before the drop runs, When the sweep runs, Then nothing is counted as dropped", async () => {
    // Given: while the sweep looks the owner up, the owner comes back and a flush for it is queued
    await heldDoneAsk();
    const racing = async (): Promise<Reach> => {
      courier.states.set(AGENT, "idle");
      void outbox.flush(AGENT);
      return { reachable: false, reason: "archived with no restore row" };
    };
    // When
    const result = await service.sweepUnreachable(racing);
    // Then
    expect(courier.sent).toEqual([AGENT]);
    expect(result).toEqual({ closed: [], cleared: [] });
    expect(log.filter((entry) => entry.verb === "clear_undelivered")).toEqual([]);
    expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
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

describe("timerTick", () => {
  it("Given a pending answer whose owner is running, When the timer ticks across two sweep periods, Then the sweep runs in each period", async () => {
    // Given
    const dir = mkdtempSync(join(tmpdir(), "asks-tick-"));
    const courier = new FakeCourier();
    courier.states.set(AGENT, "running");
    const outbox = new Outbox(dir, courier);
    outbox.enqueue({ agentId: AGENT, workspaceId: WS, askId: "A1", text: "eu-central" });
    let clock = 0;
    let sweeps = 0;
    const tick = timerTick({ outbox, sweep: async () => void sweeps++, sweepEveryMs: 600_000, now: () => clock });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    // When
    tick();
    await settle();
    clock = 600_000;
    tick();
    await settle();
    // Then
    expect(sweeps).toBe(2);
    expect(outbox.pending(AGENT)).toHaveLength(1);
  });
});
