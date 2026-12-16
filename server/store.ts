import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OPEN_STATUSES, prUrlOf } from "../shared/asks";
import type { Action, Ask } from "../shared/asks";

interface WorkspaceFile {
  nextId: number;
  asks: Ask[];
}

export type NewAsk = Pick<Ask, "workspaceId" | "ownerAgentId" | "kind" | "title" | "body" | "links" | "subscribe"> &
  Partial<Pick<Ask, "status" | "autoStatus">> & {
  actions: Omit<Action, "id">[];
};

export type AskPatch = Partial<
  Pick<Ask, "title" | "body" | "links" | "status" | "autoStatus" | "outcome" | "orphaned" | "undelivered" | "ownerAgentId" | "subscribe" | "pr" | "discussionAgentId" | "relayedTo">
> & {
  actions?: Omit<Action, "id">[];
};

/** One JSON file per workspace. Single writer (the plugin process), so a per-file promise chain is enough. */
export class AskStore {
  private readonly dir: string;
  private readonly cache = new Map<string, WorkspaceFile>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(root: string, private readonly now: () => Date = () => new Date()) {
    this.dir = join(root, "workspaces");
    mkdirSync(this.dir, { recursive: true });
  }

  list(workspaceId?: string): Ask[] {
    const ids = workspaceId ? [workspaceId] : this.workspaceIds();
    return ids.flatMap((id) => this.read(id).asks);
  }

  get(workspaceId: string, id: string): Ask | undefined {
    return this.read(workspaceId).asks.find((ask) => ask.id === id);
  }

  create(input: NewAsk): Promise<Ask> {
    return this.mutate(input.workspaceId, (file) => {
      const at = this.now().toISOString();
      const ask: Ask = {
        ...input,
        id: `A${file.nextId++}`,
        actions: withIds(input.actions),
        status: input.status ?? "open",
        createdAt: at,
        updatedAt: at,
      };
      file.asks.push(ask);
      return ask;
    });
  }

  /**
   * `touch: false` for bookkeeping (a PR snapshot, a relay) that should not count as the ask changing. `inLock` runs
   * under the workspace lock, after the change is decided and before the file is written: a throw aborts the write.
   * A function patch is computed under the lock from the ask as it is at write time, for a change that depends on it.
   */
  update(workspaceId: string, id: string, patchOf: AskPatch | ((current: Ask) => AskPatch), { touch = true, inLock }: { touch?: boolean; inLock?: (current: Ask, next: Ask) => void } = {}): Promise<Ask> {
    return this.mutate(workspaceId, (file) => {
      const index = file.asks.findIndex((ask) => ask.id === id);
      if (index < 0) throw new Error(`No ask ${id} in this workspace`);
      const current = file.asks[index]!;
      const patch = typeof patchOf === "function" ? patchOf(current) : patchOf;
      const next: Ask = {
        ...current,
        ...patch,
        // New links naming a different (or no) PR make the cached snapshot stale; an explicit `pr` in the patch wins.
        ...(patch.links !== undefined && !Object.hasOwn(patch, "pr") && prUrlOf({ links: patch.links }) !== prUrlOf(current) ? { pr: undefined } : {}),
        actions: patch.actions ? withIds(patch.actions) : current.actions,
        // A send is over once the ask is open again.
        ...(patch.status === "open" ? { sentAt: undefined } : {}),
        // A reopened ask's held answers count again: the sweep's abandoned mark is only for closed asks.
        ...(patch.status && OPEN_STATUSES.includes(patch.status) ? reopened(Object.hasOwn(patch, "undelivered") ? patch.undelivered : current.undelivered) : {}),
        updatedAt: touch ? this.now().toISOString() : current.updatedAt,
      };
      inLock?.(current, next);
      file.asks[index] = next;
      return next;
    });
  }

  /**
   * Compare and flip inside the workspace lock; stale owner-state reads must not undo human actions, so a snapshot taken
   * before a send (different `sentAt`) flips nothing. Opening clears `sentAt`.
   */
  flipStatus(expected: Ask, status: Ask["status"], autoStatus: boolean): Promise<boolean> {
    return this.mutate(expected.workspaceId, (file) => {
      const current = file.asks.find((ask) => ask.id === expected.id);
      if (
        !current ||
        current.status !== expected.status ||
        current.autoStatus !== expected.autoStatus ||
        current.sentAt !== expected.sentAt ||
        current.ownerAgentId !== expected.ownerAgentId
      ) return false;
      current.status = status;
      current.autoStatus = autoStatus;
      if (status === "open") delete current.sentAt;
      return true;
    });
  }

  /**
   * Check the ask is still sendable and mark it sent inside the workspace lock; of two concurrent sends, one is refused.
   * Refused while a send is out (`sentAt`) or the owner holds it in_progress by choice. The hold is automatic: once the
   * owner has the message and its turn ends, the ask opens again.
   */
  claimSend(workspaceId: string, id: string): Promise<Ask> {
    return this.mutate(workspaceId, (file) => {
      const current = file.asks.find((ask) => ask.id === id);
      if (!current) throw new Error(`No ask ${id} in this workspace`);
      if (!OPEN_STATUSES.includes(current.status)) throw new Error(`${id} is already ${current.status}; nothing was changed or sent`);
      if (current.sentAt || (current.status === "in_progress" && !current.autoStatus)) {
        throw new Error(`${id} send action was already sent; nothing was changed or sent`);
      }
      const at = this.now().toISOString();
      current.status = "in_progress";
      current.autoStatus = true;
      current.sentAt = at;
      current.updatedAt = at;
      return current;
    });
  }

