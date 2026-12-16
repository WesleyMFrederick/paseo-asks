import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { actOnAsk, awaitingDelivery, discussAsk, firstExpanded, listAsks, OPEN_STATUSES, readerAsks, refreshAsks, stillListed, visibleActions, type Action, type Ask, type PrState } from "../shared/asks";
import { Markdown, openLink } from "./Markdown";

export const POLL_MS = 4000;

const KIND_ICONS: Record<Ask["kind"], string> = {
  decision: "Split",
  review: "Eye",
  pr: "GitPullRequest",
  followup: "ListPlus",
  action: "Hand",
  question: "MessageCircle",
};

type Styles = ReturnType<typeof makeStyles>;

interface ViewProps {
  theme: PluginTheme;
  compact: boolean;
  /** Absent on the global screen: every workspace on this host. */
  workspaceId?: string;
  openAgent?: (agentId: string) => void;
}

export function useAsks(workspaceId?: string) {
  const list = useRpc(listAsks);
  return useQuery({
    queryKey: ["asks", workspaceId ?? "*"],
    queryFn: () => list({ workspaceId }),
    refetchInterval: POLL_MS,
  });
}

/**
 * Closed asks (done or dropped) the default list leaves out, fetched with `includeClosed` only while `enabled`.
 * Contract: never polls; it loads when the closed view opens, when an act invalidates `["asks"]`, and when the active
 * list's membership changes while the closed view is open.
 */
function useClosedAsks(workspaceId: string | undefined, enabled: boolean) {
  const list = useRpc(listAsks);
  return useQuery({
    queryKey: ["asks", workspaceId ?? "*", "closed"],
    queryFn: () => list({ workspaceId, includeClosed: true }),
    enabled,
  });
}

export function AsksView({ theme, compact, workspaceId, openAgent }: ViewProps) {
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  const asks = useAsks(workspaceId);
  const [showClosed, setShowClosed] = useState(false);
  const closed = useClosedAsks(workspaceId, showClosed);
  const queryClient = useQueryClient();
  const scope = workspaceId ?? "*";
  const activeSignature = asks.data ? asks.data.asks.map((ask) => `${ask.workspaceId}/${ask.id}`).sort().join("\n") : null;
  const seenActive = useRef<{ scope: string; signature: string } | null>(null);

  useEffect(() => {
    if (!showClosed || activeSignature === null) {
      seenActive.current = null;
      return;
    }
    const previous = seenActive.current;
    seenActive.current = { scope, signature: activeSignature };
    if (previous && previous.scope === scope && previous.signature !== activeSignature) {
      void queryClient.invalidateQueries({ queryKey: ["asks", scope, "closed"] });
    }
  }, [showClosed, scope, activeSignature, queryClient]);

  if (asks.isPending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.isError) return <Message styles={styles} text={`Could not load asks: ${asks.error.message}`} danger />;
  const all = asks.data.asks;
  const names = { ...asks.data.workspaceNames, ...closed.data?.workspaceNames };
  const activeKeys = new Set(all.map((ask) => `${ask.workspaceId}/${ask.id}`));
  // Only asks the active list leaves out, so a closed ask whose answer awaits delivery (or was just relisted) is not shown twice.
  const closedAsks = closed.data?.asks.filter((ask) => !stillListed(ask) && !activeKeys.has(`${ask.workspaceId}/${ask.id}`)) ?? [];
  const groups = workspaceId ? [[workspaceId, all] as const] : [...groupBy(all, (ask) => ask.workspaceId)];
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {all.length === 0 && <Text style={styles.muted}>{workspaceId ? "Nothing waiting on you here." : "Nothing waiting on you."}</Text>}
      {groups.map(([groupId, items]) => (
        <View key={groupId} style={styles.group}>
          {!workspaceId && <Text style={styles.workspace}>{names[groupId] ?? groupId}</Text>}
          <AskSections asks={items} styles={styles} theme={theme} compact={compact} openAgent={openAgent} />
        </View>
      ))}
      <View style={styles.buttons}>
        <Button styles={styles} label={showClosed ? "Hide closed asks" : "Show closed asks"} onPress={() => setShowClosed(!showClosed)} />
      </View>
      {showClosed && closed.isPending && <Text style={styles.muted}>Loading closed asks…</Text>}
      {showClosed && closed.isError && <Text style={styles.danger}>Could not load closed asks: {closed.error.message}</Text>}
      {showClosed && closed.isSuccess && closedAsks.length === 0 && <Text style={styles.muted}>No closed asks.</Text>}
      {showClosed && (
        <AskSections
          asks={closedAsks}
          sections={CLOSED_SECTIONS}
          styles={styles}
          theme={theme}
          compact={compact}
          openAgent={openAgent}
          placeOf={workspaceId ? undefined : (ask) => names[ask.workspaceId] ?? ask.workspaceId}
        />
      )}
    </ScrollView>
  );
}

