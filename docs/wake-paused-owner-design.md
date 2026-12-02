# Wake a paused owner to deliver an answer

Work item W1125 (cc-workflows work queue). USER decision, ask A51, 2026-12-02: "pause -> fix delivery".

## Baseline (measured 2026-12-02, `~/.paseo/plugin-data/asks/`)

The Chief of Staff pauses idle threads with `bun run agent-governor pause` (cc-workflows-plugin): it writes a `paused` row to `~/.omp/agent/agent-hydration.jsonl`, then archives the Paseo agent. The plugin treated every archived owner as gone:

- `index.server.ts:46` `if (!found || handle.archivedAt) return "gone";`
- `server/outbox.ts:85-86` marks the batch `failed` ("agent is gone"); `index.server.ts:56` marks the open ask `orphaned`.
- `server/service.ts:278` later actions on an orphaned ask are not queued at all; delivery `"nobody"`. A written reply on an orphaned ask is stored nowhere.
- README: "If the agent that raised an ask is archived, the ask is marked *orphaned*: you can still close it, and nobody is notified."

| Measure | Value |
|---|---|
| USER actions in `act-log.jsonl` (action, done, drop, reply) | 898 (891 applied) |
| Delivered to "nobody" | 59 of 898 (7 replies, 10 send actions) |
| Distinct owners behind those 59 | 50; 7 have a governor restore row, 4 whose latest row is `paused` |
| "nobody" actions whose owner's latest row is `paused` | 7 (0 of 7 reached the owner) |
| Asks with `orphaned: true` | 8 of 1078 (0 still open); 8 owners, 2 with a restore row, both latest `paused` |
| Outbox entries `failed` with "agent is gone" | 5 (the outbox keeps the last 200 settled entries) |

The 43 "nobody" owners with no restore row all still have a Paseo record and a session file: they were archived by other means (for example after their work landed), not paused.

## Ideal

An answer to an ask whose thread the governor paused reaches that thread: the plugin resumes the same agent id through `agent-governor resume` and sends the answer. When it cannot (the resume fails, or the owner has no `paused` row, or no record), the answer is never dropped: it stays in the outbox and the ask shows that it was not delivered, with the reason and the text.

## Designs considered

Following `.agents/skills/codebase-design/SKILL.md` and `DESIGN-IT-TWICE.md` (cc-workflows-plugin).

1. **Outbox wakes the owner through the courier (chosen).** The `Courier` port gains one method, `wake(agentId)`, and `state()` tells `archived` apart from `gone`. The outbox, which already owns "when can this agent hear it", owns the new policy: archived → wake → send; wake refused or failed → hold. The governor specifics (restore-list rule, command, cwd) live in one adapter, `server/wake.ts`, configured by `wake.json` in the data folder. Depth: one new port method; the whole policy sits behind `flush()`. Locality: policy in `outbox.ts`, governor knowledge in `wake.ts`. Seam: the `Courier` port, already faked in tests.
2. **A watcher outside the plugin.** A cc-workflows job tails `outbox.json` for failed "agent is gone" entries, runs `agent-governor resume`, and replays them. Rejected: couples a second repo to the outbox file format, adds latency and a second writer to `outbox.json`, and needs two pull requests.
3. **The plugin unarchives through the Paseo client API.** Rejected: skips the governor's six identity checks, which the USER asked to keep (resume "through `agent-governor resume`").

The restore-list rule (latest row for the agent is `paused`) lives in the plugin's adapter rather than a new governor flag, so the change needs one pull request in one repo. `agent-governor resume` itself accepts an archived agent with no row; the adapter refuses first, so threads archived for other reasons stay archived.

## Behavior

