import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { act, create, type ReactTestRenderer, type ReactTestRendererJSON } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAsks } from "../client/AsksView";
import { latestRelays, listAsks, type Ask } from "../shared/asks";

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
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));

const READER = "reader-agent";
const BODY = "The long card text the reader scrolls through.";
const theme = { colors: {
  surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff",
  foregroundMuted: "#aaa", border: "#333", accent: "#08f", accentForeground: "#fff",
  statusWarning: "#f80", statusDanger: "#f00", statusSuccess: "#0f0",
} } as PluginTheme;

// Relayed to the reader, so it starts expanded.
const decision: Ask = {
  id: "A9", workspaceId: "owner-workspace", ownerAgentId: "owner-agent",
  kind: "decision", title: "Which guards come back?", body: BODY, status: "open",
  actions: [
    { id: "a1", label: "1. Pick me", kind: "resolve", recommended: true },
    { id: "a2", label: "2. Not me", kind: "resolve" },
  ],
  links: [],
  createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
  relayedTo: [{ agentId: READER, at: "2026-11-02T00:00:00Z", batch: "latest", index: 0 }],
};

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

async function openCard(compact: boolean, ask = decision) {
  host.rpc.mockImplementation(async (rpc) => {
    if (rpc === listAsks) return { asks: [ask], latestRelays: latestRelays([ask]) };
    throw new Error("Unexpected RPC");
  });
  await queryClient.prefetchQuery({ queryKey: ["asks", "*"], queryFn: () => host.rpc(listAsks, {}) });
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient },
      createElement(AgentAsks, { theme, compact, workspaceId: "reader-workspace", agentId: READER })));
  });
}

/** Depth-first (document) order of the rendered tree: the first index at which each marker appears. */
function documentOrder(): { button: number; body: number } {
  const nodes: (ReactTestRendererJSON | string)[] = [];
  const walk = (node: ReactTestRendererJSON | ReactTestRendererJSON[] | string | null) => {
    if (node === null) return;
    if (Array.isArray(node)) return node.forEach(walk);
    nodes.push(node);
    if (typeof node !== "string") (node.children ?? []).forEach(walk);
  };
  walk(renderer!.toJSON());
  const button = nodes.findIndex((node) => typeof node !== "string" && node.type === "Pressable"
    && String(node.props.accessibilityLabel ?? "").startsWith("1. Pick me"));
  const body = nodes.findIndex((node) => typeof node === "string" && node.includes(BODY));
  expect(button, "answer button rendered").toBeGreaterThanOrEqual(0);
  expect(body, "card text rendered").toBeGreaterThanOrEqual(0);
  return { button, body };
}

describe("Decision card answer buttons", () => {
  it("Given a phone layout, when a long decision card opens, then its answer buttons come before the card text", async () => {
    // Given
    const compact = true;
    // When
    await openCard(compact);
    // Then
    const { button, body } = documentOrder();
    expect(button).toBeLessThan(body);
  });

  it("Given a desktop layout, when the card opens, then the card text comes before its answer buttons", async () => {
    // Given
    const compact = false;
    // When
    await openCard(compact);
    // Then
    const { button, body } = documentOrder();
    expect(body).toBeLessThan(button);
  });
});

describe("An answer the agent has not received", () => {
  it("Given a held answer, when its card opens, then it says in plain words that the answer is saved, before the technical reason", async () => {
    // Given
    const held: Ask = { ...decision, undelivered: { at: "2026-12-28T00:00:00Z", reason: "owner lookup failed", messages: [{ id: "m1", text: "[asks] A9 resolved: 1. Pick me." }] } };
    // When
    await openCard(false, held);
    // Then
    const shown = JSON.stringify(renderer!.toJSON());
    expect(shown).toContain("Your answer is saved, but the agent has not received it yet.");
    expect(shown.indexOf("Your answer is saved")).toBeLessThan(shown.indexOf("owner lookup failed"));
    expect(shown).not.toContain("Not delivered yet:");
  });
});