  /** Validate every target and merge stamps under all affected workspace locks; no target is written on refusal. */
  relay(readerAgentId: string, targets: readonly Pick<Ask, "workspaceId" | "id">[], at: number, batch: string): Promise<void> {
    return this.mutateWorkspaces([...new Set(targets.map((target) => target.workspaceId))], (files) => {
      const asks = targets.map(({ workspaceId, id }) => files.get(workspaceId)!.asks.find((ask) => ask.id === id));
      const missing = targets.filter((_, index) => !asks[index]).map(({ workspaceId, id }) => `${workspaceId}/${id}`);
      if (missing.length) throw new Error(`No ask ${missing.join(", ")}; nothing was relayed`);
      const ineligible = asks.filter((ask) => ask!.orphaned || !OPEN_STATUSES.includes(ask!.status));
      if (ineligible.length) throw new Error(`Ineligible asks ${ineligible.map((ask) => `${ask!.workspaceId}/${ask!.id}`).join(", ")}; nothing was relayed`);
      // Requests in the same millisecond still have an unambiguous newest batch.
      const newest = this.list().reduce((latest, ask) => {
        const entry = ask.relayedTo?.find((entry) => entry.agentId === readerAgentId);
        return entry ? Math.max(latest, Date.parse(entry.at) + 1) : latest;
      }, at);
      asks.forEach((ask, index) => {
        ask!.relayedTo = [
          ...(ask!.relayedTo?.filter((entry) => entry.agentId !== readerAgentId) ?? []),
          { agentId: readerAgentId, at: new Date(newest).toISOString(), batch, index },
        ];
      });
    });
  }

  /**
   * Hand an open ask to a new owner under both workspace locks. Same workspace: the ask keeps its id and gets the new
   * owner, open. Other workspace: a fresh open copy (next id there, same actions and links, no outcome, relays or side
   * chat) is created and the old ask is dropped with `note(newId)` as its outcome. Nothing is written on refusal.
   */
  move(from: Pick<Ask, "workspaceId" | "id">, to: { workspaceId: string; ownerAgentId: string }, note: (movedId: string) => string): Promise<{ moved: Ask; from: Ask }> {
    return this.mutateWorkspaces([...new Set([from.workspaceId, to.workspaceId])], (files) => {
      const source = files.get(from.workspaceId)!;
      const index = source.asks.findIndex((ask) => ask.id === from.id);
      if (index < 0) throw new Error(`No ask ${from.id} in this workspace`);
      const current = source.asks[index]!;
      if (!OPEN_STATUSES.includes(current.status)) throw new Error(`${from.id} is already ${current.status}; nothing was changed`);
      const at = this.now().toISOString();
      if (from.workspaceId === to.workspaceId) {
        const next: Ask = { ...current, ownerAgentId: to.ownerAgentId, status: "open", orphaned: undefined, autoStatus: undefined, sentAt: undefined, updatedAt: at };
        source.asks[index] = next;
        return { moved: next, from: next };
      }
      const target = files.get(to.workspaceId)!;
      const moved: Ask = {
        id: `A${target.nextId++}`,
        workspaceId: to.workspaceId,
        ownerAgentId: to.ownerAgentId,
        kind: current.kind,
        title: current.title,
        body: current.body,
        actions: current.actions,
        links: current.links,
        subscribe: current.subscribe,
        pr: current.pr,
        status: "open",
        createdAt: at,
        updatedAt: at,
      };
      target.asks.push(moved);
      const dropped: Ask = { ...current, status: "dropped", outcome: { note: note(moved.id), by: "agent", at }, updatedAt: at };
      source.asks[index] = dropped;
      return { moved, from: dropped };
    });
  }

  private workspaceIds(): string[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => decodeURIComponent(name.slice(0, -".json".length)));
  }

  private path(workspaceId: string): string {
    return join(this.dir, `${encodeURIComponent(workspaceId)}.json`);
  }

  private read(workspaceId: string): WorkspaceFile {
    const cached = this.cache.get(workspaceId);
    if (cached) return cached;
    const path = this.path(workspaceId);
    const file: WorkspaceFile = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { nextId: 1, asks: [] };
    this.cache.set(workspaceId, file);
    return file;
  }

  private mutate<T>(workspaceId: string, change: (file: WorkspaceFile) => T): Promise<T> {
    return this.mutateWorkspaces([workspaceId], (files) => change(files.get(workspaceId)!));
  }

  private mutateWorkspaces<T>(workspaceIds: readonly string[], change: (files: Map<string, WorkspaceFile>) => T): Promise<T> {
    const run = () => {
      const drafts = new Map(workspaceIds.map((id) => [id, structuredClone(this.read(id))]));
      const result = change(drafts);
      for (const [id, draft] of drafts) {
        const path = this.path(id);
        writeFileSync(`${path}.tmp`, JSON.stringify(draft, null, 2));
        renameSync(`${path}.tmp`, path);
        this.cache.set(id, draft);
      }
      return result;
    };
    const next = Promise.all(workspaceIds.map((id) => this.locks.get(id))).then(run);
    for (const id of workspaceIds) this.locks.set(id, next.catch(() => undefined));
    return next;
  }
}

function withIds(actions: Omit<Action, "id">[]): Action[] {
  return actions.map((action, index) => ({ ...action, id: `a${index + 1}` }));
}

/** The undelivered record of an ask being opened, without the sweep's abandoned mark; nothing when there is no mark. */
function reopened(record: Ask["undelivered"]): Pick<Ask, "undelivered"> | Record<string, never> {
  if (!record?.abandoned) return {};
  const { abandoned: _abandoned, ...kept } = record;
  return { undelivered: kept };
}
