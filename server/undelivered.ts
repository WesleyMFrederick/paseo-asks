import { OPEN_STATUSES } from "../shared/asks";
import type { OutboxHooks } from "./outbox";
import type { AskStore } from "./store";

/**
 * Records on each ask the answers the outbox could not deliver yet, and clears the record once they go out.
 * Contract: each new record is computed under the store lock from the ask as it is at write time, so a reopen or a
 * sweep write that lands between the read and the write is never undone (e.g. a cleared abandoned mark put back).
 */
export function undeliveredHooks(store: AskStore): OutboxHooks {
  return {
    async held(deliveries, { reason, orphaned }) {
      for (const delivery of deliveries) {
        if (!delivery.askId || !store.get(delivery.workspaceId, delivery.askId)) continue;
        await store.update(delivery.workspaceId, delivery.askId, (ask) => {
          const previous = ask.undelivered?.messages ?? [];
          const known = previous.some((message) => message.id === delivery.id);
          const messages = known ? previous : [...previous, { id: delivery.id, text: delivery.text }];
          // A re-hold of answers already given up on (a restart's reconcile, a retry) keeps the sweep's mark; a new answer drops it.
          const abandoned = known ? ask.undelivered?.abandoned : undefined;
          // A closed ask gets the record too: a "done" answer still was not heard.
          const orphan = orphaned && OPEN_STATUSES.includes(ask.status) ? { orphaned: true } : {};
          return { undelivered: { at: new Date().toISOString(), reason, messages, ...(abandoned ? { abandoned } : {}) }, ...orphan };
        }, { touch: false });
      }
    },
    // Removes only the delivered messages: an ask can still hold another answer, e.g. one to an owner it moved from.
    // With none left, the owner was reached, so an orphaned flag (also a legacy one with no record) clears too.
    async delivered(deliveries) {
      for (const delivery of deliveries) {
        if (!delivery.askId) continue;
        const ask = store.get(delivery.workspaceId, delivery.askId);
        if (!ask) continue;
        const record = ask.undelivered;
        const messages = (record?.messages ?? []).filter((message) => message.id !== delivery.id);
        if (record && messages.length === record.messages.length && messages.length) continue;
        if (!record && !ask.orphaned) continue;
        await store.update(ask.workspaceId, ask.id, (current) => {
          const left = (current.undelivered?.messages ?? []).filter((message) => message.id !== delivery.id);
          return left.length ? { undelivered: { ...current.undelivered!, messages: left } } : { undelivered: undefined, orphaned: undefined };
        }, { touch: false });
      }
    },
  };
}