type Section = readonly [string, string, (ask: Ask) => boolean];

const SECTIONS: readonly Section[] = [
  ["open", "NEEDS YOU", (ask) => ask.status === "open"],
  ["in_progress", "IN PROGRESS", (ask) => ask.status === "in_progress"],
  // Closed asks are listed only while an answer to them is awaiting delivery (not given up on by the sweep).
  ["undelivered", "NOT DELIVERED", (ask) => !OPEN_STATUSES.includes(ask.status) && awaitingDelivery(ask)],
];

/** The closed view: asks done or dropped that the active list no longer shows, each with why it closed. */
const CLOSED_SECTIONS: readonly Section[] = [["closed", "CLOSED", (ask) => !OPEN_STATUSES.includes(ask.status)]];

/** The asks list, collapsed rows that open on tap, split into NEEDS YOU, IN PROGRESS and NOT DELIVERED (or the given sections). Shared by the panel, the global screen, its closed view and the pill popover. */
function AskSections(props: {
  asks: readonly Ask[];
  styles: Styles;
  theme: PluginTheme;
  compact: boolean;
  openAgent?: (agentId: string) => void;
  /** Row keys (`workspaceId/id`) open at first. Followed as data arrives until the user toggles a row. */
  initialExpanded?: readonly string[];
  /** A workspace name to show above a row, for asks that live elsewhere. */
  placeOf?: (ask: Ask) => string | undefined;
  /** Defaults to NEEDS YOU, IN PROGRESS and NOT DELIVERED. */
  sections?: readonly Section[];
}) {
  const { asks, styles, theme, compact, openAgent, initialExpanded = [], placeOf, sections = SECTIONS } = props;
  const [toggled, setToggled] = useState<ReadonlySet<string> | null>(null);
  const expanded = toggled ?? new Set(initialExpanded);
  return (
    <>
      {sections.map(([section, title, shows]) => {
        const rows = asks.filter(shows);
        if (rows.length === 0) return null;
        return (
          <View key={section} style={styles.section}>
            <Text style={styles.sectionTitle}>{title}</Text>
            {rows.map((ask) => {
              const key = `${ask.workspaceId}/${ask.id}`;
              return (
                <AskRow
                  key={key}
                  ask={ask}
                  styles={styles}
                  theme={theme}
                  compact={compact}
                  place={placeOf?.(ask)}
                  expanded={expanded.has(key)}
                  onToggle={() => {
                    const next = new Set(expanded);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    setToggled(next);
                  }}
                  openAgent={openAgent}
                />
              );
            })}
          </View>
        );
      })}
    </>
  );
}

/**
 * One agent's open and in-progress asks (its own and those relayed to it), a Refresh that asks it to bring them up to date,
 * and an Open wide to the Asks panel when given, for the composer pill's popover. The newest relay's asks start expanded.
 */
