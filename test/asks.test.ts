import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { Outbox, type AgentState, type Courier, type WakeResult } from "../server/outbox";
import { AskAlreadyClosedError, AskOwnerChangedError, AskOwnerLiveError, AsksService, AskTargetNotLiveError, type ActLogEntry, type AdminLogEntry, type OwnerState as AdminOwnerState } from "../server/service";
import { AskStore } from "../server/store";
import { undeliveredHooks } from "../server/undelivered";
import { governorVerified } from "../server/wake";
import { RunStatus, type OwnerState } from "../server/run-status";
import { firstExpanded, goToTargets, latestRelays, listAnswer, OPEN_STATUSES, pillLabel, stillListed, visibleActions, type Ask } from "../shared/asks";

class FakeCourier implements Courier {
  states = new Map<string, AgentState>();
  sent: { agentId: string; text: string; messageId: string }[] = [];
  failNext = false;
  failAlways = false;
  stateError: Error | undefined;
  wakes = new Map<string, WakeResult>();
  wakeCalls: string[] = [];
  /** While set, a wake waits for it: a resume that takes a minute. */
  wakeGate: Promise<void> | undefined;
  verified?: (agentId: string, since: string) => Promise<boolean>;
  async state(agentId: string) {
    if (this.stateError) throw this.stateError;
    return this.states.get(agentId) ?? "idle";
  }
  async send(agentId: string, text: string, messageId: string) {
    if (this.failNext || this.failAlways) {
      this.failNext = false;
      throw new Error("daemon said no");
    }
    this.sent.push({ agentId, text, messageId });
  }
  async wake(agentId: string): Promise<WakeResult> {
    this.wakeCalls.push(agentId);
    if (this.wakeGate) await this.wakeGate;
    const result = this.wakes.get(agentId) ?? { kind: "not_paused", reason: "not paused by the governor" };
    if (result.kind === "woken") this.states.set(agentId, "idle");
    return result;
  }
}

const WS = "wks_1";
const AGENT = "agent-1";

