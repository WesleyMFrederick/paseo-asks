import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What a message about an ask carries. `answer`: something the human decided or asked for. `reminder`: a bare Remind me
 * press. `notice`: news from the plugin or another agent.
 */
export type DeliveryKind = "answer" | "reminder" | "notice";

export interface Delivery {
  id: string;
  agentId: string;
  workspaceId: string;
  /** Absent for messages about asks in general, such as the nudge or a refresh. */
  askId?: string;
  /** Absent on messages about asks in general, and on ones saved before kinds existed: those may be a human answer. */
  kind?: DeliveryKind;
  text: string;
  createdAt: string;
  /** `held`: the owner could not be reached (gone, not paused, a failed resume, or sends kept failing); retried only by a flush for that agent. */
  state: "pending" | "sent" | "failed" | "held" | "retired";
  /** Why a `retired` message is never sent. */
  retired?: { at: string; reason: string };
  attempts: number;
  error?: string;
  /** Held because its owner cannot be woken; replayed onto the ask after a restart. */
  orphaned?: boolean;
  /**
   * A resume of its owner started and did not succeed (it failed, possibly halfway, or the plugin stopped mid-resume):
   * neither it nor any other message to that owner is sent until a later wake succeeds or the governor verifies a
   * resume. Saved before the resume command runs.
   */
  unverified?: boolean;
  /** When the latest resume started; a governor `resumed` row after it clears `unverified`. */
  wakeStartedAt?: string;
}

/** `archived`: the Paseo record has archivedAt; `gone`: no record. */
export type AgentState = "idle" | "running" | "archived" | "gone";

export type WakeResult =
  /** The owner is back and can hear a message. */
  | { kind: "woken" }
  /** The owner was not paused by the governor (or no wake is configured), so it cannot be woken. */
  | { kind: "not_paused"; reason: string }
  /** A resume was attempted and failed. */
  | { kind: "failed"; reason: string };

export interface Courier {
  state(agentId: string): Promise<AgentState>;
  send(agentId: string, text: string, messageId: string): Promise<void>;
  wake(agentId: string): Promise<WakeResult>;
  /** Whether the governor verified the agent resumed after `since` (ISO time); absent means never. */
  verified?(agentId: string, since: string): Promise<boolean>;
}

export interface OutboxHooks {
  /**
   * Called when a batch could not be delivered: wake or send failed, or the owner lookup failed (orphaned false), or
   * the owner is not paused / gone (orphaned true). Must be idempotent: a restart replays it for held entries.
   */
  held?(deliveries: Delivery[], info: { reason: string; orphaned: boolean }): Promise<void>;
  /** Called after a batch was sent. Must be idempotent: a restart replays it for sent entries. */
  delivered?(deliveries: Delivery[]): Promise<void>;
  /** Called after messages were retired unsent. Must be idempotent: a restart replays it for retired entries. */
  retired?(deliveries: Delivery[]): Promise<void>;
}

const MAX_ATTEMPTS = 5;
const KEEP_DELIVERED = 200;

/**
 * Messages to agents, written to disk before any send. A message waits while its agent runs a
 * turn (a send mid-turn would interrupt it) and goes out batched once the agent is idle.
 */
export class Outbox {
  private readonly path: string;
  private entries: Delivery[];
  private flushing: Promise<void> = Promise.resolve();
  /** Flushes queued and not started yet, by agent ("" for all), so repeated calls share one. */
  private readonly queued = new Map<string, Promise<void>>();
  private outstanding = 0;
  private seq = 0;
  /** Saved, but no flush takes them until `release` (or a restart): their ask write has not finished yet. */
  private readonly staged = new Set<string>();
  /** Retired, but their ask write has not finished yet: kept on disk so a restart can replay it. */
  private readonly retiring = new Set<Delivery>();

