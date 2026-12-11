# A send click leaves the ask in progress forever

Work item W1618 (cc-workflows-plugin work queue). First found in ask A5 (Brain.co workspace).

## Baseline (measured 2026-12-10, from `~/.paseo/plugin-data/asks/`)

- #M 1304 asks in the store; 157 send clicks in `act-log.jsonl`; 14592 rows in `status-flip-log.jsonl`.
- #M 9 asks are `in_progress` with `autoStatus` not true. For all 9, the last change was a human send click (act log `after: in_progress`) and no automatic flip followed it.
- #M 9 of 9 owners have Paseo status `closed`. None can ever release the hold: the plugin reverts only `autoStatus: true` asks (turn end and the 20 s reconcile), and the owner of A5 was refused when it tried (`CardAskOwnedError` from the cc-workflows decision gate).
- #OBS Root cause: `AskStore.claimSend` sets `status: in_progress, autoStatus: false`, the same shape as an owner's deliberate hold, so `RunStatus` never touches it.

Stuck asks (workspace, ask, owner, last send): `wks_1b810e7707e7c138` A20 `0629f58e` 12-10; `wks_370aa99fce5a26fd` A5 `3cd1d479` 12-10; `wks_7ec2d0171d38559e` A1 `919f4baa` 12-06; `wks_8c537b9c0bf04b13` A1 `fe1a6419` 12-01; `wks_56af19a68effa6cf` A2 `f0c92f8a` 12-01; `wks_3826cdc9e66aed68` A1 `0c91ec9a` 12-02; `wks_b9ec354bcc13c19a` A7 `0779c4bf` 11-29; `wks_c25a89c1d871568c` A43 `6d8e859d` 12-09; `wks_1209a463265307d8` A2 `5b896f15` 11-21.

## Ideal

In progress means the owner is working on it. Once the owner has received the send and stopped running, the ask is the human's move again (open), or the owner resolved it.

## Design it twice

- **P1. A send is a run, not a hold (chosen).** `claimSend` sets `in_progress`, `autoStatus: true`, and a separate `sentAt` stamp. The stamp hides send buttons and refuses a second send; it clears when the ask flips back to open. `RunStatus` releases it like any automatic status, except while the send's message still waits in the outbox (the owner has not received it yet), so a send that lands mid-turn is not reopened by the end of that same turn. One rule for in progress; the outbox stays the single source of "delivered".
- **P2. Reconcile releases holds of closed owners.** The 20 s reconcile also opens non-automatic in-progress asks whose owner is closed or gone. Smaller, but a send hold on an idle (not closed) owner stays stuck, and it overrides an owner's deliberate hold whenever the owner is paused.

P1 is deeper: it removes the second kind of hold instead of adding a second release path. P2 leaves the bug for idle owners.

## Delta hypothesis

#H If a send counts as an automatic run status that waits for delivery (P1), send-held asks reopen at the owner's first turn end after it received the message, which should move "asks in progress after a send whose owner is not running" from 9 of 9 to 0 for new sends.

- **Falsify by:** test `send -> turn start -> turn end` must end `open`; a send during a running turn must stay in progress through that turn's end while the message is pending, and open after the next turn. In the live store, any ask with `sentAt` set, `in_progress`, whose owner has not been running for over 30 s, refutes it.
- **Risk if wrong:** a broken `sentAt` check would let a second click send twice.

## Not in this change

The 9 asks already stuck carry no `sentAt`, so the fix does not release them; telling them apart from an owner's deliberate hold needs the act log. Releasing them is a separate one-time step (A5 and A2 are not to be touched by hand).
