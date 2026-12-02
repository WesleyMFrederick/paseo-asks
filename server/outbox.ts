import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Delivery {
  id: string;
  agentId: string;
  workspaceId: string;
  /** Absent for messages about asks in general, such as the nudge or a refresh. */
  askId?: string;
  text: string;
  createdAt: string;
  /** `held`: the owner could not be reached (gone, not paused, a failed resume, or sends kept failing); retried only by a flush for that agent. */
  state: "pending" | "sent" | "failed" | "held";
  attempts: number;
  error?: string;
  /** Held because its owner cannot be woken; replayed onto the ask after a restart. */
  orphaned?: boolean;
  /** A resume of its owner failed, possibly halfway: never sent until a later wake succeeds or the governor verifies a resume. */
  unverified?: boolean;
  /** When the latest resume failed; a governor `resumed` row after it clears `unverified`. */
  failedWakeAt?: string;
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

  /** One kept message, with its error if any; undefined once it has aged out of the kept history. */
  get(id: string): Delivery | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  /** Where one message stands; undefined once it has aged out of the kept history. */
  state(id: string): Delivery["state"] | undefined {
    return this.entries.find((entry) => entry.id === id)?.state;
  }

  enqueue(input: Pick<Delivery, "agentId" | "workspaceId" | "askId" | "text">): Delivery {
    const delivery: Delivery = {
      ...input,
      id: `${this.now().getTime().toString(36)}-${(this.seq++).toString(36)}`,
      createdAt: this.now().toISOString(),
      state: "pending",
      attempts: 0,
    };
    this.entries.push(delivery);
    this.save();
    return delivery;
  }

  /**
   * Delivers what can be delivered now. Calls are serialized so nothing is sent twice, and a call while a flush for
   * the same agent is queued and not started returns that one. `flush()` takes pending messages only;
   * `flush(agentId)` also retries that agent's held ones. An archived owner is woken before the send.
   */
  flush(agentId?: string): Promise<void> {
    const key = agentId ?? "";
    const waiting = this.queued.get(key);
    if (waiting) return waiting;
    this.outstanding += 1;
    const run = this.flushing
      .then(() => {
        this.queued.delete(key);
        return this.flushNow(agentId);
      })
      .catch((error) => console.error("[asks] outbox flush failed", error))
      .finally(() => {
        this.outstanding -= 1;
      });
    this.queued.set(key, run);
    this.flushing = run;
    return run;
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
        const groups = new Map<string, Delivery[]>();
        for (const entry of this.held()) {
          const key = JSON.stringify([entry.error ?? "", entry.orphaned === true]);
          groups.set(key, [...(groups.get(key) ?? []), entry]);
        }
        for (const batch of groups.values()) {
          await this.hooks.held?.(batch, { reason: batch[0]!.error ?? "not delivered", orphaned: batch[0]!.orphaned === true });
        }
      })
      .catch((error) => console.error("[asks] outbox reconcile failed", error));
    return this.flushing;
  }

  private async flushNow(agentId?: string): Promise<void> {
    const byAgent = new Map<string, Delivery[]>();
    const due = agentId ? this.entries.filter((entry) => entry.agentId === agentId && (entry.state === "pending" || entry.state === "held")) : this.pending();
    for (const entry of due) {
      byAgent.set(entry.agentId, [...(byAgent.get(entry.agentId) ?? []), entry]);
    }
    for (const [target, batch] of byAgent) {
      let state: AgentState;
      try {
        state = await this.courier.state(target);
      } catch (error) {
        // Not idle: a send could unarchive an owner the governor did not pause. Stays as it was, with the error shown.
        const reason = `owner lookup failed: ${error instanceof Error ? error.message : String(error)}`;
        for (const entry of batch) entry.error = reason;
        this.save();
        await this.hooks.held?.(batch, { reason, orphaned: false });
        continue;
      }
      if (state === "running") continue;
      if (state === "gone") {
        await this.hold(batch, "agent is gone", true);
        continue;
      }
      if (state === "archived") {
        const woken = await this.courier.wake(target);
        if (woken.kind === "not_paused") {
          await this.hold(batch, woken.reason, true);
          continue;
        }
        if (woken.kind === "failed") {
          // A resume can fail halfway (imported, then a check failed): held at once, sent only after a successful wake
          // or a resume the governor verified.
          await this.hold(batch, woken.reason, false, this.now().toISOString());
          continue;
        }
        for (const entry of batch) this.trust(entry);
      } else if (batch.some((entry) => entry.unverified)) {
        // Resumed by hand: the governor appends a `resumed` row only after its checks pass.
        const since = batch.map((entry) => entry.failedWakeAt ?? "").sort().at(-1) ?? "";
        if (!since || !(await this.courier.verified?.(target, since))) {
          await this.hold(batch, `an earlier resume failed; run agent-governor resume ${target} by hand`, false);
          continue;
        }
        for (const entry of batch) this.trust(entry);
      }
      try {
        await this.courier.send(target, batch.map((entry) => entry.text).join("\n"), batch[0]!.id);
        for (const entry of batch) entry.state = "sent";
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        for (const entry of batch) {
          entry.attempts += 1;
          entry.error = reason;
          if (entry.attempts >= MAX_ATTEMPTS) entry.state = "held";
        }
        this.save();
        await this.hooks.held?.(batch, { reason, orphaned: false });
        continue;
      }
      this.save();
      await this.hooks.delivered?.(batch);
    }
  }

  /** Keeps the batch, undelivered, until a flush for that agent finds it reachable. `failedWakeAt`: a resume just failed. */
  private async hold(batch: Delivery[], reason: string, orphaned: boolean, failedWakeAt?: string): Promise<void> {
    for (const entry of batch) {
      Object.assign(entry, { state: "held", error: reason, orphaned });
      if (failedWakeAt) Object.assign(entry, { unverified: true, failedWakeAt });
    }
    this.save();
    await this.hooks.held?.(batch, { reason, orphaned });
  }

  private trust(entry: Delivery): void {
    delete entry.unverified;
    delete entry.failedWakeAt;
  }

  private save(): void {
    // Held messages are not delivered yet, so like pending ones they are never trimmed.
    const pending = this.entries.filter((entry) => entry.state === "pending" || entry.state === "held");
    const settled = this.entries.filter((entry) => entry.state !== "pending" && entry.state !== "held").slice(-KEEP_DELIVERED);
    this.entries = [...settled, ...pending].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.entries, null, 2));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
