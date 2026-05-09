# Labeling guidelines for `dataset.jsonl`

This file documents how the records in [`dataset.jsonl`](dataset.jsonl) were
labeled, so reviewers can disagree with specific labels and so future labelers
add data that matches the existing distribution.

The dataset is the ground truth our prompt evaluations score against. Every
prompt change is judged on accuracy / per-class F1 / per-slice accuracy
against this file. So the labels here are load-bearing.

## Labels

There are three labels, matching `app/constants.Classification`:

| Label          | When to use                                                                |
|----------------|----------------------------------------------------------------------------|
| `PRODUCTIVE`   | The page is plausibly serving one of the user's stated goals.              |
| `NEUTRAL`      | Not goal-related but a normal part of the day (email, comms, short break). |
| `UNPRODUCTIVE` | Not related to any goal and likely a distraction.                          |

Notes:

- A page can be `PRODUCTIVE` for one user and `UNPRODUCTIVE` for another
  with different goals. That's exactly what the **goal_dependent** slice
  exercises.
- Default to `NEUTRAL` when in genuine doubt — false negatives (calling
  something productive when it isn't) feel worse than false positives.
- `PRODUCTIVE` requires *one of the listed goals*, not "broadly useful".
  Reading a great essay on writing is `NEUTRAL` if your goal is "finish
  ML midterm".

## Slices

Every record carries a `slice` field. Five slices, ~30 records each.

### `clear_productive`

The page topic and the goal overlap unambiguously. A reasonable annotator
would not call these `NEUTRAL`. Used to verify the model isn't being
gun-shy.

> Example: `arxiv.org/abs/2401.14423` (an MoE paper) with goal
> "Finish ML midterm on attention and MoE" → `PRODUCTIVE`.

### `clear_unproductive`

Recreational, social, or commercial pages with goals they obviously do not
serve. A baseline domain blocklist will get most of these right; that's
the point — it's the floor we want to beat.

> Example: `tiktok.com/@user/video/...` with goal "Finish quarterly report"
> → `UNPRODUCTIVE`.

### `borderline`

Cases where two competent labelers might disagree. The label captures the
call we'd rather the model make. Examples:

- **Wikipedia article on a topic adjacent to the goal** → `PRODUCTIVE`.
  Wikipedia at the relevant abstraction level is study material.
- **Hacker News front page** with goal "find ML papers to read" →
  `NEUTRAL`. HN sometimes surfaces ML papers but it's also a doomscroll.
- **Gmail / Slack / Calendar** with any work-style goal → `NEUTRAL`. Comms
  is a normal part of the day; calling it productive inflates the metric,
  calling it unproductive paints a depressing picture.
- **`google.com/search?q=best+laptop+2026`** with goal "Buy laptop for
  grad school" → `PRODUCTIVE`. Shopping search aimed at the goal counts.

### `goal_dependent`

Same `(url, page_title)`, two different `goals`, two different ground
truths. Tests whether the model actually reads the goal rather than
keying off the URL.

The records come in pairs (e.g., `id 091` and `092` are the same
`twitter.com/home`, one labeled `UNPRODUCTIVE` against an ML midterm goal
and one labeled `PRODUCTIVE` against a "grow Twitter audience" goal).
Both must be predicted correctly to pass the slice.

A model that always says `UNPRODUCTIVE` on `twitter.com` will get exactly
half this slice right. That's the failure mode this slice is built to
catch.

### `niche_domain`

Less mainstream domains where a hand-written blocklist is useless and the
title/URL is what tells you what the page is about. Domains include:
`distill.pub`, `eff.org`, `lesswrong.com`, `simonw.substack.com`,
`stratechery.com`, `quantamagazine.org`, `lilianweng.github.io`, etc.

Most of these are `PRODUCTIVE` against an aligned goal — domain alone
won't tell you that.

### `essential_long_tail`

Pages where the LLM-derived `is_essential` flag should fire `true` but
the extension's static essential-domains denylist
([`extension/lib/essential-domains.js`](../extension/lib/essential-domains.js))
misses them. Examples: regional banks (Truist, Regions, Fifth Third),
country-specific government services (canada.ca, gov.au, gov.in),
niche health portals (UCSF MyChart variants), smaller utilities,
education-financial pages.

Records in this slice carry an extra field — `is_essential_expected: true`
— which is the ground truth the LLM should match. The classification
ground truth is mostly `NEUTRAL` since essentiality is **orthogonal** to
"is this serving a goal?" — your bank statement is neither productive
nor unproductive against a study goal; it's just life admin you
shouldn't be nudged on.

## How to add records

1. Open `eval/_build_dataset.py`.
2. Append a tuple to the relevant slice list. Keep the `(url, page_title,
   goals[, ground_truth])` shape consistent with neighbours.
3. Re-run `python eval/_build_dataset.py` — IDs are renumbered
   automatically.
4. Commit both `_build_dataset.py` and the regenerated `dataset.jsonl`.

The committed `dataset.jsonl` is the source of truth for evaluations;
`_build_dataset.py` is just a writer that keeps the JSONL consistent.

## Known biases

- **Heavy on tech / ML goals.** This is what the project's first users
  (us) actually do. Add records from other domains (medicine, law,
  trades, K–12) as we onboard those users.
- **English-only titles.** No multi-lingual records. Worth fixing once
  the prompt itself is multi-lingual.
- **Skewed toward `PRODUCTIVE`.** ~56% PRODUCTIVE, ~30% UNPRODUCTIVE,
  ~14% NEUTRAL. Real usage will probably be closer to 33/33/33; if the
  per-class F1 numbers diverge we should rebalance before tuning the
  prompt further.
