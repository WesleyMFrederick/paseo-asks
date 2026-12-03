import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { actOnAsk, CloseInputSchema, discussAsk, latestRelays, listAsks, locateAsk, OPEN_STATUSES, oldestFirst, ReassignInputSchema, refreshAsks, RelayInputSchema, showsIn } from "./shared/asks";
import { AgentDirectory, pickCaller } from "./server/agents";
import { installBridge } from "./server/bridge";
import { Discussions } from "./server/discuss";
import { Gh, ghExec } from "./server/gh";
import { findGh, ghFetcher } from "./server/github";
import { latestTurn } from "./server/host-sdk";
import { LastOutputs } from "./server/last-output";
import { listen } from "./server/listener";
import { findAskCall } from "./server/locate";
import { NUDGE, shouldNudge } from "./server/nudge";
import { isWorking, Outbox, type Courier } from "./server/outbox";
import { checkFilePaths, diskPathEnv } from "./server/file-paths";
import { dataDir } from "./server/paths";
import { isAsksPermission } from "./server/permissions";
import { RunStatus, type FlipLogEntry } from "./server/run-status";
import { AsksService, instructions, TOOLS, type OwnerState } from "./server/service";
import { AskStore } from "./server/store";
import { attentionForOpenAsks } from "./server/schedule-attention";
import { SystemReportStore, systemReportRoutes } from "./server/system-report-store";
import { SystemAsks } from "./server/system-asks";
import { PrWatcher } from "./server/watcher";
import { activeWorkspaces, asksForSurfaces, isBackground } from "./server/workspaces";
import { displaySettings, reviewSettings } from "./shared/settings";
import { listSystemReports } from "./shared/system-report";

const FLUSH_EVERY_MS = 20_000;
const PR_EVERY_MS = 120_000;
const STALE_EVERY_MS = 60 * 60 * 1000;

