import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ASK_KINDS = ["decision", "review", "pr", "followup", "action", "question"] as const;
export const ASK_STATUSES = ["open", "in_progress", "done", "dropped"] as const;
export const ACTION_KINDS = ["send", "resolve", "open"] as const;

export const ActionSchema = z.object({
  id: z.string(),
  label: z.string().min(1).max(60),
  kind: z.enum(ACTION_KINDS),
  prompt: z.string().optional(),
  url: z.string().url().optional(),
  recommended: z.boolean().optional(),
});
export type Action = z.infer<typeof ActionSchema>;

export const LinkSchema = z.object({ label: z.string(), url: z.string().url() });

export const OutcomeSchema = z.object({
  actionId: z.string().optional(),
  label: z.string().optional(),
  note: z.string().optional(),
  by: z.enum(["human", "agent"]),
  at: z.string(),
});

export const PrStateSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  isDraft: z.boolean(),
  reviewDecision: z.string().nullable(),
  checks: z.enum(["passing", "failing", "pending", "none"]),
  mergeable: z.string(),
  fetchedAt: z.string(),
});
export type PrState = z.infer<typeof PrStateSchema>;

const RelayStampSchema = z.object({
  agentId: z.string(),
  at: z.string(),
  batch: z.string().optional(),
  index: z.number().int().nonnegative().optional(),
});
type RelayStamp = z.infer<typeof RelayStampSchema>;

