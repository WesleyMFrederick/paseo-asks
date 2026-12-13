import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Outbox, type AgentState, type Courier, type WakeResult } from "../server/outbox";
import { ownerReach, type PaseoPresence, type Reach } from "../server/reachability";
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
    expect(result).toEqual({ reachable: false, reason: `restore row worktree ${gone} is gone or not a directory` });
  });

  it("Given an archived owner whose paused row names a regular file where the worktree was, When its reach is checked, Then it is unreachable", async () => {
    // Given
    const file = join(dir, "replaced-worktree");
    writeFileSync(file, "not a worktree");
    rows({ agentId: AGENT, event: "paused", cwd: file });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: `restore row worktree ${file} is gone or not a directory` });
  });

  it.each([
    ["a paused row with no cwd", { event: "paused" }],
    ["a paused row with a blank cwd", { event: "paused", cwd: " " }],
    ["a seeded row whose cwd is not a string", { event: "seeded", cwd: 42 }],
  ])("Given an archived owner whose latest row is %s, When its reach is checked, Then it is unknown", async (_name, fields) => {
    // Given
    rows({ agentId: AGENT, ...fields });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} ends in a line that is not a row` });
  });

  it("Given an archived owner with no row and a final paused row of another agent with a blank worktree, When the owner's reach is checked, Then it is unknown", async () => {
    // Given
    rows({ agentId: "agent-2", event: "paused", cwd: dir }, { agentId: "agent-2", event: "paused", cwd: "" });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} ends in a line that is not a row` });
  });

  it("Given an older resumed row and a later paused row whose agent id is the owner's padded with spaces, When the owner's reach is checked, Then it is unknown", async () => {
    // Given: the padded row is not the governor's, so it may be neither skipped as another agent's nor read as the owner's
    rows({ agentId: AGENT, event: "resumed", cwd: dir }, { agentId: ` ${AGENT} `, event: "paused", cwd: dir }, { agentId: "agent-2", event: "paused", cwd: dir });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} line 2 names ${AGENT} but is not a row` });
  });

  it("Given an older resumed row and a later \\u-escaped padded owner id row, When the owner's reach is checked, Then it is unknown", async () => {
    // Given: the raw text does not contain the id, so only the decoded, trimmed id attributes the bad row to the owner
    const escaped = ` ${AGENT.replace("a", "\\u0061")}`;
    rows({ agentId: AGENT, event: "resumed", cwd: dir });
    appendFileSync(restoreList, `{"agentId":"${escaped}","event":"paused","cwd":"${dir}"}\n${JSON.stringify({ agentId: "agent-2", event: "paused", cwd: dir })}\n`);
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} line 2 names ${AGENT} but is not a row` });
  });

  it.each([
    ["a paused row with no agent id", [{ agentId: AGENT, event: "resumed" }, { event: "paused", cwd: "/no/such/worktree" }]],
    ["a row whose agent id is blank", [{ agentId: AGENT, event: "resumed" }, { agentId: " ", event: "paused" }]],
    ["the owner's row with a whitespace event", [{ agentId: AGENT, event: " ", cwd: "/no/such/worktree" }]],
    ["the owner's row with no event", [{ agentId: AGENT, cwd: "/no/such/worktree" }]],
  ])("Given an archived owner and a restore list ending in %s, When its reach is checked, Then it is unknown", async (_name, lines) => {
    // Given
    rows(...lines);
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result.reachable).toBe("unknown");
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
    const reach = ownerReach(seen("archived"), restoreList, { isDirectory: () => true });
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

  it("Given a malformed row naming the owner with an escaped id before another agent's row, When its reach is checked, Then it is unknown", async () => {
    // Given: an older resumed row, then a bad row whose id is \\u-escaped so its raw text does not contain the id
    const escaped = AGENT.replace("a", "\\u0061");
    rows({ agentId: AGENT, event: "resumed", cwd: dir });
    appendFileSync(restoreList, `{"agentId":"${escaped}","event":" ","cwd":"${dir}"}\n${JSON.stringify({ agentId: "agent-2", event: "paused", cwd: dir })}\n`);
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} line 2 names ${AGENT} but is not a row` });
  });

  it("Given an unparsable row in the middle of the restore list, When an owner it may name is checked, Then it is unknown", async () => {
    // Given
    rows({ agentId: AGENT, event: "resumed", cwd: dir });
    appendFileSync(restoreList, `not json\n${JSON.stringify({ agentId: "agent-2", event: "paused", cwd: dir })}\n`);
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} line 2 is not a row and names no agent` });
  });

  it("Given a malformed row with a blank agent id in the middle of the restore list, When an owner it may name is checked, Then it is unknown", async () => {
    // Given
    rows({ agentId: AGENT, event: "resumed", cwd: dir }, { agentId: " ", event: "paused", cwd: dir }, { agentId: "agent-2", event: "paused", cwd: dir });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: "unknown", reason: `restore list ${restoreList} line 2 is not a row and names no agent` });
  });

  it("Given an archived owner whose paused row names a path under a regular file, When its reach is checked, Then it is unreachable", async () => {
    // Given
    const file = join(dir, "was-a-folder");
    writeFileSync(file, "a file now");
    const worktree = join(file, "worktree");
    rows({ agentId: AGENT, event: "paused", cwd: worktree });
    const reach = ownerReach(seen("archived"), restoreList);
    // When
    const result = await reach(AGENT);
    // Then
    expect(result).toEqual({ reachable: false, reason: `restore row worktree ${worktree} is gone or not a directory` });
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

  it("Given a restore list whose final line is malformed, When a gone owner and a live owner are checked, Then both are unknown", async () => {
    // Given: the list's last line is another agent's row cut mid-write
    writeFileSync(restoreList, `${JSON.stringify({ agentId: "agent-9", event: "resumed", cwd: dir })}\n{"agentId":"agent-9","event":"pau\n`);
    const torn = { reachable: "unknown", reason: `restore list ${restoreList} ends in a line that is not a row` };
    // When
    const gone = await ownerReach(seen("gone"), restoreList)(AGENT);
    const live = await ownerReach(seen("live"), restoreList)(AGENT);
    // Then
    expect(gone).toEqual(torn);
    expect(live).toEqual(torn);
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
    await service.sweepUnreachable(flaky);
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
    const result = await service.sweepUnreachable(reopening);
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
    const result = await service.sweepUnreachable(async () => answers.shift() ?? { reachable: true });
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(awaitingDelivery(store.get(WS, "A1")!)).toBe(true);
    expect(marks()).toEqual([]);
  });

  it.each([
    ["a last row with no agent id", [{ event: "paused", cwd: "/no/such/worktree" }]],
    ["a whitespace event", [{ agentId: AGENT, event: " ", cwd: "/no/such/worktree" }]],
  ])("Given a held answer and a restore list ending in %s, When the sweep runs, Then the owner is unknown and nothing is marked", async (_name, lines) => {
    // Given
    await heldDoneAsk();
    writeFileSync(restoreList, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    // When
    const result = await service.sweepUnreachable(reach());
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
    writeFileSync(restoreList, JSON.stringify({ agentId: AGENT, event: "paused", cwd: dir }) + "\n");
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

  it.each([
    ["the owner's", (dir: string) => [{ agentId: AGENT, event: "paused", cwd: dir }, { agentId: AGENT, event: "paused", cwd: "" }]],
    ["another agent's", (dir: string) => [{ agentId: "agent-2", event: "paused", cwd: dir }, { agentId: "agent-2", event: "paused", cwd: " " }]],
  ])("Given a final paused restore row with a blank worktree (%s), When the sweep runs, Then the owner's open ask stays open", async (_name, lines) => {
    // Given: the owner is archived long ago; read alone, its own rows say nothing usable
    await service.callTool(AGENT, "ask_create", question);
    courier.states.set(AGENT, "archived");
    presence = async () => presenceOf("archived");
    writeFileSync(restoreList, lines(dir).map((line) => JSON.stringify(line)).join("\n") + "\n");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect((await reach()(AGENT)).reachable).toBe("unknown");
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
    expect(log.filter((entry) => entry.verb === "close")).toEqual([]);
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
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.get(WS, "A1")?.status).toBe("in_progress");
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

  it("Given a held answer for an owner whose latest paused row names no worktree, When the sweep runs, Then it is not marked", async () => {
    // Given
    await heldDoneAsk();
    writeFileSync(restoreList, JSON.stringify({ agentId: AGENT, event: "paused" }) + "\n");
    // When
    const result = await service.sweepUnreachable(reach());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(awaitingDelivery(store.get(WS, "A1")!)).toBe(true);
    expect(marks()).toEqual([]);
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

  it("Given a restore list whose final line is malformed, When the sweep runs over an open ask with a gone owner, an abandonable closed ask, an abandoned ask whose target is live, and an orphaned listed ask whose owner is live, Then nothing is closed, marked, relisted or cleared and no sweep line is logged", async () => {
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
    const whole = JSON.stringify({ agentId: "agent-9", event: "resumed", cwd: dir });
    writeFileSync(restoreList, `${whole}\n{"agentId":"agent-9","event":"pau\n`);
    const before = store.list();
    const logged = log.length;
    // When
    const result = await service.sweepUnreachable(byAgent());
    // Then
    expect(result).toEqual({ closed: [], abandoned: [], relisted: [] });
    expect(store.list()).toEqual(before);
    expect(log).toHaveLength(logged);

    // When: the last line is whole again (control: the same asks are acted on)
    writeFileSync(restoreList, `${whole}\n`);
    const after = await service.sweepUnreachable(byAgent());
    // Then
    expect(after).toEqual({ closed: [open], abandoned: [markable], relisted: [relistable] });
    const [workspaceId, id] = clearable.split("/");
    expect(store.get(workspaceId!, id!)?.orphaned).toBeUndefined();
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
