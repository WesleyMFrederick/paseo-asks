import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ACTION_KINDS, ASK_KINDS, ASK_STATUSES, listAnswer, OPEN_STATUSES, type Ask, type CloseInputSchema, type DismissInputSchema, type ReassignInputSchema, type RelayInputSchema } from "../shared/asks";
import { REFRESH } from "./nudge";
import type { Delivery as OutboxDelivery, DeliveryKind, Outbox } from "./outbox";
import type { Reach } from "./reachability";
import type { FlipLogEntry } from "./run-status";
import type { AskStore, NewAsk } from "./store";
import { dropUndelivered } from "./undelivered";

/** The send action that only asks for a recap. Must match REMIND_ME_LABEL in cc-workflows-plugin src/decision-ask/src/asks-park.ts. */
export const REMIND_ME_LABEL = "Remind me";

export const INSTRUCTIONS = `Asks are the human's list of what you need from them, shown in Paseo outside this chat, with buttons that answer you.
- Rule: never end a turn with a question, a choice or a request for the human in chat alone. Call ask_create first, then point to it ("see A3").
- Whenever you need the human — a PR to review or merge, a decision, approval of a follow-up, a manual step you cannot do (an OAuth click, a vendor console), or an answer — call ask_create, then refer to it by id in chat ("see A3"). Do not leave it only in the chat.
- One item per ask. title: the question or the move, one line. body (markdown): what is at stake, the facts, the options, your recommendation.
- Decisions: one "resolve" action per option (2-4), mark one recommended. PRs and follow-ups: "send" actions whose prompt is the exact instruction you want back ("Merge PR #30 with squash"); put the PR URL in links. Set subscribe: true on a PR ask to be told when it is merged or closed, its checks pass or fail, or its review decision changes.
- The human may talk an ask through in a side chat; its outcome reaches you as an [asks] message like any other answer.
- Answers arrive as messages starting with [asks]. Act on them. After finishing work a send action gave you, call ask_resolve.
- Keep asks true: ask_update when facts change, ask_resolve or status "dropped" when the human is no longer needed. Check ask_list before creating a duplicate.
- The plugin sets in_progress while you run and open when you are idle, so never flip open/in_progress by hand. Set in_progress only to mark work that continues across turns.
- Your own to-do list stays in your task tool. Asks are only for things whose next move is the human's.`;

const ActionInput = z.object({
  label: z.string().min(1).max(60),
  kind: z.enum(ACTION_KINDS),
  prompt: z.string().optional(),
  url: z.string().url().optional(),
  recommended: z.boolean().optional(),
});
const LinkInput = z.object({ label: z.string(), url: z.string().url() });

const CreateInput = z.object({
  kind: z.enum(ASK_KINDS),
  title: z.string().min(1).max(200),
  body: z.string().optional(),
  actions: z.array(ActionInput).max(8).default([]),
  links: z.array(LinkInput).default([]),
  subscribe: z.boolean().optional(),
});
const UpdateInput = z.object({
  id: z.string(),
  title: z.string().min(1).max(200).optional(),
  body: z.string().optional(),
  actions: z.array(ActionInput).max(8).optional(),
  links: z.array(LinkInput).optional(),
  status: z.enum(ASK_STATUSES).optional(),
  subscribe: z.boolean().optional(),
});
const ResolveInput = z.object({ id: z.string(), actionId: z.string().optional(), note: z.string().optional() });
const ListInput = z.object({
  status: z.enum(["open", "all"]).default("open"),
  scope: z.enum(["workspace", "mine"]).default("workspace"),
});

export const TOOLS = [
  {
    name: "ask_create",
    description: "Record something you need from the human (review, decision, approval, manual step, answer). Returns its id, e.g. A3.",
    inputSchema: z.toJSONSchema(CreateInput, { io: "input" }),
  },
  {
    name: "ask_update",
    description:
      "Change an ask you created: facts, options, links, or status (open, in_progress, done, dropped). The plugin sets open and in_progress from your run state; set in_progress only for work that continues across turns.",
    inputSchema: z.toJSONSchema(UpdateInput, { io: "input" }),
  },
  {
    name: "ask_resolve",
    description: "Close an ask once it no longer needs the human, e.g. after doing the work a send action gave you.",
    inputSchema: z.toJSONSchema(ResolveInput, { io: "input" }),
  },
  {
    name: "ask_list",
    description: "List asks in your workspace (or only yours). Defaults to open ones.",
    inputSchema: z.toJSONSchema(ListInput, { io: "input" }),
  },
];

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export type Delivery = "sent" | "queued" | "held";

export interface ActInput {
  workspaceId: string;
  id: string;
  verb: "action" | "done" | "drop" | "reply";
  actionId?: string;
  note?: string;
}

/** One line per human action on an ask, success or refusal. */
export interface ActLogEntry extends ActInput {
  at: string;
  ownerAgentId?: string;
  before?: Ask["status"];
  after?: Ask["status"];
  delivery?: Delivery;
  error?: string;
}

/** What the daemon says about an agent; "gone" means unknown or archived. */
export type OwnerState = "running" | "idle" | "closed" | "gone";

