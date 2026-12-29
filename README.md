# Asks for Paseo

Asks is a [Paseo](https://paseo.sh) plugin. It lifts what your agents need from you out of their chats and into one list. When an agent needs a PR reviewed, a decision made, a follow-up approved or a manual step done, it records an **ask**. Each ask carries the buttons that answer it, and pressing one sends the answer back to the agent that raised it.

| Workspace panel, a decision with a markdown brief | Every workspace, on a phone, a PR ask expanded |
|---|---|
| ![Asks panel in a workspace](docs/panel.png) | ![Asks across workspaces on a phone](docs/phone.png) |

<sub>The screenshots render the plugin's own React Native components with sample data, using react-native-web (`preview/`). Inside Paseo they sit in its panel and screen chrome.</sub>

## What you can do with an ask

- **Pick an option.** A decision's options are buttons, and the agent's recommendation is starred. The agent gets `[asks] A3 resolved: b: squash-only`. On a phone the buttons sit above the card's text, so a long card never pushes them below the screen.
- **Hand work back.** A PR or follow-up offers actions such as "Merge (squash)". Pressing one sends the agent that exact instruction and shows the ask as *in progress* until the agent has received it and finished the turn that handles it (or closes the ask).
- **Reply, mark done, or drop.** A note can go along with any of these.
- **Discuss.** Opens a side chat about this one ask. It's a child of the main agent, starts read-only (plan mode), and already knows the ask and the main agent's latest reply. Talk it through there. When you settle it, the side chat closes the ask, and the main agent gets the outcome as one message: `[asks] A3 resolved in a side chat: … Summary: …`. Only the main agent ever changes the checkout.
- **Open chat.** Jumps to the agent that raised the ask.

PR asks show live status from `gh`: open, merged or closed, checks, review decision and conflicts. An agent that subscribed to a PR ask is told when it merges, closes, its checks pass or fail, or its review decision changes.

## Where asks show up

- an **Asks** panel in each workspace (also in ⌘K: "Open asks for this workspace");
- an **Asks** screen in the sidebar, covering every workspace, with a count of what's waiting;
- an **Asks · n** (or **No asks**) pill in every agent's composer. It counts the same asks its popover lists, so in-progress ones show as **Asks · 1 in progress**, never as **No asks**. Pressing it shows that agent's asks in the same collapsed list as the sidebar (tap one to open it), with a **Refresh asks** button that tells the agent to bring them up to date: create asks it skipped, and update or resolve stale ones. Paseo caps plugin popovers at 420 wide, so on wide layouts an **Open wide** button opens the Asks panel beside the chat. Phones get Paseo's bottom sheet instead.
  The pill also counts and lists asks *relayed* to the agent: asks other agents own, from any workspace, that its replies pointed at (a Chief of Staff's "→ Open … answer its decision card"). The asks of the newest relay open expanded with their buttons, and a row from another workspace names that workspace above its title. Answers still go to the agent that owns the ask.
  An opened ask's **Open chat**, own or relayed, closes the popover and opens the owner's thread through the `goto` screen, as popovers get no navigation of their own.
  Each relay request has its own persisted batch identity and shared recency stamp, with a separate pointer index; only its newest batch starts expanded, even when two replies arrive in the same millisecond. The open-only list includes latest-relay metadata from closed asks: completing the newest batch leaves older rows collapsed. Older entries without batch identities remain readable and expand individually only when newest. Automatically in-progress asks keep their unsent action buttons; a human send still hides send actions and a second send press is refused, even when both presses arrive at once: the plugin checks and marks the send under the store lock before it queues anything. Relays validate every target under the workspace locks and reject the entire request if any ask is missing, closed, dropped, or orphaned. Concurrent readers retain independent stamps without changing the ask's updated time.
- The **Go to** pill beside Asks shows the threads that own open or in-progress asks from the latest relay. Tap the thread or choose it from the menu; the `goto` screen opens it inside Paseo via `openAgent`.

## How it works

```
agent ──stdio MCP──▶ bridge.mjs ──HTTP 127.0.0.1──▶ plugin server ──▶ ~/.paseo/plugin-data/asks/
  ▲                    (inherits PASEO_AGENT_ID,                  │  workspaces/<id>.json, outbox.json
  │                     so every call knows its caller)           │
  └──── "[asks] …" message, held until the agent's turn ends ─────┘
```

- Every agent created after the plugin is installed gets an `asks` MCP server with `ask_create`, `ask_update`, `ask_resolve` and `ask_list`. Its instructions tell the agent when to use them, so no `CLAUDE.md` edit is needed.
- Agents sometimes ask in chat and skip `ask_create`. When a turn ends on a question, uses no asks tool and names no ask id, the plugin sends one `[asks]` reminder. A reply that re-shows a decision card an open ask already records (the reply names a `decision-…` id found in that ask, or quotes that ask's title) is not reminded. Its answer is never reminded again, and side chats are never reminded.
- Answers are written to an on-disk outbox first. They're sent only when the agent is between turns, because a prompt sent mid-turn interrupts it, and several answers are batched into one message. A plugin restart loses nothing: at start the plugin replays each saved answer's delivery state onto its ask.
- If the agent that raised an ask is archived, the plugin tries to wake it when you act on that ask (see "Paused owners" below). An answer it cannot deliver is never dropped: it stays in the outbox and the ask shows it as *not delivered*, with the reason and the text, until it goes out. An owner that cannot be woken (archived but not paused by the governor, or gone) also marks the ask *orphaned*; you can still close it, and the answer is kept on the ask.
- Every Drop, Done, Reply or option press confirms who heard: the agent was told now, will be told when its current turn ends, or the answer is *held*: saved on the ask, not delivered yet, with the reason. A press waits at most 5 s for delivery (a resume can take a minute); past that it reports the answer as queued, and a hold shows on the ask once known. Acting on an ask that is already done or dropped fails with "A2 is already dropped; nothing was changed or sent", so a second press never re-sends. Each press, applied or refused, is one line in `act-log.jsonl` in the data folder.
- A done or dropped ask stays listed, under **NOT DELIVERED**, while a message about it has not gone out, unless every owner it is for can never be woken (see "Owners that can never be woken" and "Finished asks that stay listed" below).
- A send that fails, or an owner lookup that fails, also shows on the ask with its error. A failed send is retried up to 5 times, then held.
- Ask ids count per workspace: "A2" in one workspace and "A2" in another are different asks with different owners.

## Paused owners

A thread the agent governor (`bun run agent-governor pause`, in cc-workflows-plugin) paused is archived in Paseo and has a `paused` row in the governor's restore list. When you act on an ask whose owner is archived, the plugin runs a resume command for that owner, but only when its latest restore-list row is `paused` or `seeded` (the governor's row for a thread archived before the governor existed; `agent-governor resume` accepts both); then it sends the answer as usual. Threads archived for other reasons stay archived.

Only your action wakes an owner, and one action wakes at most one owner (the ask's): a resume is heavy. The 20 s flush, a turn end, a side chat's message and a reassign never wake anyone; an answer they find for an archived owner is held with "owner is paused; it is woken on your next action on this ask".

Configure it with `wake.json` in the data folder (`~/.paseo/plugin-data/asks/wake.json`). Without the file, no owner is woken. `{agentId}` in `command` is replaced with the owner's id; the command runs without a shell, in `cwd`, for at most `timeoutMs` (default 60000). The governor example:

```json
{ "restoreList": "/Users/wesleyfrederick/.omp/agent/agent-hydration.jsonl",
  "command": ["/Users/wesleyfrederick/.bun/bin/bun", "run", "agent-governor", "resume", "{agentId}", "--apply"],
  "cwd": "/Users/wesleyfrederick/Documents/ObsidianVault/0_SoftwareDevelopment/cc-workflows-plugin" }
```

- A zero exit means the owner is back: the answer is sent.
- A resume that does not succeed holds the answer at once, with the reason on the ask; it is not retried on a timer. The answer is marked unverified on disk before the command runs, because a resume can fail halfway (the thread imported, then a check failed) or the plugin can stop mid-resume. While any answer to that thread is unverified, nothing is sent to it (a newer answer is held too) unless a later resume is confirmed: a resume by the plugin that succeeds, or a `resumed` row in the restore list newer than the resume's start (the governor writes it only after its checks pass). If the thread is no longer archived and no such row exists, the ask says to run `agent-governor resume <id>` by hand; the answers go out on the next flush for that agent after the resume succeeds.
- A held answer is retried only for that agent: when the human acts on its ask again (the only retry that wakes), its turn ends, or it is archived.
- When the answer finally goes out, the ask's *not delivered* record and *orphaned* flag clear.
- A malformed `wake.json` is logged at plugin start, and no owner is woken.

### Owners that can never be woken

With `wake.json` in place, the plugin checks every 10 minutes whether each listed ask's owner can still hear an answer. An owner can not when it has no Paseo record, or it is archived and its latest restore-list row is missing, is not `paused` or `seeded`, or names a worktree (`cwd`) that is no longer a directory. A paused owner whose row and worktree are intact stays reachable: answering wakes it. A failed lookup changes nothing, and so does a restore list that is missing, unreadable, or has a malformed row (a last line, or a line naming the owner, that is not a whole row, has no agent id, or has an event the governor does not write: `paused`, `resumed` or `seeded`, exactly), or a `paused` or `seeded` latest row that names no `cwd`. An owner archived less than 30 minutes ago (or with no archive time) is not judged yet: a pause archives first and may still be writing its restore row.

- An open ask of such an owner is closed through `/close`, with a reason that says to re-raise or queue the work if it is still wanted. The owner is looked up again right before the close is written: if it is reachable by then (a pause wrote its row) or the lookup fails, the ask stays open. If the ask was answered or moved to another owner while its owner was looked up, it is left as it is.
- A closed ask whose held answers all go to such owners is marked *abandoned* (`undelivered.abandoned`): it stops showing *not delivered* and leaves the list. Nothing is deleted: the answers stay in the outbox and on the ask, so an owner that comes back still gets them on its next delivery. The owners are looked up again right before the mark; a reachable or unknown one leaves the ask as it is. The mark is written only if, at that moment, the ask is still closed and its held answers are the ones judged; otherwise the ask waits for the next check.
- A new held answer on the ask, or reopening it, drops the mark, so it is listed again with *not delivered*. So does each later check that finds one of its answers' owners reachable again (resumed by hand, say); when that owner is the ask's current owner, the card also stops saying the owner cannot be woken; a failed lookup does not count, and the mark is dropped only if the ask is unchanged since it was judged. A restart re-holding the same answers keeps it; a reopen that lands while answers are being re-held still drops it.
- Each close, mark and relist is in `act-log.jsonl` (`verb` `close`, `clear_undelivered` or `relist_undelivered`, `by` `asks-reachability-sweep`). A mark or relist writes one line after it is saved, with `abandoned` or `relisted`, the number of answers on the ask; a failed one leaves an `error` line instead.
- Why a mark and not a delete: deleting held answers meant writing two stores (the outbox and the ask) with no transaction between them, and three review rounds each found a new race between those writes. A mark is one write in one store, and a lost mark or log line loses no answer.
- A pending answer that cannot go out yet (its owner is running) does not hold the check back.
- Without `wake.json` the check is off: no archived owner is ever wakeable then, and nothing is closed or marked.

## Finished asks that stay listed

The plugin tags each message about an ask, because only some of them still matter once the ask is finished:

- **answer**: anything you decided or asked for. An option pick, Done, Drop, a reply, any send action such as "Merge PR", a **Remind me** with a note, and what a side chat settled with you.
- **reminder**: a **Remind me** press with no note.
- **notice**: news from the plugin or another agent. A PR change, a reassign, or a close or status change by an agent that is neither the owner nor the ask's side chat.

A message saved before tags existed has none; it may be an answer, so it is treated as one.

When the agent that owns an ask closes it (`ask_resolve`, or `ask_update` to done or dropped), its unsent reminders and notices are given up, so the ask leaves the list. Answers stay, and are still delivered. A close by any other agent gives up nothing.

What is left can be listed and cleared from a terminal, in any workspace (see "From a terminal"):

- `/undelivered` lists every closed ask still shown as not delivered, with its messages and whether clearing it needs `includeHumanAnswers`.
- `/dismiss` gives up on one closed ask's messages. It fails and changes nothing when the ask is missing (`AskNotFoundError`), open (`AskStillOpenError`) or has nothing undelivered (`NothingUndeliveredError`), or when a message is or may be an answer (`HumanAnswerHeldError`, which quotes each one). Read those first; `"includeHumanAnswers": true` gives them up too.

A message given up is never sent, and its full text is kept in `act-log.jsonl`. A send already under way cannot be recalled, so that message can still arrive.

## Delivery contract

- Delivery is at least once. An answer is never lost silently and never shown as delivered when it was not. An answer to an owner that can never be woken (see "Owners that can never be woken") stays saved; only its ask leaves the list, with an `act-log.jsonl` line. It is written to the outbox before the ask changes, for your actions and for a side chat's (a resolve or status change), so a stop between the two can only send an answer whose ask write was lost, never lose one. A side chat's decision on an orphaned ask is queued too: it is held and shown on the ask.
- Every sent message ends with its delivery id (`… (delivery <id>)`), and messages about one ask start with the ask id (`[asks] A2 (…)`), so the thread can see a repeat.
- Only a human action wakes a paused owner, and at most one owner per action.

### Known limits

- An answer can arrive twice: after a crash between a send and its record, or when the send's acknowledgement is lost. There is no fix, because Paseo has no idempotent send.
- Unarchive race: the plugin reads the owner's state, then sends in a separate call. If `agent-governor pause` archives the owner inside that window (usually milliseconds, between the state lookup and Paseo handling the send), Paseo's send unarchives it by default, so a flush that is not a human action (the timer, a side chat) can wake that thread without a governor resume or its checks. Effect: one paused thread is woken and gets the message; no answer is lost. A fix needs a Paseo send that refuses archived agents; tracked as work item W1138.

## Status follows the owner

An ask is `in_progress` while the agent that raised it runs a turn, and `open` while that agent is idle. The plugin sets this itself from the agent's turn events (and re-checks every 20 s to catch missed events and plugin reloads), so agents never flip `open`/`in_progress` by hand. A new ask starts `in_progress`, because its owner is mid-turn when it creates it.

The `autoStatus` flag on an ask marks an `in_progress` the plugin set, which it may set back to `open`. A human **send** action sets it too, with `sentAt`: the ask stays `in_progress`, its send actions hidden and a second send refused, while the message waits in the outbox; once the owner has it, the end of the owner's turn (or a reconcile that finds the owner idle) opens the ask and clears `sentAt`. The owner explicitly choosing `in_progress` for work that spans turns clears the flag, and the ask stays `in_progress` until someone changes it. Automatic flips compare the status, flag and `sentAt` again inside the store lock, so an owner-state lookup that began before a human send cannot overwrite it.

Every automatic flip is one JSON line in `status-flip-log.jsonl` in the data folder (`~/.paseo/plugin-data/asks/`): `{ at, cause, workspaceId, askId, ownerAgentId, from, to }`, where `cause` is `turn_started`, `turn_ended`, `owner_call` or `reconcile`.

## Install

Paseo 0.12 or newer, with plugins enabled on the daemon. `gh`, if installed in `/opt/homebrew/bin`, `/usr/local/bin` or `/usr/bin`, adds live PR status.

```bash
git clone git@github.com:fullstackhouse/paseo-asks.git
cd paseo-asks && npm install
paseo plugin install "$PWD"
paseo plugin ls            # paseo-asks should be "running"
```

Agents that already exist don't get the tools. Start a new agent.

## From a terminal

The plugin writes the port and token of its local listener to `~/.paseo/plugin-data/asks/server.json`, so scripts can do what the UI does:

```bash
S=~/.paseo/plugin-data/asks/server.json
P=$(jq -r .port $S); T=$(jq -r .token $S)
curl -s -H "authorization: Bearer $T" -X POST localhost:$P/act \
  -d '{"workspaceId":"wks_…","id":"A3","verb":"action","actionId":"a2"}'
curl -s -H "authorization: Bearer $T" -X POST localhost:$P/discuss -d '{"workspaceId":"wks_…","id":"A3"}'
# Relay asks to the agent whose reply pointed at them (the harness does this at turn end), in pointer order:
curl -s -H "authorization: Bearer $T" -X POST localhost:$P/relay \
  -d '{"readerAgentId":"agent-…","asks":[{"workspaceId":"wks_…","id":"A3"}]}'
# List the finished asks still shown as not delivered, in every workspace, then clear one ("by" is your agent id):
curl -s -H "authorization: Bearer $T" -X POST localhost:$P/undelivered -d '{}' | jq .asks
curl -s -H "authorization: Bearer $T" -X POST localhost:$P/dismiss \
  -d '{"workspaceId":"wks_…","id":"A3","reason":"the work is finished","by":"agent-…"}'
```

## Develop

```bash
npm run typecheck      # client and server tsconfigs
npm test               # vitest: store, outbox, tools, side chats, PR watching
paseo plugin reload paseo-asks && paseo plugin logs paseo-asks
cd preview && npm install && npm run dev   # the UI with sample data, at localhost:5199
```


## Design decisions

- **Agents report asks themselves.** Nothing reads transcripts to find them: only the agent knows what it is waiting on.
- **Four fixed action kinds** (`send`, `resolve`, `open`, plus the built-in Discuss). Agents supply labels and prompts, never arbitrary behaviour.
- **One writer per checkout.** Work goes back to the main agent; side chats are read-only and end with an outcome on the ask.
- **Push, held until the turn ends.** Answers reach the agent as prompts, from a disk outbox, never mid-turn.
- **External events only if subscribed,** so polling `gh` never wakes an agent for nothing.

## Limits

- Lists refresh by polling (every 4 s, and every 8 s for pill counts). Paseo has no plugin channel for pushing updates to the app.
- Side chats need a provider with a read-only mode. Claude has `plan`; with any other provider, Discuss reports an error.
- It's unverified whether agents created before a daemon restart keep the tools after it.