export default function contribute(server: PluginServerContext) {
  server.registerSettings(displaySettings);
  const reviews = server.registerSettings(reviewSettings);
  const actOnReviewChanges = async () => {
    const state = await reviews.read();
    return state.status !== "ready" || state.values.actOnReviewChanges;
  };
  const dir = dataDir();
  const mcp = installBridge(dir);
  // The daemon session behind `paseo` lives as long as this subprocess; any hook or handler hands it over.
  let paseo: PaseoApi | null = null;
  const capture = (api: PaseoApi) => {
    paseo ??= api;
  };
  const requirePaseo = () => {
    if (!paseo) throw new Error("No daemon session yet");
    return paseo;
  };

  const agents = new AgentDirectory(dir, async (agentId) => {
    const handle = requirePaseo().agents.ref(agentId);
    await handle.refresh();
    return handle.workspaceId;
  });
  const callerIn = async (cwd: string) => {
    // The caller is mid-turn during its own tool call; background workspaces are left out unless asked for.
    const { entries } = await requirePaseo().agents.list({
      includeBackground: true,
      filter: { statuses: ["running"], includeBackground: true },
      page: { limit: 200 },
    });
    return pickCaller(
      entries.map((entry) => entry.agent),
      cwd,
    );
  };
  const store = new AskStore(dir);
  const systemReports = new SystemReportStore(dir);
  const courier: Courier = {
    async state(agentId) {
      const handle = requirePaseo().agents.ref(agentId);
      const found = await handle.refresh();
      if (!found || handle.archivedAt) return "gone";
      return handle.status === "running" || handle.status === "initializing" ? "running" : "idle";
    },
    async send(agentId, text, messageId) {
      await requirePaseo()
        .agents.ref(agentId)
        .send(text, { messageId, activeTurnBehavior: "steer" });
    },
  };
  const outbox = new Outbox(dir, courier, async (deliveries, reason) => {
    for (const { workspaceId, askId } of deliveries) {
      const ask = askId ? store.get(workspaceId, askId) : undefined;
      if (!ask || !OPEN_STATUSES.includes(ask.status)) continue;
      // Gone: nobody will hear a click, but the human still has to see what it was waiting on.
      // Failed (e.g. the agent's worktree was deleted): the click never arrived, so nobody is working
      // on it. Hand it back with its buttons; a later click retries, and once the host archives the
      // agent the gone path orphans the ask.
      await store.update(workspaceId, ask.id, reason === "gone" ? { orphaned: true, status: "open" } : { status: "open" });
    }
  });
  // Every human action on an ask, and every admin reassign/close, applied or refused, one JSON line each.
  const actLog = join(dir, "act-log.jsonl");
  // Every automatic open/in_progress flip, one JSON line each.
  const flipLog = join(dir, "status-flip-log.jsonl");
  const logFlip = (entry: FlipLogEntry) => appendFileSync(flipLog, `${JSON.stringify(entry)}\n`);
  const runStatus = new RunStatus(store, logFlip);
  // Admin moves and closes: "closed" (session ended) is told apart from "gone" (unknown or archived).
  const ownerState = async (agentId: string): Promise<OwnerState> => {
    const handle = requirePaseo().agents.ref(agentId);
    const found = await handle.refresh();
    if (!found || handle.archivedAt) return "gone";
    if (handle.status === "closed") return "closed";
    return handle.status === "running" || handle.status === "initializing" ? "running" : "idle";
  };
  const service = new AsksService(
    store,
    outbox,
    (agentId) => agents.workspaceOf(agentId),
    // Until a hook or RPC hands over a daemon session (e.g. right after a reload), every workspace counts as visible.
    // Intended: going through requirePaseo would fail every asks call in that window, visible agents' too.
    (workspaceId) => (paseo ? isBackground(paseo, workspaceId) : Promise.resolve(false)),
    async (workspaceId, body) => {
      const workspace = paseo ? await paseo.workspaces.ref(workspaceId).refresh() : null;
      return workspace?.workspaceDirectory ? checkFilePaths(body, workspace.workspaceDirectory, diskPathEnv) : { body, notes: [] };
    },
    (entry) => appendFileSync(actLog, `${JSON.stringify(entry)}\n`),
    ownerState,
    logFlip,
  );
  const lastOutputs = new LastOutputs(dir);
  const ghPath = findGh();
  if (!ghPath) console.error("[asks] gh not found; PR asks will show no live status");
  // Until a hook or RPC hands over a daemon session (e.g. right after a reload), every workspace is polled.
  const liveWorkspaces = async () => (paseo ? new Set((await activeWorkspaces(paseo)).keys()) : null);
  const watcher = ghPath
    ? new PrWatcher(store, service, ghFetcher(new Gh(ghExec(ghPath))), actOnReviewChanges, liveWorkspaces)
    : null;

  server.before("agent.create", ({ request }, { paseo: api }) => {
    capture(api);
    return {
      ...request,
      config: { ...request.config, mcpServers: { ...request.config.mcpServers, asks: mcp } },
    };
  });
  server.before("agent.session_open", ({ request }, { paseo: api }) => {
    capture(api);
    if (request.workspaceId)
      agents.remember(request.agentId, request.workspaceId);
  });
  server.on("agent.created", ({ agent }, { paseo: api }) => {
    capture(api);
    if (agent.workspaceId) agents.remember(agent.id, agent.workspaceId);
  });
  server.on("agent.turn_started", async ({ agent }, { paseo: api }) => {
    capture(api);
    await runStatus.turnStarted(agent.id).catch((error) => console.error("[asks] turn_started status flip failed", error));
  });
  server.on("agent.turn_ended", async ({ agent, outcome, timeline: legacyTimeline }, { paseo: api }) => {
    capture(api);
    await runStatus.turnEnded(agent.id).catch((error) => console.error("[asks] turn_ended status flip failed", error));
    void outbox.flush(agent.id);
    const timeline = await latestTurn(api.agents.ref(agent.id).timeline, legacyTimeline);
    lastOutputs.record(agent.id, timeline);
    // Agents sometimes ask in chat and skip ask_create; one reminder per such turn. A read-only side chat (a
    // discussion in the ask's own workspace) talks to the human directly and could not carry out an ask of its own.
    const sideChat = service.discussing(agent.id).some((ask) => !ask.discussionWorkspaceId);
    if (outcome.kind !== "completed" || !agent.workspaceId || sideChat) return;
    const workspaceId = agent.workspaceId;
    if (await isBackground(api, workspaceId)) return;
    void service
      .remindStuck(agent.id, workspaceId)
      .then(() => outbox.flush(agent.id))
      .catch(() => {});
    const openAsks = [...store.list(workspaceId), ...service.discussing(agent.id)]
      .filter((ask) => OPEN_STATUSES.includes(ask.status));
    const openIds = new Set(openAsks.map((ask) => ask.id));
    void shouldNudge(timeline, (id) => openIds.has(id), openAsks)
      .then(async (nudge) => {
        // The turn may have restarted while its history was being fetched.
        if (!nudge) return;
        const state = await courier.state(agent.id);
        if (isWorking(state) || state === "gone") return;
        service.message(agent.id, workspaceId, NUDGE);
        await outbox.flush(agent.id);
      })
      .catch(() => {});
  });
  // Plan mode (the side chat's read-only mode) and Codex prompt even for preapproved MCP tools. The asks
  // tools only touch asks, so answer those prompts here instead of interrupting the human.
  server.on("agent.permission_requested", async ({ agent, request }, { paseo: api }) => {
    capture(api);
    if (!isAsksPermission(request)) return;
    await api.agents
      .ref(agent.id)
      .respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });
  // A scheduled run that leaves asks waiting on you is marked Needs you, so Paseo keeps its workspace
  // (and these asks) instead of archiving it.
  try {
    server.addHook("schedule.run.finish.before", async ({ request }, { paseo: api }) => {
      capture(api);
      const attention = attentionForOpenAsks(store.list(request.agent.workspaceId ?? undefined), request.agent.id);
      if (!attention || request.attention) return;
      const name = request.schedule.name ?? "Scheduled run";
      void api.notifications
        ?.send({
          title: `${name} needs you`,
          body: attention.message ?? "",
          open: { agentId: request.agent.id },
          key: `schedule-run:${request.runId}`,
        })
        .catch(() => {});
      return { ...request, attention };
    });
  } catch {
    // COMPAT(scheduleRunAttention): hosts before fullstackhouse/paseo#106 don't know the hook.
  }
  server.on("agent.archived", ({ agent }, { paseo: api }) => {
    capture(api);
    void outbox.flush(agent.id);
    void service.releaseOwner(agent.id);
    void service.endDiscussion(agent.id);
  });

  server.handle(listAsks, async ({ workspaceId, includeClosed }, { paseo: api }) => {
    capture(api);
    // A workspace also lists the ask it explains, with its buttons, so the human answers it there.
    const all = workspaceId ? store.list().filter((ask) => showsIn(ask, workspaceId)) : store.list();
    const latest = latestRelays(all);
    const asks = all.filter((ask) => includeClosed || OPEN_STATUSES.includes(ask.status));
    asks.sort(oldestFirst);
    if (workspaceId) return { asks, latestRelays: latest };
    // The global screen has no workspace context, so client state hooks can't resolve names there.
    // Background and archived asks remain available by workspace, but stay out of the global queue.
    const live = await activeWorkspaces(api);
    return {
      ...asksForSurfaces(asks, live),
      latestRelays: latest,
      workspaceNames: Object.fromEntries(live),
    };
  });
  server.handle(actOnAsk, (input, { paseo: api }) => {
    capture(api);
    return service.act(input);
  });
  server.handle(refreshAsks, ({ agentId }, { paseo: api }) => {
    capture(api);
    return service.refresh(agentId);
  });
  const discussions = new Discussions();
  const startDiscussion = (api: PaseoApi, workspaceId: string, id: string, note?: string) => {
    const ask = store.get(workspaceId, id);
    if (!ask) throw new Error(`No ask ${id} in this workspace`);
    return discussions.start(
      { paseo: api, store, mcp, lastOutput: (agentId) => lastOutputs.get(agentId), log: console.log },
      ask,
      note,
    );
  };
  server.handle(discussAsk, ({ workspaceId, id, note }, { paseo: api }) => {
    capture(api);
    return startDiscussion(api, workspaceId, id, note);
  });
  server.handle(locateAsk, async ({ workspaceId, id }, { paseo: api }) => {
    capture(api);
    const ask = store.get(workspaceId, id);
    if (!ask) throw new Error(`No ask ${id} in this workspace`);
    const position = await findAskCall(api.agents.ref(ask.ownerAgentId).timeline, ask.id).catch(() => null);
    return position ? { agentId: ask.ownerAgentId, position } : { agentId: ask.ownerAgentId };
  });
  // The upstream sync's status, shown in the workspace its install config names; read-only.
  server.handle(listSystemReports, ({ workspaceId }, { paseo: api }) => {
    capture(api);
    return { reports: systemReports.list(workspaceId) };
  });

  const listening = listen(dir, {
    // Read when an agent's MCP session starts, so a changed setting reaches agents started or resumed after it.
    "/instructions": async () => ({
      instructions: instructions({ actOnReviewChanges: await actOnReviewChanges() }),
    }),
    "/tools": async () => ({ tools: TOOLS }),
    "/call": async ({ agentId, cwd, name, arguments: args }) => {
      const result = await service.callTool(
        agentId ?? (cwd ? await callerIn(cwd) : null),
        name,
        args,
      );
      // Shows a newly linked PR's state now rather than at the next poll.
      if (result.ask && (name === "ask_create" || name === "ask_update")) void watcher?.refresh(result.ask);
      return { text: result.text, isError: result.isError };
    },
    // The same disposal the UI does, for scripts and terminal use.
    "/act": async (input) => service.act(actOnAsk.input.parse(input)),
    "/refresh": async (input) => service.refresh(refreshAsks.input.parse(input).agentId),
    "/discuss": async (input) => {
      const { workspaceId, id, note } = discussAsk.input.parse(input);
      return startDiscussion(requirePaseo(), workspaceId, id, note);
    },
    // The harness, at turn end: the asks a reply's pointer lines named, so the reader's pill lists them.
    "/relay": async (input) => service.relay(RelayInputSchema.parse(input)),
    // Move an open ask whose owner is closed to a live agent; refused while the owner is running or idle.
    "/reassign": async (input) => service.reassign(ReassignInputSchema.parse(input)),
    // Mark done an open ask whose owner is closed; refused while the owner is running or idle.
    "/close": async (input) => service.close(CloseInputSchema.parse(input)),
    // The upstream sync's run reports and watchdog alerts, upserted for the status view; the ones that need the human
    // also raise a system-owned ask, closed by a later clearing report. Never starts or messages an agent.
    ...systemReportRoutes(systemReports, new SystemAsks(store)),
  });
  const timer = setInterval(() => {
    if (paseo && outbox.pending().length) void outbox.flush();
    if (paseo) void runStatus
      .reconcile(async (agentId) => isWorking(await courier.state(agentId)) ? "running" : "idle")
      .catch((error) => console.error("[asks] status reconcile failed", error));
  }, FLUSH_EVERY_MS);

  const prTimer = setInterval(() => void watcher?.refresh(), PR_EVERY_MS);
  // Also the backlog sweep: the first run after start reopens asks that went stale before this existed.
  const reopenStale = () => {
    if (!paseo) return;
    void service.reopenStale(async (agentId) => isWorking(await courier.state(agentId)));
  };
  const staleTimer = setInterval(reopenStale, STALE_EVERY_MS);
  const firstStale = setTimeout(reopenStale, PR_EVERY_MS);
  void watcher?.refresh();

  return async () => {
    clearInterval(timer);
    clearInterval(prTimer);
    clearInterval(staleTimer);
    clearTimeout(firstStale);
    (await listening).close();
  };
}