  constructor(
    root: string,
    private readonly courier: Courier,
    private readonly hooks: OutboxHooks = {},
    private readonly now: () => Date = () => new Date(),
  ) {
    this.path = join(root, "outbox.json");
    this.entries = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : [];
  }

  pending(agentId?: string): Delivery[] {
    return this.entries.filter((entry) => entry.state === "pending" && (!agentId || entry.agentId === agentId));
  }

  /** Messages that could not reach their agent; only a flush for that agent retries them. */
  held(agentId?: string): Delivery[] {
    return this.entries.filter((entry) => entry.state === "held" && (!agentId || entry.agentId === agentId));
  }

  /** True while a message for this ask has not reached its owner: pending, or held because the owner could not be reached. */
  awaitingDelivery(agentId: string, askId: string): boolean {
    return this.entries.some((entry) => entry.agentId === agentId && entry.askId === askId && (entry.state === "pending" || entry.state === "held"));
  }

  /** One kept message, with its error if any; undefined once it has aged out of the kept history. */
  get(id: string): Delivery | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  /** Where one message stands; undefined once it has aged out of the kept history. */
  state(id: string): Delivery["state"] | undefined {
    return this.entries.find((entry) => entry.id === id)?.state;
  }

  /** `staged`: kept from flushes until `release` or `remove`, for a message whose ask write follows. */
  enqueue(input: Pick<Delivery, "agentId" | "workspaceId" | "askId" | "kind" | "text">, options: { staged?: boolean } = {}): Delivery {
    const delivery: Delivery = {
      ...input,
      id: `${this.now().getTime().toString(36)}-${(this.seq++).toString(36)}`,
      createdAt: this.now().toISOString(),
      state: "pending",
      attempts: 0,
    };
    this.entries.push(delivery);
    this.save();
    if (options.staged) this.staged.add(delivery.id);
    return delivery;
  }

  /** Lets flushes take a staged message: its ask write is done. */
  release(id: string): void {
    this.staged.delete(id);
  }

  /**
   * Delivers what can be delivered now. Calls are serialized so nothing is sent twice, and a call while a like flush
   * (same agent, same wake option) is queued and not started returns that one. `flush()` takes pending messages only;
   * `flush(agentId)` also retries that agent's held ones. Only `wake: true` resumes an archived owner: the resume
   * command is heavy, so only a human action on one ask (one owner) may run it; any other flush holds the batch.
   */
  flush(agentId?: string, options: { wake?: boolean } = {}): Promise<void> {
    const wake = agentId !== undefined && options.wake === true;
    const key = `${agentId ?? ""}${wake ? "\0wake" : ""}`;
    const waiting = this.queued.get(key);
    if (waiting) return waiting;
    this.outstanding += 1;
    const run = this.flushing
      .then(() => {
        this.queued.delete(key);
        return this.flushNow(agentId, wake);
      })
      .catch((error) => console.error("[asks] outbox flush failed", error))
      .finally(() => {
        this.outstanding -= 1;
      });
    this.queued.set(key, run);
    this.flushing = run;
    return run;
  }

  /** Drops a staged message: its ask write failed, so the press it answers did not happen. */
  remove(id: string): void {
    if (!this.staged.delete(id)) return;
    this.entries = this.entries.filter((entry) => entry.id !== id);
    this.save();
  }

  /**
   * Gives up on this ask's unsent messages that `match` picks: they move to the state `retired` and are never sent.
   * Contract: takes effect at once, without waiting for a running flush, which drops retired messages before each send.
   * Only a message whose send had already started can still arrive; it then ends as `sent`.
   */
  async retire(ask: { workspaceId: string; id: string }, reason: string, match: (entry: Delivery) => boolean = () => true): Promise<Delivery[]> {
    const given = this.unsent(ask).filter(match);
    if (!given.length) return given;
    const at = this.now().toISOString();
    for (const entry of given) {
      Object.assign(entry, { state: "retired", retired: { at, reason } });
      this.retiring.add(entry);
    }
    this.save();
    await this.hooks.retired?.(given);
    for (const entry of given) this.retiring.delete(entry);
    return given;
  }

