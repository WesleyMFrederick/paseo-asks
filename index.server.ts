import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { actOnAsk, CloseInputSchema, discussAsk, DismissInputSchema, listAnswer, listAsks, OPEN_STATUSES, ReassignInputSchema, refreshAsks, RelayInputSchema } from "./shared/asks";
import { AgentDirectory } from "./server/agents";
import { installBridge } from "./server/bridge";
import { discuss } from "./server/discuss";
import { findGh, ghFetcher } from "./server/github";
import { LastOutputs } from "./server/last-output";
import { listen } from "./server/listener";
import { NUDGE, shouldNudge } from "./server/nudge";
import { Outbox, type Courier } from "./server/outbox";
import { dataDir } from "./server/paths";
import { ownerReach, type PaseoPresence } from "./server/reachability";
import { undeliveredHooks } from "./server/undelivered";
import { governorVerified, governorWaker, loadWakeConfig, WakeConfigError, type WakeConfig } from "./server/wake";
import { RunStatus, type FlipLogEntry } from "./server/run-status";
import { timerTick } from "./server/timer-tick";
import { AskStore } from "./server/store";
import { AsksService, INSTRUCTIONS, TOOLS, type OwnerState } from "./server/service";
import { PrWatcher } from "./server/watcher";

const FLUSH_EVERY_MS = 20_000;
const PR_EVERY_MS = 120_000;
/** How often asks whose owner can never be woken are closed or their held answers marked abandoned. */
const SWEEP_EVERY_MS = 10 * 60_000;

