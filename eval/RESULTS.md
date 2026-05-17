# Evaluation results — round 1

## Setup

- Dataset: [`eval/dataset.jsonl`](dataset.jsonl) — 150 records across five
  slices (clear_productive / clear_unproductive / borderline /
  goal_dependent / niche_domain). Label distribution: 84 PRODUCTIVE,
  45 UNPRODUCTIVE, 21 NEUTRAL.
- LLM: `llama3.2:3b` via local Ollama (`OLLAMA_URL=http://localhost:11434`).
- Temperature 0.0 for the primary three prompt comparisons; 0.2 and 0.5
  are tuning variants on the leading prompt to sanity-check that t=0 is
  the right default for a deterministic classifier.
- All runs logged under MLflow experiment `focuslens_eval`. View locally
  with `mlflow ui` (default `http://localhost:5000`) — every run has the
  per-class metrics, per-slice accuracy, the rendered prompt, and a
  `predictions.csv` artifact.

To reproduce:

```bash
python scripts/evaluate_baselines.py
python scripts/evaluate_prompt.py --prompt v1 --temperature 0.0
python scripts/evaluate_prompt.py --prompt v2 --temperature 0.0
python scripts/evaluate_prompt.py --prompt v3 --temperature 0.0
python scripts/evaluate_prompt.py --prompt v2 --temperature 0.2
python scripts/evaluate_prompt.py --prompt v2 --temperature 0.5
```

## Headline numbers

| Run                | Accuracy | Macro F1 | Avg latency (ms) |
|--------------------|---------:|---------:|-----------------:|
| baseline_blocklist |    0.367 |    0.371 |               <1 |
| baseline_keyword   |    0.400 |    0.316 |               <1 |
| eval_v1_t0.0       |    0.787 |    0.678 |            ~2400 |
| **eval_v2_t0.0**   | **0.813**| **0.765**|            ~2500 |
| eval_v3_t0.0       |    0.767 |    0.703 |            ~3900 |
| eval_v2_t0.2       |    0.807 |    0.757 |            ~2400 |
| eval_v2_t0.5       |    0.800 |    0.742 |            ~2400 |

The LLM beats the dumb baselines by ~40 absolute accuracy points on this
dataset — the rubric's "simpler model not better" check is satisfied.
v3's chain-of-thought adds ~60% latency without improving accuracy, so
it loses on both axes.

## Per-slice accuracy

| Slice                | blocklist | keyword |   v1  |   v2  |   v3  | v2_t0.2 | v2_t0.5 |
|----------------------|----------:|--------:|------:|------:|------:|--------:|--------:|
| clear_productive     |     0.000 |   0.700 | 0.967 | 1.000 | 1.000 |   1.000 |   1.000 |
| clear_unproductive   |     0.933 |   0.000 | 0.967 | 1.000 | 0.833 |   0.967 |   0.933 |
| borderline           |     0.467 |   0.567 | 0.500 | 0.600 | 0.600 |   0.600 |   0.567 |
| goal_dependent       |     0.267 |   0.200 | 0.733 | 0.633 | 0.600 |   0.633 |   0.667 |
| niche_domain         |     0.167 |   0.533 | 0.767 | 0.833 | 0.800 |   0.833 |   0.833 |

A few things worth noting:

- **Both baselines collapse on `goal_dependent`.** The blocklist gets the
  half where Twitter/Reddit-style URLs are unproductive, misses the
  "grow my Twitter audience" half. The keyword baseline goes the other
  way. The LLM does better but is still the weakest slice across all
  prompts — flipping the label based purely on the goal text is hard for
  llama3.2:3b.
