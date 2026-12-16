import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Outbox, type AgentState, type Courier, type WakeResult } from "../server/outbox";
import { ownerReach, type OwnerReachOptions, type PaseoPresence, type Reach, type ReachAll } from "../server/reachability";
import { timerTick } from "../server/timer-tick";
import { AsksService, type ActLogEntry, type AdminLogEntry } from "../server/service";
import { AskStore } from "../server/store";
import { undeliveredHooks } from "../server/undelivered";
import { awaitingDelivery, stillListed } from "../shared/asks";

const WS = "wks_1";
const AGENT = "agent-1";
/** An archive time far older than the grace period, so the restore list is judged. */
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const presenceOf = (state: PaseoPresence["state"], archivedAt = LONG_AGO): PaseoPresence =>
  state === "archived" ? { state, archivedAt } : { state };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
/** A restore row the governor's schema accepts; a field set to undefined in `fields` is left out. */
const governorRow = (agentId: string, event: "paused" | "resumed" | "seeded", cwd: string, fields: Record<string, unknown> = {}) => ({
  ts: "2026-12-01T00:00:00.000Z", agentId, title: "a thread", provider: "omp", cwd, branch: "main", head: "abc123", dirtyFiles: 0,
  nextStep: "carry on", openAsks: [], source: "test", event, sessionFile: event === "seeded" ? null : "/sessions/thread.jsonl", ...fields,
});
const jsonl = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
/** A reach that answers each owner on its own, for sweeps driven by scripted answers. */
const each = (one: (agentId: string) => Promise<Reach>): ReachAll => async (agentIds) => ({ reaches: await Promise.all(agentIds.map(one)), listUnchanged: () => true });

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
  const rows = (...lines: object[]) => writeFileSync(restoreList, jsonl(...lines));
  const seen = (state: PaseoPresence["state"], archivedAt?: string) => async () => presenceOf(state, archivedAt);
  const reachOf = async (presence: (agentId: string) => Promise<PaseoPresence>, options?: OwnerReachOptions) => (await ownerReach(presence, restoreList, options)([AGENT])).reaches[0];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-reach-"));
    restoreList = join(dir, "agent-hydration.jsonl");
    writeFileSync(restoreList, "");
  });

  it("Given an owner with no Paseo record and a valid restore list, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows(governorRow("agent-2", "paused", dir));
    // When
    const result = await reachOf(seen("gone"));
    // Then
    expect(result).toEqual({ reachable: false, reason: "no Paseo record" });
  });

  it("Given a live owner and a valid restore list, When its reach is checked, Then it is reachable", async () => {
    // Given: an empty list is a usable list
    // When
    const result = await reachOf(seen("live"));
    // Then
    expect(result).toEqual({ reachable: true });
  });

  it.each(["paused", "seeded"] as const)("Given an archived owner whose latest row is %s with an existing cwd, When its reach is checked, Then it is reachable", async (event) => {
    // Given
    rows(governorRow(AGENT, "resumed", dir), governorRow(AGENT, event, dir));
    // When
    const result = await reachOf(seen("archived"));
    // Then
    expect(result).toEqual({ reachable: true });
  });

  it("Given an archived owner whose paused row carries the governor's optional fields and a field it does not know, When its reach is checked, Then it is reachable", async () => {
    // Given
    rows(governorRow(AGENT, "paused", dir, { parentAgentId: null, workspaceId: "wks_1", resumeNote: "", pr: null, openAsks: ["A1"], extra: 1 }));
    // When
    const result = await reachOf(seen("archived"));
    // Then
    expect(result).toEqual({ reachable: true });
  });

  it.each([
    ["missing", (dir: string) => join(dir, "deleted-worktree")],
    ["a regular file", (dir: string) => {
      writeFileSync(join(dir, "replaced-worktree"), "not a worktree");
      return join(dir, "replaced-worktree");
    }],
    ["under a regular file", (dir: string) => {
      writeFileSync(join(dir, "was-a-folder"), "a file now");
      return join(dir, "was-a-folder", "worktree");
    }],
  ])("Given an archived owner whose paused row names a worktree that is %s, When its reach is checked, Then it is unreachable", async (_name, worktree) => {
    // Given
    const cwd = worktree(dir);
    rows(governorRow(AGENT, "paused", cwd));
    // When
    const result = await reachOf(seen("archived"));
    // Then
    expect(result).toEqual({ reachable: false, reason: `restore row worktree ${cwd} is gone or not a directory` });
  });

  it("Given an archived owner with no restore row, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows(governorRow("agent-2", "paused", dir));
    // When
    const result = await reachOf(seen("archived"));
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived with no restore row" });
  });

  it("Given an archived owner whose latest row is resumed, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows(governorRow(AGENT, "paused", dir), governorRow(AGENT, "resumed", dir));
    // When
    const result = await reachOf(seen("archived"));
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived; latest restore row is resumed" });
  });

  it("Given a restore list that does not exist, When a gone, a live and an archived owner are checked, Then all are unknown", async () => {
    // Given
    rmSync(restoreList);
    const presences = new Map<string, PaseoPresence>([["gone", presenceOf("gone")], ["live", presenceOf("live")], ["archived", presenceOf("archived")]]);
    // When
    const result = (await ownerReach(async (agentId) => presences.get(agentId)!, restoreList)(["gone", "live", "archived"])).reaches;
    // Then
    const missing = { reachable: "unknown", reason: `restore list ${restoreList} is missing` };
    expect(result).toEqual([missing, missing, missing]);
  });

  it("Given a restore list that cannot be read, When a gone owner is checked, Then it is unknown", async () => {
    // Given: a directory where the list should be
    rmSync(restoreList);
    mkdirSync(restoreList);
    // When
    const result = await reachOf(seen("gone"));
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: expect.stringContaining(`cannot read restore list ${restoreList}`) });
  });

  it.each([
    ["ts", "bad or missing ts"],
    ["sessionFile", "a resumed row needs a sessionFile"],
  ])("Given a resumed row with no %s in the middle of the restore list, When a gone and a live owner are checked, Then both are unknown", async (field, problem) => {
    // Given
    rows(governorRow("agent-2", "paused", dir), governorRow("agent-3", "resumed", dir, { [field]: undefined }), governorRow("agent-4", "paused", dir));
    const presences = new Map<string, PaseoPresence>([["gone", presenceOf("gone")], ["live", presenceOf("live")]]);
    // When
    const result = (await ownerReach(async (agentId) => presences.get(agentId)!, restoreList)(["gone", "live"])).reaches;
    // Then
    const bad = { reachable: "unknown", reason: `restore list ${restoreList} line 2 is not a governor row: ${problem}` };
    expect(result).toEqual([bad, bad]);
  });

  it.each([
    ["a paused row whose next step is unknown", governorRow("agent-2", "paused", "/w", { nextStep: "unknown" })],
    ["a seeded row with no sessionFile key", governorRow("agent-2", "seeded", "/w", { sessionFile: undefined })],
    ["a row whose agent id is padded", governorRow(` ${AGENT} `, "paused", "/w")],
    ["a row with a blank cwd", governorRow("agent-2", "paused", " ")],
    ["a row with a whitespace event", { ...governorRow("agent-2", "paused", "/w"), event: " " }],
    ["a row with a negative dirtyFiles", governorRow("agent-2", "paused", "/w", { dirtyFiles: -1 })],
    ["a row whose dirtyFiles is 2 ** 53, past the safe integers", governorRow("agent-2", "paused", "/w", { dirtyFiles: 2 ** 53 })],
    ["a row whose dirtyFiles is 1e300", governorRow("agent-2", "paused", "/w", { dirtyFiles: 1e300 })],
    ["a row with a blank open ask", governorRow("agent-2", "paused", "/w", { openAsks: [""] })],
    ["a row with an unparsable ts", governorRow("agent-2", "paused", "/w", { ts: "yesterday" })],
    ["a row with a blank parentAgentId", governorRow("agent-2", "paused", "/w", { parentAgentId: "" })],
  ])("Given a restore list holding %s, When a live owner is checked, Then it is unknown", async (_name, row) => {
    // Given
    rows(governorRow(AGENT, "paused", dir), row, governorRow(AGENT, "resumed", dir));
    // When
    const result = await reachOf(seen("live"));
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: expect.stringContaining(`restore list ${restoreList} line 2 is not a governor row`) });
  });

  it("Given a restore list whose last line is cut mid-write, When a gone owner is checked, Then it is unknown", async () => {
    // Given
    rows(governorRow("agent-9", "resumed", dir));
    appendFileSync(restoreList, `{"agentId":"agent-9","event":"pau`);
    // When
    const result = await reachOf(seen("gone"));
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} line 2 is not JSON` });
  });

  it("Given a row cut mid-write lands while one owner of a call is still being looked up, When two owners are checked in one call, Then both are judged against the list read after the lookups", async () => {
    // Given: the second owner's Paseo lookup ends after a tick, during which a pause starts writing its row
    const presence = async (agentId: string): Promise<PaseoPresence> => {
      if (agentId === "agent-2") {
        await new Promise((resolve) => setTimeout(resolve, 0));
        appendFileSync(restoreList, `{"agentId":"agent-9","event":"pau`);
      }
      return presenceOf("live");
    };
    // When
    const result = (await ownerReach(presence, restoreList)([AGENT, "agent-2"])).reaches;
    // Then
    expect(result.map((reach) => reach.reachable)).toEqual(["unknown", "unknown"]);
  });

  it("Given an owner archived 1 minute ago with no restore row, When its reach is checked, Then it is unknown", async () => {
    // Given
    rows(governorRow("agent-2", "paused", dir));
    // When
    const result = await reachOf(seen("archived", minutesAgo(1)));
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: "archived 1 min ago; waiting 30 min for a restore row" });
  });

  it("Given an owner archived 31 minutes ago with no restore row, When its reach is checked, Then it is unreachable", async () => {
    // Given
    rows(governorRow("agent-2", "paused", dir));
    // When
    const result = await reachOf(seen("archived", minutesAgo(31)));
    // Then
    expect(result).toEqual({ reachable: false, reason: "archived with no restore row" });
  });

  it("Given an archived owner with no archive time, When its reach is checked, Then it is unknown", async () => {
    // Given
    rows(governorRow("agent-2", "paused", dir));
    // When
    const result = await reachOf(async () => ({ state: "archived" }));
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: "archive time is missing; waiting 30 min for a restore row" });
  });

  it("Given the Paseo lookup throws and a valid restore list, When its reach is checked, Then it is unknown", async () => {
    // Given
    const presence = async (): Promise<PaseoPresence> => {
      throw new Error("No daemon session yet");
    };
    // When
    const result = await reachOf(presence);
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

  /** Holds one more answer on the closed A1, as a later action would: enqueued, then flushed to the archived owner. */
  const holdAnother = async (text: string) => {
    outbox.enqueue({ agentId: AGENT, workspaceId: WS, askId: "A1", text });
    await outbox.flush(AGENT);
  };
  const marks = () => log.filter((entry) => entry.verb === "clear_undelivered") as AdminLogEntry[];

  it("Given a done ask whose answer is held for an owner archived with no restore row, When the sweep runs, Then the record is marked abandoned, the ask leaves the list, and the outbox entry stays on disk", async () => {
    // Given
    await heldDoneAsk();
    expect(stillListed(store.get(WS, "A1")!)).toBe(true);
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [`${WS}/A1`], relisted: [] });
    const ask = store.get(WS, "A1")!;
    expect(ask.undelivered?.messages).toHaveLength(1);
    expect(ask.undelivered?.abandoned?.reason).toBe(`owner ${AGENT} can never be woken: archived with no restore row`);
    expect(stillListed(ask)).toBe(false);
    expect(awaitingDelivery(ask)).toBe(false);
    const onDisk = JSON.parse(readFileSync(join(dir, "outbox.json"), "utf8")) as { askId?: string; state: string }[];
    expect(onDisk.filter((entry) => entry.askId === "A1" && entry.state === "held")).toHaveLength(1);
    expect(marks()).toEqual([
      expect.objectContaining({ workspaceId: WS, id: "A1", by: "asks-reachability-sweep", before: "done", after: "done", abandoned: 1 }),
    ]);

    // When: the plugin restarts and re-holds the same answer
    const revivedStore = new AskStore(dir);
    await new Outbox(dir, courier, undeliveredHooks(revivedStore)).reconcile();
    // Then
    expect(stillListed(revivedStore.get(WS, "A1")!)).toBe(false);
  });

  it("Given a done ask holding two answers for an unreachable owner, When the sweep marks it, Then its one log line counts both", async () => {
    // Given
    await heldDoneAsk();
    await holdAnother("one more thing");
    expect(store.get(WS, "A1")?.undelivered?.messages).toHaveLength(2);
    // When
    await service.sweepUnreachable(reach());
    // Then
    expect(marks().map((entry) => entry.abandoned)).toEqual([2]);
  });

  it("Given an abandoned ask, When a new answer to it is held, Then it is listed again with its not-delivered badge", async () => {
    // Given
    await heldDoneAsk();
    await service.sweepUnreachable(reach());
    expect(stillListed(store.get(WS, "A1")!)).toBe(false);
    // When
    await holdAnother("one more thing");
    // Then
    const ask = store.get(WS, "A1")!;
    expect(ask.undelivered?.abandoned).toBeUndefined();
    expect(stillListed(ask)).toBe(true);
    expect(awaitingDelivery(ask)).toBe(true);
  });

  it("Given an abandoned ask whose owner is resumed by hand, When the sweep runs again, Then the mark is gone, the ask is listed with its not-delivered badge and the relist is logged", async () => {
    // Given
    await heldDoneAsk();
    await service.sweepUnreachable(reach());
    expect(stillListed(store.get(WS, "A1")!)).toBe(false);
    presence = async () => presenceOf("live");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [`${WS}/A1`] });
    const ask = store.get(WS, "A1")!;
    expect(ask.undelivered?.messages).toHaveLength(1);
    expect(ask.undelivered?.abandoned).toBeUndefined();
    expect(stillListed(ask)).toBe(true);
    expect(awaitingDelivery(ask)).toBe(true);
    expect(log.filter((entry) => entry.verb === "relist_undelivered")).toEqual([
      expect.objectContaining({ workspaceId: WS, id: "A1", by: "asks-reachability-sweep", reason: `owner ${AGENT} can be reached again`, after: "done", relisted: 1 }),
    ]);
  });

  it("Given an abandoned ask flagged as orphaned whose owner is resumed by hand, When the sweep runs again, Then the relisted card no longer says its owner cannot be woken", async () => {
    // Given
    await heldDoneAsk();
    await store.update(WS, "A1", { orphaned: true }, { touch: false });
    await service.sweepUnreachable(reach());
    const heldReason = store.get(WS, "A1")!.undelivered?.reason;
    expect(heldReason).toBeTruthy();
    presence = async () => presenceOf("live");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result.relisted).toEqual([`${WS}/A1`]);
    const ask = store.get(WS, "A1")!;
    expect(ask.orphaned).toBeUndefined();
    expect(ask.undelivered?.messages).toHaveLength(1);
    expect(ask.undelivered?.reason).toBe(heldReason);
  });

  it("Given a handed-off ask whose former owner returned first and relisted it, When the current owner is later reachable and the sweep runs, Then the orphaned flag is cleared and the held answers are unchanged", async () => {
    // Given: the answer is held for AGENT, the ask now belongs to NEXT, and both are archived with no restore row
    const NEXT = "agent-2";
    const presences = new Map<string, PaseoPresence>([[AGENT, presenceOf("archived")], [NEXT, presenceOf("archived")]]);
    const byAgent = () => ownerReach(async (agentId) => presences.get(agentId)!, restoreList);
    await heldDoneAsk();
    await store.update(WS, "A1", { ownerAgentId: NEXT, orphaned: true }, { touch: false });
    await service.sweepUnreachable(byAgent());
    presences.set(AGENT, presenceOf("live"));
    expect((await service.sweepUnreachable(byAgent())).relisted).toEqual([`${WS}/A1`]);
    const held = store.get(WS, "A1")!.undelivered;
    expect(store.get(WS, "A1")!.orphaned).toBe(true);
    presences.set(NEXT, presenceOf("live"));
    // When
    const result = await service.sweepUnreachable(byAgent());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    const ask = store.get(WS, "A1")!;
    expect(ask.orphaned).toBeUndefined();
    expect(ask.undelivered).toEqual(held);
    expect(stillListed(ask)).toBe(true);
    expect(log.filter((entry) => entry.verb === "clear_orphaned")).toEqual([
      expect.objectContaining({ workspaceId: WS, id: "A1", by: "asks-reachability-sweep", ownerAgentId: NEXT, reason: `owner ${NEXT} can be reached again`, after: "done" }),
    ]);
  });

  it("Given a listed orphaned ask whose owner's reach is unknown, When the sweep runs, Then the flag stays", async () => {
    // Given
    await heldDoneAsk();
    await store.update(WS, "A1", { orphaned: true }, { touch: false });
    presence = async () => {
      throw new Error("No daemon session yet");
    };
    // When
    await service.sweepUnreachable(reach());
    // Then
    const ask = store.get(WS, "A1")!;
    expect(ask.orphaned).toBe(true);
    expect(stillListed(ask)).toBe(true);
    expect(log.filter((entry) => entry.verb === "clear_orphaned")).toEqual([]);
  });

  it("Given a cached reachable owner whose fresh lookup fails, When the sweep would clear the orphaned flag, Then the flag stays and no clear_orphaned line is logged", async () => {
    // Given: the sweep's first (cached) lookup says reachable; every later, uncached lookup fails
    await heldDoneAsk();
    await store.update(WS, "A1", { orphaned: true }, { touch: false });
    const lookups = { count: 0 };
    const flaky = async (): Promise<Reach> => {
      lookups.count += 1;
      if (lookups.count > 1) throw new Error("No daemon session yet");
      return { reachable: true };
    };
    // When
    await service.sweepUnreachable(each(flaky));
    // Then
    expect(lookups.count).toBeGreaterThan(1);
    expect(store.get(WS, "A1")!.orphaned).toBe(true);
    expect(log.filter((entry) => entry.verb === "clear_orphaned")).toEqual([]);
  });

  it("Given a relisted ask, When its held answer is re-held as on a plugin reload, Then the record carries the hold's messages and reason and the ask stays listed", async () => {
    // Given
    await heldDoneAsk();
    await service.sweepUnreachable(reach());
    presence = async () => presenceOf("live");
    await service.sweepUnreachable(reach());
    const message = store.get(WS, "A1")!.undelivered!.messages[0]!;
    const delivery = { id: message.id, agentId: AGENT, workspaceId: WS, askId: "A1", text: message.text, createdAt: "", state: "held" as const, attempts: 0 };
    // When
    await undeliveredHooks(store).held!([delivery], { reason: "agent is gone", orphaned: false });
    // Then
    const ask = store.get(WS, "A1")!;
    expect(ask.undelivered?.messages).toEqual([{ id: message.id, text: message.text }]);
    expect(ask.undelivered?.reason).toBe("agent is gone");
    expect(ask.undelivered?.abandoned).toBeUndefined();
    expect(stillListed(ask)).toBe(true);
  });

  it("Given an abandoned ask whose owner lookup fails, When the sweep runs again, Then it stays abandoned and nothing is logged", async () => {
    // Given
    await heldDoneAsk();
    await service.sweepUnreachable(reach());
    presence = async () => {
      throw new Error("No daemon session yet");
    };
    const logged = log.length;
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.get(WS, "A1")?.undelivered?.abandoned).toBeDefined();
    expect(log).toHaveLength(logged);
  });

  it("Given an abandoned ask, When it is reopened while its held answer is re-held, Then the reopened ask keeps no mark", async () => {
    // Given: the re-hold reads the ask before the queued reopen is written
    await heldDoneAsk();
    await service.sweepUnreachable(reach());
    const message = store.get(WS, "A1")!.undelivered!.messages[0]!;
    const delivery = { id: message.id, agentId: AGENT, workspaceId: WS, askId: "A1", text: message.text, createdAt: "", state: "held" as const, attempts: 0 };
    // When
    const reopen = store.update(WS, "A1", { status: "open" });
    await undeliveredHooks(store).held!([delivery], { reason: "agent is gone", orphaned: false });
    await reopen;
    // Then
    const ask = store.get(WS, "A1")!;
    expect(ask.status).toBe("open");
    expect(ask.undelivered?.abandoned).toBeUndefined();
    expect(awaitingDelivery(ask)).toBe(true);
  });

  it("Given an abandoned ask, When it is reopened, Then the mark is gone and its held answer shows again", async () => {
    // Given
    await heldDoneAsk();
    await service.sweepUnreachable(reach());
    // When
    await store.update(WS, "A1", { status: "open" });
    // Then
    const ask = store.get(WS, "A1")!;
    expect(ask.undelivered?.messages).toHaveLength(1);
    expect(ask.undelivered?.abandoned).toBeUndefined();
    expect(awaitingDelivery(ask)).toBe(true);
  });

  it("Given the ask is reopened while the sweep looks its owner up again, When the sweep runs, Then it is not marked and nothing is logged", async () => {
    // Given: the pick says unreachable; during the fresh lookup a side chat reopens the ask
    await heldDoneAsk();
    const lookups = { count: 0 };
    const reopening = async (): Promise<Reach> => {
      lookups.count += 1;
      if (lookups.count === 2) await store.update(WS, "A1", { status: "open" });
      return { reachable: false, reason: "archived with no restore row" };
    };
    // When
    const result = await service.sweepUnreachable(each(reopening));
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    const ask = store.get(WS, "A1")!;
    expect(ask.status).toBe("open");
    expect(ask.undelivered?.abandoned).toBeUndefined();
    expect(marks()).toEqual([]);
  });

  it("Given a held answer whose owner becomes reachable before the mark is written, When the sweep runs, Then it is not marked and nothing is logged", async () => {
    // Given: the first lookup (choosing candidates) says unreachable; the fresh lookup right before the write says reachable
    await heldDoneAsk();
    const answers: Reach[] = [{ reachable: false, reason: "archived with no restore row" }, { reachable: true }];
    // When
    const result = await service.sweepUnreachable(each(async () => answers.shift() ?? { reachable: true }));
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(awaitingDelivery(store.get(WS, "A1")!)).toBe(true);
    expect(marks()).toEqual([]);
  });

  it("Given an open ask whose owner has no Paseo record, When the sweep runs, Then the ask is done with the reason as its outcome and the close is logged", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", question);
    courier.states.set(AGENT, "archived");
    presence = async () => presenceOf("gone");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [`${WS}/A1`], abandoned: [], relisted: [] });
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
    writeFileSync(restoreList, jsonl(governorRow(AGENT, "paused", dir)));
    presence = async () => presenceOf("archived");
    const before = store.list();
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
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
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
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
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
  });

  it("Given an open ask and a held answer whose owner has no Paseo record and a restore list that does not exist, When the sweep runs, Then nothing is closed or marked and nothing is logged", async () => {
    // Given
    await heldDoneAsk();
    await service.callTool(AGENT, "ask_create", { kind: "question", title: "Which zone?" });
    presence = async () => presenceOf("gone");
    rmSync(restoreList);
    const before = store.list();
    const logged = log.length;
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.list()).toEqual(before);
    expect(log).toHaveLength(logged);
  });

  it("Given the act log throws, When the sweep marks a held answer, Then the mark stays on disk", async () => {
    // Given
    await heldDoneAsk();
    const failing = new AsksService(store, outbox, async () => WS, (entry) => {
      if (entry.verb === "clear_undelivered") throw new Error("disk full");
    }, () => {}, async () => "gone");
    // When
    const result = await failing.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [`${WS}/A1`], relisted: [] });
    expect(new AskStore(dir).get(WS, "A1")?.undelivered?.abandoned).toBeDefined();
  });

  it("Given an open ask whose owner gets a usable paused row while the close looks the owner up, When the sweep runs, Then the ask stays open and the refusal is logged", async () => {
    // Given: the sweep picks the ask (archived, no restore row); the governor writes a paused row during close()'s owner lookup
    await service.callTool(AGENT, "ask_create", question);
    presence = async () => presenceOf("archived");
    const pausing = new AsksService(store, outbox, async () => WS, (entry) => log.push(entry), () => {}, async () => {
      writeFileSync(restoreList, jsonl(governorRow(AGENT, "paused", dir)));
      return "gone";
    });
    // When
    const result = await pausing.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
    expect(log).toContainEqual(expect.objectContaining({ verb: "close", id: "A1", error: expect.stringContaining("AskOwnerReachableError") }));
  });

  it("Given the ask file cannot be written, When the sweep would mark a held answer, Then nothing is marked and the failure is logged without a count", async () => {
    // Given: a directory where the store writes its temp file makes the ask write fail
    await heldDoneAsk();
    mkdirSync(join(dir, "workspaces", `${encodeURIComponent(WS)}.json.tmp`));
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(new AskStore(dir).get(WS, "A1")?.undelivered?.abandoned).toBeUndefined();
    expect(marks()).toEqual([expect.objectContaining({ error: expect.any(String) })]);
    expect(marks()[0]?.abandoned).toBeUndefined();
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
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.list()).toEqual(before);
    expect(outbox.held(AGENT)).toHaveLength(1);
    expect(log).toHaveLength(logged);
  });

  it.each([
    ["a resumed row with no ts in the middle", (dir: string) => jsonl(governorRow("agent-9", "resumed", dir, { ts: undefined }), governorRow("agent-9", "paused", dir))],
    ["a resumed row with no sessionFile in the middle", (dir: string) => jsonl(governorRow("agent-9", "resumed", dir, { sessionFile: undefined }), governorRow("agent-9", "paused", dir))],
    ["a last line cut mid-write", (dir: string) => `${jsonl(governorRow("agent-9", "resumed", dir))}{"agentId":"agent-9","event":"pau\n`],
  ])("Given a restore list with %s, When the sweep runs over an open ask with a gone owner, an abandonable closed ask, an abandoned ask whose target is live, and an orphaned listed ask whose owner is live, Then nothing is closed, marked, relisted or cleared and no sweep line is logged", async (_name, invalid) => {
    // Given: AGENT (open ask) and agent-held (held answer) have no Paseo record; agent-back and agent-orphan are live
    const owners = { open: AGENT, held: "agent-held", back: "agent-back", orphan: "agent-orphan" };
    const presences = new Map<string, PaseoPresence>([[owners.open, presenceOf("gone")], [owners.held, presenceOf("gone")], [owners.back, presenceOf("live")], [owners.orphan, presenceOf("live")]]);
    const byAgent = () => ownerReach(async (agentId) => presences.get(agentId)!, restoreList);
    courier.states.set(AGENT, "archived");
    const at = new Date().toISOString();
    const held = (id: string) => ({ at, reason: "owner archived", messages: [{ id, text: "eu-central" }] });
    const create = async (agentId: string, patch: Parameters<AskStore["update"]>[2]) => {
      await service.callTool(agentId, "ask_create", question);
      const ask = store.list().find((ask) => ask.ownerAgentId === agentId)!;
      if (Object.keys(patch).length) await store.update(ask.workspaceId, ask.id, patch, { touch: false });
      return `${ask.workspaceId}/${ask.id}`;
    };
    const open = await create(owners.open, {});
    const markable = await create(owners.held, { status: "done", undelivered: held("m-held") });
    const relistable = await create(owners.back, { status: "done", undelivered: { ...held("m-back"), abandoned: { at, reason: "owner gone" } } });
    const clearable = await create(owners.orphan, { status: "done", orphaned: true, undelivered: held("m-orphan") });
    writeFileSync(restoreList, invalid(dir));
    const before = store.list();
    const logged = log.length;
    // When
    const result = await service.sweepUnreachable(byAgent());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.list()).toEqual(before);
    expect(log).toHaveLength(logged);

    // When: every line is a governor row again (control: the same asks are acted on)
    writeFileSync(restoreList, jsonl(governorRow("agent-9", "resumed", dir), governorRow("agent-9", "paused", dir)));
    const after = await service.sweepUnreachable(byAgent());
    // Then
    expect(after).toEqual({ closed: [open], abandoned: [markable], relisted: [relistable] });
    const [workspaceId, id] = clearable.split("/");
    expect(store.get(workspaceId!, id!)?.orphaned).toBeUndefined();
  });

  it("Given an abandoned ask with answers held for two owners, When the restore list turns invalid while the second owner is looked up for the relist, Then it is not relisted", async () => {
    // Given: answers to A1 held for AGENT and agent-2, both archived with no restore row, so the first sweep marks it
    const OTHER = "agent-2";
    const presences = new Map<string, PaseoPresence>([[AGENT, presenceOf("archived")], [OTHER, presenceOf("archived")]]);
    const tearing = { on: false };
    const byAgent = ownerReach(async (agentId) => {
      if (agentId === OTHER && tearing.on) {
        // The first owner's lookup has finished by now; a pause starts writing its row.
        await new Promise((resolve) => setTimeout(resolve, 0));
        appendFileSync(restoreList, `{"agentId":"agent-9","event":"pau`);
      }
      return presences.get(agentId)!;
    }, restoreList);
    await heldDoneAsk();
    courier.states.set(OTHER, "archived");
    outbox.enqueue({ agentId: OTHER, workspaceId: WS, askId: "A1", text: "cc the ops team" });
    await outbox.flush(OTHER);
    expect((await service.sweepUnreachable(byAgent)).abandoned).toEqual([`${WS}/A1`]);
    presences.set(AGENT, presenceOf("live"));
    presences.set(OTHER, presenceOf("live"));
    tearing.on = true;
    // When
    const result = await service.sweepUnreachable(byAgent);
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.get(WS, "A1")?.undelivered?.abandoned).toBeDefined();
    expect(log.filter((entry) => entry.verb === "relist_undelivered")).toEqual([]);

    // When: the list is whole again (control: the same ask is relisted)
    tearing.on = false;
    writeFileSync(restoreList, "");
    // Then
    expect((await service.sweepUnreachable(byAgent)).relisted).toEqual([`${WS}/A1`]);
  });

  /** Each write's setup, and which reach call of the sweep is that write's decisive (last, uncached) lookup. */
  const writes = {
    close: {
      decisiveCall: 2,
      setUp: async () => {
        await service.callTool(AGENT, "ask_create", question);
        courier.states.set(AGENT, "archived");
        presence = async () => presenceOf("archived");
      },
    },
    clear_undelivered: { decisiveCall: 2, setUp: () => heldDoneAsk() },
    relist_undelivered: {
      decisiveCall: 1,
      setUp: async () => {
        await heldDoneAsk();
        await service.sweepUnreachable(reach());
        presence = async () => presenceOf("live");
      },
    },
    clear_orphaned: {
      decisiveCall: 2,
      setUp: async () => {
        await heldDoneAsk();
        await store.update(WS, "A1", { orphaned: true }, { touch: false });
        presence = async () => presenceOf("live");
      },
    },
  };
  const appends = {
    "a paused row for the owner": (dir: string) => jsonl(governorRow(AGENT, "paused", dir)),
    "a half-written line": () => `{"agentId":"${AGENT}","event":"pau`,
  };
  /** The real reach, with `text` appended to the restore list right after its `call`-th answer returns. */
  const appendingAfter = (call: number, text: string): ReachAll => {
    const inner = reach();
    const calls = { count: 0 };
    return async (agentIds) => {
      const answer = await inner(agentIds);
      calls.count += 1;
      if (calls.count === call) appendFileSync(restoreList, text);
      return answer;
    };
  };

  it.each(Object.keys(writes).flatMap((verb) => Object.keys(appends).map((append) => [verb, append] as [keyof typeof writes, keyof typeof appends])))(
    "Given a sweep about to %s, When %s is appended to the restore list between the decisive lookup and the locked write, Then nothing is written and nothing is logged",
    async (verb, append) => {
      // Given
      const { decisiveCall, setUp } = writes[verb];
      await setUp();
      const before = store.list();
      const logged = log.length;
      // When
      const result = await service.sweepUnreachable(appendingAfter(decisiveCall, appends[append](dir)));
      // Then
      expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
      expect(store.list()).toEqual(before);
      expect(log).toHaveLength(logged);
    },
  );

  it.each(Object.keys(writes) as (keyof typeof writes)[])(
    "Given a sweep about to %s, When the restore list does not change between the decisive lookup and the locked write, Then the write happens and is logged once",
    async (verb) => {
      // Given
      const { decisiveCall, setUp } = writes[verb];
      await setUp();
      const before = store.list();
      const logged = log.length;
      // When
      await service.sweepUnreachable(appendingAfter(decisiveCall, ""));
      // Then
      expect(store.list()).not.toEqual(before);
      expect(log.slice(logged)).toEqual([expect.objectContaining({ verb, workspaceId: WS, id: "A1", by: "asks-reachability-sweep" })]);
      expect(log.slice(logged)[0]).not.toHaveProperty("error");
    },
  );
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
