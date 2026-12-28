import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import type { Ask } from "../shared/asks";

const AGENT = "agent-1";
const WS = "wks_1";
const DO_NOT_REPEAT = "If you already acted on this answer, do not act on it again.";
const SCOPE_ENDED = "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";

type Handler = (input: unknown, context: { paseo: unknown }) => unknown;

describe("the daemon handle behind deliveries", () => {
  let dir: string;
  let previousDir: string | undefined;
  let sent: string[];
  let handlers: Map<string, Handler>;
  let cleanup: () => void | Promise<void>;

  const fakeHandle = () => {
    let closed = false;
    const whileOpen = async <T>(run: () => T): Promise<T> => {
      if (closed) throw new Error(SCOPE_ENDED);
      return run();
    };
    const paseo = {
      agents: {
        ref: () => ({
          status: "idle",
          archivedAt: null,
          workspaceId: WS,
          refresh: () => whileOpen(() => ({})),
          send: (text: string) => whileOpen(() => void sent.push(text)),
        }),
      },
      workspaces: { list: () => whileOpen(() => ({ entries: [] })) },
    };
    return { paseo, close: () => void (closed = true) };
  };

  /** Like the daemon: each call gets its own handle, dead once the handler settles. */
  const rpc = async (name: string, input: unknown): Promise<unknown> => {
    const { paseo, close } = fakeHandle();
    try {
      return await handlers.get(name)!(input, { paseo });
    } finally {
      close();
    }
  };

  const act = (actionId: string) => rpc("asks.act", { workspaceId: WS, id: "A1", verb: "action", actionId }) as Promise<{ ask: Ask; delivery: string }>;

  /** Creates ask A1 the way an agent's tool call does; returns the id of the action with this label. */
  const createAsk = async (label: string): Promise<string> => {
    const { port, token } = await vi.waitFor(() => JSON.parse(readFileSync(join(dir, "server.json"), "utf8")) as { port: number; token: string });
    const response = await fetch(`http://127.0.0.1:${port}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        agentId: AGENT,
        name: "ask_create",
        arguments: {
          kind: "decision",
          title: "Delete the old copies?",
          body: "They are unused.",
          actions: [
            { label: "1. Delete", kind: "resolve" },
            { label: "2. Keep", kind: "resolve" },
            { label: "Remind me", kind: "send", prompt: "Recap." },
          ],
        },
      }),
    });
    const result = (await response.json()) as { text: string; isError?: boolean };
    expect(result.isError, result.text).toBeFalsy();
    const id = [...result.text.matchAll(/(\S+) (?:resolve|send) "([^"]+)"/g)].find((match) => match[2] === label)?.[1];
    expect(id).toBeDefined();
    return id!;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "asks-handle-"));
    previousDir = process.env.PASEO_ASKS_DIR;
    process.env.PASEO_ASKS_DIR = dir;
    writeFileSync(join(dir, "agents.json"), JSON.stringify({ [AGENT]: WS }));
    sent = [];
    handlers = new Map();
    const server = {
      paseo: fakeHandle().paseo,
      on() {},
      before() {},
      handle: (contract: { name: string }, handler: Handler) => void handlers.set(contract.name, handler),
    };
    cleanup = contribute(server as unknown as PluginServerContext);
  });

  afterEach(async () => {
    await cleanup();
    if (previousDir === undefined) delete process.env.PASEO_ASKS_DIR;
    else process.env.PASEO_ASKS_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("Given a list call came first and has returned, When the human answers, Then the answer is sent once and nothing is left undelivered", async () => {
    // Given
    const actionId = await createAsk("1. Delete");
    await rpc("asks.list", { workspaceId: WS });
    // When
    const { ask, delivery } = await act(actionId);
    // Then
    expect({ messages: sent.length, delivery, undelivered: ask.undelivered }).toEqual({ messages: 1, delivery: "sent", undelivered: undefined });
  });

  it("Given a resolve option, When the human picks it, Then the message names the pick and says not to act on it twice", async () => {
    // Given
    const actionId = await createAsk("1. Delete");
    // When
    await act(actionId);
    // Then
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(" resolved: 1. Delete.");
    expect(sent[0]).toContain(DO_NOT_REPEAT);
  });

  it("Given a send option, When the human picks it, Then the message does not carry the do-not-repeat sentence", async () => {
    // Given
    const actionId = await createAsk("Remind me");
    // When
    await act(actionId);
    // Then
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('"Remind me": Recap..');
    expect(sent[0]).not.toContain(DO_NOT_REPEAT);
  });
});
