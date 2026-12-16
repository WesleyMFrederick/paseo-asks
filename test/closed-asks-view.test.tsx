import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAsks, AsksView } from "../client/AsksView";
import { listAnswer, listAsks, type Ask } from "../shared/asks";

const host = vi.hoisted(() => ({
  rpc: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
}));

// Keep React, query state and the asks UI real; replace only the host boundary.
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable",
  Platform: { select: (options: { default: string }) => options.default },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: unknown) => (input: unknown) => host.rpc(rpc, input),
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: "Icon", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => host.toast,
}));

const WORKSPACE = "shop-api";
const SWEEP_REASON = "Owner old-agent can never hear an answer (no Paseo record); closed by the reachability sweep. Re-raise or queue the work if it is still wanted.";
const theme = { colors: {
  surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff",
  foregroundMuted: "#aaa", border: "#333", accent: "#08f", accentForeground: "#fff",
  statusWarning: "#f80", statusDanger: "#f00", statusSuccess: "#0f0",
} } as PluginTheme;

function stored(id: string, fields: Partial<Ask>): Ask {
  return {
    id, workspaceId: WORKSPACE, ownerAgentId: "owner", kind: "question", title: `Ask ${id}`,
    status: "open", actions: [], links: [],
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...fields,
  };
}

const openAsk = stored("A1", { title: "Still waiting on you" });
const swept = stored("A2", {
  ownerAgentId: "old-agent", title: "Swept away", status: "done",
  outcome: { note: SWEEP_REASON, by: "agent", at: "2026-12-02T00:00:00.000Z" },
});

let renderer: ReactTestRenderer | undefined;
let queryClient: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient = new QueryClient({ defaultOptions: {
    queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    mutations: { retry: false },
  } });
});

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  queryClient.clear();
  vi.unstubAllGlobals();
});

/** Renders the workspace Asks panel over a store, answering `asks.list` the way the server does. */
async function openPanel(store: Ask[]) {
  host.rpc.mockImplementation(async (rpc, input: { includeClosed?: boolean }) => {
    if (rpc === listAsks) return listAnswer(store, input.includeClosed);
    throw new Error("Unexpected RPC");
  });
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient },
      createElement(AsksView, { theme, compact: false, workspaceId: WORKSPACE })));
  });
  await settle();
}

/** Lets pending RPC answers land and re-render. */
async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

/** All rendered text, one string per Text node (its children joined). */
function texts(): string[] {
  return renderer!.root.findAllByType("Text" as never).map((node) => [node.props.children].flat().join(""));
}

function closedRequests() {
  return host.rpc.mock.calls.filter(([rpc, input]) => rpc === listAsks && input?.includeClosed === true);
}