/** A message no agent has received; no `kind` means it may be a human answer. */
export type UnsentMessage = Pick<OutboxDelivery, "id" | "kind" | "text">;

/** A closed ask the open list still shows because a message about it was not delivered. */
export interface UndeliveredAsk extends Pick<Ask, "workspaceId" | "id" | "title" | "status" | "ownerAgentId"> {
  at: string;
  reason: string;
  messages: UnsentMessage[];
  /** `dismiss` refuses this ask unless `includeHumanAnswers` is true. */
  needsIncludeHumanAnswers: boolean;
}

/** One line per admin move or close of an ask whose owner is closed, per sweep mark or relist of held answers, per dismiss (success or refusal), and per owner close that retired messages. */
export interface AdminLogEntry {
  at: string;
  verb: "reassign" | "close" | "clear_undelivered" | "relist_undelivered" | "retire_unsent" | "dismiss_undelivered";
  workspaceId: string;
  id: string;
  by: string;
  reason: string;
  /** Absent only when the ask was not found. */
  ownerAgentId?: string;
  ownerState?: OwnerState;
  toAgentId?: string;
  /** `workspaceId/id` of the ask after a reassign. */
  movedTo?: string;
  before?: Ask["status"];
  after?: Ask["status"];
  error?: string;
  /** How many messages the `undelivered` record held when a `clear_undelivered` marked it abandoned. */
  abandoned?: number;
  /** How many messages the `undelivered` record held when a `relist_undelivered` dropped its abandoned mark. */
  relisted?: number;
  /** The messages a `retire_unsent` or `dismiss_undelivered` gave up on, in full: the outbox trims retired ones. */
  messages?: UnsentMessage[];
}

/** The ask's owner is running or idle; only the owner may close or hand off its ask. */
export class AskOwnerLiveError extends Error {
  override readonly name = "AskOwnerLiveError";
  constructor(detail: string) {
    super(`AskOwnerLiveError: ${detail}`);
  }
}

/** The agent an ask would move to is closed, gone, its current owner, or has no workspace. */
export class AskTargetNotLiveError extends Error {
  override readonly name = "AskTargetNotLiveError";
  constructor(detail: string) {
    super(`AskTargetNotLiveError: ${detail}`);
  }
}

/** The ask is already done or dropped. */
export class AskAlreadyClosedError extends Error {
  override readonly name = "AskAlreadyClosedError";
  constructor(detail: string) {
    super(`AskAlreadyClosedError: ${detail}`);
  }
}

/** The ask moved to another owner while its owner was looked up. */
export class AskOwnerChangedError extends Error {
  override readonly name = "AskOwnerChangedError";
  constructor(detail: string) {
    super(`AskOwnerChangedError: ${detail}`);
  }
}

/** The sweep's last reach check before closing found the owner reachable (a usable restore row appeared) or unknown. */
export class AskOwnerReachableError extends Error {
  override readonly name = "AskOwnerReachableError";
  constructor(detail: string) {
    super(`AskOwnerReachableError: ${detail}`);
  }
}

/** No ask with that workspace and id. */
export class AskNotFoundError extends Error {
  override readonly name = "AskNotFoundError";
  constructor(detail: string) {
    super(`AskNotFoundError: ${detail}`);
  }
}

/** The ask is still open; only a closed ask's undelivered messages can be dismissed. */
export class AskStillOpenError extends Error {
  override readonly name = "AskStillOpenError";
  constructor(detail: string) {
    super(`AskStillOpenError: ${detail}`);
  }
}

/** The ask has no undelivered messages to dismiss. */
export class NothingUndeliveredError extends Error {
  override readonly name = "NothingUndeliveredError";
  constructor(detail: string) {
    super(`NothingUndeliveredError: ${detail}`);
  }
}

/** A message to dismiss is a human answer, or has no kind and may be one, and the caller did not say to include those. */
export class HumanAnswerHeldError extends Error {
  override readonly name = "HumanAnswerHeldError";
  constructor(detail: string) {
    super(`HumanAnswerHeldError: ${detail}`);
  }
}

export class AsksService {
  constructor(
    private readonly store: AskStore,
    private readonly outbox: Outbox,
    private readonly workspaceOf: (agentId: string) => Promise<string | null>,
    private readonly log: (entry: ActLogEntry | AdminLogEntry) => void = () => {},
    private readonly flipLog: (entry: FlipLogEntry) => void = () => {},
    private readonly ownerState: (agentId: string) => Promise<OwnerState> = async () => "idle",
  ) {}

