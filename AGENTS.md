# paseo-asks

Paseo plugin: agents record what they need from the human (asks) via MCP; Paseo lists them with action buttons; answers go back to the agent.

## Layout

- `index.server.ts` wires everything. `server/`: `store` (one JSON per workspace), `outbox` (disk-backed, holds messages until the agent's turn ends), `service` (MCP tools + human actions + relays + agent instructions), `bridge` (stdio MCP script, written to the data dir at start), `listener` (localhost HTTP the bridge, scripts and the harness call), `agents` (agentId → workspaceId), `discuss` (read-only side chat, child of the owner), `github` + `watcher` (live PR state via `gh`, subscriptions), `last-output` (each agent's latest reply, seeds side chats).
- `client/` + `index.client.tsx`: React Native only (runs on mobile). Colors from `theme.colors`. Open URLs with `openExternalUrl` (default browser); `window.open` opens an unauthenticated in-app Paseo window. Client code can import only host modules, hence the in-house `shared/markdown.ts`.
- `shared/asks.ts`: Zod schemas and RPC contracts.
- `preview/`: own package.json; renders `client/` with react-native-web and mocked host modules for screenshots (`docs/*.png`). Not shipped.

## Load-bearing facts (Paseo 0.12)

- The stdio bridge inherits `PASEO_AGENT_ID` from the agent process; that is how a tool call knows its caller. The HTTP MCP option cannot do this.
- `agents.ref(id).send()` interrupts a running turn unless `activeTurnBehavior: "steer"`. The outbox also waits for idle.
- A handler's `context.paseo` dies when that handler returns. Anything that outlives the call (outbox, timers, sweep) uses `server.paseo` (host 0.22.4 or newer).
- `useWorkspace`/`useAgent` throw outside a workspace panel (e.g. the global Asks screen); resolve names on the server instead.
- Plugin server code cannot write settings, so clients poll (`POLL_MS`).
- Claude plan mode prompts even for `toolPolicy.preapproved` MCP tools; the server auto-allows `mcp__asks__*` via `agent.permission_requested`.
- Plugin subprocess runs under Paseo's Electron helper: the bridge runs with `ELECTRON_RUN_AS_NODE=1`.
- An archived owner is woken before a send only through `wake.json` in the data folder (`{ restoreList, command, cwd?, timeoutMs? }`, see README "Paused owners"): its latest restore-list row must be `paused` or `seeded`. Without the file, answers to archived owners are held on the ask (`undelivered`), never dropped.
- Reachability sweep (`server/reachability.ts`, `AsksService.sweepUnreachable`, every 10 min, only with `wake.json`): an owner with no Paseo record, or archived with no `paused`/`seeded` latest restore row or with that row's `cwd` gone, can never hear an answer. Its open asks are closed through `close()` with `recheck`: the full reach is looked up again right before the write, and a reachable or unknown owner refuses (`AskOwnerReachableError`); `close()` closes only if, inside the store lock, the ask is still open with the same owner. A closed ask whose held answers all target such owners is marked, never deleted: `undelivered.abandoned = { at, reason }` (one `store.update` with `inLock`), which hides it from the list and the *not delivered* badge (`awaitingDelivery`). Every target is looked up again, uncached, right before the mark; inside the lock the ask must still be closed with the exact record judged, else it is skipped with no log line. One `clear_undelivered` act-log line (`abandoned`, the record's message count) follows the saved mark. Outbox entries stay, so a returning owner still gets them. A new held message (`server/undelivered.ts`) or a reopen (`AskStore.update` to an open status) drops the mark; re-holding known messages keeps it. Why: deleting across the outbox and the ask record had no transaction, and three review rounds of PR 7 each found a new race. The timer (`server/timer-tick.ts`) never gates the sweep on `outbox.busy()`. A failed lookup, a missing, unreadable or torn restore list, or a malformed row (`readLatestRow`: no non-empty `agentId`, or `event` not exactly `paused`/`resumed`/`seeded`), or `paused`/`seeded` with no string `cwd`, does nothing; an owner archived under 30 min ago (`ARCHIVE_GRACE_MS`) is `unknown`, since a pause may still be writing its row. See README "Owners that can never be woken".

## Commands

- `npm run typecheck` (client and server tsconfigs), `npm test` (vitest).
- After edits: `paseo plugin reload paseo-asks`, then `paseo plugin ls` must say `running`; logs via `paseo plugin logs paseo-asks`. Never restart the daemon.
- Act on an ask from a terminal: POST `/act` on the port in `~/.paseo/plugin-data/asks/server.json` with its bearer token.
- Relay: the harness POSTs `/relay` `{ readerAgentId, asks: [{ workspaceId, id }] }` at turn end with the asks a reply's pointer lines named; each ask's `relayedTo` gets that agent, and its composer pill lists them.
- Go to: the reader's composer pill lists the owners of open or in-progress asks from the latest relay; selecting one opens the `goto` screen, which calls `navigation.openAgent`.
- Reassign: POST `/reassign` `{ workspaceId, id, toAgentId, reason, by }` (same port and bearer token from `server.json`; `by` is your agent id) moves an open ask to a running or idle agent, only when its owner is closed or gone (else `AskOwnerLiveError`, nothing changed). Another workspace gets a new ask and the old one is dropped with a note naming it; the new owner gets an `[asks]` message. Logged to `act-log.jsonl`, refusals too.
- Close: POST `/close` `{ workspaceId, id, reason, by }` (same token) marks an open ask done with `reason` as its outcome, only when its owner is closed or gone; nobody is messaged. Logged to `act-log.jsonl`, refusals too.
- Stuck asks: POST `/undelivered` `{}` (same token) returns `{ asks }`, every closed ask in any workspace still listed as not delivered: `{ workspaceId, id, title, status, ownerAgentId, at, reason, messages: [{ id, kind?, text }], needsIncludeHumanAnswers }`.
- Dismiss: POST `/dismiss` `{ workspaceId, id, reason, by, includeHumanAnswers? }` (same token) gives up on a closed ask's undelivered messages, from any workspace; they are never sent. Refused by name with nothing changed: `AskNotFoundError`, `AskStillOpenError`, `NothingUndeliveredError`, and `HumanAnswerHeldError` (a message is or may be a human answer; the error quotes each). Pass `includeHumanAnswers: true` only after reading them. Logged to `act-log.jsonl` with full texts, refusals too.
  ```bash
  S=~/.paseo/plugin-data/asks/server.json; P=$(jq -r .port $S); T=$(jq -r .token $S)
  curl -s -H "authorization: Bearer $T" -X POST localhost:$P/undelivered -d '{}' | jq .asks
  curl -s -H "authorization: Bearer $T" -X POST localhost:$P/dismiss -d '{"workspaceId":"wks_…","id":"A3","reason":"the work is finished","by":"<your agent id>"}'
  ```
- Message kinds (`kind` in `outbox.json`): `answer` (every human pick, done, drop and reply, every send action except a bare **Remind me**, and what the ask's side chat settled), `reminder` (a **Remind me** press with no note), `notice` (PR changes, reassigns, closes or status changes by any other agent). No `kind` on an ask message: saved before kinds existed, treated as an answer.
- Owner close: when the owner closes its own ask (`ask_resolve`, or `ask_update` done or dropped), its unsent reminders and notices are retired and logged as `retire_unsent`; answers stay and are still delivered. A send already under way cannot be recalled.
