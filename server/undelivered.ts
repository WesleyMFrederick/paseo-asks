import { OPEN_STATUSES } from "../shared/asks";
import type { OutboxHooks } from "./outbox";
import type { AskStore } from "./store";

/** Records on each ask the answers the outbox could not deliver yet, and clears the record once they go out. */
export function undeliveredHooks(store: AskStore): OutboxHooks {
  return {
    async held(deliveries, { reason, orphaned }) {
      for (const delivery of deliveries) {
        if (!delivery.askId) continue;
        const ask = store.get(delivery.workspaceId, delivery.askId);
        if (!ask) continue;
        const previous = ask.undelivered?.messages ?? [];
        const messages = previous.some((message) => message.id === delivery.id) ? previous : [...previous, { id: delivery.id, text: delivery.text }];
        // A closed ask gets the record too: a "done" answer still was not heard.
        const orphan = orphaned && OPEN_STATUSES.includes(ask.status) ? { orphaned: true } : {};
        await store.update(ask.workspaceId, ask.id, { undelivered: { at: new Date().toISOString(), reason, messages }, ...orphan }, { touch: false });
      }
    },
    // Removes only the delivered messages: an ask can still hold another answer, e.g. one to an owner it moved from.
    async delivered(deliveries) {
      for (const delivery of deliveries) {
        if (!delivery.askId) continue;
        const ask = store.get(delivery.workspaceId, delivery.askId);
        const record = ask?.undelivered;
        if (!ask || !record?.messages.some((message) => message.id === delivery.id)) continue;
        const messages = record.messages.filter((message) => message.id !== delivery.id);
        const patch = messages.length ? { undelivered: { ...record, messages } } : { undelivered: undefined, orphaned: undefined };
        await store.update(ask.workspaceId, ask.id, patch, { touch: false });
      }
    },
  };
}
