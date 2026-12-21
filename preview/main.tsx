import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { ScrollView, Text, View } from "react-native";
import { AgentAsks, AsksView } from "../client/AsksView";
import { pillLabel } from "../shared/asks";
import { asks } from "./fixtures";

const theme = {
  colors: {
    surface0: "#121316",
    surface1: "#1a1c20",
    surface2: "#24272c",
    border: "#2e3238",
    foreground: "#e8e9eb",
    foregroundMuted: "#8b9099",
    accent: "#7c8cff",
    accentForeground: "#0d0f1a",
    statusSuccess: "#4cc38a",
    statusWarning: "#e5a54b",
    statusDanger: "#ef6a6a",
  },
};

function Frame(props: { id: string; title: string; width: number; height: number; children: React.ReactNode }) {
  return (
    <View testID={props.id} style={{ width: props.width, height: props.height, borderRadius: 12, overflow: "hidden", borderWidth: 1, borderColor: theme.colors.border }}>
      <View style={{ paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{props.title}</Text>
      </View>
      <View style={{ flex: 1 }}>{props.children}</View>
    </View>
  );
}

/** Paseo's PluginPopoverSurface: a MenuSurface with minWidth 280, maxWidth 420, maxHeight 440, scrollable (Paseo.app web bundle). */
function HostPopover(props: { children: React.ReactNode }) {
  return (
    <View testID="popover" style={{ minWidth: 280, maxWidth: 420, maxHeight: 440, overflow: "scroll" as never, padding: 8, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>
      {props.children}
    </View>
  );
}

/** Wide pill: Open wide closes the popover and shows the Asks panel, as client.openPanel does in Paseo. Phone pill: no Open wide. */
function WidePill() {
  const [wide, setWide] = React.useState(false);
  if (wide)
    return (
      <Frame id="panel-wide" title="Asks · shop-api (opened wide)" width={900} height={620}>
        <AsksView theme={theme} compact={false} workspaceId="api" openAgent={() => {}} />
      </Frame>
    );
  return (
    <HostPopover>
      <AgentAsks theme={theme} compact={false} workspaceId="api" agentId="main" onOpenWide={() => setWide(true)} />
    </HostPopover>
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient()}>
    <Frame id="panel" title="Asks · shop-api" width={620} height={620}>
      <AsksView theme={theme} compact={false} workspaceId="api" openAgent={() => {}} />
    </Frame>
    <Frame id="phone" title="Asks" width={390} height={720}>
      <AsksView theme={theme} compact openAgent={() => {}} />
    </Frame>
    <WidePill />
    <Frame id="phone-pill" title="Asks (phone pill sheet)" width={390} height={520}>
      <AgentAsks theme={theme} compact workspaceId="api" agentId="main" />
    </Frame>
    {/* A chief-of-staff chat that owns no asks: its pill lists asks relayed from other workspaces, newest relay open first. */}
    <Frame id="cos-phone-pill" title={`CoS pill "${pillLabel(asks, "cos")}" (phone sheet)`} width={390} height={640}>
      <AgentAsks theme={theme} compact workspaceId="cos-ws" agentId="cos" />
    </Frame>
    {/* A decision card at the 200-word limit relayed to a phone reader: its answers must show without scrolling (W1651). */}
    <Frame id="phone-long-card" title="Asks (phone sheet, long decision card)" width={390} height={844}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 8 }}>
        <AgentAsks theme={theme} compact workspaceId="phone-reader-ws" agentId="phone-reader" />
      </ScrollView>
    </Frame>
    <Frame id="desktop-long-card" title="Asks (desktop popover, long decision card)" width={420} height={844}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 8 }}>
        <AgentAsks theme={theme} compact={false} workspaceId="phone-reader-ws" agentId="phone-reader" />
      </ScrollView>
    </Frame>
    {/* The desktop composer-pill popover since upstream Paseo #12088: a raw canvas, 420 wide and capped at 440 tall with
        overflow hidden, and no host scroll wrapper. The long decision card outgrows it, so AgentAsks must scroll itself
        to reach its answer buttons (test:popover). */}
    <View testID="desktop-popover-bounded" style={{ width: 420, maxHeight: 440, overflow: "hidden", borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>
      <AgentAsks theme={theme} compact={false} workspaceId="phone-reader-ws" agentId="phone-reader" onOpenWide={() => {}} />
    </View>
  </QueryClientProvider>,
);