export function AgentAsks(props: {
  theme: PluginTheme;
  compact: boolean;
  workspaceId: string;
  agentId: string;
  onOpenWide?: () => void;
  openAgent?: (agentId: string) => void;
}) {
  const { theme, compact, workspaceId, agentId, onOpenWide, openAgent } = props;
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);
  // Every workspace: relayed asks can live in another one.
  const asks = useAsks();
  const refresh = useRpc(refreshAsks);
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: () => refresh({ agentId }),
    onSuccess: ({ sent, held }) => {
      if (held) toast.show("Saved, but the agent's thread was not reached. It goes out when the thread is back.", { variant: "warning" });
      else toast.show(sent ? "Asked the agent to update its asks." : "The agent will update its asks when its turn ends.");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  if (asks.isPending) return <Message styles={styles} text="Loading asks…" />;
  if (asks.isError) return <Message styles={styles} text={`Could not load asks: ${asks.error.message}`} danger />;
  const readable = readerAsks(asks.data.asks, agentId).filter((ask) => OPEN_STATUSES.includes(ask.status));
  const expanded = firstExpanded(readable, agentId, asks.data.latestRelays?.[agentId]);
  // The newest relay's asks lead their section, in pointer order, so an opened card never sits below the chat's own asks.
  const listed = [
    ...expanded.flatMap((key) => readable.filter((ask) => `${ask.workspaceId}/${ask.id}` === key)),
    ...readable.filter((ask) => !expanded.includes(`${ask.workspaceId}/${ask.id}`)),
  ];
  const names = asks.data.workspaceNames;
  // No own ScrollView or width: the host popover sizes (280–420 wide) and scrolls it.
  return (
    <View style={styles.popoverContent}>
      {listed.length === 0 && <Text style={styles.muted}>This agent has no open asks.</Text>}
      <AskSections
        asks={listed}
        styles={styles}
        theme={theme}
        compact={compact}
        openAgent={openAgent}
        initialExpanded={expanded}
        placeOf={(ask) => (ask.workspaceId === workspaceId ? undefined : (names?.[ask.workspaceId] ?? ask.workspaceId))}
      />
      <View style={styles.buttons}>
        <Button
          styles={styles}
          label={mutation.isPending ? "Asking…" : "Refresh asks"}
          disabled={mutation.isPending}
          onPress={() => mutation.mutate()}
        />
        {onOpenWide && <Button styles={styles} label="Open wide" onPress={onOpenWide} />}
      </View>
    </View>
  );
}

