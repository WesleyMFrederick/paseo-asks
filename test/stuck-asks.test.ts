import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { Outbox, type AgentState, type Courier, type Delivery } from "../server/outbox";
import { AsksService, type UndeliveredAsk } from "../server/service";
import { AskStore } from "../server/store";
import { undeliveredHooks } from "../server/undelivered";
import { governorVerified, governorWaker, type WakeConfig } from "../server/wake";
import { listAnswer } from "../shared/asks";

const WS = "wks_1";
const OTHER_WS = "wks_2";
const OWNER = "agent-owner";
/** Another agent in the owner's workspace. */
const PEER = "agent-peer";
const SIDE_CHAT = "agent-side-chat";
/** An agent of another workspace. */
const OUTSIDER = "agent-outsider";

const OWNER_CLOSES = [
  { how: "ask_resolve", tool: "ask_resolve", patch: {}, status: "done" },
  { how: "ask_update done", tool: "ask_update", patch: { status: "done" }, status: "done" },
  { how: "ask_update dropped", tool: "ask_update", patch: { status: "dropped" }, status: "dropped" },
] as const;

describe("stuck asks", () => {
  let dir: string;
  let restoreList: string;
  let ownerIs: AgentState;
  let stateGate: Promise<void> | undefined;
  let resume: () => Promise<number>;
  let sent: { agentId: string; text: string }[];
  let log: Record<string, unknown>[];
  let store: AskStore;
  let outbox: Outbox;
  let service: AsksService;

  const row = (event: string, ts = new Date()) => appendFileSync(restoreList, `${JSON.stringify({ agentId: OWNER, event, cwd: dir, ts: ts.toISOString() })}\n`);
  const listed = (id: string, workspaceId = WS) => listAnswer(store.list()).asks.some((ask) => ask.workspaceId === workspaceId && ask.id === id);
  const sentText = (part: string) => sent.some((message) => message.text.includes(part));
  const saved = (): Delivery[] => JSON.parse(readFileSync(join(dir, "outbox.json"), "utf8"));
  const logged = (verb: string) => log.filter((entry) => entry.verb === verb);
  const create = (workspaceId = WS, title = "Which one?") =>
    store.create({
      workspaceId, ownerAgentId: OWNER, kind: "decision", title, body: "", links: [], status: "open",
      actions: [
        { label: "Remind me", kind: "send", prompt: "Remind the human about this" },
        { label: "Pick X", kind: "resolve" },
        { label: "Merge PR", kind: "send", prompt: "Merge PR #30 with squash" },
      ],
    });
  const press = (id: string, actionId: string, note?: string, workspaceId = WS) => service.act({ workspaceId, id, verb: "action", actionId, note });
  const call = async (agentId: string, tool: string, args: Record<string, unknown>) => {
    const result = await service.callTool(agentId, tool, args);
    expect(result.isError, result.text).toBeUndefined();
    await outbox.flush();
  };
  /** Another agent closes the paused owner's ask, so the notice to the owner is held. */
  const closedByPeer = async () => {
    const { id } = await create();
    await call(PEER, "ask_resolve", { id });
    expect(listed(id)).toBe(true);
    return id;
  };
  /** The governor verified a resume, so nothing but the plugin's own choice keeps a held message back. */
  const ownerComesBack = async () => {
    // Must be later than the failed resume's start, which can be in this same millisecond.
    row("resumed", new Date(Date.now() + 1_000));
    ownerIs = "idle";
    await outbox.flush(OWNER);
  };
  const start = () => {
    store = new AskStore(dir);
    const config: WakeConfig = { restoreList, command: ["resume", "{agentId}"] };
    const courier: Courier = {
      state: async (id) => {
        await stateGate;
        return id === OWNER ? ownerIs : "idle";
      },
      send: async (agentId, text) => void sent.push({ agentId, text }),
      wake: governorWaker(config, async () => ({ code: await resume(), stdout: "", stderr: "resume check failed" })),
      verified: governorVerified(config),
    };
    outbox = new Outbox(dir, courier, undeliveredHooks(store));
    service = new AsksService(store, outbox, async (id) => (id === OUTSIDER ? OTHER_WS : WS), (entry) => void log.push({ ...entry }));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-stuck-"));
    restoreList = join(dir, "restore.jsonl");
    ownerIs = "archived";
    stateGate = undefined;
    resume = async () => 1;
    sent = [];
    log = [];
    row("paused");
    start();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  describe("the owner closes its ask", () => {
    it.each(OWNER_CLOSES)("Given a held Remind me, When the owner closes with $how, Then the ask is not listed, the message is never sent and it is logged once", async ({ tool, patch, status }) => {
      // Given
      const { id } = await create();
      expect((await press(id, "a1")).delivery).toBe("held");
      // When
      await call(OWNER, tool, { id, ...patch });
      const listedAfter = listed(id);
      await ownerComesBack();
      // Then
      expect({ listedAfter, sent, status: store.get(WS, id)!.status }).toEqual({ listedAfter: false, sent: [], status });
      expect(logged("retire_unsent")).toEqual([
        expect.objectContaining({ workspaceId: WS, id, by: OWNER, messages: [{ id: expect.any(String), kind: "reminder", text: expect.stringContaining("Remind the human about this") }] }),
      ]);
    });

    it.each(OWNER_CLOSES)("Given messages that are or may be human answers, When the owner closes with $how, Then each stays held and listed and is delivered later", async ({ tool, patch }) => {
      // Given
      const asks: Record<string, string> = {};
      const ask = async (name: string) => (asks[name] = (await create(WS, name)).id);
      await service.act({ workspaceId: WS, id: await ask("reply-ask"), verb: "reply", note: "use the blue one" });
      await press(await ask("merge-ask"), "a3");
      await press(await ask("noted-ask"), "a1", "and check the budget");
      await store.update(WS, await ask("side-resolve-ask"), { discussionAgentId: SIDE_CHAT });
      await call(SIDE_CHAT, "ask_resolve", { id: asks["side-resolve-ask"], note: "human chose eu-central" });
      await store.update(WS, await ask("side-drop-ask"), { discussionAgentId: SIDE_CHAT });
      await call(SIDE_CHAT, "ask_update", { id: asks["side-drop-ask"], status: "dropped" });
      outbox.enqueue({ agentId: OWNER, workspaceId: WS, askId: await ask("untagged-ask"), text: "old untagged text" });
      await outbox.flush();
      const texts = ["use the blue one", "Merge PR #30", "and check the budget", "human chose eu-central", "side-drop-ask) marked dropped", "old untagged text"];
      // When
      for (const id of Object.values(asks)) await call(OWNER, tool, { id, ...patch });
      // Then
      const held = outbox.held(OWNER).map((entry) => entry.text);
      expect(texts.filter((text) => !held.some((entry) => entry.includes(text)))).toEqual([]);
      expect(Object.keys(asks).filter((name) => !listed(asks[name]!))).toEqual([]);
      expect(logged("retire_unsent")).toEqual([]);
      // When
      await ownerComesBack();
      // Then
      expect(texts.filter((text) => !sentText(text))).toEqual([]);
      expect(Object.keys(asks).filter((name) => listed(asks[name]!))).toEqual([]);
    });

    it("Given a held Remind me, a held notice and a held reply on one ask, When the owner closes it, Then only the reply stays", async () => {
      // Given
      const { id } = await create();
      await press(id, "a1");
      service.notify(store.get(WS, id)!, "[asks] checks pass");
      await service.act({ workspaceId: WS, id, verb: "reply", note: "use the blue one" });
      // When
      await call(OWNER, "ask_resolve", { id });
      // Then
      expect(store.get(WS, id)!.undelivered?.messages.map((message) => message.text)).toEqual([expect.stringContaining("use the blue one")]);
      await ownerComesBack();
      expect({ messages: sent.length, reply: sentText("use the blue one"), reminder: sentText("Remind the human"), notice: sentText("checks pass") }).toEqual({ messages: 1, reply: true, reminder: false, notice: false });
      expect(listed(id)).toBe(false);
    });

    it.each([
      { who: "another agent resolves it", agentId: PEER, tool: "ask_resolve", patch: {} },
      { who: "another agent drops it", agentId: PEER, tool: "ask_update", patch: { status: "dropped" } },
      { who: "the owner updates it to open", agentId: OWNER, tool: "ask_update", patch: { status: "open" } },
    ])("Given a held Remind me, When $who, Then nothing is retired", async ({ agentId, tool, patch }) => {
      // Given
      const { id } = await create();
      await press(id, "a1");
      // When
      await call(agentId, tool, { id, ...patch });
      // Then
      expect(outbox.held(OWNER).some((entry) => entry.text.includes("Remind the human"))).toBe(true);
      expect(listed(id)).toBe(true);
      expect(logged("retire_unsent")).toEqual([]);
    });

    it("Given a wake in progress for a Remind me, When the owner resolves before the wake ends, Then the message is not sent, stays on disk as retired and is logged once", async () => {
      // Given
      let finish!: () => void;
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      resume = () => {
        started();
        return new Promise((resolve) => (finish = () => ((ownerIs = "idle"), resolve(0))));
      };
      const { id } = await create();
      const pressed = press(id, "a1");
      await running;
      // When
      await service.callTool(OWNER, "ask_resolve", { id });
      finish();
      await pressed;
      // Then
      expect(sent).toEqual([]);
      expect(listed(id)).toBe(false);
      expect(saved()).toEqual([expect.objectContaining({ state: "retired", text: expect.stringContaining("Remind the human"), retired: { at: expect.any(String), reason: expect.any(String) } })]);
      expect(logged("retire_unsent")).toHaveLength(1);
    });

    it("Given a failed resume and its Remind me retired, When the owner looks idle without a verified resume, Then a new message is still held", async () => {
      // Given
      const { id } = await create();
      await press(id, "a1");
      await call(OWNER, "ask_resolve", { id });
      ownerIs = "idle";
      // When
      outbox.enqueue({ agentId: OWNER, workspaceId: WS, text: "new message" });
      await outbox.flush(OWNER);
      // Then
      expect(sent).toEqual([]);
      await ownerComesBack();
      expect({ fresh: sentText("new message"), reminder: sentText("Remind the human") }).toEqual({ fresh: true, reminder: false });
    });

    it("Given a stop after the outbox retired a message and before the ask write, When the plugin restarts, Then the ask leaves the list", async () => {
      // Given
      const { id } = await create();
      await press(id, "a1");
      const record = store.get(WS, id)!.undelivered;
      await call(OWNER, "ask_resolve", { id });
      await store.update(WS, id, { undelivered: record });
      expect(listed(id)).toBe(true);
      // When
      start();
      await outbox.reconcile();
      // Then
      expect(listed(id)).toBe(false);
    });

    it("Given a retired message whose owner's resume failed and one without that mark, When 200 newer messages are sent, Then only the marked one is still on disk", async () => {
      // Given
      const marked = (await create()).id;
      await press(marked, "a1");
      const plain = await closedByPeer();
      await call(OWNER, "ask_resolve", { id: marked });
      await call(OWNER, "ask_resolve", { id: plain });
      expect(saved().filter((entry) => entry.state === "retired").map((entry) => entry.askId).sort()).toEqual([marked, plain].sort());
      // When
      for (let index = 0; index < 200; index++) outbox.enqueue({ agentId: PEER, workspaceId: WS, text: `message ${index}` });
      await outbox.flush(PEER);
      // Then
      expect(saved().filter((entry) => entry.state === "retired").map((entry) => entry.askId)).toEqual([marked]);
    });
  });

  describe("dismiss", () => {
    it("Given a closed ask with a held notice, When an agent of another workspace dismisses it, Then it stays unlisted and unsent after a restart and the owner's return", async () => {
      // Given
      const id = await closedByPeer();
      // When
      await service.dismiss({ workspaceId: WS, id, by: OUTSIDER, reason: "finished" });
      const afterDismiss = listed(id);
      start();
      await outbox.reconcile();
      const afterRestart = listed(id);
      await ownerComesBack();
      // Then
      expect({ afterDismiss, afterRestart, afterReturn: listed(id), sent }).toEqual({ afterDismiss: false, afterRestart: false, afterReturn: false, sent: [] });
      expect(logged("dismiss_undelivered")).toEqual([
        expect.objectContaining({ workspaceId: WS, id, by: OUTSIDER, reason: "finished", messages: [{ id: expect.any(String), kind: "notice", text: expect.stringContaining("resolved in a side chat") }] }),
      ]);
    });

    it("Given a flush is looking up the owner, When the ask is dismissed, Then the flush does not put it back on the list", async () => {
      // Given
      const id = await closedByPeer();
      let open!: () => void;
      stateGate = new Promise((resolve) => (open = resolve));
      const flushing = outbox.flush(OWNER);
      // When
      await service.dismiss({ workspaceId: WS, id, by: OUTSIDER, reason: "finished" });
      open();
      await flushing;
      // Then
      expect(listed(id)).toBe(false);
      expect(saved().map((entry) => entry.state)).toEqual(["retired"]);
    });

    it.each([
      { what: "a human pick", text: "resolved: Pick X.", hold: async (id: string) => void (await press(id, "a2")) },
      {
        what: "an untagged message",
        text: "old untagged text",
        hold: async (id: string) => {
          outbox.enqueue({ agentId: OWNER, workspaceId: WS, askId: id, text: "old untagged text" });
          await outbox.flush(OWNER);
          await store.update(WS, id, { status: "done" });
        },
      },
      {
        what: "a recorded message the outbox no longer has",
        text: "text only on the ask",
        hold: async (id: string) => {
          outbox.enqueue({ agentId: PEER, workspaceId: WS, text: "unrelated" });
          await store.update(WS, id, { status: "done", undelivered: { at: "2026-01-01T00:00:00.000Z", reason: "agent is gone", messages: [{ id: "lost-1", text: "text only on the ask" }] } });
        },
      },
    ])("Given a closed ask holding $what, When dismissed, Then it is refused with the text and nothing changes, until includeHumanAnswers is true", async ({ text, hold }) => {
      // Given
      const { id } = await create();
      await hold(id);
      const disk = () => [readFileSync(join(dir, "outbox.json"), "utf8"), readFileSync(join(dir, "workspaces", `${WS}.json`), "utf8")];
      const before = disk();
      // When
      const refused = service.dismiss({ workspaceId: WS, id, by: OUTSIDER, reason: "stale" });
      // Then
      await expect(refused).rejects.toMatchObject({ name: "HumanAnswerHeldError", message: expect.stringContaining(text) });
      expect(disk()).toEqual(before);
      expect(log.at(-1)).toMatchObject({ verb: "dismiss_undelivered", by: OUTSIDER, error: expect.stringContaining("HumanAnswerHeldError") });
      // When
      await service.dismiss({ workspaceId: WS, id, by: OUTSIDER, reason: "stale", includeHumanAnswers: true });
      // Then
      expect(listed(id)).toBe(false);
      expect(log.at(-1)).toMatchObject({ verb: "dismiss_undelivered", by: OUTSIDER, reason: "stale", messages: [{ text: expect.stringContaining(text) }] });
      expect(log.at(-1)).not.toHaveProperty("error");
    });

    it("Given an open ask, a missing ask and a closed ask with nothing undelivered, When each is dismissed, Then each is refused by name and logged", async () => {
      // Given
      const open = (await create()).id;
      await press(open, "a1");
      const closed = (await create()).id;
      await call(OWNER, "ask_resolve", { id: closed });
      const dismiss = (workspaceId: string, id: string) => service.dismiss({ workspaceId, id, by: OUTSIDER, reason: "stale", includeHumanAnswers: true });
      // When / Then
      await expect(dismiss(WS, open)).rejects.toMatchObject({ name: "AskStillOpenError" });
      await expect(dismiss(OTHER_WS, open)).rejects.toMatchObject({ name: "AskNotFoundError" });
      await expect(dismiss(WS, closed)).rejects.toMatchObject({ name: "NothingUndeliveredError" });
      expect(outbox.held(OWNER)).toHaveLength(1);
      expect(logged("dismiss_undelivered").map((entry) => String(entry.error).split(":")[0])).toEqual(["AskStillOpenError", "AskNotFoundError", "NothingUndeliveredError"]);
    });
  });

  it("Given stuck asks in two workspaces, an open one and a dismissed one, When undelivered is listed, Then only the two stuck ones are returned with their messages", async () => {
    // Given
    const noticed = await closedByPeer();
    const picked = (await create(OTHER_WS)).id;
    await press(picked, "a2", undefined, OTHER_WS);
    await press((await create()).id, "a1");
    const dismissed = await closedByPeer();
    await service.dismiss({ workspaceId: WS, id: dismissed, by: OUTSIDER, reason: "finished" });
    // When
    const { asks } = service.undelivered();
    // Then
    const card = { title: "Which one?", status: "done", ownerAgentId: OWNER, at: expect.any(String), reason: expect.any(String) };
    expect(asks.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))).toEqual([
      { ...card, workspaceId: WS, id: noticed, messages: [{ id: expect.any(String), kind: "notice", text: expect.stringContaining("resolved in a side chat") }], needsIncludeHumanAnswers: false },
      { ...card, workspaceId: OTHER_WS, id: picked, messages: [{ id: expect.any(String), kind: "answer", text: expect.stringContaining("resolved: Pick X.") }], needsIncludeHumanAnswers: true },
    ]);
  });

  describe("over HTTP, through the plugin's own factory", () => {
    let previousDir: string | undefined;
    let cleanup: (() => void | Promise<void>) | undefined;

    const post = async (route: string, body: unknown) => {
      const { port, token } = await vi.waitFor(() => JSON.parse(readFileSync(join(dir, "server.json"), "utf8")) as { port: number; token: string });
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as { asks: UndeliveredAsk[] } };
    };

    beforeEach(() => {
      previousDir = process.env.PASEO_ASKS_DIR;
      process.env.PASEO_ASKS_DIR = dir;
    });

    afterEach(async () => {
      await cleanup?.();
      cleanup = undefined;
      if (previousDir === undefined) delete process.env.PASEO_ASKS_DIR;
      else process.env.PASEO_ASKS_DIR = previousDir;
    });

    it("Given a stuck notice and a stuck human pick, When a script lists and dismisses them, Then the notice is cleared and the pick is refused", async () => {
      // Given
      const noticed = await closedByPeer();
      const picked = (await create(OTHER_WS)).id;
      await press(picked, "a2", undefined, OTHER_WS);
      const paseo = {
        agents: { ref: () => ({ status: "closed", archivedAt: "2026-01-01T00:00:00.000Z", workspaceId: WS, refresh: async () => ({}), send: async () => {} }) },
        workspaces: { list: async () => ({ entries: [] }) },
      };
      cleanup = contribute({ paseo, on() {}, before() {}, handle() {} } as unknown as PluginServerContext);
      // When
      const before = await post("/undelivered", {});
      const refused = await post("/dismiss", { workspaceId: OTHER_WS, id: picked, by: OUTSIDER, reason: "stale" });
      const cleared = await post("/dismiss", { workspaceId: WS, id: noticed, by: OUTSIDER, reason: "finished" });
      const after = await post("/undelivered", {});
      // Then
      const keys = ({ body }: { body: { asks: UndeliveredAsk[] } }) => body.asks.map((ask) => `${ask.workspaceId}/${ask.id}`).sort();
      expect(before.status).toBe(200);
      expect(keys(before)).toEqual([`${WS}/${noticed}`, `${OTHER_WS}/${picked}`]);
      expect(refused).toEqual({ status: 500, body: { error: expect.stringMatching(/^HumanAnswerHeldError: [\s\S]*resolved: Pick X\./) } });
      expect(cleared).toMatchObject({ status: 200, body: { ask: { id: noticed, status: "done" } } });
      expect(keys(after)).toEqual([`${OTHER_WS}/${picked}`]);
      const lines = readFileSync(join(dir, "act-log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(lines).toEqual([
        expect.objectContaining({ verb: "dismiss_undelivered", id: picked, error: expect.any(String) }),
        expect.objectContaining({ verb: "dismiss_undelivered", id: noticed, messages: [expect.objectContaining({ kind: "notice" })] }),
      ]);
    });
  });
});