export const AskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  ownerAgentId: z.string(),
  kind: z.enum(ASK_KINDS),
  title: z.string(),
  body: z.string().optional(),
  actions: z.array(ActionSchema),
  links: z.array(LinkSchema),
  status: z.enum(ASK_STATUSES),
  outcome: OutcomeSchema.optional(),
  /** The owning agent is archived but was not paused by the governor, or is gone, so it cannot be woken to hear answers. */
  orphaned: z.boolean().optional(),
  /**
   * Answers the plugin could not deliver yet; kept until they go out. `abandoned`: on a closed ask, the reachability
   * sweep found every target can never be woken; the record stays (nothing is deleted) but the ask leaves the list.
   * A new held answer or a reopen drops the mark.
   */
  undelivered: z
    .object({
      at: z.string(),
      reason: z.string(),
      messages: z.array(z.object({ id: z.string(), text: z.string() })),
      abandoned: z.object({ at: z.string(), reason: z.string() }).optional(),
    })
    .optional(),
  /**
   * The plugin set in_progress because the owner is running or a human send is with it, so it may set it back to open;
   * the owner's explicit in_progress clears it.
   */
  autoStatus: z.boolean().optional(),
  /** A human send action went to the owner; set until the ask is open again. Hides send actions and refuses a second send. */
  sentAt: z.string().optional(),
  /** Tell the owner when the linked PR changes (merged, closed, checks, review). */
  subscribe: z.boolean().optional(),
  /** Live state of the first GitHub PR in links, refreshed by the plugin. */
  pr: PrStateSchema.optional(),
  /** The side chat opened to talk this ask through. */
  discussionAgentId: z.string().optional(),
  /** Agents whose chat pointed at this ask; one latest entry per reader, with a shared identity for each relay request. */
  relayedTo: z.array(RelayStampSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Ask = z.infer<typeof AskSchema>;

export const OPEN_STATUSES: readonly Ask["status"][] = ["open", "in_progress"];

/** An answer to this ask is still waiting to be delivered: an `undelivered` record the sweep has not marked abandoned. */
export function awaitingDelivery(ask: Pick<Ask, "undelivered">): boolean {
  return ask.undelivered !== undefined && !ask.undelivered.abandoned;
}

/** Asks the open-only list shows: open or in progress, plus closed ones whose answer is still awaiting delivery. */
export function stillListed(ask: Pick<Ask, "status" | "undelivered">): boolean {
  return OPEN_STATUSES.includes(ask.status) || awaitingDelivery(ask);
}

/** Actions available in an expanded ask card. */
export function visibleActions(ask: Pick<Ask, "status" | "autoStatus" | "sentAt" | "actions">): Action[] {
  return ask.actions.filter(
    (action) => action.kind !== "send" || (!ask.sentAt && (ask.status === "open" || (ask.status === "in_progress" && ask.autoStatus === true))),
  );
}

/** The asks an agent's composer pill counts and its popover lists: the ones it owns plus the ones relayed to it. */
export function readerAsks<T extends Pick<Ask, "ownerAgentId" | "relayedTo">>(asks: readonly T[], agentId: string): T[] {
  return asks.filter((ask) => ask.ownerAgentId === agentId || ask.relayedTo?.some((entry) => entry.agentId === agentId));
}

/** The composer pill's face: the same asks its popover lists (this agent's own and relayed open and in-progress ones). */
export function pillLabel(asks: readonly Pick<Ask, "ownerAgentId" | "status" | "relayedTo">[], agentId: string): string {
  const mine = readerAsks(asks, agentId);
  const open = mine.filter((ask) => ask.status === "open").length;
  const working = mine.filter((ask) => ask.status === "in_progress").length;
  const parts = [open > 0 ? `${open}` : "", working > 0 ? `${working} in progress` : ""].filter(Boolean);
  return parts.length ? `Asks · ${parts.join(" · ")}` : "No asks";
}

/** Latest relay per reader, including closed asks so completing a batch never reopens an older one. */
export function latestRelays(asks: readonly Pick<Ask, "relayedTo">[]): Record<string, RelayStamp> {
  return asks.flatMap((ask) => ask.relayedTo ?? []).reduce<Record<string, RelayStamp>>((latest, entry) => {
    if (!latest[entry.agentId] || entry.at > latest[entry.agentId]!.at) latest[entry.agentId] = entry;
    return latest;
  }, {});
}

/**
 * The `asks.list` answer for stored asks: listed asks newest first, plus each reader's latest relay over every ask.
 * Contract: `latestRelays` counts closed asks even when they are not listed, so clients never need closed history.
 */
export function listAnswer(all: readonly Ask[], includeClosed = false): { asks: Ask[]; latestRelays: Record<string, RelayStamp> } {
  const asks = all.filter((ask) => includeClosed || stillListed(ask));
  asks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { asks, latestRelays: latestRelays(all) };
}

/**
 * Contract: Return distinct owners of open or in-progress asks in the reader's latest relay, in pointer order, excluding the reader.
 * `latest` is the reader's entry in the server's `latestRelays`, which counts closed asks the open list leaves out.
 * Legacy entries without a batch are grouped by relay time.
 */
export function goToTargets(asks: readonly Pick<Ask, "ownerAgentId" | "status" | "relayedTo">[], readerAgentId: string, latest: RelayStamp | undefined): string[] {
  if (!latest) return [];

  const ordered: { ownerAgentId: string; index: number }[] = [];
  for (const ask of asks) {
    if (ask.ownerAgentId === readerAgentId || !OPEN_STATUSES.includes(ask.status)) continue;
    const entry = ask.relayedTo?.find((entry) => entry.agentId === readerAgentId);
    if (!entry || entry.batch !== latest.batch || (latest.batch === undefined && entry.at !== latest.at)) continue;
    ordered.push({ ownerAgentId: ask.ownerAgentId, index: entry.index ?? 0 });
  }
  ordered.sort((a, b) => a.index - b.index);
  const targets = new Set<string>();
  for (const { ownerAgentId } of ordered) targets.add(ownerAgentId);
  return [...targets];
}

/**
 * Keys (`workspaceId/id`) of the popover rows that start expanded: the still-open (open or in-progress) asks of the
 * newest relay to this agent, newest first, which is the order the reply pointed at them. Empty when none.
 */
export function firstExpanded(asks: readonly Pick<Ask, "workspaceId" | "id" | "status" | "orphaned" | "relayedTo">[], agentId: string, latest?: RelayStamp): string[] {
  const relayed = asks.flatMap((ask) => {
    const entry = ask.relayedTo?.find((entry) => entry.agentId === agentId);
    const key = `${ask.workspaceId}/${ask.id}`;
    return entry ? [{ key, at: Date.parse(entry.at), batch: entry.batch, index: entry.index, eligible: !ask.orphaned && OPEN_STATUSES.includes(ask.status) }] : [];
  }).sort((a, b) => b.at - a.at || (a.index ?? 0) - (b.index ?? 0));
  const newest = latest ? (latest.batch !== undefined ? latest : relayed.find((entry) => entry.at === Date.parse(latest.at))) : relayed[0];
  return relayed
    .filter((entry) => entry.eligible && (newest?.batch !== undefined ? entry.batch === newest.batch : entry === newest))
    .map((entry) => entry.key);
}

/** The harness relays the asks a reply's pointer lines name, in pointer order, to the agent whose chat holds the reply. */
export const RelayInputSchema = z.object({
  readerAgentId: z.string().min(1),
  asks: z.array(z.object({ workspaceId: z.string(), id: z.string() })).min(1),
});

/** Move an open ask whose owner is closed to a live agent; `by` is the caller's agent id, recorded in the log. */
export const ReassignInputSchema = z.object({ workspaceId: z.string().min(1), id: z.string().min(1), toAgentId: z.string().min(1), reason: z.string().trim().min(1), by: z.string().trim().min(1) });

/** Close (mark done) an open ask whose owner is closed; `by` is the caller's agent id, recorded in the log. */
export const CloseInputSchema = z.object({ workspaceId: z.string().min(1), id: z.string().min(1), reason: z.string().trim().min(1), by: z.string().trim().min(1) });

/** Give up on a closed ask's undelivered messages; `includeHumanAnswers` is needed when any of them is, or may be, a human answer. */
export const DismissInputSchema = CloseInputSchema.extend({ includeHumanAnswers: z.boolean().optional() });

export const listAsks = defineRpc({
  name: "asks.list",
  input: z.object({ workspaceId: z.string().optional(), includeClosed: z.boolean().optional() }),
  output: z.object({
    asks: z.array(AskSchema),
    latestRelays: z.record(z.string(), RelayStampSchema).optional(),
    /** Workspace id → display name, filled when listing every workspace. */
    workspaceNames: z.record(z.string(), z.string()).optional(),
  }),
});

/** A human disposes of an ask: run one of its actions, mark it done, or drop it. */
export const actOnAsk = defineRpc({
  name: "asks.act",
  input: z.object({
    workspaceId: z.string(),
    id: z.string(),
    verb: z.enum(["action", "done", "drop", "reply"]),
    actionId: z.string().optional(),
    note: z.string().optional(),
  }),
  /** How the owning agent hears of it: now, when its current turn ends, or held (saved, not delivered yet; see the ask's `undelivered`). */
  output: z.object({ ask: AskSchema, delivery: z.enum(["sent", "queued", "held"]) }),
});

/** Open (or reopen) a read-only side chat about one ask. */
export const discussAsk = defineRpc({
  name: "asks.discuss",
  input: z.object({ workspaceId: z.string(), id: z.string() }),
  output: z.object({ agentId: z.string(), created: z.boolean() }),
});

/** Ask an agent to bring its asks up to date. Sent now if it is idle, otherwise when its turn ends. */
export const refreshAsks = defineRpc({
  name: "asks.refresh",
  input: z.object({ agentId: z.string() }),
  /** `held`: saved, but the agent could not be reached. */
  output: z.object({ sent: z.boolean(), held: z.boolean().optional() }),
});

const PR_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;

export function prUrlOf(ask: Pick<Ask, "links">): string | undefined {
  return ask.links.map((link) => link.url).find((url) => PR_URL.test(url))?.match(PR_URL)?.[0];
}
