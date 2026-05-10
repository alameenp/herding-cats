# Herding Cats — Technical Pitch (6 min)
*for the MLOps final · maps to the rubric, slide-by-slide*

---

## Quick map: rubric → script

| Rubric section (graded 1–10, ≥1 min each) | Where it gets covered |
|---|---|
| **Introduction** | Slide 1 (title, 5 s) + Slide 2 (the insight, 55 s) → **60 s** |
| **Data / database(s)** | Slide 3 (pipeline data flow, 25 s) + Slide 5 (client-side memory + MLflow-as-DB, 35 s) → **60 s** |
| **Architecture / system design** | Slide 4 (system design, 55 s) + Slide 5 carry-over (~10 s) → **65 s** |
| **Models** | Slide 6 (prompt-as-model, eval results, 65 s) → **65 s** |
| **Technical topic of choice — testing strategy** | Slide 7 (quality bar, 65 s) → **65 s** |
| **Closing / scale** | Slide 8 (budget, 12 s) + Slide 9 (break-even + Q&A, 20 s) → **32 s** |

**Total budget:** ≈ 5 min 47 s. Word count ≈ **800 words at 140 wpm.** Comfortable under 6 min, well over 5.

---

## Speaker split (3 × ~2 min, equal contribution = the rubric's "professionalism")

- **Ari** opens (slides 1–2) and closes (slides 8–9) — ~95 s
- **Al Ameen** does the architecture block (slides 3–5) — ~140 s
- **Wonjung** does the ML block (slides 6–7) — ~130 s

The hand-offs happen at slide changes, naturally. Each handoff: one short line, no awkward "and now I'll pass to…"

---

## ⏱ THE SCRIPT

> Stage directions in *italic brackets*. Pause marks in **·** (short pause, ~0.5 s) and **··** (longer pause, ~1 s). Bold = land hard on this word.

---

### SLIDE 1 — TITLE  (≈ 5 s, ~12 words) — **Ari**

> "Hi — I'm Ari, with Al Ameen and Wonjung. Today we'll talk about **Herding Cats**."

*[Click to slide 2 immediately. No pause for the room to settle — start strong.]*

---

### SLIDE 2 — THE INSIGHT  (≈ 55 s, ~125 words) — **Ari**

*[INTRODUCTION rubric section starts here.]*

> "Time-tracking apps measure **duration**. We measure **intent**.
>
> When Screen Time tells you 'two hours on YouTube,' · that's a measurement, not a problem. The same URL — youtube-dot-com — is **productive** if you're watching Andrew Ng on linear regression, and **unproductive** if you're watching NBA highlights.
>
> Same URL. Same time. ·· Different goal. Different verdict.
>
> Herding Cats reads the title and content of your active tab, asks an LLM *'is this on track for what you said you wanted today?'*, and surfaces the answer in the popup in roughly two hundred milliseconds.
>
> github-dot-com is productive when you're shipping the API — unproductive when you're avoiding the essay. ·· That distinction is the entire product."

*[Hand off → "Al Ameen will walk you through how it actually runs."]*

*[Click to slide 3.]*

---

### SLIDE 3 — PIPELINE  (≈ 30 s, ~70 words) — **Al Ameen**

*[DATA / DATABASES rubric coverage begins here — note the data flow vocabulary.]*

> "Five stages, end to end.
>
> A Chrome MV3 service worker **collects** browsing events on the user's device — URL, title, recent context. It **sends** that to our FastAPI backend on Cloud Run, which **classifies** with Gemini 2.5 Flash. Every call is **tracked** to MLflow. The verdict **surfaces** back in the popup.
>
> Eleven dollars a month, total. Zero per-user data on our servers."

*[Click to slide 4.]*

---

### SLIDE 4 — SYSTEM DESIGN  (≈ 55 s, ~135 words) — **Al Ameen**

*[ARCHITECTURE rubric section. The diagram is the visual; you narrate the data flow.]*

> "Three logical zones.
>
> On the left, the **browser**. Chrome Extension MV3, seven UI screens, all state lives in chrome-dot-storage-dot-local. Zero PII at rest on our side.
>
> In the middle, **GCP Cloud Run**. FastAPI runs in a stateless Docker container, with Gemini 2.5 Flash as the primary classifier — about two hundred milliseconds per call. Slowapi enforces a per-IP daily quota so the free tier can't get exploited.
>
> On the right, a dedicated **MLflow tracking server**, also on Cloud Run, backed by Cloud SQL Postgres and GCS for artifacts. Three independent writers feed it — every production request, every eval run, and a daily summary cron.
>
> Below — three GitHub Actions workflows. CI on every push. Eval on demand. Cron daily."

*[Click to slide 5.]*

---

