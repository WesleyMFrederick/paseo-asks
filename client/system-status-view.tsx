import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { listSystemReports, statusRows } from "../shared/system-report";
import { POLL_MS } from "./AsksView";

/**
 * The upstream sync's status in one workspace: each run's latest report and any open watchdog alert.
 * Passive: it only shows what the sync reported, with no buttons; the next step names the command to run.
 */
export function SystemStatusView({ theme, compact, workspaceId }: { theme: PluginTheme; compact: boolean; workspaceId: string }) {
  const list = useRpc(listSystemReports);
  const query = useQuery({
    queryKey: ["system-reports", workspaceId],
    queryFn: () => list({ workspaceId }),
    refetchInterval: POLL_MS,
  });
  const { colors } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const rows = statusRows(query.data?.reports ?? []);
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: compact ? 12 : 16, gap: 12 }}>
      {rows.length === 0 && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>
          {query.isLoading ? "Loading…" : "No upstream sync reports for this workspace yet."}
        </Text>
      )}
      {rows.map((row) => (
        <View key={row.key} style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 12, gap: 4 }}>
          <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>{row.title}</Text>
            <Text style={{ color: row.needsYou ? colors.statusWarning : colors.foregroundMuted, fontSize: 12 }}>
              {row.needsYou ? `${row.state} · needs you` : row.state}
            </Text>
          </View>
          <Text style={muted}>{row.times.join(" · ")}</Text>
          {row.stages.map((stage) => (
            <Text key={stage} style={{ color: colors.foreground, fontSize: 13 }}>
              {stage}
            </Text>
          ))}
          <Text style={{ color: row.needsYou ? colors.statusWarning : colors.foreground, fontSize: 13 }} selectable>
            {row.next}
          </Text>
          <Text style={muted}>{row.build}</Text>
          <Text style={muted} selectable>
            {row.path}
          </Text>
        </View>
      ))}
    </ScrollView>
  );
}
