# Decision card: answer buttons reachable on a phone

Work item W1651 (P1). On the USER's iPhone (Chrome, Paseo Asks sheet), an expanded decision card at the 200-word limit fills the sheet and pushes the option buttons below the visible area, so he cannot answer it without scrolling past the whole card.

## Problem space

- The card body is one Markdown string (`ask.body`) written by `decision_ask`: about, where we are, why now, earlier answer, findings, options, recommendation, Details link, terms, card id. About 210 words renders taller than a 390×844 screen.
- `AskDetail` (`client/AsksView.tsx`) renders: body → links → PR state → notices → option buttons → note → Reply/Done/Drop/Discuss/Open chat.
- The pill popover (`AgentAsks`) owns no scroll view: the host popover or sheet scrolls it. The global and panel views (`AsksView`) own one `ScrollView` holding every card.
- Constraint: desktop (non-compact) layout stays unchanged.

## Design A: answers first on compact layouts (chosen)

When `compact` (phone) is true, `AskDetail` renders the option buttons right under the title row, before the body. Everything else keeps its order. Non-compact renders exactly as today.

- Depth: one boolean already passed to every view (`layout.compact`) picks the order; callers change nothing.
- Locality: one component, one branch.
- Seam: stays inside the plugin's own card; does not depend on how the host sheet scrolls.
- Cost: on a phone the USER sees the choices before the reasoning. The recommended option keeps its ★ and the body follows directly below, so the reasoning is one swipe away, and the buttons are reachable however long the card grows.

## Design B: sticky footer with the answer buttons

Pin the option buttons to the bottom of the visible sheet while the card scrolls.

- Seam: crosses into the host. `AgentAsks` has no scroll container of its own (the host popover scrolls it); React Native has no `position: sticky`, and `ScrollView.stickyHeaderIndices` only pins direct children at the top, so it fails once two cards are expanded.
- Locality: needs a new scroll container per card or a host change.
- Rejected: more code, more failure modes, and depends on host internals we do not own.

## Design C (considered): collapse the body on compact

Show a clipped preview of the body with "Show full card", buttons after it. Rejected: buttons stay reachable only if preview + title fit the sheet, which depends on title length and sheet height; adds toggle state and a Markdown clamp the renderer lacks.

## Verification

- Preview frame `phone-long-card` (390×844) renders a 200-word decision card in the phone pill sheet. Before: buttons below the fold. After: buttons visible without scrolling.
- Desktop panel frame with the same card: order unchanged.
- Test `test/answer-buttons-first-on-phone.test.tsx`: compact puts the buttons before the body; non-compact keeps the body first.

Designed with the codebase-design skill (`SKILL.md`, `DESIGN-IT-TWICE.md` in cc-workflows-plugin `.agents/skills/codebase-design/`).

## Result (2026-12-10, preview in headless WebKit, `preview/` frames)

| Frame | Top of "1. Three back on" button, px from frame top | Frame height | Visible without scrolling |
|---|---|---|---|
| Phone 390×844, before | 908 | 844 | no |
| Phone 390×844, after | 146 | 844 | yes |
| Desktop popover 420×844, before | 884 | 844 | no (unchanged by design) |
| Desktop popover 420×844, after | 884 | 844 | no (unchanged by design) |

Screenshots: [before phone](evidence/before-phone-long-card-390x844.png), [after phone](evidence/after-phone-long-card-390x844.png), [before desktop](evidence/before-desktop-long-card-420x844.png), [after desktop](evidence/after-desktop-long-card-420x844.png). The before render used the base commit's `client/` with this branch's preview fixtures.