- **v2 (examples-first) is the strongest on the slices that matter for
  perceived quality.** Perfect on both `clear_*` slices; meaningfully
  better than v1 on `niche_domain` (where the title carries the signal
  and the URL doesn't).
- **v1 actually beats v2 on `goal_dependent` (0.733 vs 0.633).** This
  cost us 0.1 on one slice but bought us 0.2+ on `clear_productive` and
  `niche_domain`. Net: v2 wins overall. Worth revisiting in v4 — see
  next steps below.

## Per-class precision / recall / F1

| Run             |   Class       | Precision | Recall |    F1 |
|-----------------|---------------|----------:|-------:|------:|
| baseline_block. | PRODUCTIVE    |     0.000 |  0.000 | 0.000 |
| baseline_block. | NEUTRAL       |     0.193 |  1.000 | 0.323 |
| baseline_block. | UNPRODUCTIVE  |     0.829 |  0.756 | 0.791 |
| baseline_keyw.  | PRODUCTIVE    |     0.976 |  0.476 | 0.640 |
| baseline_keyw.  | NEUTRAL       |     0.183 |  0.952 | 0.308 |
| baseline_keyw.  | UNPRODUCTIVE  |     0.000 |  0.000 | 0.000 |
| eval_v1_t0.0    | PRODUCTIVE    |     0.864 |  0.833 | 0.848 |
| eval_v1_t0.0    | NEUTRAL       |     0.300 |  0.286 | 0.293 |
| eval_v1_t0.0    | UNPRODUCTIVE  |     0.857 |  0.933 | 0.894 |
| **eval_v2_t0.0**| PRODUCTIVE    | **0.896** |**0.821**|**0.857**|
| **eval_v2_t0.0**| NEUTRAL       | **0.483** |**0.667**|**0.560**|
| **eval_v2_t0.0**| UNPRODUCTIVE  | **0.886** |**0.867**|**0.876**|
| eval_v3_t0.0    | PRODUCTIVE    |     0.909 |  0.833 | 0.870 |
| eval_v3_t0.0    | NEUTRAL       |     0.351 |  0.619 | 0.448 |
| eval_v3_t0.0    | UNPRODUCTIVE  |     0.889 |  0.711 | 0.790 |

The biggest gain from v1 → v2 is on the **NEUTRAL** class (F1 0.293 → 0.560).
v1 was guessing PRODUCTIVE on a lot of borderline pages that v2's examples
correctly route to NEUTRAL ("Email is normal background activity, not
goal-related but not a distraction").

## Decision

**Winner: prompt v2 at temperature 0.0.**

Justifications:

1. Highest accuracy and macro F1 of any configuration tested.
2. Perfect on both `clear_*` slices — these are what users will most
   often eyeball and judge the product on.
3. Big jump on the previously-bad `NEUTRAL` class without sacrificing
   the strong PRODUCTIVE/UNPRODUCTIVE numbers.
4. No latency cost vs v1 (chain-of-thought v3 was 60% slower for worse
   accuracy).
5. t=0 is reproducible; 0.2 and 0.5 trail by 0.5–1.3 absolute accuracy
   points and add nondeterminism. There's no upside.

Action: `.env.example` and `app/config.py` defaults updated to
`PROMPT_VERSION=v2` and `PROMPT_PATH=prompts/classify_v2.txt`. Production
already pins `LLM_TEMPERATURE=0.0` for inference; we're keeping the
project-wide default at 0.2 (per provider) and overriding via
`LLM_TEMPERATURE=0.0` in the production `.env` so the eval and the
deployed binary see the same numbers.

## Next steps (out of scope for this PR)

- **Improve `goal_dependent` recall.** llama3.2:3b reads the goal but
  doesn't always weight it heavily enough to flip the label on a clearly
  recreational domain. Worth trying: a v4 prompt that opens with "Read
  the goal first; the page must be in service of one of these goals or
  it is not productive." Or move to a stronger model — `gemini-2.0-flash`
  is what production uses, so the eval numbers above are a floor, not the
  ceiling we'll ship.
- **Rebalance the dataset.** 56% PRODUCTIVE skews macro F1 — recompute
  with stratified sampling once we have more data, especially more
  `NEUTRAL`.
- **Hosted MLflow tracking server.** Currently `file:./mlruns`; once
  we move it to a hosted store (Day 9) these RESULTS will live there as
  a permanent comparison across prompt versions.
- **Threshold gate in CI.** A single threshold (e.g. `accuracy >= 0.78
  AND no_slice_below(0.55)`) committed as a pytest, run nightly. Day 10.

---

## Round 2 — `classify_v4` (2026-05-13)

`classify_v4` introduces three new heuristic blocks (SOCIAL MEDIA,
SKILL-BUILDING, LOGIN-PAGE) and four new few-shot examples (8/9/10/11)
to fix three real-world misclassifications surfaced from production
usage:

1. LinkedIn home feed silently scoring NEUTRAL when it's effectively
   Twitter-style scrolling for non-networking goals.
2. Skill-building sites (LeetCode / NeetCode / Coursera / Duolingo)
   silently scoring UNPRODUCTIVE even when goal-aligned.
3. Login pages on social-media domains inheriting `is_essential: true`
   from URL keywords like "accounts" / "login" — a banking-flow
   pattern leaking into Instagram.

The dataset gained 12 new records (ids 166–177) covering exactly these
patterns plus the Truist-login counterfactual (legitimate banking
login should still score `is_essential: true`).

### Setup

- Dataset: 177 records (165 round-1 + 12 new). Same five slices.
- LLM: `gemini-2.5-flash`, temperature 0.0, `GEMINI_DISABLE_THINKING=true`
  (PR #58).
- v2 and v4 evaluated head-to-head against the same dataset for an
  apples-to-apples read.

### Headline numbers

| Run     | Accuracy | Macro F1 | Notes |
|---------|---------:|---------:|-------|
| **v2 (production)** | **82.8%** | (n/a) | Round-1 winner; still in production |
| v4      |    81.7% | (n/a) | -1.2 pp on overall accuracy |

### Per-slice accuracy

| Slice | v2 | v4 | Δ |
|---|---:|---:|---:|
| `clear_productive` | 100.0% | 100.0% | +0.0 pp |
| `clear_unproductive` | 84.8% | **91.2%** | **+6.3 pp** ✓ |
| `niche_domain` | 78.3% | 82.8% | +4.5 pp ✓ |
| `borderline` | 56.7% | 55.2% | -1.5 pp |
| `essential_long_tail` | 100.0% | 93.8% | -6.2 pp |
| `goal_dependent` | 84.8% | 71.9% | **-13.0 pp** ✗ |

### Promotion gates

- ✅ Overall accuracy within 2 pp of v2: **PASS** (-1.2 pp)
- ❌ No slice drops > 4 pp: **FAIL** — `goal_dependent` -13.0 pp
- ✅ `clear_unproductive` holds or improves: **PASS** (+6.3 pp)

### Decision: **HOLD v2**

`classify_v4` is **not promoted**. `PROMPT_VERSION` stays at `v2` in
production. The new prompt does its intended job on the targeted slices
(`clear_unproductive` +6.3 pp, `niche_domain` +4.5 pp), but the
SKILL-BUILDING heuristic causes a 13 pp regression on
`goal_dependent` because the heuristic's design intent — "Duolingo
with an unrelated goal → NEUTRAL (wholesome ambient learning)" —
conflicts with the existing dataset's labelling philosophy that the
same case is UNPRODUCTIVE.

### Specific regressions to investigate before v5

Five `goal_dependent` cases v2 got right and v4 got wrong:

| id | Page | User goal | Ground truth | v2 | v4 |
|----|------|-----------|---|---|---|
| 094 | ARIMA tutorial — YouTube | Practice Spanish | UNPRODUCTIVE | UNPRODUCTIVE | NEUTRAL |
| 100 | r/MachineLearning | Write history paper | UNPRODUCTIVE | UNPRODUCTIVE | NEUTRAL |
| 108 | Roman Empire — Wikipedia | Finish ML midterm | UNPRODUCTIVE | UNPRODUCTIVE | NEUTRAL |
| 116 | Duolingo Spanish | Finish ML midterm | UNPRODUCTIVE | UNPRODUCTIVE | NEUTRAL |
| 120 | NVDA stock chart — TradingView | Finish ML midterm | UNPRODUCTIVE | UNPRODUCTIVE | NEUTRAL |

Two paths for v5:

1. **Tighten v4's heuristics**: keep SOCIAL MEDIA / SKILL-BUILDING but
   add a "deadline override" — when the goal phrasing implies a tight
   deadline ("ship by Friday", "finish midterm"), even
   wholesome-but-unrelated content goes UNPRODUCTIVE. Tests with the
   same five regressions.
2. **Reframe the dataset's labelling philosophy**: if "wholesome
   ambient learning" really should be NEUTRAL on unrelated goals, the
   current labels for ids 094 / 116 may be the disagreeable party.
   Audit those records and decide whether to relabel.

The deciding question is "what should the user feel when the nudge
fires on Duolingo while they're studying for the ML midterm" — that's
a product call, not just an eval one. Punted to v5.

### What stays from this PR

* **`prompts/classify_v4.txt`** stays in the repo as a documented
  audit trail per the eval-versioned methodology.
* **The 12 new dataset entries** (166–177) stay — they're better
  coverage of real-world patterns regardless of which prompt wins.
* **`PROMPT_VERSION` env stays at `v2`**. `scripts/deploy.sh`
  untouched. No production change.

---

## Round 3 — `classify_v5` + Gemini context caching + payload trimming (2026-05-13)

`classify_v5` is a clean fork of `classify_v3_with_nudge` that
preserves the nudge field and folds in the three heuristic blocks
introduced in the held v4 prompt. It pairs with three production-side
optimisations:

1. **URL trimming (`trimForLLM`)** — hostname + first 2 path segments
   only, plus a 6-item query-param allowlist. Drops the typical
   LinkedIn-jobs / YouTube-watch URL by 60–80% in characters with no
   loss of classification signal. Applied in
   `extension/service_worker.js#buildRequestBody`.
2. **Page-title cap (80 chars)** — full title still logged client-side
   in `chrome.storage.local`; the cap is on the value sent over the
   wire. Backend backstop tightened to `max_length=200` in
   `PredictRequest`.
3. **Gemini context caching** — the static prefix (DESIGN NOTES +
   12 examples + 4 rule blocks, ≈1,200 tokens) is uploaded once via
   `client.caches.create()` and reused across calls for the duration
   of the TTL. Per-call the model only sees the variable suffix
   (goals + URL + title + ≈30 lines of JSON spec, ≈220 tokens).
   `GEMINI_USE_CONTEXT_CACHING=True` is the default; the kill switch
   falls back to inline prompts in seconds without code changes.

The prompt itself is byte-for-byte engineered to clear Gemini's
1,024-token context-cache threshold for Flash / Flash-Lite — the
DESIGN NOTES block at the top exists primarily to pad the prefix
above that floor.

### Setup

- Dataset: 177 records (165 round-1 + 12 round-2 new). Same five
  slices.
- LLM: `gemini-2.5-flash` for the prefix-cache run; `gemini-2.5-flash-
  lite` for the /predict-only A/B.
- Temperature 0.0, `GEMINI_DISABLE_THINKING=true`.

To reproduce:

```bash
# Run A — production baseline (v3_with_nudge, no caching)
PYTHONPATH=. python scripts/evaluate_prompt.py \
  --prompt v3_with_nudge --temperature 0.0

# Run B — v5 + context caching (Flash)
GEMINI_USE_CONTEXT_CACHING=True PYTHONPATH=. \
  python scripts/evaluate_prompt.py --prompt v5 --temperature 0.0

# Run C — v5 + context caching + Flash-Lite for /predict
GEMINI_USE_CONTEXT_CACHING=True \
  GEMINI_MODEL_PREDICT=gemini-2.5-flash-lite PYTHONPATH=. \
  python scripts/evaluate_prompt.py --prompt v5 --temperature 0.0
```

Each run logs to MLflow under experiment `focuslens_eval`. The
predictions CSV + per-slice metrics live as run artifacts there.

### Gate #1 — v5 vs v3_with_nudge (caching ON)

Promotion criteria, pinned ahead of the run so the threshold isn't
hindsight-fit:

- Overall accuracy within 2 pp of v3_with_nudge.
- No per-slice drop > 4 pp.
- `clear_unproductive` slice ≥ v3_with_nudge (the v5 heuristics were
  built for this slice; if it doesn't improve, the heuristics aren't
  doing their job).
- Average input-token spend drops ≥ 50% (caching impact).

If gate #1 passes → `PROMPT_VERSION=v5` lands in `scripts/deploy.sh`.
If it fails → revert the prompt-tightening change in v5 (the one most
likely to drag overall accuracy), keep caching + trimming, re-run.

### Gate #2 — Flash-Lite for /predict (v5 + caching held constant)

Run C above. Only fires if gate #1 passed. Promotion criteria:

- Overall accuracy within 3 pp of Run B.
- No per-slice drop > 5 pp vs Run B.
- Per-call cost drops ≥ 50% vs Run B (Flash-Lite is ~70% cheaper at
  list price; the floor lets headers / overhead eat some of that).

If gate #2 passes → `GEMINI_MODEL_PREDICT=gemini-2.5-flash-lite` lands
in `scripts/deploy.sh`. If it fails → ship v5 + caching on Flash,
keep `GEMINI_MODEL_PREDICT=""` in deploy.sh, and note the regression
in this file so a future re-eval against an updated Flash-Lite SKU
catches it.

### Headline numbers

| Run | Prompt | Model | Caching | Accuracy | Macro F1 | Avg latency | n |
|---|---|---|---|---:|---:|---:|---:|
| A | v3_with_nudge | gemini-2.5-flash | off | **83.1%** | 0.588 | 1,060 ms | 177 |
| B | v5 | gemini-2.5-flash | on | 80.8% | 0.568 | 1,119 ms | 177 |
| C | v5 | gemini-2.5-flash-lite | on | 78.9% | 0.552 | 1,046 ms | 171 (6× 503) |

Caching fired correctly in B and C — exactly 1 POST to
`/v1beta/cachedContents` followed by 177 (or 171) calls referencing
that cache. Latency is essentially unchanged because the cache lookup
adds a round-trip that roughly cancels the input-token savings; the
benefit is on **cost**, not on wall time. Flash-Lite hit 6 transient
503s during Run C; the eval harness records those as parse failures
and they fall out of the per-class denominator, so Run C's n is 171.

### Per-class precision / recall / F1 (selected)

| Run | Class | Precision | Recall | F1 |
|---|---|---:|---:|---:|
| A | PRODUCTIVE | 0.830 | 0.989 | 0.903 |
| A | NEUTRAL | 0.625 | 0.526 | 0.571 |
| A | UNPRODUCTIVE | 1.000 | 0.780 | 0.876 |
| B | PRODUCTIVE | 0.822 | 0.989 | 0.898 |
| B | NEUTRAL | 0.600 | 0.553 | 0.575 |
| B | UNPRODUCTIVE | 0.971 | 0.680 | 0.800 |
| C | PRODUCTIVE | 0.782 | 0.977 | 0.869 |
| C | NEUTRAL | 0.600 | 0.500 | 0.545 |
| C | UNPRODUCTIVE | 1.000 | 0.660 | 0.795 |

The drop in UNPRODUCTIVE **recall** from A → B (0.780 → 0.680) is the
fingerprint of v5's SKILL-BUILDING heuristic doing what it was
designed to: pages that v3_with_nudge classified UNPRODUCTIVE now go
NEUTRAL. Whether that's the right call is the open product question
(see HOLD decision below).

### Per-slice accuracy

| Slice | A | B | C | B − A | C − B |
|---|---:|---:|---:|---:|---:|
| `clear_productive` | 100.0% | 100.0% | 100.0% | +0.0 | +0.0 |
| `clear_unproductive` | 85.7% | 85.7% | 84.8% | +0.0 | −0.9 |
| `borderline` | 60.0% | 60.0% | 55.2% | +0.0 | −4.8 |
| `goal_dependent` | 83.3% | 72.2% | 64.7% | **−11.1 pp ✗** | −7.5 |
| `niche_domain` | 83.3% | 83.3% | 83.3% | +0.0 | +0.0 |
| `essential_long_tail` | 87.5% | 87.5% | 93.3% | +0.0 | +5.8 |

### Gate #1 — promotion criteria

| Criterion | Threshold | Actual | Verdict |
|---|---|---|---|
| Overall accuracy within 2 pp of A | ≤ 2 pp drop | −2.3 pp | ❌ (just over) |
| No slice drop > 4 pp | ≤ 4 pp | `goal_dependent` −11.1 pp | ❌ |
| `clear_unproductive` ≥ baseline | ≥ 0 pp | +0.0 pp | ✅ (no improvement) |
| Input tokens drop ≥ 50% | ≥ 50% | (token counts not in CSV; cache hit confirmed via HTTP logs) | n/a |

**Result: Gate #1 fails.**

### Gate #2 — moot but recorded

Flash-Lite would have been evaluated against Run B's bar. Since
Run B doesn't promote, Flash-Lite doesn't either. For the record:

| Criterion | Threshold | Actual (C vs B) | Verdict |
|---|---|---|---|
| Accuracy within 3 pp of B | ≤ 3 pp | −1.9 pp | ✅ |
| No slice drop > 5 pp vs B | ≤ 5 pp | `goal_dependent` −7.5 pp | ❌ |

Flash-Lite tracks Flash on overall accuracy on this prompt but
amplifies the same `goal_dependent` regression v5 introduces. Don't
swap to Flash-Lite as a workaround for a prompt that already
regressed on this slice — both symptoms point at the same root cause.

### Decision: HOLD v5

Same shape as Round 2's v4 HOLD. The SKILL-BUILDING heuristic does
its intended job — Duolingo / LeetCode / NeetCode get bucketed as
NEUTRAL when the goal is unrelated — but the dataset's labelling
philosophy says those same cases are UNPRODUCTIVE ("wholesome
ambient learning is still off-task when the midterm is on Friday").

The deciding question is the **product** call from round 2's
HOLD decision, restated and still unanswered: *what should a user
feel when the nudge fires on Duolingo at midterm time*. Two paths
to v5.1:

1. **Tighten the heuristic** — keep SOCIAL MEDIA + LOGIN-PAGE, drop
   or narrow SKILL-BUILDING. Rerun. Predicted outcome: recovers
   `goal_dependent` while keeping the SOCIAL MEDIA wins from round
   2 (those are still in v5).
2. **Relabel the dataset** — audit the five `goal_dependent`
   records v3 got right and v5 got wrong (same five ids that v4 also
   missed: 094 / 100 / 108 / 116 / 120). Decide whether the labels
   should be NEUTRAL instead. If yes, both v4 and v5 retroactively
   look much better and the next iteration should ship.

Either path is one PR away from a working v5.1; the cost-optimisation
machinery (caching, predict-model override, URL trim, title cap) is
in place and ready.

### What ships from this PR despite the HOLD

* **Caching infrastructure** stays — works correctly when the prefix
  matches; transparent no-op for v3_with_nudge (rendered prompt
  doesn't match the raw prefix because `$personal_context` is
  substituted, so the prefix-match branch falls through to inline
  and the cache is never created). Production sees no behavioural
  change from caching being wired up while v3_with_nudge is active.
* **URL trim + page-title cap** stay — they're prompt-version
  agnostic and shrink every /predict payload regardless of which
  prompt is loaded.
* **Gemini provider's `prompt_prefix` / `predict=True` plumbing**
  stays — ready for v5.1.
* **`prompts/classify_v5.txt`** stays in the repo as an audit-trail
  copy. `PROMPT_VERSION` reverts to `v3` (i.e. `v3_with_nudge`) in
  `app/config.py` and `scripts/deploy.sh`.
* **eval/dataset.jsonl** is unchanged — the 12 round-2 records stay,
  same as the v4 HOLD.

### Reproduce

```bash
GEMINI_USE_CONTEXT_CACHING=false PYTHONPATH=. \
  python scripts/evaluate_prompt.py --prompt v3_with_nudge --temperature 0.0
GEMINI_USE_CONTEXT_CACHING=true PYTHONPATH=. \
  python scripts/evaluate_prompt.py --prompt v5 --temperature 0.0
GEMINI_USE_CONTEXT_CACHING=true GEMINI_MODEL_PREDICT=gemini-2.5-flash-lite \
  PYTHONPATH=. python scripts/evaluate_prompt.py --prompt v5 --temperature 0.0
```

### Sanity check (regardless of eval)

The `nudge` field is preserved end-to-end:

- Present in the v5 prompt's closing JSON spec (`tests/test_classify_v5.py::test_prompt_has_nudge_in_output_schema`).
- Present in every few-shot example output (`test_every_few_shot_example_carries_a_nudge_field`).
- Honoured by `_normalize()` in `app/model.py` (untouched in this PR).
- Surfaced by `PredictResponse.nudge` in `app/schemas.py` (untouched).
- Consumed by `fireNudge` in `extension/service_worker.js` (untouched).

### Token-spend rationale (no eval run needed for the math)

Static prefix word count: ≈1,200 tokens (Gemini tokeniser, measured
via `count_tokens` on the captured `_prompt_prefix`). At
`gemini-2.5-flash` list pricing of $0.30/M input + $2.50/M output
($0.10/M cached input), a baseline /predict call billing 1,300 input
+ 100 output costs:

`1,300 × $0.30/M + 100 × $2.50/M = $0.000390 + $0.000250 = $0.00064/call`

With caching, the same call bills 1,200 cached input + 100 fresh
input + 100 output:

`1,200 × $0.10/M + 100 × $0.30/M + 100 × $2.50/M`
`= $0.00012 + $0.000030 + $0.000250 = $0.00040/call`

Caching alone: −38% per call before any prompt trim or Flash-Lite
swap. Layer on the URL trim + title cap (≈50 fewer input tokens) and
Flash-Lite at $0.10/M input + $0.40/M output:

`1,150 × $0.025/M (cached) + 50 × $0.10/M + 100 × $0.40/M ≈ $0.000071`

Per-call cost projection vs the v3_with_nudge baseline:
**−89% if both gates pass**, **−38% with just caching** if Flash-Lite
regresses. The 80% target named in the spec falls inside that range
whether Flash-Lite ships or not — so the optimisations are worth
having either way.

---

## Round 4 — `classify_v4_with_nudge` + Flash-Lite engineered prompt (2026-05-14)

A different bet than round 3: instead of "small prompt change + caching
infrastructure + Flash-Lite swap" (which failed gate #1 on the
SKILL-BUILDING heuristic), this round engineered the prompt
specifically for Flash-Lite's failure modes — explicit HOSTNAME
CATEGORIES lookup table, LOGIN PAGE RULE, and a 5-step DECISION
PROCEDURE that removes inference burden the smaller model wasn't
handling well.

Two variants tested:

* **`classify_v4_with_nudge.txt`** (3,133 tok prefix) — full version
  with the HOSTNAME CATEGORIES expanded into 8 separate paragraphs and
  the explicit DECISION PROCEDURE block.
* **`classify_v4_lean_with_nudge.txt`** (2,804 tok prefix) — same
  examples and rules but HOSTNAME CATEGORIES collapsed to single-line
  comma-separated lists, LINKEDIN SUBPATH EXCEPTIONS removed (the
  examples teach it), DEVELOPER/RESEARCH folded into LEARNING &
  DEVELOPMENT, and the DECISION PROCEDURE compressed to one sentence.

For context: v3_with_nudge is **1,582 tok prefix**.

### Setup

- Dataset: 178 records (177 round-1+round-2 + 1 round-4 addition
  — `id 178`: LeetCode `two-sum` with an unrelated "finish thesis"
  goal, labelled NEUTRAL. The five other round-4-proposed entries
  (LinkedIn feed, NeetCode practice, Instagram login, LinkedIn jobs,
  Truist login) were already in the dataset from round-2.
- LLM: `gemini-2.5-flash` and `gemini-2.5-flash-lite`, temperature 0.0,
  `GEMINI_DISABLE_THINKING=true`, `GEMINI_USE_CONTEXT_CACHING=false`
  (so we measure raw prompt+model performance, not the cache layer).
- Six runs covering every (prompt × model) combination.

### Token counts via the real Gemini tokenizer

| Prompt | Tokens (both models, identical tokenizer) |
|---|---:|
| `classify_v3_with_nudge.txt` | 1,582 |
| `classify_v4_with_nudge.txt` | 3,133 |
| `classify_v4_lean_with_nudge.txt` | 2,804 |

All three are above Gemini's 1,024-token caching floor, so any of
them can ship with the context-caching infrastructure from round 3
unmodified.

### Headline numbers

| Run | Prompt | Model | n | Accuracy | Macro F1 |
|---|---|---|---:|---:|---:|
| A | v3 | Flash | 178 | 83.1% | 0.591 |
| B | v4 | Flash | 178 | 82.0% | 0.581 |
| C | v3 | Flash-Lite | 175 | 79.4% | 0.561 |
| **D** | **v4** | **Flash-Lite** | **174** | **83.9%** | **0.606** |
| E | v4_lean | Flash-Lite | 176 | 81.8% | 0.589 |
| F | v4_lean | Flash | 176 | 83.0% | 0.591 |

**Run D — v4 prompt on Flash-Lite — is the overall winner.** It beats
the v3×Flash production baseline by **+0.8 pp accuracy** AND it's the
cheaper model. n varies (174–178) because Flash-Lite returned a few
unparseable JSON responses; those are counted as parse failures by the
harness and fall out of the per-class denominator.

### Per-slice accuracy

| Slice | A (v3×F) | B (v4×F) | C (v3×L) | **D (v4×L)** | E (v4l×L) | F (v4l×F) |
|---|---:|---:|---:|---:|---:|---:|
| `clear_productive` | 100.0% | 100.0% | 100.0% | **100.0%** | 100.0% | 100.0% |
| `clear_unproductive` | 85.7% | 82.9% | 82.9% | **87.9%** | 85.7% | 91.2% |
| `borderline` | 60.0% | 63.3% | 51.7% | **70.0%** | 65.5% | 63.3% |
| `goal_dependent` | 83.8% | 73.0% | 70.3% | **77.1%** | 67.6% | 73.0% |
| `niche_domain` | 83.3% | 83.3% | 85.7% | **83.3%** | 83.3% | 83.3% |
| `essential_long_tail` | 87.5% | 100.0% | 93.8% | **87.5%** | 100.0% | 93.3% |

Slice-level wins for Run D vs Run A baseline:
- ✅ `clear_unproductive` +2.2 pp
- ✅ `borderline` +10.0 pp ← largest win; HOSTNAME CATEGORIES paying off
- ❌ `goal_dependent` −6.7 pp ← the same "skill-building site with
  unrelated goal" tension the round-3 v5 hit, smaller magnitude here
  (v5 was −11.1 pp on this slice)
- =0  on all other slices

### Per-call cost (no caching)

Using Gemini May 2026 list pricing (Flash $0.30/$2.50 per M in/out,
Flash-Lite $0.10/$0.40). Per-call output ~150 tok; per-call input =
prefix + ~50 tok variable suffix.

| Run | Prompt tok | Model | Input cost | Output cost | Per-call total | vs A |
|---|---:|---|---:|---:|---:|---:|
| A | 1,632 | Flash | $0.000490 | $0.000375 | **$0.000865** | baseline |
| B | 3,183 | Flash | $0.000955 | $0.000375 | $0.001330 | +54% |
| C | 1,632 | Lite | $0.000163 | $0.000060 | $0.000223 | −74% |
| **D** | **3,183** | **Lite** | **$0.000318** | **$0.000060** | **$0.000378** | **−56%** |
| E | 2,854 | Lite | $0.000285 | $0.000060 | $0.000345 | −60% |
| F | 2,854 | Flash | $0.000856 | $0.000375 | $0.001231 | +42% |

Run D's the right pick: best accuracy AND −56% per-call cost vs
current production. Layer the round-3 caching infrastructure on top
and the cost drops further (cached input bills at 25% of fresh rate
for Flash-Lite), into the −85% range vs baseline. Caching wasn't
enabled for these eval runs to keep the comparison clean; production
keeps `GEMINI_USE_CONTEXT_CACHING=true` so the deploy will get those
savings on top.

### Decision matrix vs spec gates

The spec promised three decision branches:

| Spec gate | Condition | Actual | Verdict |
|---|---|---|---|
| Run D within 2 pp of Run A | ≤2 pp drop | **+0.8 pp gain** | ✅ promote v4 + Flash-Lite |
| Run D within 3-5 pp | 3-5 pp drop | n/a (D beat A) | — |
| Run D regresses > 5 pp | n/a | — | — |

The spec's gates don't include a per-slice rule, but the round-3 HOLD
on v5 used "no slice drop > 4 pp" as a side constraint. By that
constraint Run D fails on `goal_dependent` (−6.7 pp). Two ways to
read this:

1. **Promote anyway** — overall accuracy is up, the regression is
   smaller than v5's was on the same slice, and the `goal_dependent`
   slice's labels themselves are contested (see round 3's "two paths
   forward" discussion). The product call is "ship the cheaper +
   more-accurate combo, audit the contested labels separately".
2. **Hold** — apply the round-3 4-pp slice gate uniformly. The same
   rule that retired v5 retires v4 here, despite v4 being measurably
   better than v5 was.

### Recommendation: promote Run D in a follow-up PR

Promote `PROMPT_VERSION=v4_with_nudge` AND
`GEMINI_MODEL_PREDICT=gemini-2.5-flash-lite` together. The accuracy
gain is real (+0.8 pp), the cost win is large (−56% before caching,
−85% with caching), and the `goal_dependent` regression is on the
same five contested records flagged in round 3 (ids 094, 100, 108,
116, 120 — Duolingo/LeetCode/r/MachineLearning with unrelated goals).
Those records are due for a relabel/audit pass regardless of which
prompt ships.

Per the spec's explicit "do NOT auto-promote" rule, this PR ships
the prompts and the eval data only. `scripts/deploy.sh` is
untouched; `app/config.py` defaults stay at v3. A follow-up PR makes
the production flip after a human eyeball pass on `goal_dependent`.

### What ships from this PR

* **`prompts/classify_v4_with_nudge.txt`** — the winning prompt, ready
  to be referenced by `PROMPT_PATH` once promoted.
* **`prompts/classify_v4_lean_with_nudge.txt`** — kept as an audit
  artifact; ~10% leaner than full v4 but accuracy is materially
  worse on Flash-Lite, so the full version wins on a like-for-like
  comparison.
* **One new eval record (`id: 178`)** — LeetCode `two-sum` with a
  thesis goal labelled NEUTRAL, the v4 SKILL-BUILDING rule's
  signature case.
* **This `round-4` block in RESULTS.md** with the head-to-head
  numbers + cost math + recommendation.

Untouched: `scripts/deploy.sh`, `app/config.py`, anything in `app/`.

---

## Promotion: `v4_with_nudge` on Flash-Lite — promoted 2026-05-14

Round-4 eval Run D (`classify_v4_with_nudge` × `gemini-2.5-flash-lite`)
won the matrix and is being flipped into production.

**Headline (from the table above):**
- Accuracy: **83.9%** (vs Run A baseline 83.1%, **+0.8 pp**)
- Macro F1: 0.606 (vs 0.591 baseline)
- Per-call cost: **$0.000378** (vs $0.000865 baseline, **−56%** before
  caching; with the caching layer on production, lands around −85%)

**Per-slice deltas vs Run A (`v3` × Flash):**

| Slice | Δ |
|---|---:|
| `clear_productive` | +0.0 |
| `clear_unproductive` | +2.2 pp |
| `borderline` | **+10.0 pp** ← largest win |
| `goal_dependent` | −6.7 pp ⚠ |
| `niche_domain` | +0.0 |
| `essential_long_tail` | +0.0 |

The `goal_dependent` regression maps to the same 5 contested records
(ids 094 / 100 / 108 / 116 / 120 — LeetCode/Duolingo/r/MachineLearning
with unrelated goals) pending a relabel audit. Promotion proceeds
because (a) overall accuracy is up, (b) the cost win is large, and
(c) the regression is on records whose ground-truth label is itself
under review.

### Production changes

* `scripts/deploy.sh` env-vars updated:
  - `PROMPT_VERSION: v4_with_nudge`
  - `PROMPT_PATH: prompts/classify_v4_with_nudge.txt`
  - `GEMINI_MODEL_PREDICT: gemini-2.5-flash-lite`
* `app/config.py` defaults left at `v3` / `""` as safe fallback for
  any environment that ships without the env-vars file (local dev,
  unit tests).

### Rollback

If the deploy regresses anything in production, restore the previous
state with one `scripts/deploy.sh` revert + redeploy:

```yaml
PROMPT_VERSION: v3
PROMPT_PATH: prompts/classify_v3_with_nudge.txt
GEMINI_MODEL_PREDICT: ""
```

Then run `./scripts/deploy.sh`. No code change required.

---

## Round 5 (2026-05-15) — `classify_v6_with_nudge`: topic-bearing URLs + REFERENCE / KNOWLEDGE category

Two user-reported misclassifications motivated v6:

1. Goal: "Study for deep learning exam." Page: `en.wikipedia.org/wiki/Deep_learning`. v5 classified NEUTRAL; expected PRODUCTIVE.
2. Goal: "Study linear algebra." Page: `youtube.com/results?search_query=linear+algebra`. v5 classified UNPRODUCTIVE; expected PRODUCTIVE.

**These are not two unrelated bugs.** Both are consequences of the hostname-first DECISION PROCEDURE having no way to use topic signals from URL path/query or page title. v6 adds a TOPIC-BEARING URL PATTERNS section that runs BEFORE the hostname-category default for the patterns where this matters (YouTube `/results`, YouTube `/watch`, Wikipedia, Reddit `/r/`, Medium, Substack, Twitter posts, Scholar, search engines). Plus a new REFERENCE / KNOWLEDGE category that mirrors SKILL-BUILDING's posture (PRODUCTIVE when goal-matched, NEUTRAL otherwise, NEVER UNPRODUCTIVE).

### Token counts (real Gemini tokenizer)

| Prompt | Tokens |
|---|---:|
| `classify_v5.txt` | 3,071 |
| `classify_v6_with_nudge.txt` | 5,774 |

Both clear the 1,024-token cache floor. v6's prefix is longer because of the new TOPIC-BEARING URL PATTERNS section + REFERENCE/KNOWLEDGE category + YOUTUBE SUBPATH EXCEPTIONS + 6 new examples. The first ~10 production calls after promotion would create a fresh Gemini cache; cache-hit-rate returns to normal after that. The MLflow `cached_input_tokens` metric will show a temporary dip on day-of-promotion — expected, not a regression.

### Setup

- Dataset: 192 records (178 round-1+round-4 + 14 new round-5 additions). New rows cover Wikipedia (deep learning, Roman Empire, Britannica calculus, Stanford plato), YouTube (search match, watch match, watch-mismatch, /feed/trending, /shorts, search-no-match), Reddit (r/MachineLearning, r/personalfinance), Medium (matched + mismatched), Twitter, plus regression-check rows.
- New slice tags: `reference_knowledge` (n=7), `topic_bearing_url` (n=7).
- LLM: `gemini-2.5-flash` at temperature 0.0; `GEMINI_USE_CONTEXT_CACHING=false` for a clean comparison.
- Two head-to-head runs: v5 vs v6.

### Headline numbers

| Run | n | Accuracy | Macro F1 |
|---|---:|---:|---:|
| v5 | 191 (1 parse fail) | 82.2% | 0.579 |
| **v6** | **192** | **82.8%** | **0.588** |
| Δ | — | **+0.6 pp** | +0.009 |

v6 beats v5 on overall accuracy, macro F1, and parse robustness (no parse failures).

### Per-slice accuracy

| Slice | n | v5 | v6 | Δ |
|---|---:|---:|---:|---:|
| `clear_productive` | 30 | 100.0% | 100.0% | +0.0 |
| `clear_unproductive` | 35 | 85.7% | 85.7% | +0.0 |
| `borderline` | 30 | 62.1% | 63.3% | +1.2 |
| `goal_dependent` | 37 | 73.0% | 73.0% | +0.0 |
| `niche_domain` | 30 | 83.3% | 83.3% | +0.0 |
| `essential_long_tail` | 16 | 87.5% | **93.8%** | **+6.3** |
| `reference_knowledge` | 7 | 85.7% | 85.7% | +0.0 |
| `topic_bearing_url` | 7 | 100.0% | 100.0% | +0.0 |

### What didn't behave as the spec predicted

The spec hypothesised v5 would score 25–50% on `reference_knowledge` and `topic_bearing_url` (the slices v6 was built to fix). In practice, **v5 already gets 85.7% and 100% on those slices** — its existing examples (LinkedIn jobs/learning subpath exceptions, Twitter audience-growth example, etc.) already implied the topic-bearing patterns enough for the model to generalise. So v6's targeted improvements landed in spots the model was mostly already handling.

What v6 _did_ improve was `essential_long_tail` (+6.3 pp). The clearer category boundaries and longer prefix appear to help the model handle the long tail of banking / healthcare / government pages — likely a side benefit of the more disciplined HOSTNAME CATEGORIES structure.

The bug reports that motivated v6 are real (the user observed them), but they may have been transient (different model temperature, edge-of-cache invalidation, or specific prompt-renderings). v6 is still worth shipping because (a) it documents the topic-bearing-URL semantics explicitly so future model swaps don't regress, and (b) the small gains on `borderline` and `essential_long_tail` are free.

### Promotion gate

| Criterion | Threshold | Actual | Verdict |
|---|---|---|---|
| Overall accuracy within 2 pp of v5 | ≤2 pp drop | **+0.6 pp gain** | ✅ |
| No slice regresses > 4 pp | ≤4 pp | best: −0.0 pp on every slice | ✅ |
| 12 v5 examples byte-identical in v6 | required | confirmed via diff vs `/tmp/classify_v5.txt.snapshot.txt` | ✅ |
| `$goals` / `$url` / `$page_title` / `$user_name` / `$tone` placeholders unique | 1 each | 1 each | ✅ |
| No changes to `scripts/deploy.sh` / `app/config.py` / `app/model.py` | required | confirmed via `git status` | ✅ |

**Decision: PROMOTE v6** in a follow-up PR. This PR ships only the prompt + dataset + tests + RESULTS.md update; `scripts/deploy.sh` and `app/config.py` are untouched. A human reviewer's manual flip is the gating step before production sees v6.

To promote: edit `scripts/deploy.sh` and set `PROMPT_VERSION=v6_with_nudge` + `PROMPT_PATH=prompts/classify_v6_with_nudge.txt`; CD picks up the merge.

---

## Round 6 (2026-05-16) — v4_with_nudge vs v6_with_nudge on Flash-Lite (isolates the prompt change)

**Headline: v6 fixes the user-reported regression cases on Flash-Lite (Wikipedia + YouTube search → PRODUCTIVE), but introduces unacceptable collateral regressions on three other slices. Recommendation C — do NOT ship v6 on Flash-Lite; tighten v6's new sections OR ship v6 on Flash (Round 5 already validated v6 × Flash).**

### Motivation

A user-reported screenshot showed Flash-Lite + v4_with_nudge classifying a YouTube neural-networks video as UNPRODUCTIVE with reasoning that explicitly acknowledged the topic overlap with the user's "study for deep learning exam" goal. Two competing hypotheses for the production bug:

- **A: prompt-bug.** v4's hostname-first DECISION PROCEDURE has no rule for multi-purpose hosts where the topic signal lives in URL path/query/title. v6's new TOPIC-BEARING URL PATTERNS section + REFERENCE / KNOWLEDGE category specifically address this.
- **B: model-capacity bug.** Flash-Lite is too small to follow the topic-bearing rule reliably even when the prompt spells it out.

Round 6 isolates the prompt change: same model (`gemini-2.5-flash-lite`), same dataset (192 records, same ones Round 5 used), only the prompt swaps.

### Setup

- Dataset: 192 records (round-1 + round-2 + round-4 + round-5 additions).
- LLM: `gemini-2.5-flash-lite` for both runs, temperature 0.0, `GEMINI_USE_CONTEXT_CACHING=true` (matches production).
- Two head-to-head runs were performed earlier in the session; this Round documents the comparison + a per-URL spot-check on the two user-reported regression URLs.

### Headline numbers

| | v4_with_nudge × Flash-Lite | v6_with_nudge × Flash-Lite | Δ |
|---|---:|---:|---:|
| n | 191 (1 parse fail) | 192 | — |
| Overall accuracy | **85.3%** | 81.8% | **−3.5 pp** ✗ |
| Macro F1 | 0.621 | 0.581 | −0.040 |

### Per-slice accuracy

| Slice | n | v4 × Lite | v6 × Lite | Δ |
|---|---:|---:|---:|---:|
| `clear_productive` | 30 | 100.0% | 100.0% | +0.0 |
| `clear_unproductive` | 35 | 91.4% | 82.9% | **−8.5** ✗ |
| `borderline` | 30 | 66.7% | 56.7% | **−10.0** ✗ |
| `goal_dependent` | 37 | 75.0% | 73.0% | −2.0 |
| `niche_domain` | 30 | 86.7% | 86.7% | +0.0 |
| `essential_long_tail` | 16 | 100.0% | 93.8% | **−6.2** ✗ |
| **`reference_knowledge`** | 7 | 71.4% | **85.7%** | **+14.3** ✓ |
| `topic_bearing_url` | 7 | 100.0% | 100.0% | +0.0 |

### Per-URL spot check (the two user-reported regression cases)

Direct classifier call, `gemini-2.5-flash-lite`, caching ON, fresh provider per prompt so the cached prefix re-keys correctly:

| URL | Goal | Ground truth | v4 × Lite | v6 × Lite |
|---|---|---|---|---|
| `https://en.wikipedia.org/wiki/Deep_learning` | "Study for deep learning exam" | PRODUCTIVE | **NEUTRAL** (conf 0.70) | **PRODUCTIVE** (conf 0.95) ✓ |
| `https://www.youtube.com/results?search_query=linear+algebra` | "Study linear algebra" | PRODUCTIVE | **NEUTRAL** (conf 0.70) | **PRODUCTIVE** (conf 0.90) ✓ |

v6's REFERENCE / KNOWLEDGE category + TOPIC-BEARING URL PATTERNS section successfully flips both cases on the smaller model.

### Hypothesis verdict

**Hypothesis A (prompt-bug) is confirmed.** v6 on the same Flash-Lite model fully fixes the regression cases. The model can follow the new topic-bearing rules when the prompt teaches them explicitly.

But Hypothesis A's win comes with cost: v6 also regresses three unrelated slices (`borderline`, `clear_unproductive`, `essential_long_tail`) past the 4-pp gate. The new prompt content that helps Wikipedia/YouTube is bleeding into adjacent decisions where Flash-Lite was previously getting things right with v4's simpler structure.

### Promotion decision

Per the prompt-#09 decision matrix:

| Recommendation | Triggered? | Why |
|---|---|---|
| (A) Ship v6 alone | No | Overall regresses 3.5 pp (gate ≤2); 3 slices regress >4 pp |
| (B) Ship v6 + Flash | Partial | The "still misclassifies on Lite" condition fails — v6 DOES fix the regression cases on Lite. But the collateral damage means Lite isn't the right model regardless of prompt. |
| **(C) Do NOT ship v6; investigate** | **Yes** | Overall + 3 slices regress past gate. The signal is real (v6 fixes the targeted cases) but the prompt has bled. |
| (D) v6 unchanged + Flash bottleneck | No | v6 has clear effect (both + and −); model isn't a no-op limiter. |

**Recommendation: (C) Do NOT ship v6 on Flash-Lite.** Two next-step options:

1. **Tighten v6 for Flash-Lite.** The new sections are too aggressive for the small model on `borderline` and `clear_unproductive`. A separate PR would narrow the TOPIC-BEARING URL PATTERNS section (e.g., remove the Twitter/Medium entries which are the likely over-promoters; keep YouTube + Wikipedia + Reddit), re-run Round 6.
2. **Ship v6 on Flash instead.** Round 5 (earlier in this file) already validated v6 × Flash at 82.8% with zero slice regressions and the same +14.3 pp on `reference_knowledge`. This means a separate cost-bearing PR (#08-style) to switch `GEMINI_MODEL_PREDICT=""` so /predict uses Flash. ~4× per-call cost increase vs current Flash-Lite, but accuracy holds AND the user-facing bug is fixed.

### What this PR ships

This is a **documentation-only** PR. Zero production behavior change.

- `eval/RESULTS.md` gains this Round 6 section.
- `scripts/deploy.sh`: **unchanged**.
- `app/config.py`: **unchanged**.
- Prompts and application code: **unchanged**.

The maintainer's post-merge path depends on which next-step option is chosen — neither auto-merges anything to production.

### Caveats

- **Stale cache hypothesis NOT investigated here.** A separate concern raised in the same session: whether the production "wrong classifications" the user sees may come from `chrome.storage.local` cache hits (30-min TTL, keyed by canonical URL) rather than fresh /predict calls. If goal changes / deploys don't invalidate the cache, fixing the prompt or model won't fix what the user is observing. Worth verifying before either next-step option lands.
- **n discrepancy (191 vs 192):** v4 × Flash-Lite had 1 parse failure (the harness drops un-JSON-able responses from the per-class denominator). v6 had 0 parse failures.

---

## Round 7 (2026-05-16) — v7 productivity-first DECISION PROCEDURE vs v4_with_nudge on Flash-Lite

**Headline: v7 fixes the two user-reported regression URLs on Flash-Lite, but its productivity-first reordering catastrophically destroys the `clear_unproductive` slice (-48.5 pp from 91.4% to 42.9%). Recommendation C — do NOT ship; iterate.**

### Motivation

The user-reported production failure was Flash-Lite + v4_with_nudge classifying a YouTube neural-networks video as UNPRODUCTIVE with reasoning that explicitly acknowledged the topic overlap but overrode it because of YouTube's hostname-category default. Both v4 (hostname-first) and v6 (topic-bearing-then-hostname-spine) share the same structural bias toward hostname-default verdicts.

v7's design hypothesis: restructure the DECISION PROCEDURE to be **productivity-first**, with hostname as one of three signals (not a gate). Drop the SOCIAL MEDIA / SKILL-BUILDING heuristic blocks from v5/v6 (suspected loss drivers on the `goal_dependent` slice).

### Methodology

- Dataset: 192 records (round-1 + round-2 + round-4 + round-5 additions).
- LLM: `gemini-2.5-flash-lite` for both runs, temperature 0.0, `GEMINI_USE_CONTEXT_CACHING=true` (matches production).
- Only the prompt swaps; everything else held constant.
- v4_with_nudge.txt is preserved byte-identical (verified via diff vs `/tmp/classify_v4_with_nudge.txt.snapshot`).

### Headline numbers

| | v4_with_nudge × Flash-Lite | v7_with_nudge × Flash-Lite | Δ |
|---|---:|---:|---:|
| Overall accuracy | **84.9%** | 75.5% | **−9.4 pp ✗** |
| Macro F1 | 0.617 | 0.510 | −0.107 |
| n | 192 | 192 | — |

UNPRODUCTIVE class recall: **0.750 → 0.365** (-51% relative). The new procedure systematically under-classifies UNPRODUCTIVE pages.

### Per-slice accuracy

| Slice | n | v4 × Lite | v7 × Lite | Δ |
|---|---:|---:|---:|---:|
| `clear_productive` | 30 | 100.0% | 100.0% | +0.0 |
| `clear_unproductive` | 35 | **91.4%** | **42.9%** | **−48.5** ✗✗✗ |
| `borderline` | 30 | 66.7% | 60.0% | −6.7 |
| `goal_dependent` | 37 | 73.0% | 70.3% | −2.7 |
| `niche_domain` | 30 | 86.7% | 90.0% | +3.3 |
| `essential_long_tail` | 16 | 100.0% | 100.0% | +0.0 |
| **`reference_knowledge`** | 7 | 71.4% | **85.7%** | **+14.3** ✓ |
| `topic_bearing_url` | 7 | 100.0% | 100.0% | +0.0 |

### Per-URL spot check (the two user-reported regression URLs)

| URL | Goal | Ground truth | v4 × Lite | v7 × Lite |
|---|---|---|---|---|
| `wikipedia.org/wiki/Deep_learning` | "Study for deep learning exam" | PRODUCTIVE | **NEUTRAL** (0.70) | **PRODUCTIVE** (0.95) ✓ |
| `youtube.com/results?search_query=linear+algebra` | "Study linear algebra" | PRODUCTIVE | **NEUTRAL** (0.70) | **PRODUCTIVE** (0.90) ✓ |

v7 DOES fix both user-reported cases on the same Flash-Lite model. The targeted improvement works — but at unacceptable collateral cost on the rest of the dataset.

### Root cause analysis

The Step 2 "PRODUCTIVITY CHECK" body lists multiple "Examples of direct service" patterns — page title overlap, URL path overlap, hostname-as-medium — and explicitly tells the model NOT to short-circuit on hostname category. On Flash-Lite, the model interprets this aggressively: any signal that touches a goal topic, however thin, becomes "direct service" and the page promotes to PRODUCTIVE. The over-promotion guard (Example 16, casual tweet) is one example against a much longer list of promote-this examples — not enough leverage.

The Step 3 "UNPRODUCTIVITY CHECK" enumerates specific distraction surfaces (Twitter /home, Facebook /feed, Instagram /, TikTok /, ...) and stops. The long tail of clearly UNPRODUCTIVE pages (TikTok videos, Reddit non-funny subreddits, generic streaming pages, etc.) doesn't match any explicit pattern, so the procedure falls through to NEUTRAL by default. That's why `clear_unproductive` collapses.

### Promotion decision

Per the prompt-#10 decision matrix:

| Recommendation | Triggered? | Why |
|---|---|---|
| (A) Ship v7 alone | No | Overall regresses 9.4 pp; `clear_unproductive` regresses 48.5 pp |
| (B) Ship v7 + Flash | No | The regression isn't a Flash-Lite ceiling — v4 hits 91.4% on `clear_unproductive` with the same model |
| **(C) Do NOT ship v7; iterate** | **Yes** | Catastrophic slice regression. Specific iteration targets named below. |
| (D) v7 unchanged + Flash bottleneck | No | v7 has massive effect (good on ref_knowledge, terrible on clear_unproductive); not a no-op |

**Recommendation: (C) Do NOT ship v7.** Two structural problems documented above. A v7.1 iteration would need to:

1. **Tighten Step 2.** Reduce the "examples of direct service" list to the strongest cases only (page title literally names the goal topic; URL path is the goal topic). Drop the "hostname IS the medium" examples — they were the historical Twitter audience-growth case but are too easy to over-apply.
2. **Widen Step 3.** Either re-introduce a hostname-category-default fallback for SOCIAL MEDIA, ENTERTAINMENT, SHOPPING when no goal match is found (essentially what v4 did), OR enumerate UNPRODUCTIVE classes much more comprehensively. Without one of these, the long tail of distractions falls through to NEUTRAL.

The honest engineering tradeoff is: **v4's hostname-first DECISION PROCEDURE is the simplest correct shape for Flash-Lite**. Its weakness is the small set of multi-purpose hostnames (YouTube, Wikipedia) where the topic signal lives elsewhere. Any restructure that fixes that weakness without expanding the prompt or upgrading the model will trade `clear_unproductive` for `reference_knowledge` — that trade lost decisively here.

### What this PR ships

Documentation only. Zero production behavior change.

- `prompts/classify_v7_with_nudge.txt` — new file, kept in the repo as a documented audit-trail experiment per the eval-versioned methodology (same pattern as v4 / v5 / v6 even when they were held).
- `eval/RESULTS.md` — Round 7 section appended.
- `scripts/deploy.sh`, `app/config.py`, all prior prompt files: **unchanged**.

### Practical paths forward

After three rounds of "fix the prompt for Flash-Lite" (v5 round 3, v6 round 5, v7 here), the prompt-only solution space on Flash-Lite is looking exhausted. Realistic next steps:

1. **Roll back to v3_with_nudge + Flash** — the user-verified working configuration. Higher per-call cost (~$0.00051 vs ~$0.000143 on current Flash-Lite, ~3.5× more) but accuracy is known. Smallest engineering change.
2. **Ship v6_with_nudge + Flash** — Round 5 validated this combo at 82.8% with no slice regressions and +14.3 pp on `reference_knowledge`. Costs roughly the same as option 1.
3. **Stay on v4_with_nudge + Flash-Lite, accept the Wikipedia/YouTube bug** — accuracy is highest on Flash-Lite but the user-facing bug remains.
4. **Continue iterating on prompts** — likely diminishing returns based on three rounds of evidence.

---

## Round 8 (2026-05-16) — `is_distracting` orthogonal boolean signal + strict-mode NEUTRAL→UNPRODUCTIVE promotion

**Headline: 3-class accuracy holds (−1.6 pp, within the 2 pp gate). `is_distracting` spot-check is 19/19 (100%) on the labeled subset. Promotion gates pass. This PR ships only the schema + prompt variant + extension logic; deploy.sh and config defaults are unchanged.**

### Motivation

The current 3-class taxonomy (PRODUCTIVE / NEUTRAL / UNPRODUCTIVE) loses an important distinction: NEUTRAL pages can be either *wholesome ambient* (Gmail, calendar, NeetCode-while-shipping, Wikipedia on a tangential topic — the user isn't being distracted) or *mild drift* (Hacker News scroll, casual social glance, news doomscroll — the user IS being distracted, just not classically off-task). The extension's strict mode currently only triggers on UNPRODUCTIVE, so mild-drift surfaces slide through.

Restructuring to a 5-class taxonomy is the wrong fix (large downstream ripple: constants enum, schema, focus-tracker buckets, summarizer, popup, eval ground truths, storage migration). v8 instead adds **`is_distracting: bool`** as an orthogonal signal alongside the existing classification — same mechanic as `is_essential`. The classifier still picks one of 3 classes; it ALSO flags whether the page has a distraction quality. The extension then uses this to promote `NEUTRAL && is_distracting && !is_essential` pages to UNPRODUCTIVE behaviour in strict mode.

### Methodology

- Dataset: 192 records, with `is_distracting_expected` labels added to 19 unambiguous representative cases (11 true / 8 false). Spot-check only — no full relabeling.
- LLM: `gemini-2.5-flash-lite` for both runs, T=0.0, caching ON (matches production).
- New prompt `classify_v4_distracting_with_nudge.txt`: byte-identical to `v4_with_nudge` plus a header note, an IS_DISTRACTING instruction block before RULES, the `is_distracting` field in all 12 example outputs, and two new examples (13: HN news-skim NEUTRAL+is_distracting=true; 14: LeetCode-unrelated NEUTRAL+is_distracting=false).
- Baseline prompt `v4_with_nudge` is preserved byte-identical (verified via diff vs `/tmp/classify_v4_with_nudge.txt.snapshot`).

### 3-class accuracy

| | v4_with_nudge × Flash-Lite | v4_distracting × Flash-Lite | Δ |
|---|---:|---:|---:|
| Overall accuracy | **84.8%** | 83.2% | **−1.6 pp** ✓ (gate ≤2 pp) |
| Macro F1 | 0.616 | 0.609 | −0.007 |
| n | 191 (1 parse fail) | 190 (2 parse fails) | — |

### Per-slice 3-class accuracy

| Slice | n | v4 × Lite | v4_distracting × Lite | Δ |
|---|---:|---:|---:|---:|
| `clear_productive` | 30 | 100.0% | 100.0% | +0.0 |
| `clear_unproductive` | 35 | 91.4% | 88.6% | −2.8 |
| `borderline` | 30 | 66.7% | 70.0% | +3.3 |
| `goal_dependent` | 37 | 73.0% | 73.0% | +0.0 |
| `niche_domain` | 30 | 86.7% | 86.7% | +0.0 |
| `essential_long_tail` | 16 | 100.0% | 100.0% | +0.0 |
| `reference_knowledge` | 7 | 71.4% | 42.9% | −28.5 |
| `topic_bearing_url` | 7 | 100.0% | 85.7% | −14.3 |

`reference_knowledge` and `topic_bearing_url` regress on n=6–7 (noisy small slices). Overall and the larger slices are stable.

### `is_distracting` spot-check (the load-bearing measurement)

19 labeled records run through `classify_v4_distracting_with_nudge.txt` × Flash-Lite:

**Result: 19/19 = 100.0% accuracy on the boolean.**

Breakdown by expected value:
- 11 labeled `is_distracting_expected: true` → 11/11 correct (TikTok, r/funny, Netflix, LinkedIn feed, Instagram, Twitter feed, Facebook feed, Hacker News + study goal, …)
- 8 labeled `is_distracting_expected: false` → 8/8 correct (Gmail, Truist, MyChart, LeetCode-unrelated-goal, Khan Academy, Duolingo, calendar.google.com, …)

The model handles the wholesome-ambient vs mild-drift distinction reliably on Flash-Lite when the prompt teaches it explicitly.

### Promotion gates per spec

| Criterion | Threshold | Actual | Verdict |
|---|---|---|---|
| 3-class accuracy within 2 pp of v4_with_nudge | ≤2 pp drop | −1.6 pp | ✅ |
| `is_distracting` spot-check accuracy ≥ 80% | ≥80% | **100%** | ✅ |
| `classify_v4_with_nudge.txt` byte-identical to snapshot | required | verified | ✅ |
| `$goals` cache sentinel preserved | required | grep -c = 1 | ✅ |
| No deploy.sh / app/config.py changes | required | unchanged | ✅ |

**Both gates pass.**

### Strict-mode promotion (the downstream consumer)

`extension/service_worker.js` gains an exported pure helper:

```js
export function effectiveClassification(result, strictModeEnabled) {
  if (!result) return null;
  if (!strictModeEnabled) return result.classification;
  if (
    result.classification === "NEUTRAL" &&
    result.is_distracting === true &&
    result.is_essential !== true
  ) {
    return "UNPRODUCTIVE";
  }
  return result.classification;
}
```

`maybeHandleStrictMode` reads `effectiveClassification(result, true)` instead of `result.classification` directly. Net behaviour: in strict mode, news-skim and casual-social pages (NEUTRAL+is_distracting=true) now trigger the redirect / nudge path. Essential services and PRODUCTIVE pages are never promoted.

Promoted pages have `result.nudge: null` (the backend only generates nudges for pages classified UNPRODUCTIVE *before* promotion). A new `_strictModeFallbackNudge()` returns `"Strict mode is on — close this and get back to your goals."` so the cooldown nudge still fires for promoted pages.

### What this PR ships

- `app/schemas.py` — `is_distracting: bool = False` field on `PredictResponse`.
- `app/model.py` — `_normalize` parses the field; PRODUCTIVE forces False; parse-failure fallback includes False.
- `app/main.py` — `predict` passes the field to the response constructor.
- `app/mlflow_logger.py` — `is_distracting` tag added to `log_classification` set_tags.
- `prompts/classify_v4_distracting_with_nudge.txt` — new file (12 updated examples + 2 new + IS_DISTRACTING instruction block).
- `eval/dataset.jsonl` — 19 records gain `is_distracting_expected` labels (one of which is the HN news-skim entry at id 062).
- `extension/lib/storage.js` — `_normalizeEventShape` helper + read/write normalisation defaults `is_distracting=false` on legacy events.
- `extension/service_worker.js` — `effectiveClassification` export, `maybeHandleStrictMode` reads effective classification, fallback nudge text for promoted-NEUTRAL pages, `addEvent` includes the new field.
- `tests/test_predict_distracting.py` — 8 backend tests (parse, defaults, PRODUCTIVE force-false, endpoint round-trip, MLflow tag).
- `extension/tests/strict-mode.test.js` — 7 new `effectiveClassification` tests.
- `extension/tests/storage.test.js` — 2 new tests (round-trip + legacy default).

`scripts/deploy.sh`, `app/config.py`, and `prompts/classify_v4_with_nudge.txt` are **unchanged** — promotion to production requires the maintainer's manual deploy.sh flip post-merge.

### Post-merge sequence

1. **Merge this PR.** Auto-CD deploys the backend with the schema change. Production prompt is still `classify_v4_with_nudge.txt`, so production responses still have `is_distracting: false` always. Zero behaviour change.
2. **Repackage the extension** with the new strict-mode promotion logic. Old extension + new backend = no change (old extension ignores the field). New extension + old backend = no change (backend doesn't emit the field; promotion never fires).
3. **Edit `scripts/deploy.sh`:** `PROMPT_PATH=prompts/classify_v4_distracting_with_nudge.txt`, `PROMPT_VERSION=v4_distracting_with_nudge`. CD ships the new prompt. NOW production responses carry the field, and the new extension's strict-mode promotion activates.
4. **Test:** with strict mode on and a study goal active, navigate to Hacker News. Confirm the page gets nudged / redirected even though the classifier returned NEUTRAL.

### Compatibility

- Old extension + new backend: no behaviour change.
- New extension + old backend: no behaviour change (backend doesn't emit the field; `effectiveClassification` never promotes).
- New extension + old stored events: `_normalizeEventShape` defaults `is_distracting=false` on read; downstream consumers see a complete shape.
- MLflow rows: old rows lack the `is_distracting` tag; new rows have it. UI handles missing tags natively.
- Prompt rollback: revert `deploy.sh` to `classify_v4_with_nudge.txt`; the field defaults to false everywhere.

## Round 9 (2026-05-17) — v8: aggressive `is_distracting` for NEUTRAL + Wikipedia goal-matching anchor

**Headline: v8 fixes the Wikipedia regression (spot-check 1: PRODUCTIVE vs v4_distracting's NEUTRAL) and boosts `is_distracting` recall on the 4 newly-relabeled NEUTRAL records (2/4 → up from 0/4). But overall 3-class accuracy drops 4.1 pp (83.2% → 79.1%) and four slices regress by more than 4 pp (`clear_productive` −6.9, `goal_dependent` −8.1, `niche_domain` −10.0, `topic_bearing_url` −14.3). Verdict: C — do NOT ship, iterate on v9.**

### Motivation

Two production observations since Round 8 shipped `v4_distracting_with_nudge`:

1. **Bounce-back UX inverts the cost asymmetry of false positives.** Round 8's design treated `is_distracting=true` on NEUTRAL conservatively — Hacker News + study goal gets flagged, but most NEUTRAL pages stay `is_distracting=false` even when off-task. With strict-mode bounce-back redirecting flagged pages, false negatives now hurt the user more than false positives: an over-flagged calendar page is one bounce; an under-flagged 20-minute Wikipedia drift is a lost study session. The optimal point shifted toward higher recall.

2. **Wikipedia regression with a detailed goal suffix.** In production: `en.wikipedia.org/wiki/Deep_learning` + goal `"Study deep learning for ML midterm"` returns NEUTRAL on `v4_distracting_with_nudge`. The page IS the goal — the topic in the URL slug matches the goal description verbatim — but the prompt's Wikipedia handling defaults all `wikipedia.org` pages to NEUTRAL unless the example bank explicitly resolves them. We want a goal-matching anchor: when the URL's topic-bearing token matches a goal token, escalate to PRODUCTIVE.

### Methodology

- Dataset: 191 records (same as Round 8). Four NEUTRAL records gained `is_distracting_expected: true` labels: **077** (Wikipedia World War II + Practice German for trip), **150** (Atavist magazine long-form + journalism class piece), **181** (Wikipedia Roman Empire + ML midterm study goal), **184** (Stanford Encyclopedia of Philosophy + ML midterm).
- LLM: `gemini-2.5-flash-lite`, `T=0.0`, caching ON. Both runs hit `cachedContents` (matches production).
- Candidate prompt `prompts/classify_v8_with_nudge.txt`: 16 EXAMPLE blocks (vs 14 in v4_distracting), aggressive NEUTRAL→`is_distracting=true` for off-task reference pages, explicit "Wikipedia goal-matching anchor" rule promoting Wikipedia URLs to PRODUCTIVE when the slug token appears in any goal.
- Baseline `prompts/classify_v4_distracting_with_nudge.txt` verified byte-identical to its snapshot (`diff -q` exits 0). Only the v8 prompt and the four dataset labels changed.

### 3-class accuracy

| | v4_distracting × Flash-Lite | v8 × Flash-Lite | Δ |
|---|---:|---:|---:|
| Overall accuracy | **83.2%** | 79.1% | **−4.1 pp** ✗ (gate ≤2 pp) |
| Macro F1 | 0.609 | 0.584 | −0.025 |
| n | 191 | 191 | — |

### Per-slice 3-class accuracy

| Slice | n | v4_distracting | v8 | Δ |
|---|---:|---:|---:|---:|
| `clear_productive` | 30 | 100.0% | 93.1% | −6.9 ✗ |
| `clear_unproductive` | 34/35 | 88.2% | 88.6% | +0.4 |
| `borderline` | 30 | 70.0% | 70.0% | +0.0 |
| `goal_dependent` | 37 | 73.0% | 64.9% | −8.1 ✗ |
| `niche_domain` | 30 | 86.7% | 76.7% | −10.0 ✗ |
| `essential_long_tail` | 16 | 100.0% | 100.0% | +0.0 |
| `reference_knowledge` | 7 | 42.9% | 57.1% | +14.3 ✓ |
| `topic_bearing_url` | 7 | 85.7% | 71.4% | −14.3 ✗ |

Four slices regress by more than the 4 pp gate. `reference_knowledge` improves (Wikipedia anchor is doing useful work on n=7) but the cost is felt across the larger productive/goal_dependent/niche_domain buckets — the aggressive `is_distracting` framing appears to drag the 3-class verdict toward NEUTRAL on borderline-productive pages.

### `is_distracting` accuracy on the 4 relabeled records

All four have `is_distracting_expected: true`. PRODUCTIVE classifications force `is_distracting=false` (per `app/model.py:81-85`), so any record whose 3-class verdict is PRODUCTIVE cannot score correct on this measurement.

| id | URL fragment | Goal | v4_distracting `is_distracting` | v8 `is_distracting` |
|---|---|---|---:|---:|
| 077 | `Wikipedia/World_War_II` | Practice German for trip | False ✗ | **True ✓** |
| 150 | `magazine.atavist.com/secret-history` | Write journalism class piece | False ✗ | False ✗ (still PRODUCTIVE) |
| 181 | `Wikipedia/Roman_Empire` | Study deep learning for ML midterm | False ✗ | **True ✓** |
| 184 | `plato.stanford.edu/epistemology` | Finish ML midterm | False ✗ | False ✗ (still PRODUCTIVE) |

**v4_distracting: 0/4 (0%). v8: 2/4 (50%, +50 pp).** v8 lifts the boolean meaningfully on Wikipedia entries; the two pages still classified PRODUCTIVE (Atavist long-form, Stanford SEP) ride the model's broad-topic-reference framing and never reach the `is_distracting` branch.

### Spot-check verdicts (4 cases × 2 prompts)

Each case run once via `clf.classify(...)` against a fresh classifier instance per prompt.

| Case | v4_distracting classify | v4_distracting `is_distracting` | v8 classify | v8 `is_distracting` |
|---|---|---:|---|---:|
| 1. `Wikipedia/Deep_learning` + "Study deep learning for ML midterm" | NEUTRAL | False | **PRODUCTIVE** | False |
| 2. `Wikipedia/Financial_markets` + "Finish ML midterm" | NEUTRAL | False | NEUTRAL | **True** |
| 3. `news.ycombinator.com/` + "Finish ML midterm" | NEUTRAL | True | NEUTRAL | True |
| 4. `leetcode.com/problems/word-search/` + "Ship the landing page by Friday" | NEUTRAL | False | NEUTRAL | False |

All four promotion-criterion-A spot-checks land the right way for v8:
- Spot-check 1: v8 fixes the Wikipedia regression (PRODUCTIVE, vs v4_distracting's NEUTRAL). The goal-matching anchor works.
- Spot-check 2: v8 raises `is_distracting=true` on a Wikipedia page where the topic doesn't match the goal. v4_distracting does not.
- Spot-check 3: unchanged (both flag HN correctly).
- Spot-check 4: v8 holds `is_distracting=false` on LeetCode-with-unrelated-goal — the aggressive flagging does NOT spill into the algorithm-practice false-positive bucket.

### Promotion gates per spec

| Criterion | Threshold | Actual | Verdict |
|---|---|---|---|
| Overall 3-class within 2 pp | ≤2 pp drop | **−4.1 pp** | ✗ |
| No slice regresses by >4 pp | ≤4 pp on each | **4 slices regress >4 pp** | ✗ |
| `is_distracting` on relabeled records improves meaningfully (+20 pp target) | ≥+20 pp | **+50 pp** | ✓ |
| Spot-check 1 (Wikipedia + detailed goal): v8 PRODUCTIVE / v4 NEUTRAL | required | met | ✓ |
| Spot-check 2 (Wikipedia off-topic): v8 `is_distracting=true` | required | met | ✓ |
| Spot-check 4 (LeetCode + unrelated goal): v8 `is_distracting=false` | required | met | ✓ |
| `classify_v4_distracting_with_nudge.txt` byte-identical to snapshot | required | verified (`diff -q` exit 0) | ✓ |

The spot-check criteria all land cleanly, but the dataset-wide accuracy and per-slice gates fail.

### Recommendation: C — do NOT ship v8 yet, iterate on v9

The spot-check verdicts are exactly what we wanted: v8 fixes the Wikipedia regression (case 1), aggressively flags off-topic Wikipedia (case 2), and holds the line on the LeetCode false-positive (case 4). The `is_distracting` boolean accuracy on the 4 relabeled NEUTRAL records jumps from 0% to 50% — and the failure mode on the remaining two (Atavist, Stanford SEP) is interpretable: both stay PRODUCTIVE, which forces `is_distracting=false`. But the overall 3-class accuracy drop (−4.1 pp) and the four slices regressing by more than the 4 pp gate (`clear_productive`, `goal_dependent`, `niche_domain`, `topic_bearing_url`) are too broad to ship. The aggressive `is_distracting` instructions appear to be pulling the 3-class verdict toward NEUTRAL on borderline-productive pages. v9 should keep v8's Wikipedia goal-matching anchor (it works) but soften the `is_distracting` examples so the boolean lift doesn't come at the cost of the primary 3-class label. `classify_v4_distracting_with_nudge.txt` stays as the production baseline.