describe("Closed asks view", () => {
  it("Given an ask the reachability sweep closed with a reason, When the user opens the closed asks view, Then the reason is shown", async () => {
    // Given
    await openPanel([openAsk, swept]);
    // When
    const toggle = renderer!.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "Show closed asks");
    expect(toggle, "Show closed asks button").toHaveLength(1);
    await act(async () => { toggle[0]!.props.onPress(); });
    await settle();
    // Then
    expect(closedRequests()).toEqual([[listAsks, { workspaceId: WORKSPACE, includeClosed: true }]]);
    expect(texts()).toContain("Swept away");
    expect(texts().some((text) => text.includes("by an agent") && text.includes(SWEEP_REASON))).toBe(true);
  });

  it("Given the closed asks view is not opened, When the panel renders, Then the closed ask is not shown, no closed asks are requested, and Show closed asks is offered", async () => {
    // Given
    const store = [openAsk, swept];
    // When
    await openPanel(store);
    // Then
    expect(texts()).toContain("Still waiting on you");
    expect(texts()).not.toContain("Swept away");
    expect(texts().some((text) => text.includes(SWEEP_REASON))).toBe(false);
    expect(closedRequests()).toEqual([]);
    expect(renderer!.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "Show closed asks")).toHaveLength(1);
  });

  it("Given a closed ask still listed because its answer awaits delivery, When the list renders, Then its outcome note is shown", async () => {
    // Given
    const held = stored("A3", {
      title: "Answered but not delivered", status: "done",
      outcome: { label: "Ship it", note: "Ship after the freeze.", by: "human", at: "2026-12-02T00:00:00.000Z" },
      undelivered: { at: "2026-12-02T00:00:00.000Z", reason: "agent is archived", messages: [{ id: "m1", text: "Ship it" }] },
    });
    // When
    await openPanel([held]);
    // Then
    expect(texts()).toContain("NOT DELIVERED");
    expect(texts().some((text) => text.includes("Ship it") && text.includes("Ship after the freeze."))).toBe(true);
  });

  it("Given a done ask with an undelivered held answer and no open asks, When the composer popover renders, Then it shows no open asks and omits the closed ask", async () => {
    // Given
    const held = stored("A3", {
      ownerAgentId: "owner", title: "Answered but not delivered", status: "done",
      outcome: { label: "Ship it", by: "human", at: "2026-12-02T00:00:00.000Z" },
      undelivered: { at: "2026-12-02T00:00:00.000Z", reason: "agent is archived", messages: [{ id: "m1", text: "Ship it" }] },
    });
    host.rpc.mockImplementation(async (rpc, input: { includeClosed?: boolean }) => {
      if (rpc === listAsks) return listAnswer([held], input.includeClosed);
      throw new Error("Unexpected RPC");
    });
    // When
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: queryClient },
        createElement(AgentAsks, { theme, compact: false, workspaceId: WORKSPACE, agentId: "owner" })));
    });
    await settle();
    // Then
    expect(texts()).toContain("This agent has no open asks.");
    expect(texts()).not.toContain("Answered but not delivered");
    expect(texts()).not.toContain("NOT DELIVERED");
  });

  it("Given an agent-dropped ask and an older closed ask without an outcome, When closed history renders, Then it shows who dropped the ask and makes missing metadata explicit", async () => {
    // Given
    const agentDropped = stored("A4", {
      title: "Dropped by agent", status: "dropped",
      outcome: { by: "agent", at: "2026-12-02T00:00:00.000Z" },
    });
    const legacyDropped = stored("A5", {
      title: "Legacy dropped", status: "dropped",
    });
    await openPanel([agentDropped, legacyDropped]);
    // When
    const toggle = renderer!.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "Show closed asks");
    await act(async () => { toggle[0]!.props.onPress(); });
    await settle();
    // Then
    expect(texts().some((text) => /^Dropped by an agent .+ ago$/.test(text))).toBe(true);
    expect(texts()).toContain("Dropped (who and when not recorded)");
    expect(texts()).not.toContain("Dropped");
  });

  it("Given closed history is open showing an abandoned ask, When the active list refreshes with the ask relisted, Then it appears once and refreshes closed history only on membership changes", async () => {
    // Given
    const abandoned = stored("A1", {
      title: "Relisted ask", status: "done",
      outcome: { label: "Ship it", by: "human", at: "2026-12-02T00:00:00.000Z" },
      undelivered: {
        at: "2026-12-02T00:00:00.000Z", reason: "agent is archived",
        messages: [{ id: "m1", text: "Ship it" }],
        abandoned: { at: "2026-12-03T00:00:00.000Z", reason: "owner gone" },
      },
    });
    const relisted: Ask = {
      ...abandoned,
      undelivered: { at: "2026-12-02T00:00:00.000Z", reason: "agent is archived", messages: [{ id: "m1", text: "Ship it" }] },
    };
    const store: Ask[] = [abandoned];
    await openPanel(store);
    const toggle = renderer!.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "Show closed asks");
    await act(async () => { toggle[0]!.props.onPress(); });
    await settle();
    expect(closedRequests()).toHaveLength(1);
    expect(texts()).toContain("CLOSED");
    expect(texts().filter((text) => text === "Relisted ask")).toHaveLength(1);

    // When: active list refreshes with unchanged membership
    await act(async () => { await queryClient.refetchQueries({ queryKey: ["asks", WORKSPACE], exact: true }); });
    await settle();
    // Then: no extra includeClosed request
    expect(closedRequests()).toHaveLength(1);

    // When: A1 is relisted into the active list
    store[0] = relisted;
    await act(async () => { await queryClient.refetchQueries({ queryKey: ["asks", WORKSPACE], exact: true }); });
    await settle();
    // Then: A1 appears only once (in NOT DELIVERED, not CLOSED) and closed history refreshed once
    expect(texts().filter((text) => text === "Relisted ask")).toHaveLength(1);
    expect(texts()).toContain("NOT DELIVERED");
    expect(texts()).not.toContain("CLOSED");
    expect(closedRequests()).toHaveLength(2);

    // When: active list refreshes again with the same membership
    await act(async () => { await queryClient.refetchQueries({ queryKey: ["asks", WORKSPACE], exact: true }); });
    await settle();
    // Then: still no extra includeClosed request
    expect(closedRequests()).toHaveLength(2);
  });
});
