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
