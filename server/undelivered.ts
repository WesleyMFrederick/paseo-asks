import { OPEN_STATUSES, type Ask } from "../shared/asks";
import type { OutboxHooks } from "./outbox";
import type { AskStore } from "./store";

/**
 * Records on each ask the answers the outbox could not deliver yet, and clears the record once they go out or are
 * retired. Contract: each new record is computed under the store lock (`inLock`) from the ask as it is at write time,
 * because a retire can run beside a flush and neither may put back what the other removed.
 */
export function undeliveredHooks(store: AskStore): OutboxHooks {
  return {
    async held(deliveries, { reason, orphaned }) {
      for (const delivery of deliveries) {
        if (!delivery.askId) continue;
        if (!store.get(delivery.workspaceId, delivery.askId)) continue;
        await store.update(delivery.workspaceId, delivery.askId, {}, {
          touch: false,
          inLock: (current, next) => {
            const previous = current.undelivered?.messages ?? [];
            const messages = previous.some((message) => message.id === delivery.id) ? previous : [...previous, { id: delivery.id, text: delivery.text }];
            // A closed ask gets the record too: a "done" answer still was not heard.
            next.undelivered = { at: new Date().toISOString(), reason, messages };
            if (orphaned && OPEN_STATUSES.includes(current.status)) next.orphaned = true;
          },
        });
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
        await store.update(ask.workspaceId, ask.id, {}, {
          touch: false,
          inLock: (current, next) => {
            next.undelivered = without(current, [delivery.id]);
            if (!next.undelivered) next.orphaned = undefined;
          },
        });
      }
    },
    // Removes only the retired messages. The owner was not reached, so an orphaned flag stays.
    async retired(deliveries) {
      for (const { id, workspaceId, askId } of deliveries) {
        if (askId) await dropUndelivered(store, { workspaceId, id: askId }, [id]);
      }
    },
  };
}

/** Takes these messages off the ask's undelivered record; writes nothing when it has none of them. */
export async function dropUndelivered(store: AskStore, { workspaceId, id }: Pick<Ask, "workspaceId" | "id">, messageIds: readonly string[]): Promise<void> {
  if (!store.get(workspaceId, id)?.undelivered?.messages.some((message) => messageIds.includes(message.id))) return;
  await store.update(workspaceId, id, {}, { touch: false, inLock: (current, next) => void (next.undelivered = without(current, messageIds)) });
}

/** The ask's undelivered record less these messages; undefined once none is left. */
function without({ undelivered }: Ask, messageIds: readonly string[]): Ask["undelivered"] {
  const messages = (undelivered?.messages ?? []).filter((message) => !messageIds.includes(message.id));
  return messages.length ? { ...undelivered!, messages } : undefined;
}
