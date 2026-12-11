import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ComponentType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.client";
import { listAnswer, listAsks, type Ask } from "../shared/asks";

const host = vi.hoisted(() => {
  // React Query skips `refetchInterval` when it loads without a `window` (it assumes server rendering); the app has one.
  Object.assign(globalThis, { window: globalThis });
  return { rpc: vi.fn() };
});

// Keep React, query polling and the contributed UI real; replace only the host boundary.
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable",
  Platform: { select: (options: { default: string }) => options.default },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: unknown) => (input: unknown) => host.rpc(rpc, input),
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: "Icon", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ SidebarRow: "SidebarRow" }));

const READER = "reader-agent";
const WORKSPACE = "reader-workspace";
const OTHER_WORKSPACE = "other-workspace";
const IDLE_MS = 60_000;
/**
 * Idle calls per minute before b6ac4db, when the pills polled `listAsks` without closed asks: the pill timer every
 * 8 s (60 / 8 = 7.5), the sidebar count query every 4 s (15) and an open Asks panel every 4 s (15), 37.5 in all,
 * rounded up. Any new idle poll, or a faster one, breaks it.
 */
const IDLE_CALLS_PER_MINUTE_BUDGET = 38;
/** Closed history may cost a little (more readers in `latestRelays`), never a payload that scales with it. */
const CLOSED_HISTORY_BYTES_GROWTH = 1.2;
const BODY = "Context the owner wrote so the human can decide without opening the thread. ".repeat(4);
const theme = { colors: {
  surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff",
  foregroundMuted: "#aaa", border: "#333", accent: "#08f", accentForeground: "#fff",
  statusWarning: "#f80", statusDanger: "#f00", statusSuccess: "#0f0",
} } as PluginTheme;

function stored(id: string, fields: Partial<Ask>): Ask {
  return {
    id, workspaceId: WORKSPACE, ownerAgentId: READER, kind: "question", title: `Ask ${id}`, body: BODY,
    status: "open", actions: [{ id: "yes", label: "Yes", kind: "send", prompt: "Go ahead." }], links: [],
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", ...fields,
  };
}

/**
 * 5 open asks (the reader's own, two relayed to it in the newest batch, one elsewhere, one relayed long ago to owner-b)
 * and `closed` answered ones with newer relays than owner-b's open one, so owner-b's latest relay is a closed ask.
 */
function fakeStore(closed: number): Ask[] {
  const latest = { agentId: READER, at: "2026-11-20T00:00:00.000Z", batch: "latest" };
  const open = [
    stored("O1", {}),
    stored("O2", { workspaceId: OTHER_WORKSPACE, ownerAgentId: "owner-a", relayedTo: [{ ...latest, index: 0 }] }),
    stored("O3", { workspaceId: OTHER_WORKSPACE, ownerAgentId: "owner-b", status: "in_progress", relayedTo: [{ ...latest, index: 1 }] }),
    stored("O4", { workspaceId: OTHER_WORKSPACE, ownerAgentId: "owner-a" }),
    stored("O5", { ownerAgentId: "owner-a", relayedTo: [{ agentId: "owner-b", at: "2026-09-01T00:00:00.000Z", batch: "old" }] }),
  ];
  const history = Array.from({ length: closed }, (_, i) => {
    const at = new Date(Date.parse("2026-10-01T00:00:00.000Z") + i * 60_000).toISOString();
    return stored(`C${i}`, {
      workspaceId: i % 2 ? WORKSPACE : OTHER_WORKSPACE,
      ownerAgentId: `owner-${i % 7}`,
      status: i % 3 ? "done" : "dropped",
      outcome: { label: "Yes", by: "human", at },
      relayedTo: [{ agentId: [READER, "owner-a", "owner-b"][i % 3]!, at, batch: `batch-${i}`, index: 0 }],
      createdAt: at, updatedAt: at,
    });
  });
  return [...open, ...history];
}

type Pill = Parameters<PluginClientContext["addComposerPill"]>[0];
type PillUpdate = Partial<Pill["button"]>;
type Screen = Parameters<PluginClientContext["addScreen"]>[0];
type Observer = { snapshot(input: { entries: { agent: { id: string; title: string; workspaceId: string } }[] }): void };
type Response = { rpc: string; bytes: number };