  async callTool(agentId: string | null, name: string, args: unknown): Promise<ToolResult> {
    try {
      if (!agentId) throw new Error("PASEO_AGENT_ID is not set for this agent, so the ask has no owner");
      const workspaceId = await this.workspaceOf(agentId);
      if (!workspaceId) throw new Error(`Agent ${agentId} has no workspace`);
      switch (name) {
        case "ask_create":
          return render(await this.create(workspaceId, agentId, CreateInput.parse(args)));
        case "ask_update": {
          const { id, ...patch } = UpdateInput.parse(args);
          const ask = this.require(workspaceId, id);
          checkActions(patch.actions ?? []);
          let applied: typeof patch & { autoStatus?: boolean } = patch;
          if (agentId === ask.ownerAgentId && (patch.status === "open" || patch.status === "in_progress")) {
            // The owner is mid-turn, so "open" means in_progress (automatic); its own in_progress is a deliberate hold.
            const auto = patch.status === "open";
            applied = { ...patch, status: "in_progress", autoStatus: auto };
          }
          // A side chat changing someone else's ask: the owner hears of it, even when orphaned (held then, shown on the ask).
          // Decided under the store lock against the ask as stored, so concurrent changes (open -> dropped -> open) each
          // notify; staged on disk before the ask write, released after it, removed if it fails.
          let told = undefined as OutboxDelivery | undefined; // assigned in the store's lock callback
          const sideChatChange = (current: Ask, next: Ask) => {
            if (agentId === current.ownerAgentId || !patch.status || next.status === current.status) return;
            const text = `[asks] ${current.id} (${current.title}) marked ${next.status.replace("_", " ")} in a side chat.`;
            told = this.outbox.enqueue({ agentId: current.ownerAgentId, workspaceId: current.workspaceId, askId: current.id, kind: kindFrom(agentId, current), text }, { staged: true });
          };
          let updated: Ask;
          try {
            updated = await this.store.update(workspaceId, id, applied, { inLock: sideChatChange });
          } catch (error) {
            if (told) this.outbox.remove(told.id);
            throw error;
          }
          if (applied.autoStatus && ask.status !== "in_progress") {
            this.flipLog({ at: updated.updatedAt, cause: "owner_call", workspaceId, askId: id, ownerAgentId: ask.ownerAgentId, from: ask.status, to: "in_progress" });
          }
          if (told) {
            this.outbox.release(told.id);
            void this.outbox.flush(told.agentId);
          }
          if (patch.status && !OPEN_STATUSES.includes(patch.status)) await this.retireAfterOwnerClose(agentId, ask);
          return render(updated);
        }
        case "ask_resolve": {
          const { id, actionId, note } = ResolveInput.parse(args);
          const ask = this.require(workspaceId, id);
          const label = actionId ? ask.actions.find((action) => action.id === actionId)?.label : undefined;
          const outcome = { actionId, label, note, by: "agent" as const, at: new Date().toISOString() };
          // A side chat (or any other agent) closing someone else's ask: the owner must hear about it, even when orphaned.
          const told =
            agentId !== ask.ownerAgentId ? `[asks] ${ask.id} (${ask.title}) resolved in a side chat${label ? `: ${label}` : ""}.${note ? ` Summary: ${note}` : ""}` : undefined;
          const { next: resolved } = await this.journaled(ask, told, kindFrom(agentId, ask), () => this.store.update(workspaceId, id, { status: "done", outcome }));
          if (told) void this.outbox.flush(ask.ownerAgentId);
          await this.retireAfterOwnerClose(agentId, ask);
          return render(resolved);
        }
        case "ask_list": {
          const { status, scope } = ListInput.parse(args);
          const asks = this.store
            .list(workspaceId)
            .filter((ask) => status === "all" || OPEN_STATUSES.includes(ask.status))
            .filter((ask) => scope === "workspace" || ask.ownerAgentId === agentId);
          return { text: asks.length ? asks.map(summary).join("\n") : "No asks." };
        }
        default:
          throw new Error(`Unknown tool ${name}`);
      }
    } catch (error) {
      const text = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : String(error);
      return { text, isError: true };
    }
  }

  /**
   * The owner finished its ask, so a Remind me or notice about it that is still on its way asks for nothing: retire
   * those, whichever agent they target. Messages that are, or may be, human answers stay. Does nothing when `agentId`
   * is not the owner or the ask is open again.
   */
  private async retireAfterOwnerClose(agentId: string, before: Ask): Promise<void> {
    const { workspaceId, id } = before;
    const stored = this.store.get(workspaceId, id);
    if (!stored || stored.ownerAgentId !== agentId || OPEN_STATUSES.includes(stored.status)) return;
    const reason = "the owner closed its ask";
    const messages = this.outbox.unsent(stored).filter((entry) => !mayBeAnswer(entry)).map(({ id, kind, text }) => ({ id, kind, text }));
    if (!messages.length) return;
    // Logged first, so the text is on disk before the outbox may trim it. Nothing is awaited between the check and the retire.
    this.log({ at: new Date().toISOString(), verb: "retire_unsent", workspaceId, id, by: agentId, reason, ownerAgentId: agentId, before: before.status, after: stored.status, messages });
    await this.outbox.retire(stored, reason, (entry) => !mayBeAnswer(entry));
  }

