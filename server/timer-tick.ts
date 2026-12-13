import type { Outbox } from "./outbox";

/**
 * One tick of the plugin's 20 s timer: flush pending answers, and run the reachability sweep when its period is due.
 * Contract: the sweep is gated only on its own period and on no sweep running, never on the outbox being busy; a
 * pending answer that cannot go out (its owner runs) starts a flush on every tick, which would otherwise starve the
 * sweep. The sweep deletes nothing (it marks held answers abandoned), so it needs no ordering with flushes.
 */
export function timerTick({
  outbox,
  sweep,
  sweepEveryMs,
  now = () => Date.now(),
}: {
  outbox: Pick<Outbox, "busy" | "pending" | "flush">;
  /** Null when the sweep is off (no wake.json). */
  sweep: (() => Promise<void>) | null;
  sweepEveryMs: number;
  now?: () => number;
}): () => void {
  let sweeping = false;
  let lastSweep = Number.NEGATIVE_INFINITY;
  return () => {
    // A tick during a running flush (a slow resume) is skipped, not queued behind it.
    if (!outbox.busy() && outbox.pending().length) void outbox.flush();
    if (!sweep || sweeping || now() - lastSweep < sweepEveryMs) return;
    sweeping = true;
    lastSweep = now();
    void sweep().finally(() => {
      sweeping = false;
    });
  };
}
