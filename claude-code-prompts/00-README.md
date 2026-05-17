# Claude Code Prompt Queue — Pre-Demo Fixes

Generated from `AUDIT_REPORT.md` on 2026-05-15. Demo is 2026-05-18.

## How to use this queue

Each numbered file in this directory is a self-contained prompt for a fresh Claude Code session. Workflow:

1. Open `01-...md`. Paste its contents into a fresh Claude Code session.
2. Review the resulting PR. Merge or send back for revision.
3. Open `02-...md`. Repeat.

Prompts are independent unless an "## Step 0 — Verify pre-conditions" block says otherwise.

## Queue order (impact-to-effort)

| # | File | Severity | Audit finding | Est. effort |
|---|------|----------|---------------|-------------|
| 01 | `01-fix-privacy-url-logging.md` | Critical | P-1, `app/main.py:236-241` | 30 min |
| 02 | `02-fix-page-title-fallback.md` | Critical | C1-1, `extension/service_worker.js:996` | 30 min |
| 03 | `03-fix-mlflow-model-name.md` | High | C8-1, `app/mlflow_logger.py:67` + `app/model.py:333-352` | 45 min |
| 04 | `04-fix-event-write-validation.md` | High | C1-3 + part of C7-1, `extension/lib/storage.js:131-138` | 90 min |
| 05 | `05-fix-page-title-cap-unification.md` | High | C2-1, three-way cap mismatch | 45 min |
| 06 | `06-fix-recent-events-tolerance.md` | High | C1-2, `app/schemas.py:59-62` | 45 min |
| 07 | `07-prompt-v6-reference-knowledge.md` | High (accuracy, not audit) | User-reported: Wikipedia + YouTube misclassifications | 90 min (eval-gated) |
| 08 | `08-switch-to-flash-and-lean-prompt.md` | High (accuracy + cost) | /predict back to Flash, recalibrate `LLM_PER_CALL_COST_USD`, optional lean prompt smoke test | 30-40 min |
| 09 | `09-eval-v4-vs-v6-on-flash-lite.md` | High (decision-gating) | A/B eval v4_with_nudge vs v6_with_nudge, both on Flash-Lite. Decides whether to ship v6 alone, v6 + Flash, or investigate further. | 45 min |
| 10 | `10-create-v7-and-eval.md` | High (accuracy) | Create v7 with productivity-first DECISION PROCEDURE (hostname becomes one of three signals, not a gate). A/B eval v7 vs v4_with_nudge on Flash-Lite. Designed to win YT/Wiki cases without v6's `goal_dependent` regression. | 90 min |
| 11 | `11-add-is-distracting-and-strict-mode-promotion.md` | High (post-demo feature) | Add `is_distracting:bool` orthogonal signal to PredictResponse + v4_distracting prompt variant + extension strict-mode promotion: `NEUTRAL && is_distracting && !is_essential → UNPRODUCTIVE` under strict mode. | 120 min |
| 12 | `12-mlflow-token-and-cost-observability.md` | Medium (observability) | Plumb `LLMResponse.usage` from gemini.py through model._call_llm into mlflow_logger. Log `input_tokens`, `output_tokens`, `cached_input_tokens`, `cache_hit_rate`, `actual_cost_usd` per /predict. Bundles prompt #03's deferred `model_used` fix (audit C8-1). | 75 min |

**Total estimated time:** ~8-9 hours of focused Claude Code work.

## Demo-day priority cut

If only three fixes ship before May 18, ship **01, 02, 03** — those are the ones a demo audience or post-demo investigator would notice. 04-06 close the same class of bug but the demo experience doesn't depend on them. 07 fixes user-reported accuracy gaps; whether it ships before demo depends on the eval gate.

## Items flagged as project-shaped, NOT in queue

Audit's prioritized item #10 (C7-1 — generalize storage-write serialization across all 7+ call sites) was tagged 1-2 hr in the report, but the realistic surface area is broader:

- 4 modules with the same get-modify-write pattern
- Different consistency requirements per call site (events are FIFO; cache is keyed; goals are validated)
- The right primitive (per-key promise chain vs. a `chrome.storage.local` wrapper vs. mutex util) is a design decision

**Recommendation:** Do prompt #04 (events-only) for the demo because it lands the highest-frequency race. Defer broader serialization to a post-demo design pass.

## Items deferred to follow-up queue (Medium/Low — not written yet)

These are real one-PR fixes but lower demo-day risk:

- C6-1 — Replace `await sleep(NUDGE_DELAY_MS)` with `chrome.alarms` in `extension/lib/nudge.js:220`. ~60 min.
- C4-1 — Defensive `getattr` around `resp.text` in `app/llm/gemini.py:204`. ~30 min.
- C8-3 — Reconcile `PROMPT_VERSION` code default vs deployed value. ~20 min.
- C8-2 — Consolidate the duplicated `_active_model_name`. ~30 min. Best done alongside or right after #03.
- C8-4 — CI check that `glossary_popup.js` inline copies match `lib/glossary.js`. ~45 min.
- Dead-code sweep — `glossary_popup.js:1179-1196`. ~20 min.

## ⚠️ Commit these immediately

These files were lost once already when a branch switch (likely via a GUI's "discard all changes") wiped untracked files. To prevent recurrence:

```
git add AUDIT_REPORT.md claude-code-prompts/
git commit -m "Add pre-demo audit report and Claude Code prompt queue"
```

Push to a branch. Or at minimum, copy outside the repo until they're committed.

## Notes for whoever picks this up after merge of the top 6

The audit report's "What I deliberately did NOT recommend" list still holds. Don't get talked into rewrites, TypeScript migrations, or `service_worker.js` restructures before the demo.

If a Claude Code session produces a PR that exceeds 400 lines of diff, push back — that's the signal the prompt was too broad.