### SLIDE 5 — ARCHITECTURAL DECISIONS  (≈ 50 s, ~120 words) — **Al Ameen**

*[Wraps up ARCHITECTURE and lands the DATA / DATABASES coverage explicitly.]*

> "Four decisions worth flagging.
>
> **One — managed Gemini, tiered.** Free tier: fifty calls per day per IP. Paid: five dollars a month, unlimited. We carry the LLM bill, capped by quotas.
>
> **Two — stateless serverless.** No DB on the server. About a one-second cold-start — but no per-user state to manage or breach.
>
> **Three — client-side memory.** *[slow down here — this is the data story]* Events, goals, settings all live in chrome-dot-storage-dot-local. Recent events ride along in the request body. Zero PII at rest in our infra. **That's the data story.**
>
> **Four — MLflow as the source of truth.** Cloud SQL Postgres backend, GCS artifacts. Wonjung will show you what that buys us next."

*[Hand off → click to slide 6.]*

---

### SLIDE 6 — HOW THE MODEL GETS BETTER  (≈ 65 s, ~155 words) — **Wonjung**

*[MODELS rubric section. The results table is the moment.]*

> "We treat the **prompt as the model**. Same MLOps discipline as training, just at the prompt layer.
>
> The pipeline: a labeled dataset of one hundred fifty URLs across five slices — productive, unproductive, neutral, edge cases, adversarial. Run each prompt variant. Log accuracy, precision, per-slice metrics to MLflow. Compare side-by-side in the MLflow UI. Promote the winner by flipping a single environment variable — PROMPT_VERSION.
>
> *[Gesture to the table.]* Current results.
>
> Our blocklist baseline scores fifty-two percent — no goal awareness, just a domain list. Prompt v1: eighty-one percent — solid baseline. **Prompt v2 hits eighty-eight percent accuracy, eighty-seven percent precision — we promoted it.** Prompt v3 was eighty-six percent — no win, and slower, so we kept v2 in production.
>
> Prompt experimentation is **our equivalent of model retraining.** Same discipline, faster iteration loop."

*[Click to slide 7.]*

---

### SLIDE 7 — QUALITY BAR  (≈ 65 s, ~150 words) — **Wonjung**

*[TECHNICAL TOPIC OF CHOICE — testing strategy. This is the deep-dive.]*

> "Our technical deep-dive is **testing strategy**. *[pause, gesture to "179+"]* One hundred seventy-nine automated tests. Green on every push.
>
> Five categories.
>
> **Schema validation** — every Pydantic model is type-checked at runtime. **Provider matrix** — we test against all four LLM providers we support: Gemini, OpenAI, Anthropic, local fallback. **Failure isolation** — seven dependency-down tests. We kill MLflow, kill the goal provider, kill ChromaDB, feed the LLM bad JSON — and assert the API still returns two hundred. **Concurrency** — fifty parallel requests with thirty percent simulated failures. **Abuse prevention** — eight tests covering quotas and budget caps.
>
> We score five-point-five out of seven on the Breck et al. ML Test Score, with monitoring at six-point-five.
>
> Graceful failure mode means **only** the LLM going down returns a 503. Everything else gets swallowed silently."

*[Hand off → "Ari will close on cost and scale."]*

*[Click to slide 8.]*

---

### SLIDE 8 — MONTHLY BUDGET  (≈ 12 s, ~28 words) — **Ari**

> "About eleven dollars a month, total. Five services, mostly free tier. The one line item with cost is Cloud SQL — ten dollars for the cheapest Postgres MLflow needs. Linear scaling."

*[Click to slide 9.]*

---

### SLIDE 9 — SCALE ECONOMICS + CLOSE  (≈ 25 s, ~55 words) — **Ari**

> "Break-even at ten thousand users requires **two-point-four percent paid conversion**. Typical SaaS is two to five — we're inside the band.
>
> If conversion runs low, three knobs: tighten the free tier, raise the paid price, or add a metered tier.
>
> ·· Thank you. Happy to take questions."

