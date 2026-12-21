import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginButtonContentProps, PluginClientContext } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ComponentProps } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.client";
import { latestRelays, listAsks, refreshAsks, type Ask } from "../shared/asks";

const host = vi.hoisted(() => ({
  rpc: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
}));

// Keep React, query state and the contributed UI real; replace only the host boundary.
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
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView", SidebarRow: "SidebarRow" }));

const READER = "reader-agent";
const WORKSPACE = "reader-workspace";
const theme = { colors: {
  surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff",
  foregroundMuted: "#aaa", border: "#333", accent: "#08f", accentForeground: "#fff",
  statusWarning: "#f80", statusDanger: "#f00", statusSuccess: "#0f0",
} } as PluginTheme;

function ask(relayed: boolean): Ask {
  return {
    id: "A1", workspaceId: relayed ? "owner-workspace" : WORKSPACE,
    ownerAgentId: relayed ? "other-owner-agent" : READER,
    kind: "question", title: "Which direction?", body: "Choose the next direction.",
    status: "open", actions: [], links: [],
    createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
    ...(relayed ? { relayedTo: [{ agentId: READER, at: "2026-11-02T00:00:00Z", batch: "latest", index: 0 }] } : {}),
  };
}

type Pill = Parameters<PluginClientContext["addComposerPill"]>[0];
type Screen = Parameters<PluginClientContext["addScreen"]>[0];
type Observer = { snapshot(input: { entries: { agent: { id: string; title: string; workspaceId: string } }[] }): void };

let renderer: ReactTestRenderer | undefined;
let queryClient: QueryClient;
let stop: (() => void) | undefined;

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
  stop?.();
  stop = undefined;
  queryClient.clear();
  vi.unstubAllGlobals();
});

async function openPopover(item: Ask, compact: boolean) {
  host.rpc.mockImplementation(async (rpc, input) => {
    if (rpc === listAsks) return {
      asks: input.workspaceId && input.workspaceId !== item.workspaceId ? [] : [item],
      workspaceNames: { "owner-workspace": "Other workspace" },
      latestRelays: latestRelays([item]),
    };
    if (rpc === refreshAsks) return { sent: true };
    throw new Error("Unexpected RPC");
  });
  // Seed through the same RPC fixture, avoiding query notification timers during mount.
  await queryClient.prefetchQuery({
    queryKey: ["asks", "*"], queryFn: () => host.rpc(listAsks, {}),
  });
  const pills: Pill[] = [];
  const screens: Screen[] = [];
  let observer!: Observer;
  const events: unknown[] = [];
  const close = vi.fn(() => events.push("close"));
  const openScreen = vi.fn((request) => events.push(request));
  const openPanel = vi.fn((id, context) => events.push({ panel: id, context }));
  const client = {
    addWorkspacePanel: vi.fn(), addSidebarHeaderItem: vi.fn(), addCommandCenterItem: vi.fn(),
    addScreen: (screen: Screen) => screens.push(screen),
    addComposerPill: (pill: Pill) => {
      pills.push(pill);
      return { update: vi.fn(), remove: vi.fn() };
    },
    openScreen, openPanel, rpc: host.rpc,
    paseo: { agents: { list: async () => ({
      subscription: { subscribe: (value: Observer) => { observer = value; } },
    }) } },
  } as unknown as PluginClientContext;
  stop = contribute(client);
  await Promise.resolve();
  observer.snapshot({ entries: [{ agent: { id: READER, title: "Reader", workspaceId: WORKSPACE } }] });
  const behavior = pills.find((pill) => pill.id === "asks")?.button.behavior;
  if (behavior?.kind !== "popover") throw new Error("Asks composer pill did not provide a popover");
  // Popovers deliberately have no navigation object: the host only gives screens navigation.
  const props = {
    theme, layout: { compact }, context: "agent", workspaceId: WORKSPACE, agentId: READER, close,
  } as PluginButtonContentProps;
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient },
      createElement(behavior.Content, props)));
  });
  return { events, openScreen, openPanel, screens };
}

function buttons(label: string) {
  return renderer!.root.findAll((node) =>
    node.type === "Pressable" && node.props.accessibilityLabel === label);
}

async function press(label: string) {
  const matches = buttons(label);
  expect(matches, `reachable button: ${label}`).toHaveLength(1);
  expect(matches[0].props.disabled).not.toBe(true);
  await act(async () => { matches[0].props.onPress(); });
}

describe("Asks composer popover Open chat", () => {
  it.each([
    { relayed: true, compact: false, name: "a cross-workspace relay on desktop" },
    { relayed: true, compact: true, name: "a cross-workspace relay on mobile" },
    { relayed: false, compact: false, name: "the reader's own ask on desktop" },
    { relayed: false, compact: true, name: "the reader's own ask on mobile" },
  ])("closes the popover before opening the ask owner's thread for $name", async ({ relayed, compact }) => {
    const item = ask(relayed);
    const { events, openScreen, openPanel, screens } = await openPopover(item, compact);
    if (!relayed) await press("A1: Which direction?");
    else expect(renderer!.root.findAllByType("Text").some((node) => node.props.children === "Other workspace")).toBe(true);

    await press("Open chat");

    expect(events).toEqual(["close", { screenId: "goto", params: { agentId: item.ownerAgentId } }]);
    expect(openPanel).not.toHaveBeenCalled();
    expect(openScreen).toHaveBeenCalledTimes(1);
    const screen = screens.find((entry) => entry.id === "goto");
    if (!screen) throw new Error("Go to screen was not contributed");
    const openAgent = vi.fn();
    await act(async () => {
      renderer!.update(createElement(screen.Component, {
        theme, layout: { compact }, params: openScreen.mock.calls[0][0].params,
        navigation: { openAgent },
      } as ComponentProps<typeof screen.Component>));
    });
    expect(openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: item.ownerAgentId });
  });

  it("still closes before opening the wide panel", async () => {
    const { events, openScreen } = await openPopover(ask(true), false);
    await press("Open wide");
    expect(events).toEqual(["close", { panel: "asks", context: { workspaceId: WORKSPACE, agentId: READER } }]);
    expect(openScreen).not.toHaveBeenCalled();
  });

  it("keeps refresh reachable on compact layouts without offering the wide panel", async () => {
    const { events } = await openPopover(ask(true), true);
    expect(buttons("Open wide")).toHaveLength(0);
    await press("Refresh asks");
    await vi.waitFor(() => expect(host.toast.show).toHaveBeenCalledWith("Asked the agent to update its asks."));
    expect(host.rpc).toHaveBeenCalledWith(refreshAsks, { agentId: READER });
    expect(events).toEqual([]);
  });
});
