import type { Ask } from "../shared/asks";
import type { AskStore } from "./store";

/** One line per automatic status flip. */
export interface FlipLogEntry {
  at: string;
  cause: "turn_started" | "turn_ended" | "owner_call" | "reconcile";
  workspaceId: string;
  askId: string;
  ownerAgentId: string;
  from: Ask["status"];
  to: Ask["status"];
}

export type OwnerState = "running" | "idle" | "gone";

/**
 * Keeps an ask `in_progress` while its owner runs a turn and `open` while the owner is idle. A human send holds it
 * `in_progress` until the owner has received the message; the owner's turn ending after that opens it again.
 */
export class RunStatus {
  constructor(
    private readonly store: AskStore,
    private readonly log: (entry: FlipLogEntry) => void,
    /** True while a human send for this ask still waits in the outbox, so the owner has not received it. */
    private readonly awaitingDelivery: (ask: Ask) => boolean = () => false,
  ) {}

  /** The owner started a turn: its open asks become in_progress (automatic). */
  async turnStarted(agentId: string): Promise<void> {
    for (const ask of this.store.list()) {
      if (ask.ownerAgentId === agentId && ask.status === "open") await this.flip(ask, "in_progress", true, "turn_started");
    }
  }

  /** The owner's turn ended: asks it did not hold in_progress by choice go back to open, unless a send has not reached it. */
  async turnEnded(agentId: string): Promise<void> {
    for (const ask of this.store.list()) {
      if (ask.ownerAgentId === agentId && this.releasable(ask)) {
        await this.flip(ask, "open", false, "turn_ended");
      }
    }
  }

  /**
   * Repairs missed events and plugin reloads from the owners' real state. One lookup per owner. A send still waiting in
   * the outbox keeps its ask in_progress even when the owner is idle.
   */
  async reconcile(state: (agentId: string) => Promise<OwnerState>): Promise<void> {
    const states = new Map<string, Promise<OwnerState>>();
    for (const ask of this.store.list()) {
      const auto = this.releasable(ask);
      if (ask.status !== "open" && !auto) continue;
      const lookup = states.get(ask.ownerAgentId) ?? state(ask.ownerAgentId);
      states.set(ask.ownerAgentId, lookup);
      const running = (await lookup) === "running";
      if (auto && !running) await this.flip(ask, "open", false, "reconcile");
      else if (ask.status === "open" && running) await this.flip(ask, "in_progress", true, "reconcile");
    }
  }

  /** Automatic in_progress that may open: not the owner's choice, and no send still on its way to the owner. */
  private releasable(ask: Ask): boolean {
    return ask.status === "in_progress" && ask.autoStatus === true && !(ask.sentAt && this.awaitingDelivery(ask));
  }

  private async flip(ask: Ask, to: Ask["status"], autoStatus: boolean, cause: FlipLogEntry["cause"]): Promise<void> {
    if (!await this.store.flipStatus(ask, to, autoStatus)) return;
    this.log({ at: new Date().toISOString(), cause, workspaceId: ask.workspaceId, askId: ask.id, ownerAgentId: ask.ownerAgentId, from: ask.status, to });
  }
}