describe("asks", () => {
  let dir: string;
  let store: AskStore;
  let courier: FakeCourier;
  let outbox: Outbox;
  let service: AsksService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-"));
    store = new AskStore(dir);
    courier = new FakeCourier();
    outbox = new Outbox(dir, courier, undeliveredHooks(store));
    service = new AsksService(store, outbox, async (agentId) => (agentId === AGENT ? WS : null));
  });

  const decision = {
    kind: "decision",
    title: "Squash-only merges?",
    actions: [
      { label: "a: leave as is", kind: "resolve" },
      { label: "b: squash-only", kind: "resolve", recommended: true },
    ],
  };

  it("numbers asks per workspace and persists them", async () => {
    const first = await service.callTool(AGENT, "ask_create", decision);
    const second = await service.callTool(AGENT, "ask_create", { kind: "followup", title: "File issue for retention switch" });
    expect(first.text).toMatch(/^A1 \[in_progress\] decision/);
    expect(second.text).toMatch(/^A2 /);
    expect(new AskStore(dir).list(WS).map((ask) => ask.id)).toEqual(["A1", "A2"]);
  });

  it("rejects a decision without two options, and a call with no agent id", async () => {
    const bad = await service.callTool(AGENT, "ask_create", { kind: "decision", title: "x" });
    expect(bad.isError).toBe(true);
    expect((await service.callTool(null, "ask_create", decision)).isError).toBe(true);
  });

  it("delivers a human's choice to the owning agent once, and only after its turn ends", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    courier.states.set(AGENT, "running");
    const { ask, delivery } = await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a2", note: "and update AGENTS.md" });
    await outbox.flush();
    expect(ask.status).toBe("done");
    expect(ask.outcome).toMatchObject({ label: "b: squash-only", by: "human" });
    expect(delivery).toBe("queued");
    expect(courier.sent).toEqual([]);

    courier.states.set(AGENT, "idle");
    await outbox.flush(AGENT);
    await outbox.flush(AGENT);
    expect(courier.sent).toHaveLength(1);
    expect(courier.sent[0]!.text).toBe(`[asks] A1 (Squash-only merges?) resolved: b: squash-only. Note from the human: "and update AGENTS.md" (delivery ${courier.sent[0]!.messageId})`);
  });

  it("batches several answers into one message", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "Retention switch" });
    courier.states.set(AGENT, "running");
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await service.act({ workspaceId: WS, id: "A2", verb: "drop" });
    courier.states.set(AGENT, "idle");
    await outbox.flush();
    expect(courier.sent).toHaveLength(1);
    expect(courier.sent[0]!.text.split("\n")).toHaveLength(2);
  });

  it("a send action puts the ask in progress until the agent resolves it", async () => {
    await service.callTool(AGENT, "ask_create", {
      kind: "pr",
      title: "PR #30 ready",
      actions: [{ label: "Merge", kind: "send", prompt: "Merge PR #30 with squash" }],
    });
    const { ask } = await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    await outbox.flush();
    expect(ask.status).toBe("in_progress");
    expect(courier.sent[0]!.text).toContain("Merge PR #30 with squash");
    expect(courier.sent[0]!.text).toContain("call ask_resolve for A1");

    await service.callTool(AGENT, "ask_resolve", { id: "A1", note: "merged" });
    expect(store.get(WS, "A1")).toMatchObject({ status: "done", outcome: { by: "agent", note: "merged" } });
    expect(courier.sent).toHaveLength(1);
  });

  it("Given an open ask, When the agent closes it via ask_update as dropped or done, Then the stored ask records an agent outcome", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", decision);
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "File follow-up" });
    // When
    await service.callTool(AGENT, "ask_update", { id: "A1", status: "dropped" });
    await service.callTool(AGENT, "ask_update", { id: "A2", status: "done" });
    // Then
    expect(store.get(WS, "A1")).toMatchObject({ status: "dropped", outcome: { by: "agent", at: expect.any(String) } });
    expect(store.get(WS, "A2")).toMatchObject({ status: "done", outcome: { by: "agent", at: expect.any(String) } });
    expect(Date.parse(store.get(WS, "A1")!.outcome!.at)).not.toBeNaN();
    expect(Date.parse(store.get(WS, "A2")!.outcome!.at)).not.toBeNaN();
  });

  it("survives a restart with messages still pending", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    courier.states.set(AGENT, "running");
    await service.act({ workspaceId: WS, id: "A1", verb: "done" });
    const revived = new Outbox(dir, courier);
    courier.states.set(AGENT, "idle");
    await revived.flush();
    expect(courier.sent).toHaveLength(1);
  });

  it("retries a failed send", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    courier.failNext = true;
    await service.act({ workspaceId: WS, id: "A1", verb: "done" }); // its own flush fails
    await outbox.flush();
    expect(courier.sent).toHaveLength(1);
    expect(outbox.pending()).toHaveLength(0);
  });

  describe("an owner the governor paused", () => {
    const question = { kind: "question", title: "Which region?" };

    it("Given a paused owner that wakes, When the human picks an option, Then it is woken once and hears the answer", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", decision);
      courier.states.set(AGENT, "archived");
      courier.wakes.set(AGENT, { kind: "woken" });
      // When
      const { ask, delivery } = await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a2" });
      // Then
      expect(courier.wakeCalls).toEqual([AGENT]);
      expect(courier.sent).toHaveLength(1);
      expect(courier.sent[0]).toMatchObject({ agentId: AGENT, text: expect.stringContaining("b: squash-only") });
      expect(delivery).toBe("sent");
      expect(ask.undelivered).toBeUndefined();
      expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
    });

    it("Given a paused owner whose resume fails, When the human replies, Then the reply is held on the ask and kept in the outbox", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      courier.states.set(AGENT, "archived");
      courier.wakes.set(AGENT, { kind: "failed", reason: "resume exited 1: ResumeVerifyError: x" });
      // When
      const { ask, delivery } = await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
      // Then
      expect(courier.sent).toEqual([]);
      expect(delivery).toBe("held");
      expect(outbox.held(AGENT)).toHaveLength(1);
      expect(outbox.pending(AGENT)).toHaveLength(0);
      const stored = store.get(WS, "A1");
      expect(stored?.undelivered?.reason).toBe("resume exited 1: ResumeVerifyError: x");
      expect(stored?.undelivered?.messages).toEqual([{ id: expect.any(String), text: expect.stringContaining("eu-central") }]);
      expect(stored?.orphaned).not.toBe(true);
      expect(ask.undelivered?.reason).toBe("resume exited 1: ResumeVerifyError: x");
    });

    it("Given a failed resume, When the timer flushes and the thread later shows idle, Then nothing is sent until a later wake succeeds", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      courier.states.set(AGENT, "archived");
      courier.wakes.set(AGENT, { kind: "failed", reason: "resume exited 1: boom" });
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
      // Then: held at once and marked unverified, never retried by the timer's flush
      expect(outbox.held(AGENT)).toEqual([expect.objectContaining({ unverified: true, error: "resume exited 1: boom", attempts: 0 })]);
      await outbox.flush();
      expect(courier.wakeCalls).toHaveLength(1);

      // When: the half-resumed thread shows as idle
      courier.states.set(AGENT, "idle");
      await outbox.flush(AGENT);
      // Then: still not sent; the ask says to resume it by hand
      expect(courier.sent).toEqual([]);
      expect(store.get(WS, "A1")?.undelivered?.reason).toBe(`an earlier resume failed; run agent-governor resume ${AGENT} by hand`);

      // When: it is archived again and a wake succeeds
      courier.states.set(AGENT, "archived");
      courier.wakes.set(AGENT, { kind: "woken" });
      await outbox.flush(AGENT, { wake: true });
      // Then
      expect(courier.sent).toHaveLength(1);
      expect(courier.sent[0]!.text).toContain("eu-central");
      expect(outbox.held(AGENT)).toHaveLength(0);
      expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
    });

    it("Given an unverified held answer and a later governor `resumed` row, When the agent's flush runs, Then it is sent and the record cleared", async () => {
      // Given
      const restoreList = join(dir, "agent-hydration.jsonl");
      courier.verified = governorVerified({ restoreList, command: ["resume"] });
      await service.callTool(AGENT, "ask_create", question);
      courier.states.set(AGENT, "archived");
      courier.wakes.set(AGENT, { kind: "failed", reason: "resume exited 1: boom" });
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
      courier.states.set(AGENT, "idle");
      writeFileSync(restoreList, JSON.stringify({ ts: "2000-01-01T00:00:00.000Z", agentId: AGENT, event: "resumed" }) + "\n");
      await outbox.flush(AGENT);
      expect(courier.sent).toEqual([]); // a resumed row older than the failure proves nothing
      appendFileSync(restoreList, JSON.stringify({ ts: new Date(Date.now() + 1_000).toISOString(), agentId: AGENT, event: "resumed" }) + "\n");
      // When
      await outbox.flush(AGENT);
      // Then
      expect(courier.sent).toHaveLength(1);
      expect(courier.sent[0]!.text).toContain("eu-central");
      expect(outbox.held(AGENT)).toHaveLength(0);
      expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
    });

    it("Given a resume that takes longer than 5 s, When the human replies, Then act reports queued, repeated flushes share one, and the answer goes out once woken", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      courier.states.set(AGENT, "archived");
      courier.wakes.set(AGENT, { kind: "woken" });
      let finishWake = () => {};
      courier.wakeGate = new Promise((resolve) => (finishWake = resolve));
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        // When
        const acting = service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
        while (courier.wakeCalls.length === 0) await new Promise((resolve) => setImmediate(resolve));
        // Then: the timer would skip, and further flushes for the agent share one queued run
        expect(outbox.busy()).toBe(true);
        const next = outbox.flush(AGENT);
        expect(outbox.flush(AGENT)).toBe(next);
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await acting).delivery).toBe("queued");
        // When
        finishWake();
        await next;
        // Then
        expect(courier.wakeCalls).toEqual([AGENT]);
        expect(courier.sent).toHaveLength(1);
        expect(outbox.busy()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    for (const [label, state, wake] of [
      ["archived but not paused", "archived", { kind: "not_paused", reason: "latest restore event is resumed" }],
      ["gone", "gone", undefined],
    ] as const) {
      it(`Given an owner that is ${label}, When the human replies, Then the ask is orphaned and keeps the reply undelivered`, async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        courier.states.set(AGENT, state);
        if (wake) courier.wakes.set(AGENT, wake);
        // When
        const { ask, delivery } = await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
        await outbox.flush();
        // Then
        expect(courier.sent).toEqual([]);
        expect(delivery).toBe("held");
        const stored = store.get(WS, "A1");
        expect(stored?.orphaned).toBe(true);
        expect(stored?.undelivered?.messages).toEqual([{ id: expect.any(String), text: expect.stringContaining("eu-central") }]);
        expect(ask.undelivered?.messages).toHaveLength(1);
      });
    }

    it("Given the owner lookup throws, When the human replies, Then nothing is sent or woken and the answer stays pending with the error", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      courier.stateError = new Error("daemon down");
      // When
      const { delivery } = await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
      // Then
      expect(delivery).toBe("held");
      expect(courier.sent).toEqual([]);
      expect(courier.wakeCalls).toEqual([]);
      expect(outbox.pending(AGENT)).toEqual([expect.objectContaining({ attempts: 0, error: "owner lookup failed: daemon down" })]);
      expect(store.get(WS, "A1")?.undelivered?.reason).toBe("owner lookup failed: daemon down");

      // When
      courier.stateError = undefined;
      await outbox.flush();
      // Then
      expect(courier.sent).toHaveLength(1);
      expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
    });

    it("Given sends keep failing, When flushed 5 times, Then the answer is held (not dropped) with the error on the ask, and sent once sends work", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      courier.failAlways = true;
      // When
      const { delivery } = await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" }); // attempt 1
      for (let flush = 0; flush < 4; flush += 1) await outbox.flush();
      // Then
      expect(delivery).toBe("held");
      expect(store.get(WS, "A1")?.undelivered?.reason).toBe("daemon said no");
      expect(outbox.pending(AGENT)).toHaveLength(0);
      expect(outbox.held(AGENT)).toEqual([expect.objectContaining({ attempts: 5, error: "daemon said no" })]);

      // When
      courier.failAlways = false;
      await outbox.flush();
      // Then: the timer's flush leaves held answers alone
      expect(courier.sent).toEqual([]);
      // When
      await outbox.flush(AGENT);
      // Then
      expect(courier.sent).toHaveLength(1);
      expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
    });

    it("Given two undelivered answers on one ask, When only one is delivered, Then only that one leaves the record", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      const hooks = undeliveredHooks(store);
      const entry = (id: string) => ({ id, agentId: AGENT, workspaceId: WS, askId: "A1", text: `answer ${id}`, createdAt: "", state: "held" as const, attempts: 0 });
      await hooks.held!([entry("m1"), entry("m2")], { reason: "agent is gone", orphaned: true });
      // When
      await hooks.delivered!([entry("m1")]);
      // Then
      expect(store.get(WS, "A1")).toMatchObject({ orphaned: true, undelivered: { reason: "agent is gone", messages: [{ id: "m2", text: "answer m2" }] } });
      // When
      await hooks.delivered!([entry("m2")]);
      // Then
      expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
      expect(store.get(WS, "A1")?.orphaned).toBeUndefined();
    });

    it("Given a held answer whose ask lost its record in a crash, When the plugin restarts, Then reconcile restores it", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      courier.states.set(AGENT, "gone");
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
      await store.update(WS, "A1", { undelivered: undefined, orphaned: undefined }, { touch: false });
      // When
      await new Outbox(dir, courier, undeliveredHooks(store)).reconcile();
      // Then
      expect(store.get(WS, "A1")).toMatchObject({ orphaned: true, undelivered: { reason: "agent is gone", messages: [{ text: expect.stringContaining("eu-central") }] } });
    });

    it("Given a sent answer whose ask still shows it undelivered after a crash, When the plugin restarts, Then reconcile clears it", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", question);
      courier.states.set(AGENT, "gone");
      await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
      courier.states.set(AGENT, "idle");
      await new Outbox(dir, courier).flush(AGENT); // no hooks: the ask write is lost
      expect(store.get(WS, "A1")?.undelivered).toBeDefined();
      // When
      await new Outbox(dir, courier, undeliveredHooks(store)).reconcile();
      // Then
      expect(courier.sent).toHaveLength(1);
      expect(store.get(WS, "A1")?.undelivered).toBeUndefined();
    });

    it("Given open, closed, closed-but-undelivered and abandoned asks, When the open list is built, Then it keeps the open ones and the undelivered closed one", () => {
      // Given
      const undelivered = { at: "", reason: "agent is gone", messages: [{ id: "m1", text: "x" }] };
      // When / Then
      expect(stillListed({ status: "open" })).toBe(true);
      expect(stillListed({ status: "in_progress" })).toBe(true);
      expect(stillListed({ status: "done" })).toBe(false);
      expect(stillListed({ status: "dropped", undelivered })).toBe(true);
      expect(stillListed({ status: "done", undelivered: { ...undelivered, abandoned: { at: "", reason: "owner can never be woken" } } })).toBe(false);
    });

    describe("delivery contract: at least once, never lost silently", () => {
      const outboxFile = () => JSON.parse(readFileSync(join(dir, "outbox.json"), "utf8")) as { id: string; askId?: string; state: string }[];

      it("(a) Given a wake that never returned before the plugin died, When the plugin restarts and the owner shows idle, Then nothing is sent and the answer is held for a manual resume", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        courier.states.set(AGENT, "archived");
        courier.wakeGate = new Promise(() => {}); // the resume never returns: the process dies mid-wake
        outbox.enqueue({ agentId: AGENT, workspaceId: WS, askId: "A1", text: "[asks] A1 reply" });
        void outbox.flush(AGENT, { wake: true });
        while (courier.wakeCalls.length === 0) await new Promise((resolve) => setImmediate(resolve));
        // When
        courier.states.set(AGENT, "idle");
        const revived = new Outbox(dir, courier, undeliveredHooks(store));
        await revived.flush(AGENT);
        // Then
        expect(courier.sent).toEqual([]);
        expect(revived.held(AGENT)).toEqual([expect.objectContaining({ unverified: true, error: `an earlier resume failed; run agent-governor resume ${AGENT} by hand` })]);
      });

      it("(b) Given a human press, When the ask is written, Then its answer is already in the outbox on disk", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        courier.states.set(AGENT, "running");
        const update = store.update.bind(store);
        let queuedFirst: boolean | undefined;
        vi.spyOn(store, "update").mockImplementation(async (...args) => {
          queuedFirst ??= outboxFile().some((entry) => entry.askId === "A1");
          return update(...args);
        });
        // When
        await service.act({ workspaceId: WS, id: "A1", verb: "done" });
        // Then
        expect(queuedFirst).toBe(true);
      });

      it("(b) Given the ask write fails, When the human presses, Then the press fails and nothing is queued", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        courier.states.set(AGENT, "running");
        vi.spyOn(store, "update").mockRejectedValue(new Error("disk full"));
        // When / Then
        await expect(service.act({ workspaceId: WS, id: "A1", verb: "done" })).rejects.toThrow("disk full");
        expect(outbox.pending()).toEqual([]);
      });

      it("(c) Given a pending answer with an error whose ask lost its record, When the plugin restarts, Then reconcile records it and the closed ask stays listed", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        courier.stateError = new Error("daemon down");
        await service.act({ workspaceId: WS, id: "A1", verb: "done" });
        await store.update(WS, "A1", { undelivered: undefined }, { touch: false });
        // When
        await new Outbox(dir, courier, undeliveredHooks(store)).reconcile();
        // Then
        const ask = store.get(WS, "A1")!;
        expect(ask.undelivered?.reason).toBe("owner lookup failed: daemon down");
        expect(stillListed(ask)).toBe(true);
      });

      it("(d) Given answers pending for 3 paused owners, When the timer flushes and then the human acts on one ask, Then only that action wakes, and only its owner", async () => {
        // Given
        const owners = ["agent-1", "agent-2", "agent-3"];
        const anyOwner = new AsksService(store, outbox, async () => WS);
        for (const owner of owners) {
          await anyOwner.callTool(owner, "ask_create", question);
          courier.states.set(owner, "running");
        }
        for (const id of ["A1", "A2", "A3"]) await anyOwner.act({ workspaceId: WS, id, verb: "reply", note: "eu-central" });
        for (const owner of owners) {
          courier.states.set(owner, "archived");
          courier.wakes.set(owner, { kind: "woken" });
        }
        // When
        await outbox.flush();
        // Then
        expect(courier.wakeCalls).toEqual([]);
        expect(outbox.held().map((entry) => entry.error)).toEqual(Array(3).fill("owner is paused; it is woken on your next action on this ask"));
        // When
        const { delivery } = await anyOwner.act({ workspaceId: WS, id: "A2", verb: "reply", note: "us-east" });
        // Then
        expect(courier.wakeCalls).toEqual(["agent-2"]);
        expect(delivery).toBe("sent");
        expect(courier.sent.map((sent) => sent.agentId)).toEqual(["agent-2"]);
        expect(outbox.held().map((entry) => entry.agentId)).toEqual(["agent-1", "agent-3"]);
      });

      it("(e) Given an answer, When it is sent, Then the text carries the ask id and its delivery id", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        // When
        await service.act({ workspaceId: WS, id: "A1", verb: "done" });
        // Then
        const [entry] = outboxFile();
        expect(courier.sent[0]!.text).toBe(`[asks] A1 (Which region?) marked done by the human. (delivery ${entry!.id})`);
      });

      it("Given an ask still flagged orphaned with no undelivered record, When an answer to it is sent, Then the flag clears", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        await store.update(WS, "A1", { orphaned: true }, { touch: false });
        // When
        await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
        // Then
        expect(courier.sent).toHaveLength(1);
        expect(store.get(WS, "A1")?.orphaned).toBeUndefined();
      });

      it("(1) Given an orphaned open ask, When a side chat resolves it, Then the decision is queued for the owner and the closed ask shows it undelivered", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        await store.update(WS, "A1", { orphaned: true }, { touch: false });
        courier.states.set(AGENT, "gone");
        const sideChat = new AsksService(store, outbox, async () => WS);
        // When
        await sideChat.callTool("side-chat", "ask_resolve", { id: "A1", note: "eu-central" });
        await outbox.flush();
        // Then
        expect(outbox.held(AGENT)).toEqual([expect.objectContaining({ askId: "A1", text: expect.stringContaining("resolved in a side chat") })]);
        const ask = store.get(WS, "A1")!;
        expect(ask.status).toBe("done");
        expect(ask.undelivered?.messages).toEqual([{ id: expect.any(String), text: expect.stringContaining("Summary: eu-central") }]);
        expect(stillListed(ask)).toBe(true);
      });

      it.each([
        ["resolves", "ask_resolve", { id: "A1", note: "eu-central" }],
        ["changes the status of", "ask_update", { id: "A1", status: "dropped" }],
      ])("(2) Given a side chat that %s an ask, When the ask is written, Then the owner's message is already in the outbox on disk", async (_label, tool, args) => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        courier.states.set(AGENT, "running");
        // Checked when the store's change returns, just before it writes the workspace file.
        type Mutate = (ids: readonly string[], change: (files: unknown) => unknown) => Promise<unknown>;
        const internals = store as unknown as { mutateWorkspaces: Mutate };
        const mutate = internals.mutateWorkspaces.bind(store);
        let queuedFirst: boolean | undefined;
        vi.spyOn(internals, "mutateWorkspaces").mockImplementation((ids, change) =>
          mutate(ids, (files) => {
            const result = change(files);
            queuedFirst ??= existsSync(join(dir, "outbox.json")) && outboxFile().some((entry) => entry.askId === "A1");
            return result;
          }),
        );
        // When
        const result = await new AsksService(store, outbox, async () => WS).callTool("side-chat", tool, args);
        // Then
        expect(result.isError).toBeUndefined();
        expect(queuedFirst).toBe(true);
        expect(outbox.pending(AGENT)).toHaveLength(1);
      });

      it("Given two side chats changing an ask's status at once (open -> dropped -> open), When both updates land, Then the owner gets both notices", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        await store.update(WS, "A1", { status: "open" });
        courier.states.set(AGENT, "running");
        // When
        await Promise.all([
          new AsksService(store, outbox, async () => WS).callTool("side-chat-1", "ask_update", { id: "A1", status: "dropped" }),
          new AsksService(store, outbox, async () => WS).callTool("side-chat-2", "ask_update", { id: "A1", status: "open" }),
        ]);
        // Then
        expect(store.get(WS, "A1")?.status).toBe("open");
        expect(outbox.pending(AGENT).map((entry) => entry.text)).toEqual([
          "[asks] A1 (Which region?) marked dropped in a side chat.",
          "[asks] A1 (Which region?) marked open in a side chat.",
        ]);
      });

      it("(2) Given a side chat's ask write fails, When it resolves the ask, Then the call fails and nothing is queued", async () => {
        // Given
        await service.callTool(AGENT, "ask_create", question);
        vi.spyOn(store, "update").mockRejectedValue(new Error("disk full"));
        // When
        const result = await new AsksService(store, outbox, async () => WS).callTool("side-chat", "ask_resolve", { id: "A1" });
        // Then
        expect(result).toEqual({ text: "disk full", isError: true });
        expect(outbox.pending()).toEqual([]);
      });

      it("(4) Given a held unverified answer and a new pending one for the same idle owner, When the timer flushes, Then neither is sent until the governor verifies a resume", async () => {
        // Given
        const restoreList = join(dir, "agent-hydration.jsonl");
        courier.verified = governorVerified({ restoreList, command: ["resume"] });
        await service.callTool(AGENT, "ask_create", question);
        courier.states.set(AGENT, "archived");
        courier.wakes.set(AGENT, { kind: "failed", reason: "resume exited 1: boom" });
        await service.act({ workspaceId: WS, id: "A1", verb: "reply", note: "eu-central" });
        courier.states.set(AGENT, "idle");
        outbox.enqueue({ agentId: AGENT, workspaceId: WS, text: "[asks] B" });
        // When
        await outbox.flush();
        // Then
        expect(courier.sent).toEqual([]);
        expect(outbox.held(AGENT).map((entry) => entry.error)).toEqual(["resume exited 1: boom", `an earlier resume failed; run agent-governor resume ${AGENT} by hand`]);
        // When
        writeFileSync(restoreList, JSON.stringify({ ts: new Date(Date.now() + 1_000).toISOString(), agentId: AGENT, event: "resumed" }) + "\n");
        await outbox.flush(AGENT);
        // Then
        expect(courier.sent).toHaveLength(1);
        expect(courier.sent[0]!.text).toContain("eu-central");
        expect(courier.sent[0]!.text).toContain("[asks] B");
        expect(outbox.held(AGENT)).toEqual([]);
      });
    });
  });

  it("a human drop tells the owner and reports it sent when the owner is idle", async () => {
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "Merge OK waiting" });
    const { ask, delivery } = await service.act({ workspaceId: WS, id: "A1", verb: "drop" });
    expect(ask.status).toBe("dropped");
    expect(store.get(WS, "A1")?.status).toBe("dropped");
    expect(delivery).toBe("sent");
    expect(courier.sent).toEqual([{ agentId: AGENT, text: expect.any(String), messageId: expect.any(String) }]);
    expect(courier.sent[0]!.text).toBe(`[asks] A1 (Merge OK waiting) dropped by the human; do not pursue it. (delivery ${courier.sent[0]!.messageId})`);
  });

  it("acting on an ask that is already closed fails loudly and tells nobody again", async () => {
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "Merge OK waiting" });
    await service.act({ workspaceId: WS, id: "A1", verb: "drop", note: "first" });
    await expect(service.act({ workspaceId: WS, id: "A1", verb: "drop" })).rejects.toThrow("A1 is already dropped");
    await expect(service.act({ workspaceId: WS, id: "A1", verb: "done" })).rejects.toThrow("A1 is already dropped");
    expect(courier.sent).toHaveLength(1);
    expect(store.get(WS, "A1")?.outcome?.note).toBe("first");
  });

  it("the same id in two workspaces names two asks; a drop reaches only the owner in its workspace", async () => {
    const other = new AsksService(store, outbox, async () => "wks_2");
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "Merge OK waiting" });
    await other.callTool("agent-2", "ask_create", { kind: "followup", title: "Merge OK in tab" });
    await other.callTool("agent-2", "ask_create", { kind: "question", title: "CoS long replies?" });
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "Second here" });
    await service.act({ workspaceId: "wks_2", id: "A2", verb: "drop" });
    expect(courier.sent.map((sent) => sent.agentId)).toEqual(["agent-2"]);
    expect(store.get(WS, "A2")?.status).toBe("in_progress");
  });

  it("lists only open asks by default, and only the caller's with scope mine", async () => {
    await service.callTool(AGENT, "ask_create", decision);
    await service.callTool(AGENT, "ask_create", { kind: "question", title: "Other" });
    await service.callTool(AGENT, "ask_update", { id: "A2", status: "dropped" });
    expect((await service.callTool(AGENT, "ask_list", {})).text).toBe("A1 [in_progress] decision: Squash-only merges?");
    expect((await service.callTool(AGENT, "ask_list", { status: "all" })).text.split("\n")).toHaveLength(2);
  });

  describe("cached PR snapshot when an update changes links", () => {
    const PR_A = "https://github.com/o/r/pull/1";
    const PR_B = "https://github.com/o/r/pull/2";
    const snapshot = { number: 1, url: PR_A, state: "OPEN" as const, isDraft: false, reviewDecision: null, checks: "passing" as const, mergeable: "MERGEABLE", fetchedAt: "2026-11-08T00:00:00.000Z" };
    const withSnapshot = async () => {
      await service.callTool(AGENT, "ask_create", { ...decision, links: [{ label: "PR", url: PR_A }] });
      await store.update(WS, "A1", { pr: snapshot }, { touch: false });
    };

    it("Given a cached PR, When an update removes the PR link, Then the PR snapshot is gone", async () => {
      // Given
      await withSnapshot();
      // When
      await service.callTool(AGENT, "ask_update", { id: "A1", links: [] });
      // Then
      expect(new AskStore(dir).get(WS, "A1")?.pr).toBeUndefined();
    });

    it("Given a cached PR, When an update points the links at another PR, Then the old snapshot is gone", async () => {
      // Given
      await withSnapshot();
      // When
      await service.callTool(AGENT, "ask_update", { id: "A1", links: [{ label: "PR", url: PR_B }] });
      // Then
      expect(new AskStore(dir).get(WS, "A1")?.pr).toBeUndefined();
    });

    it("Given a cached PR, When an update keeps the same PR (other tab or review link), Then the snapshot stays", async () => {
      // Given
      await withSnapshot();
      // When
      await service.callTool(AGENT, "ask_update", { id: "A1", links: [{ label: "PR", url: `${PR_A}/files` }, { label: "Review", url: `${PR_A}#pullrequestreview-9` }] });
      // Then
      expect(new AskStore(dir).get(WS, "A1")?.pr).toEqual(snapshot);
    });
  });

  it("Given an automatically in-progress ask, When its send action is used, Then unsent actions were visible and sent actions are hidden", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", {
      kind: "followup", title: "Approve follow-up",
      actions: [{ label: "Approve", kind: "send" }, { label: "Inspect", kind: "open", url: "https://example.com" }],
    });
    const before = visibleActions(store.get(WS, "A1")!).map((action) => action.label);
    // When
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    // Then
    expect(before).toEqual(["Approve", "Inspect"]);
    expect(visibleActions(store.get(WS, "A1")!).map((action) => action.label)).toEqual(["Inspect"]);
  });

  it("Given reconciliation awaits owner state, When a human sends before it resumes, Then the send stays hidden and cannot deliver twice", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "Approve", actions: [{ label: "Approve", kind: "send" }] });
    let resume!: (state: OwnerState) => void;
    const state = new Promise<OwnerState>((resolve) => { resume = resolve; });
    const reconcile = new RunStatus(store, () => {}).reconcile(() => state);
    // When
    await service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" });
    resume("idle");
    await reconcile;
    // Then
    expect(store.get(WS, "A1")).toMatchObject({ status: "in_progress", autoStatus: true, sentAt: expect.any(String) });
    expect(visibleActions(store.get(WS, "A1")!)).toEqual([]);
    await expect(service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" })).rejects.toThrow(/already sent/);
    expect(courier.sent).toHaveLength(1);
  });

  it("Given an ask with a send action, When two sends start concurrently, Then one is applied, the other is refused, and one delivery is queued", async () => {
    // Given
    await service.callTool(AGENT, "ask_create", { kind: "followup", title: "Approve", actions: [{ label: "Approve", kind: "send" }] });
    courier.states.set(AGENT, "running");
    // When
    const results = await Promise.allSettled([
      service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" }),
      service.act({ workspaceId: WS, id: "A1", verb: "action", actionId: "a1" }),
    ]);
    // Then
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(refused.map((result) => (result.reason as Error).message)).toEqual(["A1 send action was already sent; nothing was changed or sent"]);
    expect(outbox.pending(AGENT)).toHaveLength(1);
  });

  describe("relaying asks to the agent whose chat points at them", () => {
    const OTHER_WS = "wks_2";
    const T0 = "2026-11-17T10:00:00.000Z";
    const T1 = "2026-11-17T10:05:00.000Z";
    let owner: AsksService;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(T0) });
      owner = new AsksService(store, outbox, async () => OTHER_WS);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("Given an ask in wks_2 owned by someone else, When relay is called for agent-1, Then the ask records one relay to agent-1 and its updatedAt is unchanged", async () => {
      // Given
      await owner.callTool("agent-2", "ask_create", decision);
      vi.setSystemTime(new Date(T1));
      // When
      const result = await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      // Then
      const stored = new AskStore(dir).get(OTHER_WS, "A1");
      expect(result).toEqual({ relayed: [{ workspaceId: OTHER_WS, id: "A1" }] });
      expect(stored?.relayedTo).toMatchObject([{ agentId: AGENT, at: T1 }]);
      expect(stored?.updatedAt).toBe(T0);
    });

    it("Given an ask already relayed to agent-1 and to another reader, When it is relayed to agent-1 again, Then agent-1 still has one entry, with the newer time, and the other reader keeps its own", async () => {
      // Given
      await owner.callTool("agent-2", "ask_create", decision);
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      await service.relay({ readerAgentId: "cos-2", asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      vi.setSystemTime(new Date(T1));
      // When
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      // Then
      const relayedTo = new AskStore(dir).get(OTHER_WS, "A1")?.relayedTo ?? [];
      expect(relayedTo.filter((entry) => entry.agentId === AGENT)).toMatchObject([{ agentId: AGENT, at: T1 }]);
      expect(relayedTo.filter((entry) => entry.agentId === "cos-2")).toMatchObject([{ agentId: "cos-2", at: T0 }]);
    });

    it("Given targets become ineligible before the lock runs, When relayed across workspaces, Then all stamps are refused", async () => {
      // Given
      await service.callTool(AGENT, "ask_create", decision);
      for (let i = 0; i < 3; i++) await owner.callTool("agent-2", "ask_create", decision);
      const changes = [
        store.update(OTHER_WS, "A1", { status: "done" }),
        store.update(OTHER_WS, "A2", { orphaned: true }),
        store.update(OTHER_WS, "A3", { status: "dropped" }),
      ];
      // When
      const relay = service.relay({ readerAgentId: AGENT, asks: [
        { workspaceId: WS, id: "A1" },
        ...["A1", "A2", "A3"].map((id) => ({ workspaceId: OTHER_WS, id })),
      ] });
      // Then
      await expect(relay).rejects.toThrow(/wks_2\/A1.*wks_2\/A2.*wks_2\/A3/);
      await Promise.all(changes);
      expect(new AskStore(dir).list().every((ask) => ask.relayedTo === undefined)).toBe(true);
    });

    it("Given two readers relay the same ask concurrently, When both complete, Then both persisted reader stamps remain", async () => {
      // Given
      await owner.callTool("agent-2", "ask_create", decision);
      const asks = [{ workspaceId: OTHER_WS, id: "A1" }];
      // When
      await Promise.all(["reader-one", "reader-two"].map((readerAgentId) => service.relay({ readerAgentId, asks })));
      // Then
      expect(new AskStore(dir).get(OTHER_WS, "A1")?.relayedTo?.map((entry) => entry.agentId).sort()).toEqual(["reader-one", "reader-two"]);
    });

    it("Given two relay requests four seconds apart, When selecting expanded rows, Then only the second batch expands in pointer order", async () => {
      // Given
      for (let i = 0; i < 3; i++) await owner.callTool("agent-2", "ask_create", decision);
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      vi.setSystemTime(new Date(Date.parse(T0) + 4000));
      // When
      await service.relay({ readerAgentId: AGENT, asks: ["A3", "A2"].map((id) => ({ workspaceId: OTHER_WS, id })) });
      // Then
      expect(firstExpanded(new AskStore(dir).list(), AGENT)).toEqual(["wks_2/A3", "wks_2/A2"]);
    });

    it("Given legacy relay entries without batch identities, When expanded rows are selected, Then only the newest legacy ask expands", async () => {
      // Given
      for (let i = 0; i < 2; i++) await owner.callTool("agent-2", "ask_create", decision);
      await store.update(OTHER_WS, "A1", { relayedTo: [{ agentId: AGENT, at: T0 }] });
      await store.update(OTHER_WS, "A2", { relayedTo: [{ agentId: AGENT, at: new Date(Date.parse(T0) + 1000).toISOString() }] });
      // When
      const expanded = firstExpanded(new AskStore(dir).list(), AGENT);
      // Then
      expect(expanded).toEqual(["wks_2/A2"]);
    });

    it("Given two requests in the same millisecond, When selecting expanded rows, Then the later request alone expands", async () => {
      // Given
      for (let i = 0; i < 2; i++) await owner.callTool("agent-2", "ask_create", decision);
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      // When
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A2" }] });
      // Then
      expect(firstExpanded(new AskStore(dir).list(), AGENT)).toEqual(["wks_2/A2"]);
    });

    it("Given two batches in the same millisecond, When the first new pointer resolves, Then the remaining new pointer expands instead of the older batch", async () => {
      // Given
      for (let i = 0; i < 3; i++) await owner.callTool("agent-2", "ask_create", decision);
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      await service.relay({ readerAgentId: AGENT, asks: ["A2", "A3"].map((id) => ({ workspaceId: OTHER_WS, id })) });
      // When
      await owner.callTool("agent-2", "ask_resolve", { id: "A2" });
      // Then
      expect(firstExpanded(new AskStore(dir).list(), AGENT)).toEqual(["wks_2/A3"]);
    });

    it("Given the newest batch is fully resolved and an older relay remains open, When selecting from the open list with latest relay metadata, Then nothing expands", async () => {
      // Given
      for (let i = 0; i < 3; i++) await owner.callTool("agent-2", "ask_create", decision);
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      await service.relay({ readerAgentId: AGENT, asks: ["A2", "A3"].map((id) => ({ workspaceId: OTHER_WS, id })) });
      await owner.callTool("agent-2", "ask_resolve", { id: "A2" });
      await owner.callTool("agent-2", "ask_resolve", { id: "A3" });
      // When
      const all = new AskStore(dir).list();
      const open = all.filter((ask) => OPEN_STATUSES.includes(ask.status));
      const expanded = firstExpanded(open, AGENT, latestRelays(all)[AGENT]);
      // Then
      expect(open.map((ask) => ask.id)).toEqual(["A1"]);
      expect(expanded).toEqual([]);
    });

    it("Given one existing and one missing ask, When relay is called, Then it fails naming the missing wks_2/A9 and writes nothing", async () => {
      // Given
      await owner.callTool("agent-2", "ask_create", decision);
      // When
      const relay = service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }, { workspaceId: OTHER_WS, id: "A9" }] });
      // Then
      await expect(relay).rejects.toThrow("wks_2/A9");
      expect(new AskStore(dir).get(OTHER_WS, "A1")?.relayedTo).toBeUndefined();
    });

    it("Given a payload that names one ask twice, When relay is called, Then the ask is relayed once and ranked by its first pointer", async () => {
      // Given
      for (const title of ["First pointer", "Second pointer"]) await owner.callTool("agent-2", "ask_create", { kind: "question", title });
      vi.setSystemTime(new Date(T1));
      // When
      const result = await service.relay({
        readerAgentId: AGENT,
        asks: [{ workspaceId: OTHER_WS, id: "A1" }, { workspaceId: OTHER_WS, id: "A2" }, { workspaceId: OTHER_WS, id: "A1" }],
      });
      // Then
      expect(result).toEqual({ relayed: [{ workspaceId: OTHER_WS, id: "A1" }, { workspaceId: OTHER_WS, id: "A2" }] });
      expect(store.get(OTHER_WS, "A1")?.relayedTo).toMatchObject([{ agentId: AGENT, at: T1 }]);
      expect(firstExpanded(store.list(), AGENT)).toEqual(["wks_2/A1", "wks_2/A2"]);
    });

    it("Given two asks relayed in one request and an older relay from an earlier request, When the reader's expanded rows are picked, Then they are the two new asks, first-pointed first, and not the old one", async () => {
      // Given
      for (const title of ["Old pointer", "Second pointer", "First pointer"]) await owner.callTool("agent-2", "ask_create", { kind: "question", title });
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      vi.setSystemTime(new Date(T1));
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A3" }, { workspaceId: OTHER_WS, id: "A2" }] });
      // When
      const expanded = firstExpanded(store.list(), AGENT);
      // Then
      expect(expanded).toEqual(["wks_2/A3", "wks_2/A2"]);
    });

    it("Given the only ask relayed to agent-1 is done, When the reader's expanded rows are picked, Then there are none", async () => {
      // Given
      await owner.callTool("agent-2", "ask_create", { kind: "question", title: "Which region?" });
      await service.relay({ readerAgentId: AGENT, asks: [{ workspaceId: OTHER_WS, id: "A1" }] });
      await owner.callTool("agent-2", "ask_resolve", { id: "A1" });
      // When
      const expanded = firstExpanded(store.list(), AGENT);
      // Then
      expect(expanded).toEqual([]);
    });
  });

  describe("moving or closing an ask whose owner is closed", () => {
    const OTHER_WS = "wks_2";
    const TARGET = "agent-2";
    const NEIGHBOR = "agent-3";
    const workspaces: Record<string, string> = { [AGENT]: WS, [TARGET]: OTHER_WS, [NEIGHBOR]: WS };
    let states: Map<string, AdminOwnerState>;
    let log: Mock<(entry: ActLogEntry | AdminLogEntry) => void>;
    let admin: AsksService;

    beforeEach(async () => {
      states = new Map();
      log = vi.fn();
      admin = new AsksService(store, outbox, async (agentId) => workspaces[agentId] ?? null, log, () => {}, async (agentId) => states.get(agentId) ?? "idle");
      await admin.callTool(AGENT, "ask_create", decision);
    });

    it("Given an ask whose owner is closed, When reassigned to a live agent in another workspace, Then the target has a new open copy, the old ask is dropped with a note, and the target gets one message", async () => {
      // Given
      states.set(AGENT, "closed");
      const original = store.get(WS, "A1")!;
      // When
      const { moved, from } = await admin.reassign({ workspaceId: WS, id: "A1", toAgentId: TARGET, reason: "owner session ended", by: "cos-1" });
      await outbox.flush();
      // Then
      const copy = new AskStore(dir).get(OTHER_WS, "A1");
      expect(moved).toEqual(copy);
      expect(copy).toMatchObject({ ownerAgentId: TARGET, status: "open", title: original.title, actions: original.actions });
      expect(copy?.outcome).toBeUndefined();
      expect(copy?.autoStatus).toBeUndefined();
      const old = new AskStore(dir).get(WS, "A1");
      expect(from).toEqual(old);
      expect(old?.status).toBe("dropped");
      expect(old?.outcome).toMatchObject({ by: "agent", note: `Moved to ${OTHER_WS}/A1 (owner ${AGENT} closed) by cos-1: owner session ended` });
      expect(courier.sent).toEqual([{ agentId: TARGET, text: expect.stringMatching(/^\[asks\] A1 \(Squash-only merges\?\) is now yours\. It moved from wks_1\/A1/), messageId: expect.any(String) }]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ verb: "reassign", ownerAgentId: AGENT, ownerState: "closed", movedTo: `${OTHER_WS}/A1`, before: "in_progress", after: "dropped" }));
      expect(log.mock.calls[0]![0].error).toBeUndefined();
    });

    it("Given an ask whose owner is closed, When reassigned to a live agent in the same workspace, Then the same id has the new owner and is open", async () => {
      // Given
      states.set(AGENT, "gone");
      // When
      const { moved } = await admin.reassign({ workspaceId: WS, id: "A1", toAgentId: NEIGHBOR, reason: "taking over", by: "cos-1" });
      // Then
      expect(moved.id).toBe("A1");
      expect(store.list(WS)).toHaveLength(1);
      expect(store.get(WS, "A1")).toMatchObject({ ownerAgentId: NEIGHBOR, status: "open" });
      expect(store.get(WS, "A1")?.autoStatus).toBeUndefined();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ verb: "reassign", movedTo: `${WS}/A1`, after: "open" }));
    });

    it("Given the owner is idle, When the ask is reassigned or closed, Then each throws AskOwnerLiveError and nothing in the store changed", async () => {
      // Given
      const snapshot = structuredClone(store.list());
      // When
      const reassigning = admin.reassign({ workspaceId: WS, id: "A1", toAgentId: TARGET, reason: "r", by: "cos-1" });
      await expect(reassigning).rejects.toBeInstanceOf(AskOwnerLiveError);
      const closing = admin.close({ workspaceId: WS, id: "A1", reason: "r", by: "cos-1" });
      await expect(closing).rejects.toThrow(/^AskOwnerLiveError: wks_1\/A1 owner agent-1 is idle/);
      // Then
      expect(store.list()).toEqual(snapshot);
      expect(courier.sent).toEqual([]);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log.mock.calls.map(([entry]) => entry as AdminLogEntry).map((entry) => [entry.verb, entry.ownerState, entry.error?.split(":")[0]])).toEqual([
        ["reassign", "idle", "AskOwnerLiveError"],
        ["close", "idle", "AskOwnerLiveError"],
      ]);
    });

    it("Given the owner and the target are closed, When the ask is reassigned, Then it throws AskTargetNotLiveError and nothing changed", async () => {
      // Given
      states.set(AGENT, "closed");
      states.set(TARGET, "closed");
      const snapshot = structuredClone(store.list());
      // When
      const reassigning = admin.reassign({ workspaceId: WS, id: "A1", toAgentId: TARGET, reason: "r", by: "cos-1" });
      // Then
      await expect(reassigning).rejects.toBeInstanceOf(AskTargetNotLiveError);
      expect(store.list()).toEqual(snapshot);
      expect(store.list(OTHER_WS)).toEqual([]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ verb: "reassign", toAgentId: TARGET, error: expect.stringMatching(/^AskTargetNotLiveError: /) }));
    });

    it("Given an ask whose owner is closed, When it is closed with a reason, Then it is done with the reason as an agent outcome and nobody is messaged", async () => {
      // Given
      states.set(AGENT, "closed");
      // When
      const { ask } = await admin.close({ workspaceId: WS, id: "A1", reason: "superseded by A7", by: "cos-1" });
      await outbox.flush();
      // Then
      expect(new AskStore(dir).get(WS, "A1")).toEqual(ask);
      expect(ask.status).toBe("done");
      expect(ask.outcome).toMatchObject({ by: "agent", note: "superseded by A7" });
      expect(courier.sent).toEqual([]);
      expect(outbox.pending()).toEqual([]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ verb: "close", by: "cos-1", reason: "superseded by A7", ownerState: "closed", before: "in_progress", after: "done" }));
    });

    it("Given an already-done ask, When it is closed, Then it throws AskAlreadyClosedError and logs the refusal", async () => {
      // Given
      states.set(AGENT, "closed");
      await store.update(WS, "A1", { status: "done" });
      // When
      const closing = admin.close({ workspaceId: WS, id: "A1", reason: "r", by: "cos-1" });
      // Then
      await expect(closing).rejects.toBeInstanceOf(AskAlreadyClosedError);
      expect(store.get(WS, "A1")?.outcome).toBeUndefined();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ verb: "close", before: "done", error: expect.stringMatching(/^AskAlreadyClosedError: /) }));
    });

    it("Given the human answers the ask while its closed owner is being looked up, When it is closed, Then it throws AskAlreadyClosedError and the human's answer stays", async () => {
      // Given
      const racing = new AsksService(store, outbox, async (agentId) => workspaces[agentId] ?? null, log, () => {}, async () => {
        await store.update(WS, "A1", { status: "done", outcome: { note: "eu-central", by: "human", at: new Date().toISOString() } });
        return "closed";
      });
      // When
      const closing = racing.close({ workspaceId: WS, id: "A1", reason: "owner gone", by: "cos-1" });
      // Then
      await expect(closing).rejects.toBeInstanceOf(AskAlreadyClosedError);
      expect(new AskStore(dir).get(WS, "A1")?.outcome).toMatchObject({ by: "human", note: "eu-central" });
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ verb: "close", error: expect.stringMatching(/^AskAlreadyClosedError: /) }));
    });

    it("Given the ask is reassigned while its closed owner is being looked up, When it is closed, Then it throws AskOwnerChangedError and the new owner's ask stays open", async () => {
      // Given
      const racing = new AsksService(store, outbox, async (agentId) => workspaces[agentId] ?? null, log, () => {}, async () => {
        await store.move({ workspaceId: WS, id: "A1" }, { workspaceId: WS, ownerAgentId: NEIGHBOR }, () => "taken over");
        return "closed";
      });
      // When
      const closing = racing.close({ workspaceId: WS, id: "A1", reason: "owner gone", by: "cos-1" });
      // Then
      await expect(closing).rejects.toBeInstanceOf(AskOwnerChangedError);
      const ask = new AskStore(dir).get(WS, "A1");
      expect(ask).toMatchObject({ ownerAgentId: NEIGHBOR, status: "open" });
      expect(ask?.outcome).toBeUndefined();
    });
  });
});