  /**
   * A human disposes of an ask from the UI. Fails on an ask that is already closed. Returns how the owning agent hears
   * of it: "sent" now, "queued" until its current turn ends, or "held" (saved on the ask's `undelivered`, not delivered).
   */
  async act(input: ActInput): Promise<{ ask: Ask; delivery: Delivery }> {
    const before = this.store.get(input.workspaceId, input.id);
    try {
      const result = await this.disposeOf(input);
      this.log({ at: new Date().toISOString(), ...input, ownerAgentId: result.ask.ownerAgentId, before: before?.status, after: result.ask.status, delivery: result.delivery });
      return result;
    } catch (error) {
      this.log({ at: new Date().toISOString(), ...input, ownerAgentId: before?.ownerAgentId, before: before?.status, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private async disposeOf(input: ActInput): Promise<{ ask: Ask; delivery: Delivery }> {
    const ask = this.require(input.workspaceId, input.id);
    if (!OPEN_STATUSES.includes(ask.status)) throw new Error(`${ask.id} is already ${ask.status}; nothing was changed or sent`);
    const note = input.note?.trim() || undefined;
    const at = new Date().toISOString();
    const head = `[asks] ${ask.id} (${ask.title})`;
    const noted = note ? ` Note from the human: "${note}"` : "";
    let write: () => Promise<Ask>;
    let message: string;
    let kind: DeliveryKind = "answer";
    switch (input.verb) {
      case "action": {
        const action = ask.actions.find((candidate) => candidate.id === input.actionId);
        if (!action) throw new Error(`Ask ${ask.id} has no action ${input.actionId}`);
        if (action.kind === "open") throw new Error("Open actions run on the client");
        if (action.kind === "send") {
          // Checked and claimed under the store lock, so a concurrent second press is refused and its queued copy removed.
          write = () => this.store.claimSend(ask.workspaceId, ask.id);
          // A bare Remind me only asks for a recap; any other send, or a note with it, is the human's instruction.
          if (action.label === REMIND_ME_LABEL && !note) kind = "reminder";
          message = `${head} "${action.label}": ${action.prompt ?? action.label}.${noted} When it is done, call ask_resolve for ${ask.id}.`;
        } else {
          const outcome = { actionId: action.id, label: action.label, note, by: "human" as const, at };
          write = () => this.store.update(ask.workspaceId, ask.id, { status: "done", outcome });
          message = `${head} resolved: ${action.label}.${noted} If you already acted on this answer, do not act on it again.`;
        }
        break;
      }
      case "done":
        write = () => this.store.update(ask.workspaceId, ask.id, { status: "done", outcome: { note, by: "human", at } });
        message = `${head} marked done by the human.${noted}`;
        break;
      case "drop":
        write = () => this.store.update(ask.workspaceId, ask.id, { status: "dropped", outcome: { note, by: "human", at } });
        message = `${head} dropped by the human; do not pursue it.${noted}`;
        break;
      case "reply":
        if (!note) throw new Error("A reply needs text");
        write = () => this.store.update(ask.workspaceId, ask.id, {});
        message = `${head} reply from the human: "${note}". Update or resolve ${ask.id} accordingly.`;
        break;
    }
    const { next, queued } = await this.journaled(ask, message, kind, write);
    // A human action is the only thing that may resume a paused owner, and only this ask's owner.
    // One flush only, and at most ACT_DEADLINE_MS of it: a slow resume must not outlast the client's request.
    const finished = await finishedWithin(this.outbox.flush(ask.ownerAgentId, { wake: true }), ACT_DEADLINE_MS);
    const stored = this.store.get(ask.workspaceId, ask.id) ?? next;
    if (!finished) return { ask: stored, delivery: "queued" };
    const entry = this.outbox.get(queued!.id); // set: act() always has a message
    const delivery = entry?.state === "sent" ? "sent" : entry?.state === "pending" && !entry.error ? "queued" : "held";
    return { ask: stored, delivery };
  }

  /**
   * Writes the ask with the owner's message already on disk: a stop between the two may send a message whose ask write
   * was lost (at least once), never the reverse. The message is staged (no flush takes it) until the write succeeds; a
   * failed write, such as a refused second send, takes it back out. With no message, only the write runs.
   */
  private async journaled(ask: Ask, text: string | undefined, kind: DeliveryKind, write: () => Promise<Ask>): Promise<{ next: Ask; queued?: OutboxDelivery }> {
    if (text === undefined) return { next: await write() };
    const queued = this.outbox.enqueue({ agentId: ask.ownerAgentId, workspaceId: ask.workspaceId, askId: ask.id, kind, text }, { staged: true });
    try {
      const next = await write();
      this.outbox.release(queued.id);
      return { next, queued };
    } catch (error) {
      this.outbox.remove(queued.id);
      throw error;
    }
  }

  /** Queue a notice for the ask's owner; it goes out once the owner is between turns. */
  notify(ask: Ask, text: string): OutboxDelivery {
    const delivery = this.outbox.enqueue({ agentId: ask.ownerAgentId, workspaceId: ask.workspaceId, askId: ask.id, kind: "notice", text });
    void this.outbox.flush(ask.ownerAgentId);
    return delivery;
  }

  /** Queue a message about asks in general. The same text already waiting (pending or held) is not queued twice. */
  message(agentId: string, workspaceId: string, text: string): OutboxDelivery {
    const waiting = [...this.outbox.pending(agentId), ...this.outbox.held(agentId)].find((entry) => entry.text === text);
    return waiting ?? this.outbox.enqueue({ agentId, workspaceId, text });
  }

  /**
   * The human asks an agent to bring its asks up to date. `sent` when it went out now; `held` when the agent could not
   * be reached; neither when it waits for the turn to end (or the delivery outlasted ACT_DEADLINE_MS).
   */
  async refresh(agentId: string): Promise<{ sent: boolean; held?: true }> {
    const workspaceId = await this.workspaceOf(agentId);
    if (!workspaceId) throw new Error(`Agent ${agentId} has no workspace`);
    const queued = this.message(agentId, workspaceId, REFRESH);
    const finished = await finishedWithin(this.outbox.flush(agentId, { wake: true }), ACT_DEADLINE_MS);
    const entry = finished ? this.outbox.get(queued.id) : undefined;
    const held = entry?.state === "held" || (entry?.state === "pending" && entry.error !== undefined);
    return { sent: entry?.state === "sent", ...(held ? { held: true as const } : {}) };
  }

  /**
   * The harness saw a reply in readerAgentId's chat point at these asks: mark each relayed to that agent, so its pill
   * lists them. An ask named twice counts once, at its first pointer. Every ask must be open or in progress and
   * non-orphaned; validation and merging happen under the store locks. The first pointer gets the newest time.
   * A request has one explicit batch; a repeat relay replaces the reader's entry without touching updatedAt.
   */
  async relay({ readerAgentId, asks }: z.output<typeof RelayInputSchema>): Promise<{ relayed: Pick<Ask, "workspaceId" | "id">[] }> {
    const unique = asks.filter((ask, index) => asks.findIndex((other) => other.workspaceId === ask.workspaceId && other.id === ask.id) === index);
    await this.store.relay(readerAgentId, unique, Date.now(), randomUUID());
    return { relayed: unique.map(({ workspaceId, id }) => ({ workspaceId, id })) };
  }

  /**
   * Move an open ask whose owner is closed or gone to a live (running or idle) agent, then tell that agent. Refuses,
   * changing nothing, when the owner is live, the target is not live or has no workspace, or the ask is closed or
   * missing. Another workspace gets a new ask and the old one is dropped with a note naming where it went.
   */
  async reassign({ workspaceId, id, toAgentId, reason, by }: z.output<typeof ReassignInputSchema>): Promise<{ moved: Ask; from: Ask }> {
    const base = { verb: "reassign" as const, workspaceId, id, by, reason, toAgentId };
    const before = this.store.get(workspaceId, id);
    const seen: { ownerState?: OwnerState } = {};
    try {
      const ask = this.requireOpen(workspaceId, id);
      const old = ask.ownerAgentId;
      seen.ownerState = await this.ownerState(old);
      this.requireOwnerClosed(ask, seen.ownerState);
      if (toAgentId === old) throw new AskTargetNotLiveError(`${workspaceId}/${id} is already owned by ${toAgentId}. Nothing was changed.`);
      const targetState = await this.ownerState(toAgentId);
      if (targetState !== "running" && targetState !== "idle") throw new AskTargetNotLiveError(`target ${toAgentId} is ${targetState}; pick a running or idle agent. Nothing was changed.`);
      const toWs = await this.workspaceOf(toAgentId);
      if (!toWs) throw new AskTargetNotLiveError(`target ${toAgentId} has no workspace. Nothing was changed.`);
      const result = await this.store.move({ workspaceId, id }, { workspaceId: toWs, ownerAgentId: toAgentId }, (movedId) =>
        `Moved to ${toWs}/${movedId} (owner ${old} closed) by ${by}: ${reason}`);
      const { moved } = result;
      const text = `[asks] ${moved.id} (${moved.title}) is now yours. It moved from ${workspaceId}/${id}, whose owner ${old} is closed. Reason from ${by}: ${reason}. Check its facts, then ask_update or ask_resolve it.`;
      this.outbox.enqueue({ agentId: toAgentId, workspaceId: toWs, askId: moved.id, kind: "notice", text });
      void this.outbox.flush(toAgentId);
      this.log({ at: new Date().toISOString(), ...base, ownerAgentId: old, ownerState: seen.ownerState, movedTo: `${toWs}/${moved.id}`, before: ask.status, after: result.from.status });
      return result;
    } catch (error) {
      this.log({ at: new Date().toISOString(), ...base, ownerAgentId: before?.ownerAgentId, ownerState: seen.ownerState, before: before?.status, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Mark done an open ask whose owner is closed or gone, with the reason as its outcome. Tells nobody (the owner is
   * closed). Refuses, changing nothing, when the owner is live or the ask is closed or missing.
   * Contract: the ask is closed only if, inside the store lock, it is still open with the owner that was looked up; an
   * answer or a reassign during the lookup wins (AskAlreadyClosedError, AskOwnerChangedError).
   * Contract: with `recheck` (the sweep), the owner's full reach is looked up last, right before the write (nothing but
   * the store lock is awaited between them); a reachable or unknown owner refuses (AskOwnerReachableError).
   */
  async close({ workspaceId, id, reason, by }: z.output<typeof CloseInputSchema>, { recheck }: { recheck?: (agentId: string) => Promise<Reach> } = {}): Promise<{ ask: Ask }> {
    const base = { verb: "close" as const, workspaceId, id, by, reason };
    const before = this.store.get(workspaceId, id);
    const seen: { ownerState?: OwnerState } = {};
    try {
      const ask = this.requireOpen(workspaceId, id);
      seen.ownerState = await this.ownerState(ask.ownerAgentId);
      this.requireOwnerClosed(ask, seen.ownerState);
      const stillSame = (current: Ask) => {
        if (!OPEN_STATUSES.includes(current.status)) throw new AskAlreadyClosedError(`${workspaceId}/${id} became ${current.status} while its owner was looked up. Nothing was changed.`);
        if (current.ownerAgentId !== ask.ownerAgentId) {
          throw new AskOwnerChangedError(`${workspaceId}/${id} moved from ${ask.ownerAgentId} to ${current.ownerAgentId} while its owner was looked up. Nothing was changed.`);
        }
      };
      if (recheck) {
        const now = await recheck(ask.ownerAgentId);
        if (now.reachable !== false) {
          const why = now.reachable === true ? "is reachable" : `has an unknown reach (${now.reason})`;
          throw new AskOwnerReachableError(`${workspaceId}/${id} owner ${ask.ownerAgentId} ${why} on the last check before closing. Nothing was changed.`);
        }
      }
      const closed = await this.store.update(workspaceId, id, { status: "done", outcome: { note: reason, by: "agent", at: new Date().toISOString() } }, { inLock: stillSame });
      this.log({ at: new Date().toISOString(), ...base, ownerAgentId: ask.ownerAgentId, ownerState: seen.ownerState, before: ask.status, after: closed.status });
      return { ask: closed };
    } catch (error) {
      this.log({ at: new Date().toISOString(), ...base, ownerAgentId: before?.ownerAgentId, ownerState: seen.ownerState, before: before?.status, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Clears asks whose owner can never hear an answer. First each open ask with an unreachable owner is closed through
   * `close()` (which re-checks the owner, looks its reach up again right before the write, and logs), with the reason
   * as its outcome. Then each closed ask already marked `abandoned` whose held answers have a target that is reachable
   * again (an owner resumed by hand) loses the mark, so it is listed again with its held answers. Then each closed ask
   * whose held answers all target unreachable owners has its `undelivered` record marked `abandoned`, so it leaves the
   * list. Nothing is deleted: the record and the outbox entries stay, so an owner that comes back still gets them. An
   * `unknown` reach changes nothing. Each agent is looked up once per sweep to pick asks to mark; per-ask failures are
   * logged and skipped.
   * Contract: every target is looked up again (uncached) right before a mark or relist; a mark needs every target
   * unreachable, a relist one target reachable (`unknown` never counts). Inside the store lock the write happens only
   * if the ask is still closed and its record is exactly the one judged; otherwise it is skipped with no log line. One
   * `clear_undelivered` line (`abandoned`) or `relist_undelivered` line (`relisted`), with the record's message count,
   * is written after the write is on disk; a failed log line is only reported on stderr, since nothing was destroyed.
   * Returns the `workspaceId/id` of every ask closed, marked abandoned or relisted.
   */
  async sweepUnreachable(
    reach: (agentId: string) => Promise<Reach>,
    by = "asks-reachability-sweep",
  ): Promise<{ closed: string[]; abandoned: string[]; relisted: string[] }> {
    const lookUp = (agentId: string): Promise<Reach> =>
      reach(agentId).catch((error): Reach => ({ reachable: "unknown", reason: error instanceof Error ? error.message : String(error) }));
    const looked = new Map<string, Promise<Reach>>();
    const reachOf = (agentId: string): Promise<Reach> => {
      const known = looked.get(agentId);
      if (known) return known;
      const next = lookUp(agentId);
      looked.set(agentId, next);
      return next;
    };

    const closed: string[] = [];
    for (const ask of this.store.list().filter((ask) => OPEN_STATUSES.includes(ask.status))) {
      const owner = await reachOf(ask.ownerAgentId);
      if (owner.reachable !== false) continue;
      const reason = `Owner ${ask.ownerAgentId} can never hear an answer (${owner.reason}); closed by the reachability sweep. Re-raise or queue the work if it is still wanted.`;
      try {
        await this.close({ workspaceId: ask.workspaceId, id: ask.id, reason, by }, { recheck: lookUp });
        closed.push(`${ask.workspaceId}/${ask.id}`);
      } catch {
        // close() logged the refusal (a live or now reachable owner, or the ask closed or moved meanwhile).
      }
    }

    // An answer goes to the agent its outbox entry names (an ask can hold one to an owner it moved from).
    const targetsOf = (ask: Ask): string[] => [...new Set(ask.undelivered!.messages.map((message) => this.outbox.get(message.id)?.agentId ?? ask.ownerAgentId))];
    /** Writes the judged ask's new record if it is unchanged under the lock, then logs; true when written. */
    const rewrite = async (ask: Ask, patch: Pick<Ask, "undelivered" | "orphaned">, verb: "clear_undelivered" | "relist_undelivered", reason: string): Promise<boolean> => {
      const record = ask.undelivered!;
      const base = { verb, workspaceId: ask.workspaceId, id: ask.id, by, ownerAgentId: ask.ownerAgentId, before: ask.status };
      const judged = JSON.stringify(record);
      const skipped = { now: false };
      const unchanged = (current: Ask) => {
        // Reopened, delivered, newly held, marked or relisted since it was judged: left for the next sweep.
        if (!OPEN_STATUSES.includes(current.status) && JSON.stringify(current.undelivered) === judged) return;
        skipped.now = true;
        throw new Error("changed since it was judged");
      };
      try {
        const written = await this.store.update(ask.workspaceId, ask.id, patch, { touch: false, inLock: unchanged });
        const count = verb === "clear_undelivered" ? { abandoned: record.messages.length } : { relisted: record.messages.length };
        try {
          this.log({ at: new Date().toISOString(), ...base, reason, after: written.status, ...count });
        } catch (logError) {
          console.error(`[asks] reachability sweep could not log a ${verb}`, logError);
        }
        return true;
      } catch (error) {
        if (skipped.now) return false;
        try {
          this.log({ at: new Date().toISOString(), ...base, reason, error: error instanceof Error ? error.message : String(error) });
        } catch (logError) {
          console.error("[asks] reachability sweep could not log", error, logError);
        }
        return false;
      }
    };

    const relisted: string[] = [];
    for (const ask of this.store.list().filter((ask) => !OPEN_STATUSES.includes(ask.status) && ask.undelivered?.abandoned)) {
      const targets = targetsOf(ask);
      // Looked up fresh, never from this sweep's picks: only a confirmed reachable target relists the ask.
      const fresh = await Promise.all(targets.map(lookUp));
      const back = targets.filter((_, index) => fresh[index]!.reachable === true);
      if (!back.length) continue;
      const { abandoned: _mark, ...kept } = ask.undelivered!;
      const reason = back.map((agentId) => `owner ${agentId} can be reached again`).join("; ");
      // The card's "owner cannot be woken" flag is cleared only when it is the ask's current owner that came back.
      const orphan = back.includes(ask.ownerAgentId) ? { orphaned: undefined } : {};
      if (await rewrite(ask, { undelivered: kept, ...orphan }, "relist_undelivered", reason)) relisted.push(`${ask.workspaceId}/${ask.id}`);
    }

    const abandoned: string[] = [];
    for (const ask of this.store.list().filter((ask) => !OPEN_STATUSES.includes(ask.status) && ask.undelivered?.messages.length && !ask.undelivered.abandoned)) {
      const targets = targetsOf(ask);
      const picked = await Promise.all(targets.map(reachOf));
      if (picked.some((target) => target.reachable !== false)) continue;
      // Looked up again, uncached, right before the mark: a pause may have written a usable row since the pick.
      const fresh = await Promise.all(targets.map(lookUp));
      const reasons = fresh.flatMap((target, index) => (target.reachable === false ? [`owner ${targets[index]} can never be woken: ${target.reason}`] : []));
      if (reasons.length !== targets.length) continue;
      const reason = reasons.join("; ");
      const abandonedAt = { at: new Date().toISOString(), reason };
      if (await rewrite(ask, { undelivered: { ...ask.undelivered!, abandoned: abandonedAt } }, "clear_undelivered", reason)) abandoned.push(`${ask.workspaceId}/${ask.id}`);
    }
    return { closed, abandoned, relisted };
  }

  /** The closed asks, in every workspace, that the open list still shows because a message was not delivered; newest first. */
  undelivered(): { asks: UndeliveredAsk[] } {
    const asks = listAnswer(this.store.list()).asks.flatMap((ask) => {
      if (OPEN_STATUSES.includes(ask.status) || !ask.undelivered) return [];
      const { workspaceId, id, title, status, ownerAgentId, undelivered: { at, reason } } = ask;
      const messages = this.unsentMessages(ask);
      return [{ workspaceId, id, title, status, ownerAgentId, at, reason, messages, needsIncludeHumanAnswers: messages.some(mayBeAnswer) }];
    });
    return { asks };
  }

  /**
   * Give up on a closed ask's undelivered messages, in any workspace: they are retired (never sent) and the ask leaves
   * the list. Logs who, why and each message in full. Refuses, changing nothing, when the ask is missing, open or has
   * nothing undelivered, or when a message is, or may be, a human answer and `includeHumanAnswers` is not true.
   */
  async dismiss({ workspaceId, id, by, reason, includeHumanAnswers }: z.output<typeof DismissInputSchema>): Promise<{ ask: Ask }> {
    const base = { verb: "dismiss_undelivered" as const, workspaceId, id, by, reason };
    const before = this.store.get(workspaceId, id);
    try {
      if (!before) throw new AskNotFoundError(`no ask ${workspaceId}/${id}. Nothing was changed.`);
      if (OPEN_STATUSES.includes(before.status)) throw new AskStillOpenError(`${workspaceId}/${id} is ${before.status}; close it first. Nothing was changed.`);
      if (!before.undelivered) throw new NothingUndeliveredError(`${workspaceId}/${id} has no undelivered messages. Nothing was changed.`);
      const messages = this.unsentMessages(before);
      const answers = messages.filter(mayBeAnswer);
      if (answers.length && !includeHumanAnswers) {
        const texts = answers.map((message) => `- ${message.kind ?? "untagged"} ${message.id}: ${message.text}`).join("\n");
        throw new HumanAnswerHeldError(
          `${workspaceId}/${id} holds ${answers.length} message(s) that are, or may be, human answers. Nothing was changed. Read them; to give up on them too, pass includeHumanAnswers: true.\n${texts}`,
        );
      }
      // Logged first, so the text is on disk before the outbox may trim it. Nothing is awaited between the checks and
      // the retire, so a reopen cannot slip in.
      this.log({ at: new Date().toISOString(), ...base, ownerAgentId: before.ownerAgentId, before: before.status, after: before.status, messages });
      await this.outbox.retire(before, `dismissed by ${by}: ${reason}`);
      // The retire cleared the outbox's messages from the record; this clears the ones the outbox no longer had.
      await dropUndelivered(this.store, before, messages.map((message) => message.id));
      return { ask: this.store.get(workspaceId, id)! };
    } catch (error) {
      this.log({ at: new Date().toISOString(), ...base, ownerAgentId: before?.ownerAgentId, before: before?.status, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /** The ask's unsent messages: the outbox's, plus those its record lists that the outbox no longer holds as unsent. */
  private unsentMessages(ask: Ask): UnsentMessage[] {
    const unsent = this.outbox.unsent(ask);
    const recorded = (ask.undelivered?.messages ?? []).filter((message) => !unsent.some((entry) => entry.id === message.id));
    return [
      ...unsent.map(({ id, kind, text }) => ({ id, kind, text })),
      ...recorded.map(({ id, text }) => ({ id, kind: this.outbox.get(id)?.kind, text })),
    ];
  }

  private requireOpen(workspaceId: string, id: string): Ask {
    const ask = this.store.get(workspaceId, id);
    if (!ask) throw new AskNotFoundError(`no ask ${workspaceId}/${id}. Nothing was changed.`);
    if (!OPEN_STATUSES.includes(ask.status)) throw new AskAlreadyClosedError(`${workspaceId}/${id} is already ${ask.status}. Nothing was changed.`);
    return ask;
  }

  private requireOwnerClosed(ask: Ask, state: OwnerState): void {
    if (state === "running" || state === "idle") {
      throw new AskOwnerLiveError(`${ask.workspaceId}/${ask.id} owner ${ask.ownerAgentId} is ${state}; ask it to close or hand off its own ask. Nothing was changed.`);
    }
  }

  private async create(workspaceId: string, agentId: string, input: z.output<typeof CreateInput>): Promise<Ask> {
    checkActions(input.actions);
    if (input.kind === "decision" && input.actions.filter((action) => action.kind === "resolve").length < 2) {
      throw new Error('A decision needs at least two "resolve" actions, one per option');
    }
    // The owner is mid-turn whenever it calls a tool, so a new ask starts in_progress (automatic).
    const ask: NewAsk = { ...input, workspaceId, ownerAgentId: agentId, status: "in_progress", autoStatus: true };
    const created = await this.store.create(ask);
    this.flipLog({ at: created.createdAt, cause: "owner_call", workspaceId, askId: created.id, ownerAgentId: agentId, from: "open", to: "in_progress" });
    return created;
  }

  private require(workspaceId: string, id: string): Ask {
    const ask = this.store.get(workspaceId, id);
    if (!ask) throw new Error(`No ask ${id} in this workspace`);
    return ask;
  }
}

/** How long act and refresh wait for delivery; Paseo gives plugin requests 60 s, and a resume can take that long. */
export const ACT_DEADLINE_MS = 5_000;

/** True when the work finished within ms; the work keeps running either way. */
async function finishedWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What the owner hears when another agent changes its ask: the ask's side chat carries what the human decided there. */
function kindFrom(agentId: string, ask: Ask): DeliveryKind {
  return agentId === ask.discussionAgentId ? "answer" : "notice";
}

/** True for a human answer and for a message saved before kinds existed, which may be one. */
function mayBeAnswer({ kind }: Pick<OutboxDelivery, "kind">): boolean {
  return kind !== "reminder" && kind !== "notice";
}

function checkActions(actions: z.output<typeof ActionInput>[]): void {
  for (const action of actions) {
    if (action.kind === "open" && !action.url) throw new Error(`Action "${action.label}" is "open" but has no url`);
  }
  if (actions.filter((action) => action.recommended).length > 1) throw new Error("Recommend at most one action");
}

function summary(ask: Ask): string {
  return `${ask.id} [${ask.status}] ${ask.kind}: ${ask.title}`;
}

function render(ask: Ask): ToolResult {
  const actions = ask.actions.map((action) => `${action.id} ${action.kind} "${action.label}"`).join(", ");
  return { text: `${summary(ask)}${actions ? `\nactions: ${actions}` : ""}` };
}