*[Stop. Don't add anything. Look up at the audience and stay still for a beat.]*

---

## ⏱ Timing tally

```
Ari    (1+2)   ≈  60s
Al Ameen (3)  ≈  30s
Al Ameen (4)  ≈  55s
Al Ameen (5)  ≈  50s
Wonjung (6)   ≈  65s
Wonjung (7)   ≈  65s
Ari    (8)    ≈  12s
Ari    (9)    ≈  25s
─────────────────────
TOTAL          ≈ 362s = 6:02   ⚠️
```

**This is right at the limit.** Practice once with a phone timer. If anyone runs slow, the safest cuts are:

1. *Slide 5* — drop the line "Cloud SQL Postgres backend, GCS artifacts" (~3 s saved)
2. *Slide 6* — drop "Same MLOps discipline as training, just at the prompt layer" (~4 s saved)
3. *Slide 7* — collapse the 5 categories list to 3: "schema, provider matrix, failure isolation" (~10 s saved)

After cuts → ≈ 5:45. Safe.

---

## 📋 Rubric coverage check

| Graded section | Min required | Our coverage | ✓ |
|---|---|---|---|
| Introduction | 1 min | Slide 1+2 = ~60 s | ✓ |
| Data / database(s) | 1 min | Slide 3 (~30 s data flow) + Slide 5 (~30 s client-side memory + MLflow-as-DB) = ~60 s | ✓ |
| Models | 1 min | Slide 6 = ~65 s | ✓ |
| Architecture / system design | 1 min | Slide 4 (~55 s) + Slide 5 carry-over (~15 s) = ~70 s | ✓ |
| Technical topic of choice | 1 min | Slide 7 = ~65 s | ✓ |
| Required stack visible (MLflow, GH Actions, Docker, Cloud Provider) | yes | All four named on slide 4, MLflow named on 6, GH Actions on 4, Docker on 4, GCP on 3+4 | ✓ |
| 5:00–6:00 timing | yes | 5:45 with cuts ready | ✓ |
| Calm pace ~140 wpm | — | 800 words / 5:45 = 139 wpm ✓ | ✓ |
| Equal contribution | yes | Ari ~95 s · Al Ameen ~135 s · Wonjung ~130 s | ✓ |

---

## 🎯 Delivery cues (the "other grading" 30%)

### Pace · 140 wpm — calm, not rushed
Slow down on the **bolded words** in the script. Speed up through obvious things ("five stages, end to end"). Average will land at 140.

### Structure · 1–10
The narrative arc is: *insight → how it runs → how it's right → how it stays right → cost*. Don't break it. If you go off-script, return to that arc.

### Engagement · 1–5
- **Eye contact** with the audience whenever you say a number (179, 88%, 2.4%, $11). Numbers said to the slide don't land.
- **Smile on slide 2's punchline** ("Same URL. Same time. Different goal. Different verdict.") — it's a clever line and you should look like you know it.
- **Don't apologize.** No "this might be obvious," no "we know we're a small team."

### Professionalism · 1–20
- Whoever isn't speaking → look at the slide or the speaker, not the floor or your phone. Cameras catch this.
- Hand-offs: short line, eye-contact-with-next-speaker, then look at audience. Don't say "I'll let X take this" — just hand off naturally.
- Don't read the slide. If you find yourself reading it, paraphrase.

### Technical correctness · 1–5
Watch out for these landmines (I've heard students lose points on these):
- Don't say *"the LLM trains on user data"* — Gemini 2.5 Flash via API does not.
- Don't say *"100% local"* — your LLM call goes to Gemini. Say *"the data we store is local"* or *"zero PII at rest on our servers"* — that's true.
- Don't say *"we have no database"* — you do (Cloud SQL for MLflow). Say *"no per-user database"* — that's true.

---

## 🤔 Q&A — three most likely questions

### Q1: "Why Gemini and not a local model?"
> "Two reasons. **Latency** — Gemini 2.5 Flash hits sub-200ms, which we need for a popup that has to feel instant. A local 8B model on user CPU runs four-to-five seconds — not workable. **Quality** — Gemini's instruction-following on our 150-URL eval beats Llama 3.1 8B by 11 points on accuracy. The trade-off is we send the URL and title to Google. We disclose that in onboarding, and we never send page content."

### Q2: "How do you defend the prompt against jailbreaks or weird inputs?"
> "Three layers. **One** — Pydantic schema validation rejects anything that doesn't parse to {category, confidence, reason}. **Two** — the failure-isolation tests Wonjung mentioned include a 'bad JSON from LLM' case; we return NEUTRAL and a 200, not an exception. **Three** — slowapi rate-limits per IP, so even if someone tries to flood us with adversarial inputs, they hit the quota first."

### Q3: "What's the moat? Couldn't a big company clone this?"
> "Honest answer — the architecture isn't the moat. The moat is the **prompt + eval dataset**. Our 150-URL labeled set plus the prompt-versioning discipline is what gets us from 81% to 88%. A clone would have to redo that calibration work for their target users. Plus — local data, GDPR-friendly posture — those are structural advantages that cloud-by-default competitors can't match without rebuilding."

---

## 🐾 Final notes

- **Practice once with the timer on.** If anyone goes ≥6:00 in dry run, apply the cuts above.
- **Hand-offs are points** — the rubric explicitly tracks "structured." Smooth speaker transitions read as "structured."
- **No phones visible.** Camera will catch them.
- **Ari opens AND closes** — that's deliberate. Bookend symmetry signals organization.