  /** This ask's messages that no agent has received: pending or held. */
  unsent(ask: { workspaceId: string; id: string }): Delivery[] {
    return this.entries.filter((entry) => entry.workspaceId === ask.workspaceId && entry.askId === ask.id && (entry.state === "pending" || entry.state === "held"));
  }

  /** A flush is running or queued; the timer skips a tick then rather than queue behind a slow wake. */
  busy(): boolean {
    return this.outstanding > 0;
  }

  /**
   * Replays the ask bookkeeping for saved entries, once at plugin start: a stop between the outbox write and the
   * hook's ask write must not leave an ask without its undelivered record (or with a stale one).
   */
  reconcile(): Promise<void> {
    this.flushing = this.flushing
      .then(async () => {
        const sent = this.entries.filter((entry) => entry.state === "sent");
        if (sent.length) await this.hooks.delivered?.(sent);
        const retired = this.entries.filter((entry) => entry.state === "retired");
        if (retired.length) await this.hooks.retired?.(retired);
        const groups = new Map<string, Delivery[]>();
        // Pending with an error: a send or owner lookup failed, which the ask shows as not delivered too.
        for (const entry of this.entries.filter((entry) => entry.state === "held" || (entry.state === "pending" && entry.error !== undefined))) {
          const key = JSON.stringify([entry.error ?? "", entry.orphaned === true]);
          groups.set(key, [...(groups.get(key) ?? []), entry]);
        }
        for (const batch of groups.values()) {
          await this.reportHeld(batch, { reason: batch[0]!.error ?? "not delivered", orphaned: batch[0]!.orphaned === true });
        }
      })
      .catch((error) => console.error("[asks] outbox reconcile failed", error));
    return this.flushing;
  }