export default function contribute(server: PluginServerContext) {
  const dir = dataDir();
  const mcp = installBridge(dir);
  // Lives as long as this subprocess. A handler's own `context.paseo` dies when that handler returns, so never keep one.
  const { paseo } = server;

  const agents = new AgentDirectory(dir, async (agentId) => {
    const handle = paseo.agents.ref(agentId);
    await handle.refresh();
    return handle.workspaceId;
  });
  const store = new AskStore(dir);
  const wakeConfig = ((): WakeConfig | null => {
    try {
      return loadWakeConfig(dir);
    } catch (error) {
      if (!(error instanceof WakeConfigError)) throw error;
      console.error("[asks] wake.json is malformed; paused owners will not be woken, and answers to them are held", error);
      return null;
    }
  })();
  const courier: Courier = {
    async state(agentId) {
      const handle = paseo.agents.ref(agentId);
      const found = await handle.refresh();
      if (!found) return "gone";
      if (handle.archivedAt) return "archived";
      return handle.status === "running" || handle.status === "initializing" ? "running" : "idle";
    },
    async send(agentId, text, messageId) {
      await paseo.agents.ref(agentId).send(text, { messageId, activeTurnBehavior: "steer" });
    },
    wake: governorWaker(wakeConfig),
    verified: governorVerified(wakeConfig),
  };
  const outbox = new Outbox(dir, courier, undeliveredHooks(store));
  // A stop between an outbox write and its ask write would leave the ask's undelivered record stale.
  void outbox.reconcile();
  // Every human action on an ask, and every admin reassign/close, applied or refused, one JSON line each.
  const actLog = join(dir, "act-log.jsonl");
  // Every automatic open/in_progress flip, one JSON line each.
  const flipLog = join(dir, "status-flip-log.jsonl");
  const logFlip = (entry: FlipLogEntry) => appendFileSync(flipLog, `${JSON.stringify(entry)}\n`);
  const runStatus = new RunStatus(store, logFlip, (ask) => outbox.awaitingDelivery(ask.ownerAgentId, ask.id));
  // Admin moves and closes: "closed" (session ended) is told apart from "gone" (unknown or archived).
  const ownerState = async (agentId: string): Promise<OwnerState> => {
    const handle = paseo.agents.ref(agentId);
    const found = await handle.refresh();
    if (!found || handle.archivedAt) return "gone";
    if (handle.status === "closed") return "closed";
    return handle.status === "running" || handle.status === "initializing" ? "running" : "idle";
  };
  const service = new AsksService(store, outbox, (agentId) => agents.workspaceOf(agentId), (entry) =>
    appendFileSync(actLog, `${JSON.stringify(entry)}\n`),
  logFlip, ownerState);
  // Without wake.json no archived owner is wakeable, and a machine without the governor must not lose asks.
  const reach = wakeConfig
    ? ownerReach(async (agentId): Promise<PaseoPresence> => {
        const handle = paseo.agents.ref(agentId);
        const found = await handle.refresh();
        if (!found) return { state: "gone" };
        return handle.archivedAt ? { state: "archived", archivedAt: handle.archivedAt } : { state: "live" };
      }, wakeConfig.restoreList)
    : null;
  if (!reach) console.error("[asks] no wake.json; the reachability sweep is off, so asks of unreachable owners stay listed");
  const tick = timerTick({
    outbox,
    sweep: reach
      ? () =>
          service
            .sweepUnreachable(reach)
            .then(({ closed, abandoned, relisted }) => {
              if (closed.length + abandoned.length + relisted.length) console.log(`[asks] reachability sweep closed ${closed.length}, marked ${abandoned.length} abandoned, relisted ${relisted.length}`);
            })
            .catch((error) => console.error("[asks] reachability sweep failed", error))
      : null,
    sweepEveryMs: SWEEP_EVERY_MS,
  });
  const lastOutputs = new LastOutputs(dir);
  const gh = findGh();
  if (!gh) console.error("[asks] gh not found; PR asks will show no live status");
  const watcher = gh ? new PrWatcher(store, service, ghFetcher(gh)) : null;

  server.before("agent.create", ({ request }) => {
    return { ...request, config: { ...request.config, mcpServers: { ...request.config.mcpServers, asks: mcp } } };
  });
  server.before("agent.session_open", ({ request }) => {
    if (request.workspaceId) agents.remember(request.agentId, request.workspaceId);
  });
  server.on("agent.created", ({ agent }) => {
    if (agent.workspaceId) agents.remember(agent.id, agent.workspaceId);
  });
  server.on("agent.turn_started", async ({ agent }) => {
    await runStatus.turnStarted(agent.id).catch((error) => console.error("[asks] turn_started status flip failed", error));
  });
  server.on("agent.turn_ended", async (event) => {
    const { agent, outcome } = event;
    // The 0.23 event type no longer has `timeline`; without it there is no last output and no reminder, but answers still go out.
    const { timeline = [] } = event as { timeline?: readonly AgentTimelineItem[] };
    lastOutputs.record(agent.id, timeline);
    await runStatus.turnEnded(agent.id).catch((error) => console.error("[asks] turn_ended status flip failed", error));
    // Agents sometimes ask in chat and skip ask_create; one reminder per such turn. Side chats talk to the human directly.
    const asks = store.list(agent.workspaceId ?? undefined);
    const sideChat = asks.some((ask) => ask.discussionAgentId === agent.id);
    if (outcome.kind === "completed" && agent.workspaceId && !sideChat && shouldNudge(timeline, asks.filter((ask) => OPEN_STATUSES.includes(ask.status)))) {
      service.message(agent.id, agent.workspaceId, NUDGE);
    }
    void outbox.flush(agent.id);
  });
  // Plan mode (the side chat's read-only mode) prompts even for preapproved MCP tools. The asks
  // tools only touch asks, so answer those prompts here instead of interrupting the human.
  server.on("agent.permission_requested", async ({ agent, request }, { paseo: api }) => {
    if (request.kind !== "tool" || !request.name.startsWith("mcp__asks__")) return;
    await api.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });
  server.on("agent.archived", ({ agent }) => {
    void outbox.flush(agent.id);
  });

  server.handle(listAsks, async ({ workspaceId, includeClosed }, { paseo: api }) => {
    const answer = listAnswer(store.list(workspaceId), includeClosed);
    if (workspaceId) return answer;
    // The global screen has no workspace context, so client state hooks can't resolve names there.
    const { entries } = await api.workspaces.list({ page: { limit: 200 } }).catch(() => ({ entries: [] }));
    return { ...answer, workspaceNames: Object.fromEntries(entries.map((w) => [w.id, w.name])) };
  });
  server.handle(actOnAsk, (input) => service.act(input));
  server.handle(refreshAsks, ({ agentId }) => service.refresh(agentId));
  const startDiscussion = (api: PaseoApi, workspaceId: string, id: string) => {
    const ask = store.get(workspaceId, id);
    if (!ask) throw new Error(`No ask ${id} in this workspace`);
    return discuss({ paseo: api, store, mcp, lastOutput: (agentId) => lastOutputs.get(agentId) }, ask);
  };
  server.handle(discussAsk, ({ workspaceId, id }, { paseo: api }) => startDiscussion(api, workspaceId, id));

  const listening = listen(dir, {
    "/instructions": async () => ({ instructions: INSTRUCTIONS }),
    "/tools": async () => ({ tools: TOOLS }),
    "/call": async ({ agentId, name, arguments: args }) => {
      const result = await service.callTool(agentId ?? null, name, args);
      if (!result.isError && (name === "ask_create" || name === "ask_update")) void watcher?.refresh();
      return result;
    },
    // The same disposal the UI does, for scripts and terminal use.
    "/act": async (input) => service.act(actOnAsk.input.parse(input)),
    "/refresh": async (input) => service.refresh(refreshAsks.input.parse(input).agentId),
    "/discuss": async (input) => {
      const { workspaceId, id } = discussAsk.input.parse(input);
      return startDiscussion(paseo, workspaceId, id);
    },
    // The harness, at turn end: the asks a reply's pointer lines named, so the reader's pill lists them.
    "/relay": async (input) => service.relay(RelayInputSchema.parse(input)),
    // Move an open ask whose owner is closed to a live agent; refused while the owner is running or idle.
    "/reassign": async (input) => service.reassign(ReassignInputSchema.parse(input)),
    // Mark done an open ask whose owner is closed; refused while the owner is running or idle.
    "/close": async (input) => service.close(CloseInputSchema.parse(input)),
    // Every closed ask, in any workspace, still listed because a message about it was not delivered.
    "/undelivered": async () => service.undelivered(),
    // Give up on a closed ask's undelivered messages, in any workspace; refused while the ask is open.
    "/dismiss": async (input) => service.dismiss(DismissInputSchema.parse(input)),
  });
  const timer = setInterval(() => {
    tick();
    // RunStatus has no "archived": an archived owner is not running, which is all reconcile needs.
    runStatus
      .reconcile(async (agentId) => {
        const state = await courier.state(agentId);
        return state === "archived" ? "gone" : state;
      })
      .catch((error) => console.error("[asks] status reconcile failed", error));
  }, FLUSH_EVERY_MS);

  const prTimer = setInterval(() => void watcher?.refresh(), PR_EVERY_MS);
  void watcher?.refresh();

  return async () => {
    clearInterval(timer);
    clearInterval(prTimer);
    (await listening).close();
  };
}