let renderer: ReactTestRenderer | undefined;
let queryClient: QueryClient;
let stop: (() => void) | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await unmountIdle();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Mounts the pills, the sidebar count and an open Asks panel, then records every RPC answer over one idle minute. */
async function idleMinute(closed: number) {
  const all = fakeStore(closed);
  const responses: Response[] = [];
  host.rpc.mockImplementation(async (rpc: { name: string }, input: { workspaceId?: string; includeClosed?: boolean }) => {
    if (rpc !== listAsks) throw new Error(`Unexpected idle RPC ${rpc.name}`);
    const answer = listAnswer(all.filter((ask) => !input.workspaceId || ask.workspaceId === input.workspaceId), input.includeClosed);
    const response = input.workspaceId ? answer : { ...answer, workspaceNames: { [WORKSPACE]: "Reader", [OTHER_WORKSPACE]: "Other" } };
    responses.push({ rpc: rpc.name, bytes: Buffer.byteLength(JSON.stringify(response)) });
    return response;
  });
  const updates = new Map<string, PillUpdate>();
  const screens = new Map<string, Screen["Component"]>();
  const openScreen = vi.fn<PluginClientContext["openScreen"]>();
  let sidebar!: ComponentType<Record<string, unknown>>;
  let panel!: ComponentType<Record<string, unknown>>;
  let observer!: Observer;
  const client = {
    addScreen: ({ id, Component }: Screen) => { screens.set(id, Component); },
    addCommandCenterItem: vi.fn(), openScreen, openPanel: vi.fn(),
    addSidebarHeaderItem: (item: { Component: typeof sidebar }) => { sidebar = item.Component; },
    addWorkspacePanel: (item: { Component: typeof panel }) => { panel = item.Component; },
    addComposerPill: (pill: Pill) => {
      const key = `${pill.id}:${pill.agentId}`;
      updates.set(key, pill.button);
      return { update: (next: PillUpdate) => updates.set(key, { ...updates.get(key), ...next }), remove: vi.fn() };
    },
    rpc: host.rpc,
    paseo: { agents: { list: async () => ({ subscription: { subscribe: (value: Observer) => { observer = value; } } }) } },
  } as unknown as PluginClientContext;

  stop = contribute(client);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
    observer.snapshot({ entries: [
      { agent: { id: READER, title: "Reader", workspaceId: WORKSPACE } },
      { agent: { id: "owner-a", title: "Owner A", workspaceId: OTHER_WORKSPACE } },
      { agent: { id: "owner-b", title: "Owner B", workspaceId: WORKSPACE } },
    ] });
    renderer = create(createElement(QueryClientProvider, { client: queryClient },
      createElement(sidebar, { theme, openScreen: vi.fn() }),
      createElement(panel, { theme, layout: { compact: false }, workspaceId: WORKSPACE })));
    await vi.advanceTimersByTimeAsync(0);
  });
  // Count only the idle minute, not the first load.
  responses.length = 0;
  for (let second = 0; second < IDLE_MS / 1000; second++) {
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  }
  const bytes = responses.reduce((sum, { bytes }) => sum + bytes, 0);
  const goTo = updates.get(`goto:${READER}`);
  return {
    calls: responses.length,
    bytes,
    asksLabel: updates.get(`asks:${READER}`)?.label,
    goTo,
    openScreen,
    screens,
    ownerBGoToVisible: updates.get("goto:owner-b")?.visible,
  };
}

describe("Idle RPC budget", () => {
  it.each([10, 1000])("Given 5 open and %i closed asks, When the client sits idle for a minute, Then requests stay within budget and Go to opens the latest relay owners", async (closed) => {
    // Given: the fake store holds `closed` answered asks.
    // When
    const idle = await idleMinute(closed);
    // Then
    expect(idle.calls, `idle calls per minute with ${closed} closed asks`).toBeLessThanOrEqual(IDLE_CALLS_PER_MINUTE_BUDGET);
    expect(idle.asksLabel).toBe("Asks · 2 · 1 in progress");
    expect(idle.goTo).toMatchObject({ visible: true, label: "Go to · 2" });
    const menu = idle.goTo?.behavior;
    if (menu?.kind !== "menu") throw new Error("Go to did not offer a choice of owners");
    expect(menu.items.map((item) => item.kind === "item" && item.title)).toEqual(["Owner A", "Owner B"]);
    // owner-b's newest relay is a closed ask, so its older open relay must not bring back a Go to pill.
    expect(idle.ownerBGoToVisible).toBe(false);

    const openAgent = vi.fn();
    for (const item of menu.items) {
      if (item.kind !== "item" || item.behavior.kind !== "action") throw new Error("Go to entry is not selectable");
      idle.openScreen.mockClear();
      await item.behavior.onPress();
      const request = idle.openScreen.mock.lastCall?.[0];
      const Screen = request && idle.screens.get(request.screenId);
      if (!Screen) throw new Error("Selecting Go to did not open a registered screen");
      await act(async () => {
        renderer!.update(createElement(Screen, {
          theme,
          host: { id: "test", label: "Test" },
          layout: { compact: false, platform: "web" },
          params: request?.params ?? {},
          navigation: { openAgent, openWorkspace: vi.fn() },
        }));
      });
    }
    expect(openAgent.mock.calls).toEqual([[{ agentId: "owner-a" }], [{ agentId: "owner-b" }]]);
  });

  it("Given 1,000 closed asks instead of 10, When the client sits idle for a minute, Then its idle response bytes do not grow with closed history", async () => {
    // Given
    const small = await idleMinute(10);
    await unmountIdle();
    // When
    const large = await idleMinute(1000);
    // Then
    expect(large.bytes, `idle bytes per minute: ${small.bytes} with 10 closed, ${large.bytes} with 1,000 closed`)
      .toBeLessThanOrEqual(small.bytes * CLOSED_HISTORY_BYTES_GROWTH);
  });
});

/** Unmounts one idle run so a second one in the same test starts clean. */
async function unmountIdle() {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  stop?.();
  stop = undefined;
  queryClient.clear();
}
