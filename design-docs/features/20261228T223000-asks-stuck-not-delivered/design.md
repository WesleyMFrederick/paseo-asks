# Finished asks stuck under NOT DELIVERED (W2578)

Friction rows: `fr-6de7bc35`, `fr-06b45bf5`.

> "When an agent needs a decision from me, I want only the questions that are worth my time, and each one easy to understand at a glance."
> (the USER's approved words, priority UP22)

## Problem

A closed ask stays listed while a message to its owner is unsent. Two real cards got stuck this way:

- An owner closed its own ask while a "Remind me" was held for it. The card stayed for 14 hours.
- Another agent closed a paused owner's ask. The notice to that owner has been held since 2026-12-18.

Nothing retired those messages, and no command could clear a closed ask.

## Designs compared

| Design | Depth | Locality | Seam |
|---|---|---|---|
| A. The outbox can retire an ask's unsent messages; each message says whether it is an answer (chosen) | One operation serves owner close and dismiss, and hides the races with a running send | Sending rules stay in the outbox; who may retire what stays in the service | Between service and outbox, where it already is |
| B. The sweep treats closed asks of archived owners as unreachable | Nothing new to call | One condition in the sweep | Mixes "can the owner hear" with "does it still matter", and hides real answers waiting for a paused owner |
| C. Hide the card only (a dismissed mark on the ask) | Shallow: the message is still sent later | Every reader of the record must know the mark | In the ask record; the prototype's control showed the card comes back at the next sweep |

Compared with the vocabulary in cc-workflows-plugin `.agents/skills/codebase-design/SKILL.md` and `DESIGN-IT-TWICE.md`.

## Decisions

- **What counts as an answer.** Every human press or reply does, including a send such as "Merge PR" and a "Remind me" with a note. So does the outcome of an ask's side chat, because the human decided it there. Only a bare "Remind me" and plugin or agent notices are not answers.
- **Messages saved before the tag existed may be answers.** Owner close keeps them. Dismiss needs `includeHumanAnswers: true`, and its refusal shows their text.
- **Both ways to close are covered:** `ask_resolve`, and `ask_update` with status done or dropped.
- **Dismiss is an HTTP route, like `/reassign` and `/close`,** not an MCP tool. A tool would add its description to every agent's context for a rare cleanup. `/undelivered` lists the stuck cards of every workspace.
- **Retired messages are not kept forever.** Their full text goes to `act-log.jsonl`, so the outbox trims them like sent ones. One that still marks its owner's thread as unverified is kept.
- **No extra restore rows.** In the reflection's test, a `resumed` row made the sweep close an open question the human had not answered.
- **A PR check that ends after the ask closed queues no notice,** so it cannot strand the card again.

## Hypotheses

1. If an owner's own close retires its unsent non-answers, then a finished ask leaves the list at once, which should move time listed after close from 14 h to 0. Falsified if, after the close, the ask is listed or the reminder is sent when the owner returns.
2. If a closed ask's messages can be dismissed from any workspace, then a stale card leaves and stays gone, which should move hand edits of the restore list per cleanup from 1 to 0. Falsified if the card returns after a sweep or restart, or the message is sent.

## Limits

- A send already under way cannot be recalled.
- A plugin stop between an owner's close and the retire leaves the message held; dismiss clears it.