describe("composer pill label", () => {
  const ask = (ownerAgentId: string, status: Ask["status"]) => ({ ownerAgentId, status });

  it("counts every ask the popover lists for that agent, so an in-progress ask never shows as No asks", () => {
    expect(pillLabel([], AGENT)).toBe("No asks");
    expect(pillLabel([ask(AGENT, "in_progress")], AGENT)).toBe("Asks · 1 in progress");
    expect(pillLabel([ask(AGENT, "open"), ask(AGENT, "open"), ask(AGENT, "in_progress")], AGENT)).toBe("Asks · 2 · 1 in progress");
    expect(pillLabel([ask("someone-else", "open"), ask(AGENT, "done"), ask(AGENT, "dropped")], AGENT)).toBe("No asks");
  });

  it("Given owned and relayed open asks plus a relayed done ask, When the label is built, Then it counts owned and relayed open or in-progress asks and ignores the done one", () => {
    // Given
    const relayed = (status: Ask["status"], agentId = AGENT) => ({ ownerAgentId: "someone-else", status, relayedTo: [{ agentId, at: "2026-11-17T10:00:00.000Z" }] });
    const asks = [ask(AGENT, "open"), relayed("open"), relayed("in_progress"), relayed("done"), relayed("open", "cos-2")];
    // When
    const label = pillLabel(asks, AGENT);
    // Then
    expect(label).toBe("Asks · 2 · 1 in progress");
  });
});

