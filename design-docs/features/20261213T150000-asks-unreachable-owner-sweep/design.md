# Asks: sweep asks whose owner can never be woken (W1724)

Source of the problem: the W1719 hand sweep (cc-workflows-plugin branch `feat/asks-cleanup-stale-cards`, `docs/features/20261213T140000-asks-cleanup-stale-cards/research/asks-cleanup-baseline.md`). The USER, 2026-12-13: "There are many stale or stranded asks cards."

## Baseline (measured 2026-12-13, read-only census of the live store)

- 26 asks listed. 9 are closed asks still marked *not delivered*; every one has an owner that can never be woken (8 archived with no restore row, 1 paused whose worktree is gone). No route clears them, and the outbox re-holds them on every plugin start.
- 1 open ask has an owner archived with no restore row ("Rotate 7 secrets"; kept on purpose by the hand sweep).
- 27 open asks had to be closed by hand the same day; archiving an agent does not touch its asks.

## Ideal

An ask stays listed only while its owner can still hear an answer. A closed ask's undelivered answer to an owner that can never be woken stops being listed; an open ask of such an owner closes with a reason the USER can read.

## Reachability rule

| Owner | Reachable |
|---|---|
| Paseo record, not archived (running, idle, closed) | yes |
| Archived less than 30 minutes ago, or archive time missing (a pause may still be writing its row) | unknown: not judged yet |
| Archived, latest restore row `paused` or `seeded`, and its `cwd` exists | yes (answering wakes it) |
| Archived, no restore row | no |
| Archived, latest restore row `resumed` (archived again outside the governor) | no |
| Archived, latest restore row's `cwd` missing (`ResumeCwdMissingError` on resume) | no |
| No Paseo record | no |
| Lookup failed | unknown: nothing is done |
| Restore list missing, unreadable, or torn (last line or a line naming the owner is not a row) | unknown: nothing is done |
| Archived, latest restore row incomplete (no `event`, or `paused`/`seeded` with no `cwd` string) | unknown: nothing is done |

With no `wake.json` (no restore list) the sweep is off: without the governor no archived owner is wakeable, and a machine without it should not lose asks.

## Design it twice

Skills read: `cc-workflows-plugin/.agents/skills/codebase-design/SKILL.md` and `DESIGN-IT-TWICE.md`.

**A. Sweep beside the outbox (chosen).** A small `ownerReach(agentId)` module (Paseo lookup plus the restore list) and one `AsksService.sweepUnreachable(reach)` entry point that closes open asks through the existing `close()` and marks the held answers of closed asks abandoned. Runs on the 20 s timer, at most every 10 minutes, first run as soon as the daemon session exists; a busy outbox does not hold it back. `close()` looks the owner's full reach up again right before its write and refuses a reachable or unknown owner. A closed ask whose held answers all target unreachable owners gets `undelivered.abandoned = { at, reason }` in one ask-store write: every target is looked up again right before it, and inside the store lock the ask must still be closed with the exact record judged. One act-log line (`abandoned`, the record's message count) follows the saved mark. The outbox entries and the record stay; the ask just leaves the list. A new held answer, a reopen, or a later sweep that finds one target reachable again (fresh lookup; unknown never counts; written only if the record is unchanged, logged as `relist_undelivered`) drops the mark. The held hook decides keep or drop of the mark under the store lock from the record current at write time.
- Depth: one entry point; the rule lives in one module, testable with a fake lookup and a temp restore list.
- Locality: delivery code is untouched; the sweep only writes a mark on the ask.
- Seam: `reach` is injected, so tests and the plugin pass different adapters (two real adapters: the Paseo one and the test fake).

**Why mark, not delete.** The first version deleted held answers from the outbox (`Outbox.discard`) and cleared the ask's `undelivered` record. That is a delete across two stores with no transaction between them, and three review rounds of PR 7 each found a new race in it. Marking is one write in one store under its existing lock, a failed log line loses nothing, and an owner that comes back still gets its answers.

**B. Drop inside the outbox at hold time.** When `flushNow` holds a batch with `orphaned: true`, drop it instead and clear the ask.
- Shallower and in the hot path: every flush would read the restore list; `orphaned` today also covers "no wake configured", so this would drop answers on machines without the governor.
- Covers only (a): an open ask with no pending answer never reaches the outbox, so open asks of archived owners stay listed.
- Rejected.

## Delta hypothesis

If the plugin sweeps owner reachability every 10 minutes and clears or closes asks whose owner can never be woken, then no ask stays listed for an owner that cannot hear it, which should move *listed asks with an unreachable owner* from 10 today (9 closed not delivered, 1 open) to 0.

- Falsify by: a census of listed asks 24 hours after deploy that finds any ask whose owner has been unreachable for over 1 hour, or any closed ask still not delivered to an unreachable owner.
- Risk if wrong: a lookup bug marks a live owner unreachable and closes its open asks. Guards: a failed lookup does nothing; `close()` re-checks the owner through the daemon and refuses a live one; every close and clear is in `act-log.jsonl` with its reason.
- Census script: `/tmp/w1724/asks-census.ts` (copy kept in the PR body).