  private async flushNow(agentId: string | undefined, wake: boolean): Promise<void> {
    const byAgent = new Map<string, Delivery[]>();
    const due = (agentId ? this.entries.filter((entry) => entry.agentId === agentId && (entry.state === "pending" || entry.state === "held")) : this.pending()).filter(
      (entry) => !this.staged.has(entry.id),
    );
    for (const entry of due) {
      byAgent.set(entry.agentId, [...(byAgent.get(entry.agentId) ?? []), entry]);
    }
    for (const [target, taken] of byAgent) {
      // Messages can be retired during any await below, so the batch is cut again after each one.
      let batch = taken.filter(unretired);
      let state: AgentState;
      try {
        state = await this.courier.state(target);
      } catch (error) {
        // Not idle: a send could unarchive an owner the governor did not pause. Stays as it was, with the error shown.
        const reason = `owner lookup failed: ${error instanceof Error ? error.message : String(error)}`;
        batch = batch.filter(unretired);
        for (const entry of batch) entry.error = reason;
        this.save();
        await this.reportHeld(batch, { reason, orphaned: false });
        continue;
      }
      batch = batch.filter(unretired);
      if (!batch.length || state === "running") continue;
      if (state === "gone") {
        await this.hold(batch, "agent is gone", true);
        continue;
      }
      if (state === "archived") {
        if (!wake) {
          await this.hold(batch, "owner is paused; it is woken on your next action on this ask", false);
          continue;
        }
        // Saved before the command runs: if the plugin stops mid-resume, a restart must not trust the thread.
        const before = batch.map((entry) => ({ unverified: entry.unverified, wakeStartedAt: entry.wakeStartedAt }));
        const startedAt = this.now().toISOString();
        for (const entry of batch) Object.assign(entry, { unverified: true, wakeStartedAt: startedAt });
        this.save();
        const woken = await this.courier.wake(target);
        if (woken.kind === "not_paused") {
          // No resume command ran, so nothing could be half-done: the marks go back to what they were.
          batch.forEach((entry, index) => {
            const prior = before[index]!;
            if (prior.unverified) Object.assign(entry, prior);
            else this.trust(entry);
          });
          await this.hold(batch, woken.reason, true);
          continue;
        }
        if (woken.kind === "failed") {
          // A resume can fail halfway (imported, then a check failed): held at once, sent only after a successful wake
          // or a resume the governor verified.
          await this.hold(batch, woken.reason, false);
          continue;
        }
        // Every message to this owner, retired ones too: their marks speak for the thread.
        for (const entry of this.entries.filter((entry) => entry.agentId === target)) this.trust(entry);
      } else {
        // Trust covers the owner, not one batch: a new answer must not reach a thread an earlier resume left
        // unverified, even when the timer's flush sees only that answer. Resumed by hand: the governor appends a
        // `resumed` row only after its checks pass.
        const unverified = this.entries.filter((entry) => entry.agentId === target && entry.state !== "sent" && entry.unverified);
        if (unverified.length) {
          const since = unverified.map((entry) => entry.wakeStartedAt ?? "").sort().at(-1) ?? "";
          if (!since || !(await this.courier.verified?.(target, since))) {
            await this.hold(batch, `an earlier resume failed; run agent-governor resume ${target} by hand`, false);
            continue;
          }
          for (const entry of unverified) this.trust(entry);
        }
      }
      batch = batch.filter(unretired);
      if (!batch.length) {
        this.save();
        continue;
      }
      try {
        // The delivery id lets the thread spot a repeat: delivery is at least once (a lost acknowledgement re-sends).
        // The id stays last on every message: cc-workflows-plugin's decision_ask matches Remind me messages with it at the end.
        await this.courier.send(target, batch.map((entry) => `${entry.text} (delivery ${entry.id})`).join("\n"), batch[0]!.id);
        for (const entry of batch) entry.state = "sent";
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        for (const entry of batch) {
          entry.attempts += 1;
          entry.error = reason;
          if (entry.attempts >= MAX_ATTEMPTS && unretired(entry)) entry.state = "held";
        }
        this.save();
        await this.reportHeld(batch, { reason, orphaned: false });
        continue;
      }
      this.save();
      await this.hooks.delivered?.(batch);
    }
  }

  /** Keeps the batch, undelivered, until a flush for that agent finds it reachable. */
  private async hold(batch: Delivery[], reason: string, orphaned: boolean): Promise<void> {
    const kept = batch.filter(unretired);
    for (const entry of kept) Object.assign(entry, { state: "held", error: reason, orphaned });
    this.save();
    await this.reportHeld(kept, { reason, orphaned });
  }

  /** Runs the held hook, then takes back what it recorded for a message retired before or while it ran. */
  private async reportHeld(batch: Delivery[], info: { reason: string; orphaned: boolean }): Promise<void> {
    const kept = batch.filter(unretired);
    if (kept.length) await this.hooks.held?.(kept, info);
    const retired = kept.filter((entry) => !unretired(entry));
    if (retired.length) await this.hooks.retired?.(retired);
  }

  private trust(entry: Delivery): void {
    delete entry.unverified;
    delete entry.wakeStartedAt;
  }

  private save(): void {
    // Held messages are not delivered yet, so like pending ones they are never trimmed. Retired ones are (the act log
    // has their text), except while their `unverified` mark still protects the owner's thread.
    const kept = (entry: Delivery) =>
      entry.state === "pending" || entry.state === "held" || (entry.state === "retired" && (entry.unverified === true || this.retiring.has(entry)));
    const pending = this.entries.filter(kept);
    const settled = this.entries.filter((entry) => !kept(entry)).slice(-KEEP_DELIVERED);
    this.entries = [...settled, ...pending].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.entries, null, 2));
    renameSync(`${this.path}.tmp`, this.path);
  }
}

function unretired(entry: Delivery): boolean {
  return entry.state !== "retired";
}