describe("Go to pill targets", () => {
  const newest = { agentId: AGENT, at: "2026-11-17T10:05:00.000Z", batch: "newest" };
  const older = { agentId: AGENT, at: "2026-11-17T10:00:00.000Z", batch: "older" };
  const ask = (ownerAgentId: string, status: Ask["status"], stamp: NonNullable<Ask["relayedTo"]>[number]) =>
    ({ ownerAgentId, status, relayedTo: [stamp] });

  it("Given two owners in one relay, When choosing Go to targets, Then the owners appear in pointer order", () => {
    // Given
    const asks = [
      ask("agent-3", "in_progress", { ...newest, index: 1 }),
      ask("agent-2", "open", { ...newest, index: 0 }),
    ];
    // When
    const targets = goToTargets(asks, AGENT, latestRelays(asks)[AGENT]);
    // Then
    expect(targets).toEqual(["agent-2", "agent-3"]);
  });

  it("Given an older and a newer relay, When choosing Go to targets, Then only the newer relay's owners appear", () => {
    // Given
    const asks = [
      ask("agent-2", "open", older),
      ask("agent-3", "open", newest),
      ask("agent-4", "open", { ...newest, agentId: "other-reader" }),
    ];
    // When
    const targets = goToTargets(asks, AGENT, latestRelays(asks)[AGENT]);
    // Then
    expect(targets).toEqual(["agent-3"]);
  });

  it("Given a done ask, a duplicate owner and the reader's own ask, When choosing Go to targets, Then only the eligible owner appears once", () => {
    // Given
    const asks = [
      ask("agent-2", "done", { ...newest, index: 0 }),
      ask("agent-3", "open", { ...newest, index: 1 }),
      ask("agent-3", "in_progress", { ...newest, index: 2 }),
      ask(AGENT, "open", { ...newest, index: 3 }),
    ];
    // When
    const targets = goToTargets(asks, AGENT, latestRelays(asks)[AGENT]);
    // Then
    expect(targets).toEqual(["agent-3"]);
  });

  it("Given a closed newest relay the open list leaves out, When choosing Go to targets from the list answer, Then an older open ask does not supply a target", () => {
    // Given
    const stored = (id: string, ownerAgentId: string, status: Ask["status"], stamp: typeof newest): Ask => ({
      id, workspaceId: "w1", ownerAgentId, kind: "question", title: id, status, actions: [], links: [],
      relayedTo: [stamp], createdAt: stamp.at, updatedAt: stamp.at,
    });
    const answer = listAnswer([stored("A1", "agent-2", "open", older), stored("A2", "agent-3", "done", newest)]);
    // When
    const targets = goToTargets(answer.asks, AGENT, answer.latestRelays[AGENT]);
    // Then
    expect(answer.asks.map((ask) => ask.id)).toEqual(["A1"]);
    expect(targets).toEqual([]);
  });

  it("Given legacy relays without a batch, When choosing Go to targets, Then only owners with the newest relay time appear", () => {
    // Given
    const asks = [
      ask("agent-2", "open", { agentId: AGENT, at: older.at }),
      ask("agent-3", "open", { agentId: AGENT, at: newest.at }),
      ask("agent-4", "open", { agentId: AGENT, at: newest.at }),
    ];
    // When
    const targets = goToTargets(asks, AGENT, latestRelays(asks)[AGENT]);
    // Then
    expect(targets).toEqual(["agent-3", "agent-4"]);
  });
});