function AskRow(props: {
  ask: Ask;
  styles: Styles;
  theme: PluginTheme;
  compact: boolean;
  expanded: boolean;
  /** Workspace name shown above the row; absent for asks in the current workspace. */
  place?: string;
  onToggle(): void;
  openAgent?: (agentId: string) => void;
}) {
  const { ask, styles, theme, expanded, place } = props;
  return (
    <View style={[styles.card, expanded && styles.cardExpanded]}>
      {place && <Text style={styles.place}>{place}</Text>}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${ask.id}: ${ask.title}`}
        onPress={props.onToggle}
        style={styles.row}
      >
        <Icon name={KIND_ICONS[ask.kind]} size={16} color={theme.colors.foregroundMuted} />
        <Text style={styles.id}>{ask.id}</Text>
        {/* The title wraps rather than truncating: a collapsed row stays readable at any width. */}
        <Text style={styles.title}>{ask.title}</Text>
        {ask.pr && <PrBadge pr={ask.pr} styles={styles} />}
        {ask.orphaned && <Text style={styles.orphaned}>orphaned</Text>}
        {awaitingDelivery(ask) && <Text style={styles.orphaned}>not delivered</Text>}
        <Text style={styles.age}>{age(ask.updatedAt)}</Text>
      </Pressable>
      {!OPEN_STATUSES.includes(ask.status) && <Text style={styles.closedNote}>{closedNote(ask)}</Text>}
      {ask.undelivered?.abandoned && (
        <Text style={styles.closedNote}>
          Answers given up on {age(ask.undelivered.abandoned.at)} ago: {ask.undelivered.abandoned.reason}
        </Text>
      )}
      {expanded && <AskDetail {...props} />}
    </View>
  );
}

/** Why and how a closed ask closed: its status, who closed it and when, and the outcome's label and note. */
function closedNote(ask: Ask): string {
  const { outcome } = ask;
  const status = ask.status === "dropped" ? "Dropped" : "Done";
  if (!outcome) return `${status} (who and when not recorded)`;
  const who = ` by ${outcome.by === "agent" ? "an agent" : "you"} ${age(outcome.at)} ago`;
  const what = [outcome.label, outcome.note].filter(Boolean).join(" · ");
  return `${status}${who}${what ? `: ${what}` : ""}`;
}

function AskDetail({
  ask,
  styles,
  theme,
  compact,
  openAgent,
}: {
  ask: Ask;
  styles: Styles;
  theme: PluginTheme;
  compact: boolean;
  openAgent?: (agentId: string) => void;
}) {
  const act = useRpc(actOnAsk);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState("");
  const mutation = useMutation({
    mutationFn: (input: { verb: "action" | "done" | "drop" | "reply"; actionId?: string }) =>
      act({ workspaceId: ask.workspaceId, id: ask.id, note, ...input }),
    onSuccess: ({ ask: saved, delivery }, { verb }) => {
      setNote("");
      const what = verb === "drop" ? "Dropped" : verb === "done" ? "Closed" : "Sent";
      if (delivery === "sent") toast.show(`${what} ${ask.id}. Its agent has been told.`);
      if (delivery === "queued") toast.show(`${what} ${ask.id}. Its agent is mid-turn and will be told when the turn ends.`);
      if (delivery === "held") {
        const reason = saved.undelivered?.reason ?? "unknown reason";
        toast.show(`Saved on ${ask.id}, but its thread was not reached: ${reason}. It goes out when the thread is back.`, { variant: "warning" });
      }
      void queryClient.invalidateQueries({ queryKey: ["asks"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : String(error));
      void queryClient.invalidateQueries({ queryKey: ["asks"] });
    },
  });
  const startDiscussion = useRpc(discussAsk);
  const discussion = useMutation({
    mutationFn: () => startDiscussion({ workspaceId: ask.workspaceId, id: ask.id }),
    onSuccess: ({ agentId }) => {
      void queryClient.invalidateQueries({ queryKey: ["asks"] });
      openAgent?.(agentId);
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });
  const press = (action: Action) => {
    if (action.kind === "open" && action.url) return openLink(action.url);
    mutation.mutate({ verb: "action", actionId: action.id });
  };
  // A closed ask is listed only while its answer is undelivered; nothing more can be done on it here.
  const open = OPEN_STATUSES.includes(ask.status);
  const actions = open ? visibleActions(ask) : [];
  const answers = actions.length > 0 && (
    <View style={styles.buttons}>
      {actions.map((action) => (
        <Button
          key={action.id}
          styles={styles}
          primary={action.recommended}
          disabled={mutation.isPending}
          label={`${action.label}${action.recommended ? " ★" : ""}${action.kind === "open" ? " ↗" : ""}`}
          onPress={() => press(action)}
        />
      ))}
    </View>
  );

  return (
    <View style={styles.detail}>
      {/* On a phone the sheet shows only the top of a long card, which hid the answers below it (W1651): answers lead there. */}
      {compact && answers}
      {ask.body ? <Markdown source={ask.body} theme={theme} /> : null}
      {ask.links.map((link) => (
        <Pressable key={link.url} accessibilityRole="link" onPress={() => openLink(link.url)}>
          <Text style={styles.link}>{link.label} ↗</Text>
        </Pressable>
      ))}
      {ask.pr && <PrDetail pr={ask.pr} styles={styles} />}
      {ask.orphaned && (
        <Text style={styles.orphaned}>The agent that raised this is archived and cannot be woken. Answers are kept here, undelivered.</Text>
      )}
      {ask.undelivered && awaitingDelivery(ask) && (
        <View style={styles.undelivered}>
          <Text style={styles.orphaned}>Not delivered yet (last failure: {ask.undelivered.reason})</Text>
          {ask.undelivered.messages.map((message) => (
            <Text key={message.id} style={styles.undeliveredText}>{message.text}</Text>
          ))}
        </View>
      )}
      {!compact && answers}
      {open && (
        <TextInput
          value={note}
          onChangeText={setNote}
          placeholder="Note or reply (optional)"
          placeholderTextColor={styles.placeholder.color}
          style={styles.input}
          multiline
        />
      )}
      <View style={styles.buttons}>
        {open && (
          <>
            <Button styles={styles} label="Reply" disabled={mutation.isPending || !note.trim()} onPress={() => mutation.mutate({ verb: "reply" })} />
            <Button styles={styles} label="Done" disabled={mutation.isPending} onPress={() => mutation.mutate({ verb: "done" })} />
            <Button styles={styles} label="Drop" disabled={mutation.isPending} onPress={() => mutation.mutate({ verb: "drop" })} />
          </>
        )}
        {open && !ask.orphaned && (
          <Button
            styles={styles}
            label={discussion.isPending ? "Opening…" : ask.discussionAgentId ? "Open discussion" : "Discuss"}
            disabled={discussion.isPending}
            onPress={() => discussion.mutate()}
          />
        )}
        {openAgent && <Button styles={styles} label="Open chat" onPress={() => openAgent(ask.ownerAgentId)} />}
      </View>
    </View>
  );
}

const PR_STATE: Record<PrState["state"], string> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };
const CHECKS: Record<PrState["checks"], string> = { passing: "checks ✓", failing: "checks ✗", pending: "checks …", none: "" };

function PrBadge({ pr, styles }: { pr: PrState; styles: Styles }) {
  const tone =
    pr.state === "CLOSED" || pr.checks === "failing"
      ? styles.bad
      : pr.state === "MERGED" || pr.checks === "passing"
        ? styles.good
        : styles.muted;
  const label = pr.state === "OPEN" ? (pr.isDraft ? "draft" : CHECKS[pr.checks] || "open") : PR_STATE[pr.state];
  return <Text style={[styles.badge, tone]}>{label}</Text>;
}

function PrDetail({ pr, styles }: { pr: PrState; styles: Styles }) {
  const parts = [
    `PR #${pr.number} ${pr.isDraft ? "draft" : PR_STATE[pr.state]}`,
    CHECKS[pr.checks],
    pr.reviewDecision ? pr.reviewDecision.toLowerCase().replace(/_/g, " ") : "no review decision",
    pr.state === "OPEN" && pr.mergeable === "CONFLICTING" ? "has conflicts" : "",
  ].filter(Boolean);
  return <Text style={styles.prDetail}>{parts.join(" · ")}</Text>;
}