- Owner states: `running`, `idle`, `archived` (record with `archivedAt`), `gone` (no record).
- Archived owner, flushed by a human action (`act()` or `refresh()`, `flush(owner, { wake: true })`): the outbox marks the batch `unverified` with `wakeStartedAt`, saves, then calls `wake`. `woken` → the marks clear and the batch is sent as for an idle owner. `failed` → held at once with the reason (no timer retry), still `unverified`. `not_paused` → no command ran, so the marks go back to what they were; held and the ask orphaned (the existing orphan behavior), with the undelivered answer shown.
- Archived owner, any other flush (the 20 s timer, turn end, archive event, side-chat notify, reassign): `wake` is never called; held (not orphaned) with "owner is paused; it is woken on your next action on this ask".
- Trust covers the owner, not one batch: while any pending or held entry for an owner is `unverified`, every flush (`flush()` or `flush(agentId)`) holds that owner's batch unless the governor's restore list has a `resumed` row newer than the latest `wakeStartedAt` (it writes one only after its checks pass); otherwise held with "an earlier resume failed; run agent-governor resume <id> by hand". A verified resume clears the mark on all of them.
- Gone owner: held and orphaned, as `not_paused`.
- Held entries are not retried by the timer (no repeated resume attempts); a flush for that one agent (its turn ends, it is archived, the human acts on its ask again) retries them, and only the human action may wake.
- When held or pending answers finally go out, the ask's `undelivered` record and `orphaned` flag clear.
- `act()` delivery is `sent`, `queued` (owner mid-turn) or `held` (saved, not delivered). `nobody` no longer exists.

## Delivery contract

- At least once. An answer is never lost silently and never shown as delivered when it was not. `act()` and a side chat's `ask_resolve` or status change (`ask_update`) write the outbox entry (staged: no flush takes it) before the ask write; a failed ask write removes it, a successful one releases it. A crash in between leaves a pending entry that a restart sends.
- A side chat's decision is queued even when the ask is orphaned: no wake (not a human action); the flush holds it and the ask shows it undelivered.
- A side chat's status change is decided under the store lock (`AskStore.update`'s `inLock`) against the stored ask, so concurrent changes (open -> dropped -> open) each queue their notice.
- Every sent message ends with ` (delivery <id>)`; messages about one ask start with `[asks] <ask id>`, so the thread can see a repeat. The suffix is added at send time, not stored, so `message()` dedupe still matches stored text.
- Only a human action wakes, at most one owner per action (the acted-on ask's owner).
- At start, `reconcile()` replays `delivered` for sent entries and `held` for held entries and pending entries with an error, so each ask's record matches the outbox.

### Known limits

- Duplicates are possible after a crash between a send and its record, or a lost acknowledgement. No fix: Paseo has no idempotent send.
- Unarchive race: the outbox reads the owner's state, then sends in a separate call. If `agent-governor pause` archives the owner inside that window (usually milliseconds, between the state lookup and Paseo handling the send), Paseo's send unarchives it by default, so a non-human flush (timer, side chat) can wake that thread without a governor resume or verification. Effect: one paused thread is woken and gets the message; no answer is lost. A fix needs a Paseo send that refuses archived agents; tracked as W1138.

## Hypothesis and falsify-by

- #H: if the outbox wakes a governor-paused owner through `agent-governor resume` before it sends, then the USER's answer reaches the paused thread, which we expect to move "USER actions on a paused owner's ask that reach the owner" from 0 of 7 toward all, and "actions reported to nobody with no visible record" from 59 of 898 to 0.
- Falsify-by (bar set before the run): one throwaway agent parks an ask, is paused with `agent-governor pause --apply`, and the ask is answered through `/act`. Refuted if `act` does not return `sent`, if the agent is still archived afterwards, or if its timeline does not contain the `[asks]` answer within 60 s.

## Go live

The plugin loads from `~/.paseo/plugin-src/paseo-asks` (local branch `rollback/asks-before-upstream-2026-11`). After the pull request merges into that branch on GitHub: `git -C ~/.paseo/plugin-src/paseo-asks pull --ff-only origin rollback/asks-before-upstream-2026-11`, write `~/.paseo/plugin-data/asks/wake.json`, then `paseo plugin reload paseo-asks` (reloads only this plugin; not a daemon restart).
