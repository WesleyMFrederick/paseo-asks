import type {
  PluginButtonBehavior,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { Text } from "react-native";
import { AgentAsks, AsksView, POLL_MS, useAsks } from "./client/AsksView";
import { goToTargets, listAsks, pillLabel } from "./shared/asks";

function WorkspacePanel({ theme, layout, workspaceId, navigation }: PluginWorkspacePanelProps) {
  return (
    <AsksView
      theme={theme}
      compact={layout.compact}
      workspaceId={workspaceId}
      openAgent={navigation ? (agentId) => navigation.openAgent({ agentId }) : undefined}
    />
  );
}

function GlobalScreen({ theme, layout, navigation }: PluginScreenProps) {
  return (
    <AsksView
      theme={theme}
      compact={layout.compact}
      openAgent={navigation ? (agentId) => navigation.openAgent({ agentId }) : undefined}
    />
  );
}

function GoToScreen({ theme, navigation, params }: PluginScreenProps) {
  const { agentId } = params;
  const opened = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!navigation || !agentId || opened.current === agentId) return;
    opened.current = agentId;
    navigation.openAgent({ agentId });
  }, [agentId, navigation]);

  return (
    <Text style={{ color: theme.colors.foregroundMuted }}>
      {navigation ? "Opening thread…" : "This Paseo version cannot open threads from add-ons."}
    </Text>
  );
}

function SidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const asks = useAsks();
  const waiting = asks.data?.asks.filter((ask) => ask.status === "open").length ?? 0;
  return (
    <SidebarRow
      icon="Inbox"
      active={currentScreen?.screenId === "asks"}
      onPress={() => openScreen({ screenId: "asks" })}
      trailing={waiting > 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{waiting}</Text> : undefined}
    />
  );
}

/**
 * The pill's popover. Paseo caps plugin popovers at 420 wide, so on wide layouts it offers the Asks panel, which has the room.
 * Popovers get no navigation, so Open chat closes it and goes through the `goto` screen.
 */
function pillPopover(client: PluginClientContext) {
  return function PillPopover({ theme, layout, workspaceId, close, ...context }: PluginButtonContentProps) {
    if (context.context !== "agent") return null;
    const openWide = () => {
      close();
      client.openPanel("asks", { workspaceId, agentId: context.agentId });
    };
    const openAgent = (agentId: string) => {
      close();
      client.openScreen({ screenId: "goto", params: { agentId } });
    };
    return (
      <AgentAsks
        theme={theme}
        compact={layout.compact}
        workspaceId={workspaceId}
        agentId={context.agentId}
        onOpenWide={layout.compact ? undefined : openWide}
        openAgent={openAgent}
      />
    );
  };
}

/** The per-agent composer pills: relay destinations and the ask list. */
function contributePills(client: PluginClientContext): () => void {
  const pills = new Map<string, PluginButtonRegistration>();
  const goToPills = new Map<string, PluginButtonRegistration>();
  const agentTitles = new Map<string, string | null>();
  const lifetime = new AbortController();
  const PillPopover = pillPopover(client);
  const goTo = (agentId: string): PluginButtonBehavior => ({
    kind: "action",
    onPress: () => client.openScreen({ screenId: "goto", params: { agentId } }),
  });
  const titleOrShortId = (agentId: string) => agentTitles.get(agentId) ?? agentId.slice(0, 8);

  const register = (agent: { id: string; title: string | null; workspaceId?: string | null }) => {
    if (lifetime.signal.aborted) return;
    agentTitles.set(agent.id, agent.title);
    if (!agent.workspaceId || pills.has(agent.id)) return;
    const { id: agentId, workspaceId } = agent;
    goToPills.set(
      agentId,
      client.addComposerPill({
        id: "goto",
        workspaceId,
        agentId,
        button: { title: "Go to thread", icon: "ArrowUpRight", visible: false, behavior: { kind: "menu", items: [] } },
      }),
    );
    pills.set(
      agentId,
      client.addComposerPill({
        id: "asks",
        workspaceId,
        agentId,
        button: { title: "Asks", icon: "Inbox", label: pillLabel([], agentId), behavior: { kind: "popover", Content: PillPopover } },
      }),
    );
  };
  const drop = (agentId: string) => {
    pills.get(agentId)?.remove();
    pills.delete(agentId);
    goToPills.get(agentId)?.remove();
    goToPills.delete(agentId);
    agentTitles.delete(agentId);
  };

  const refreshCounts = async () => {
    // Open asks only: the server's latestRelays already counts closed asks, so idle polls never carry closed history.
    const { asks, latestRelays } = await client.rpc(listAsks, {});
    for (const [agentId, pill] of pills) pill.update({ label: pillLabel(asks, agentId) });
    for (const [agentId, pill] of goToPills) {
      const targets = goToTargets(asks, agentId, latestRelays?.[agentId]);
      const [target] = targets;
      if (target === undefined) {
        pill.update({ visible: false });
      } else if (targets.length === 1) {
        pill.update({ visible: true, label: `Go to ${titleOrShortId(target)}`, behavior: goTo(target) });
      } else {
        pill.update({
          visible: true,
          label: `Go to · ${targets.length}`,
          behavior: {
            kind: "menu",
            items: targets.map((id) => ({ kind: "item", id, title: titleOrShortId(id), behavior: goTo(id) })),
          },
        });
      }
    }
  };
  const timer = setInterval(() => void refreshCounts().catch(() => undefined), POLL_MS * 2);

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          for (const agentId of [...pills.keys()]) drop(agentId);
          agentTitles.clear();
          for (const { agent } of entries) register(agent);
          void refreshCounts().catch(() => undefined);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") return register(update.agent);
          drop(update.agentId);
        },
      });
      return undefined;
    })
    .catch((error) => {
      if (!lifetime.signal.aborted) console.error("[asks] agent observation failed", error);
    });

  return () => {
    lifetime.abort();
    clearInterval(timer);
    for (const agentId of [...pills.keys()]) drop(agentId);
  };
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({ id: "asks", title: "Asks", icon: "Inbox", context: "workspace", Component: WorkspacePanel });
  client.addScreen({ id: "asks", title: "Asks", Component: GlobalScreen });
  client.addScreen({ id: "goto", title: "Go to", Component: GoToScreen });
  client.addSidebarHeaderItem({ id: "asks", title: "Asks", Component: SidebarItem });
  client.addCommandCenterItem({
    id: "open-asks",
    title: "Open asks for this workspace",
    icon: "Inbox",
    context: "workspace",
    keywords: ["asks", "decisions", "inbox"],
    onSelect: ({ openPanel }) => openPanel("asks"),
  });
  client.addCommandCenterItem({
    id: "open-all-asks",
    title: "Open asks across workspaces",
    icon: "Inbox",
    context: "global",
    keywords: ["asks", "decisions", "inbox"],
    onSelect: ({ openScreen }) => openScreen({ screenId: "asks" }),
  });
  return contributePills(client);
}