function Button(props: { styles: Styles; label: string; onPress(): void; primary?: boolean; disabled?: boolean }) {
  const { styles } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.button, props.primary && styles.buttonPrimary, props.disabled && styles.buttonDisabled]}
    >
      <Text style={props.primary ? styles.buttonPrimaryText : styles.buttonText}>{props.label}</Text>
    </Pressable>
  );
}

function Message({ styles, text, danger }: { styles: Styles; text: string; danger?: boolean }) {
  return (
    <View style={[styles.screen, styles.content]}>
      <Text style={danger ? styles.danger : styles.muted}>{text}</Text>
    </View>
  );
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

function age(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function makeStyles(theme: PluginTheme, compact: boolean) {
  const { colors } = theme;
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    content: { padding: compact ? 12 : 16, gap: 16 },
    popoverContent: { width: "100%" as const, gap: 8 },
    group: { gap: 12 },
    section: { gap: 6 },
    workspace: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const },
    sectionTitle: { color: colors.foregroundMuted, fontSize: 11, letterSpacing: 0.5 },
    card: { borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1 },
    cardExpanded: { borderColor: colors.accent },
    place: { color: colors.foregroundMuted, fontSize: 11, paddingHorizontal: compact ? 12 : 10, paddingTop: 8 },
    row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, padding: compact ? 12 : 10 },
    id: { color: colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums" as const] },
    title: { color: colors.foreground, flex: 1, fontSize: 14 },
    age: { color: colors.foregroundMuted, fontSize: 12 },
    orphaned: { color: colors.statusWarning, fontSize: 12 },
    undelivered: { gap: 4 },
    undeliveredText: { color: colors.foregroundMuted, fontSize: 12 },
    closedNote: { color: colors.foregroundMuted, fontSize: 12, paddingHorizontal: compact ? 12 : 10, paddingBottom: 8 },
    detail: { paddingHorizontal: compact ? 12 : 10, paddingBottom: 12, gap: 10 },
    link: { color: colors.accent, fontSize: 13 },
    buttons: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
    button: {
      paddingVertical: compact ? 10 : 6,
      paddingHorizontal: 12,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface2,
    },
    buttonPrimary: { backgroundColor: colors.accent, borderColor: colors.accent },
    buttonDisabled: { opacity: 0.5 },
    buttonText: { color: colors.foreground, fontSize: 13 },
    buttonPrimaryText: { color: colors.accentForeground, fontSize: 13 },
    input: {
      color: colors.foreground,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      padding: 8,
      minHeight: 36,
      fontSize: 13,
    },
    placeholder: { color: colors.foregroundMuted },
    badge: { fontSize: 11 },
    good: { color: colors.statusSuccess },
    bad: { color: colors.statusDanger },
    prDetail: { color: colors.foregroundMuted, fontSize: 12 },
    muted: { color: colors.foregroundMuted },
    danger: { color: colors.statusDanger },
  };
}
