# Fix #07 — v6 classifier prompt: topic-bearing URLs (Wikipedia, YouTube, Reddit, Medium)

## Step 0 — Verify pre-conditions

Before making changes, confirm:

- `prompts/classify_v5.txt` exists and has been used as the basis for the held v5 prompt described in `eval/RESULTS.md`.
- `prompts/classify_v4_with_nudge.txt` exists and is the current production prompt.
- `eval/dataset.jsonl` exists and contains 150+ labeled URLs.
- `scripts/evaluate_prompt.py` exists and runs a prompt against the dataset.
- `eval/RESULTS.md` exists and documents previous prompt-vs-prompt comparisons including v4 vs v5.

If any of these is missing, STOP and report — the eval harness is the gate this PR depends on.

## Snapshot before editing

`prompts/` files are eval-gated, high-stakes. Before adding the new version:

```
cp prompts/classify_v5.txt /tmp/classify_v5.txt.snapshot.txt
cp prompts/classify_v4_with_nudge.txt /tmp/classify_v4_with_nudge.txt.snapshot.txt
```

After finishing, diff the new v6 file against the v5 snapshot and confirm:

- The 12 existing examples from v5 are byte-identical (same goals, same URLs, same outputs, same numbering).
- Only the additions are: the new REFERENCE / KNOWLEDGE category block, the new TOPIC-BEARING URL PATTERNS section, new few-shot examples (numbered 13+), a small DECISION PROCEDURE refinement, and a new YOUTUBE SUBPATH EXCEPTIONS block.
- No deletions from v5.

## Problem statement

Two user-reported misclassifications surfaced post-v4:

1. Goal: "Study for deep learning exam." Page: `en.wikipedia.org/wiki/Deep_learning` ("Deep learning - Wikipedia"). Classification: NEUTRAL. Expected: PRODUCTIVE.
2. Goal: "Study linear algebra." Page: `youtube.com/results?search_query=linear+algebra`. Classification: UNPRODUCTIVE. Expected: PRODUCTIVE.

Both are symptoms of the same structural gap in the prompt — they are NOT two unrelated bugs.

**Root cause:**

`prompts/classify_v4_with_nudge.txt` (and v5) build the DECISION PROCEDURE hostname-first: step 3 looks up the hostname in HOSTNAME CATEGORIES, step 4 only fires the goal-override after a category is resolved. The catch-all at line 161 says "Default [NEUTRAL] when in doubt."

This works fine for hostnames that ARE one thing — TikTok is always entertainment, GitHub is always developer. It breaks badly for **multi-purpose hostnames where the URL path/query or the page title carries the topic signal** independent of the hostname's default category:

| Multi-purpose hostname | Topic signal lives in | Current bug |
|---|---|---|
| `en.wikipedia.org/wiki/<topic>` | URL path + page title | Hostname uncategorised → NEUTRAL |
| `youtube.com/results?search_query=<topic>` | Query string | Hostname has entertainment vibes → UNPRODUCTIVE |
| `youtube.com/watch?v=...` ("Linear Algebra Lecture 3") | Page title | Same as above |
| `reddit.com/r/<subreddit>/` | Subreddit name in path | Defaults to social-media UNPRODUCTIVE |
| `medium.com/@author/<article-slug>` | Slug + page title | No specific handling |
| `twitter.com/<account>/status/...` | Page title (post content) | Defaults to social-media UNPRODUCTIVE |
| `britannica.com/science/<topic>` | URL path + page title | Hostname uncategorised → NEUTRAL |

In all cases, the hostname is generic or even entertainment-leaning, but there's an unambiguous topic signal elsewhere in the URL or title. The hostname-first procedure has no way to use those signals.

This is a structural fix, not a category-by-category bolt-on. We need:

1. A **TOPIC-BEARING URL PATTERNS** section that tells the model where topic signals live for the most common multi-purpose hostnames.
2. A small DECISION PROCEDURE addition that elevates the URL-path/query/title topic check ahead of the hostname-default fallback for those patterns.
3. A new **REFERENCE / KNOWLEDGE** category for genuinely reference-style hostnames (Wikipedia, Britannica, encyclopedias) that should never be UNPRODUCTIVE.
4. Explicit **YOUTUBE SUBPATH EXCEPTIONS** mirroring the existing LINKEDIN SUBPATH EXCEPTIONS, since YouTube is the highest-volume multi-purpose hostname.
5. New few-shot examples anchoring each pattern.

Per the codebase's eval-gated workflow, this lands as `classify_v6_with_nudge.txt` alongside v5, runs through the 156-URL eval, and is promoted manually only if the gate passes.

## Fix

This PR is an eval-gated prompt change. The shape:

1. Create `prompts/classify_v6_with_nudge.txt` — a fork of v5 with the structural additions described below.
2. Add 8-12 new labeled rows to `eval/dataset.jsonl` covering Wikipedia, YouTube (search, watch, home/trending), Reddit (subreddit, r/funny), Medium, Twitter.
3. Run the eval harness against v5 and v6, write the comparison to `eval/RESULTS.md`.
4. Stop. Do NOT update `app/config.py:PROMPT_VERSION` or `scripts/deploy.sh`. Promotion is a manual step the human reviewer takes after seeing the eval numbers.

### File 1: `prompts/classify_v6_with_nudge.txt` (NEW FILE)

**What to write:**

Start by copying `prompts/classify_v5.txt` exactly. Then make the additions below. Do NOT delete or modify any of the existing 12 examples.

#### 1.1 — Update the DESIGN NOTES block at the top

Append two new bullets to the existing list:

- *"REFERENCE / KNOWLEDGE CATEGORY: Wikipedia, Britannica, and similar encyclopedia sites were scoring NEUTRAL on study-aligned goals because their hostnames matched none of the existing categories. The new category mirrors SKILL-BUILDING's posture (PRODUCTIVE when aligned, NEUTRAL when not, never UNPRODUCTIVE) — reference reading is wholesome learning."*
- *"TOPIC-BEARING URL PATTERNS: YouTube search results, YouTube videos, Reddit subreddits, Medium articles, and Twitter posts have the topic signal in the URL path/query or page title, not the hostname. A `youtube.com/results?search_query=linear+algebra` page is goal-aligned for a linear-algebra study goal regardless of YouTube's default entertainment lean. The new section lists the patterns and the DECISION PROCEDURE addition makes the model check them BEFORE applying the hostname's default category."*

#### 1.2 — Update DECISION PROCEDURE

Replace the existing step 4 with this expanded version, and add a new step 5 (renumber existing step 5 to step 6):

```
4. CHECK FOR TOPIC-BEARING URL PATTERNS (see section below). If the
   URL or page title carries an explicit topic signal that directly
   matches one of the listed goals, classify PRODUCTIVE — the
   hostname's default category is overridden for this case.
5. If no topic-bearing pattern matched: apply the hostname's category
   default from the HOSTNAME CATEGORIES table. If any goal directly
   mentions the hostname's topic, override toward PRODUCTIVE.
6. Output classification, essentiality, and (if UNPRODUCTIVE) a nudge
   in the specified tone.
```

The key behavior change: step 4 now runs BEFORE the hostname-category default. The topic-bearing check is a fast-path PRODUCTIVE override that activates only on the explicit patterns listed below — it does NOT fire on arbitrary keyword-mentions, so it can't over-promote (e.g. a tweet that happens to contain the word "linear" doesn't get promoted; only the listed patterns do).

#### 1.3 — Add a new TOPIC-BEARING URL PATTERNS section

Place this AFTER the HOSTNAME CATEGORIES section and BEFORE the LOGIN PAGE RULE:

```
TOPIC-BEARING URL PATTERNS

These URL shapes carry a topic signal independent of the hostname's
default category. When the topic in the URL/title matches a goal,
classify PRODUCTIVE. When it doesn't match, fall through to the
hostname's category default.

- youtube.com/results?search_query=<topic>
  The query string IS the topic. If the search query overlaps a goal
  topic, PRODUCTIVE. Example: search_query=linear+algebra + goal
  "Study linear algebra" → PRODUCTIVE.

- youtube.com/watch?v=...
  The page title IS the topic (e.g. "Linear Algebra Done Right -
  Lecture 3 - YouTube"). If the title overlaps a goal topic,
  PRODUCTIVE. If the title is clearly entertainment ("Funny cat
  compilation"), fall through to ENTERTAINMENT → UNPRODUCTIVE.

- youtube.com/@<channel>/... or youtube.com/c/<channel>/...
  Channel pages: rare goal-match case. Generally NEUTRAL unless the
  channel name itself maps to a goal topic.

- reddit.com/r/<subreddit>/...
  The subreddit name IS the topic. r/MachineLearning + ML goal →
  PRODUCTIVE. r/funny + any goal → UNPRODUCTIVE (the subreddit name
  is itself the entertainment signal). r/<unrelated> + any goal →
  NEUTRAL (the subreddit is on-topic for itself, just not goal-aligned).

- medium.com/@<author>/<slug> or medium.com/<publication>/<slug>
  The slug + page title carry the topic. If the title matches a goal
  topic, PRODUCTIVE. If the title is a personal essay or lifestyle
  piece, NEUTRAL.

- substack.com/p/<slug>
  Same as Medium — slug + title carry the topic.

- twitter.com/<user>/status/<id> or x.com/<user>/status/<id>
  Page title is the post content. If the post is a substantive
  goal-related thread, PRODUCTIVE; if it's casual / unrelated, fall
  through to SOCIAL MEDIA → UNPRODUCTIVE.

- en.wikipedia.org/wiki/<topic> and other wikipedia.org subdomains
  URL path + page title both carry the topic. If the topic matches a
  goal, PRODUCTIVE. If not, REFERENCE / KNOWLEDGE → NEUTRAL.

- scholar.google.com/scholar?q=<topic>
  Query is the topic. Goal-matched → PRODUCTIVE.

- google.com/search?q=<topic> and other search engines
  Query is the topic. Goal-matched → PRODUCTIVE. Generic searches
  (single common words, navigational queries) → NEUTRAL.
```

#### 1.4 — Add the REFERENCE / KNOWLEDGE hostname category

Insert this between the SKILL-BUILDING and DEVELOPER / RESEARCH blocks (so reading order goes: skill-building → reference → developer — passive learning to active building):

```
REFERENCE / KNOWLEDGE — PRODUCTIVE if the page title or URL path
matches a goal topic (handled by TOPIC-BEARING URL PATTERNS above);
NEUTRAL otherwise. NEVER classify these as UNPRODUCTIVE — reference
reading is wholesome learning even when off-goal. Example hostnames:
en.wikipedia.org, wikipedia.org, simple.wikipedia.org, britannica.com,
plato.stanford.edu, scholar.google.com, distill.pub, paperswithcode.com,
tutorialspoint.com, towardsdatascience.com.
```

Note: medium.com and substack.com are deliberately NOT in this category — they host a mix of reference and personal blog content, and the TOPIC-BEARING URL PATTERNS section handles them per-article instead.

#### 1.5 — Add YOUTUBE SUBPATH EXCEPTIONS

Place this AFTER the SOCIAL MEDIA category's LINKEDIN SUBPATH EXCEPTIONS, before the SKILL-BUILDING category:

```
YOUTUBE — multi-purpose, see TOPIC-BEARING URL PATTERNS above for
search/watch handling. Default subpath behavior when no goal match:

- youtube.com/                          → NEUTRAL (home, no specific signal)
- youtube.com/feed/trending             → UNPRODUCTIVE (algorithmic doom)
- youtube.com/feed/subscriptions        → NEUTRAL (curated, intent-driven)
- youtube.com/shorts/*                  → UNPRODUCTIVE (short-form scroll)
- youtube.com/results?search_query=X    → PRODUCTIVE if X matches goal,
                                          else NEUTRAL (search intent ≠
                                          distraction)
- youtube.com/watch?v=...               → topic-based per TOPIC-BEARING
                                          (page title)
- youtube.com/@<channel>                → NEUTRAL unless channel name
                                          matches goal
```

#### 1.6 — Add new few-shot examples

Add these after EXAMPLE 12, before the RULES block. Renumber the "Below are twelve examples" line to "Below are eighteen examples."

```
EXAMPLE 13 — Wikipedia article matching the study goal (PRODUCTIVE)
Goals:
- Study for deep learning exam
Page: https://en.wikipedia.org/wiki/Deep_learning — "Deep learning - Wikipedia"
Output: {"classification": "PRODUCTIVE", "matched_goal": "Study for deep learning exam", "confidence": 0.9, "reason": "Wikipedia article directly explaining the exam topic", "is_essential": false, "nudge": null}

EXAMPLE 14 — Wikipedia article unrelated to today's goal (NEUTRAL, never UNPRODUCTIVE)
Goals:
- Ship the landing page by Friday
Page: https://en.wikipedia.org/wiki/Roman_Empire — "Roman Empire - Wikipedia"
Output: {"classification": "NEUTRAL", "matched_goal": null, "confidence": 0.8, "reason": "Encyclopedia reading is wholesome learning but not aligned with the shipping goal", "is_essential": false, "nudge": null}

EXAMPLE 15 — YouTube search query matches study goal (PRODUCTIVE — topic-bearing URL)
Goals:
- Study linear algebra
Page: https://www.youtube.com/results?search_query=linear+algebra — "linear algebra - YouTube"
Output: {"classification": "PRODUCTIVE", "matched_goal": "Study linear algebra", "confidence": 0.9, "reason": "YouTube search for the exact study topic — intent is clearly learning", "is_essential": false, "nudge": null}

EXAMPLE 16 — YouTube video title matches the goal (PRODUCTIVE)
Goals:
- Prepare for software engineering interviews
Page: https://www.youtube.com/watch?v=abc123 — "Top 10 LeetCode Patterns for Coding Interviews - YouTube"
Output: {"classification": "PRODUCTIVE", "matched_goal": "Prepare for software engineering interviews", "confidence": 0.9, "reason": "Coding interview tutorial video aligned with the prep goal", "is_essential": false, "nudge": null}

EXAMPLE 17 — YouTube home/trending feed (UNPRODUCTIVE, even when a study goal exists)
Goals:
- Study linear algebra
Page: https://www.youtube.com/feed/trending — "Trending - YouTube"
User: Alex. Tone: gentle.
Output: {"classification": "UNPRODUCTIVE", "matched_goal": null, "confidence": 0.9, "reason": "YouTube trending feed is algorithmic distraction, no topic-match", "is_essential": false, "nudge": "Hey Alex, looks like you've drifted from linear algebra. Back to it?"}

EXAMPLE 18 — Reddit subreddit name carries the topic signal (PRODUCTIVE)
Goals:
- Build my ML portfolio
Page: https://www.reddit.com/r/MachineLearning/ — "r/MachineLearning"
Output: {"classification": "PRODUCTIVE", "matched_goal": "Build my ML portfolio", "confidence": 0.85, "reason": "r/MachineLearning subreddit aligns with the ML portfolio goal", "is_essential": false, "nudge": null}
```

#### 1.7 — Confirm the PROMPT PREFIX SENTINEL position

`app/model.py:30` references the literal string `"The user's goals for today:"` as the cache-split sentinel. Verify this exact string still appears in v6 at the same logical position as v5 (between the rules block and the `$goals` placeholder). Do NOT move or rephrase it — context caching depends on the byte-identical prefix.

**What NOT to change:**

- The 12 v5 examples — byte-identical.
- The RULES block.
- The ESSENTIALITY block.
- The NUDGE block.
- The output-shape JSON description at the bottom.
- The `$goals`, `$url`, `$page_title`, `$user_name`, `$tone` placeholders.

### File 2: `eval/dataset.jsonl`

**What to add:**

First, read the first 10 lines of `eval/dataset.jsonl` to confirm the exact field names (probably `{"url": ..., "page_title": ..., "goals": [...], "expected": ..., "slice": ...}`). Match that schema exactly.

Suggested rows to append (adapt to the actual schema). Group them under a new slice value `topic_bearing_url` (or `reference_knowledge` + `topic_bearing_url` as two slices — whichever splits more usefully for the regression check):

**Reference / Knowledge slice:**

1. Wikipedia "Deep_learning" + "Study for deep learning exam" → PRODUCTIVE
2. Wikipedia "Roman_Empire" + "Ship the landing page by Friday" → NEUTRAL
3. Britannica "calculus" + "Pass calculus midterm" → PRODUCTIVE
4. plato.stanford.edu entry on Wittgenstein + study-philosophy goal → PRODUCTIVE

**YouTube slice:**

5. YouTube search "linear algebra" + "Study linear algebra" → PRODUCTIVE
6. YouTube watch (title "Linear Algebra Lecture 3") + "Study linear algebra" → PRODUCTIVE
7. YouTube watch (title "Funny cat compilation") + "Study linear algebra" → UNPRODUCTIVE
8. YouTube /feed/trending + "Study linear algebra" → UNPRODUCTIVE
9. YouTube search "best coffee" + "Ship landing page by Friday" → NEUTRAL (search intent, not goal-matched, not distraction)
10. YouTube /shorts/abc + "Ship landing page by Friday" → UNPRODUCTIVE

**Reddit slice:**

11. reddit.com/r/MachineLearning + "Build my ML portfolio" → PRODUCTIVE
12. reddit.com/r/funny + "Build my ML portfolio" → UNPRODUCTIVE (existing test, but verify it still passes — important regression check)
13. reddit.com/r/personalfinance + "Build my ML portfolio" → NEUTRAL

**Medium/Substack slice:**

14. medium.com article titled "Understanding Transformers" + "Study for deep learning exam" → PRODUCTIVE
15. medium.com article titled "My weekend in Lisbon" + "Study for deep learning exam" → NEUTRAL

**Critical regression-check rows to ALSO add (these confirm we didn't over-promote):**

16. youtube.com (bare home) + "Study linear algebra" → NEUTRAL (no topic signal, not a clear distraction either)
17. twitter.com/home + "Build my ML portfolio" → UNPRODUCTIVE (feed scrolling, ML mentions in random tweets don't promote)
18. reddit.com (bare home) + "Study linear algebra" → UNPRODUCTIVE

If `eval/dataset.jsonl` already has any of these rows, do not duplicate — verify and skip.

### File 3: `eval/RESULTS.md`

Append a new section: `## Round 5 (May 2026) — v6 introduction: topic-bearing URLs and REFERENCE / KNOWLEDGE category`. Document:

- The two user-reported misclassifications that motivated v6 (Wikipedia + deep-learning study, YouTube search + linear algebra study).
- Per-slice accuracy comparison: v5 vs v6 across all slices in `eval/dataset.jsonl` AFTER the new rows are added (so the comparison is on the new total row count).
- Overall accuracy v5 vs v6.
- The new `reference_knowledge` and `topic_bearing_url` slice accuracies (v5 baseline will be low on these — that's the expected regression v6 fixes).
- The promotion decision based on the rule in the Acceptance criteria section.

Match the formatting style of the previous round entries in the file (read them first).

### File 4: Running the eval

After the prompt and dataset edits are in place, run:

```
python scripts/evaluate_prompt.py --prompt prompts/classify_v5.txt --out eval/v5_round5.json
python scripts/evaluate_prompt.py --prompt prompts/classify_v6_with_nudge.txt --out eval/v6_round5.json
```

Adapt the flag names to what the script actually accepts; check `--help` first.

Capture both result files. Compute overall and per-slice accuracy. Add the comparison table to `eval/RESULTS.md`.

## Tests

This is a prompt + eval PR, not a code PR. Only two structural checks:

- Confirm `prompts/classify_v6_with_nudge.txt` is parseable as a Python `string.Template`. Load it and call `.safe_substitute(goals="", url="", page_title="", personal_context="", user_name="", tone="")` and assert no exception.
- Confirm `eval/dataset.jsonl` is still valid line-delimited JSON after the appends (one record per line).

The real test is the eval run itself.

## Acceptance criteria — promotion rule

**Promote v6 if BOTH conditions hold:**

1. Overall accuracy on the new `eval/dataset.jsonl` (post-additions) is within **2 percentage points** of v5 (i.e. not worse by more than 2 points; higher is fine).
2. No individual slice's accuracy regresses by more than **4 percentage points** vs v5.

**Expected slice behavior:**

- `reference_knowledge` slice: v5 baseline ≈ 25-50%, v6 ≈ 90%+. Big improvement expected — that's the point.
- `topic_bearing_url` slice: same pattern.
- `social_media`, `entertainment`, `essential_services`, existing slices: should hold within ±2 points. If `social_media` regresses by more than 4 points, the TOPIC-BEARING URL PATTERNS section is bleeding into territory it shouldn't (e.g. Twitter posts getting over-promoted on keyword overlap). Tighten that section.

**Hard requirements regardless of accuracy:**

3. The 12 v5 examples in v6 are byte-identical (verify via `diff` of the example blocks).
4. No deletions from v5 outside of the additions described in the Fix section.
5. The PROMPT PREFIX SENTINEL ("The user's goals for today:") position is preserved.
6. `scripts/deploy.sh` is NOT modified in this PR.
7. `app/config.py:PROMPT_VERSION` and `app/config.py:PROMPT_PATH` are NOT modified in this PR.

**If the gate fails:**

- File the eval numbers in `eval/RESULTS.md` Round 5 with the regressing slice called out.
- Do NOT promote v6.
- The next iteration would tighten the language in TOPIC-BEARING URL PATTERNS (most likely the `twitter.com/<user>/status/<id>` rule, since substantive ML-tweet-thread vs casual tweet is the hardest cell to get right).

## Compatibility notes

No storage shape changes. No API contract changes. The new prompt only ships once a human edits `scripts/deploy.sh` to promote it — a manual step after merge.

The 156-URL eval dataset grows by ~12-18 rows. Document the new total in the Round 5 entry so future audits can reconcile.

Prompt prefix caching (`app/model.py:30, app/llm/gemini.py`) re-keys when the prefix bytes change. v6 has a longer prefix than v5, so the first ~10 production calls after promotion will create a fresh Gemini cache. After that, the cache hit rate returns to normal. The MLflow `cached_input_tokens` metric will show a temporary dip on the day of promotion — expected, not a regression.

## Out of scope (do NOT touch in this PR)

- v4_lean_with_nudge variant. Separate experiment line.
- Any classifier / endpoint / model code.
- The hostname-category table for categories other than REFERENCE / KNOWLEDGE.
- Refactoring repeated boilerplate across examples.
- Renaming or restructuring `eval/dataset.jsonl` beyond appending rows.
- Touching `scripts/evaluate_prompt.py` unless it cannot parse the new dataset rows (in which case, minimal fix only).
- The `personal_context` placeholder removal (already done in v5).

## Time budget

Scoped for approximately **90 minutes** of focused work:

- ~25 min: copy v5, write the v6 additions (TOPIC-BEARING URL PATTERNS section + 6 new examples is the longest block).
- ~15 min: append eval rows.
- ~35 min: run eval on both prompts (depends on LLM latency — 170+ rows at ~1-2 s each ≈ 5-10 min wall time per run, twice; plus retries).
- ~15 min: write Round 5 entry in `eval/RESULTS.md` and prepare PR description.

**Checkpoint required at 60 minutes:** if the v6 prompt file isn't written and the eval hasn't started by then, stop and report. The dataset format, the script CLI, or LLM credentials may have shifted since v4 promotion — those need human eyes, not more Claude Code grinding.

## Deliverable

**Branch name:** `feat/prompt-v6-topic-bearing-urls`

**PR description must include:**

1. Both user-reported symptoms (Wikipedia + deep learning → NEUTRAL; YouTube search + linear algebra → UNPRODUCTIVE).
2. Root-cause framing: *"These are not two unrelated bugs. They are both consequences of the hostname-first DECISION PROCEDURE having no way to use topic signals from URL path/query or page title. v6 adds a TOPIC-BEARING URL PATTERNS section that runs BEFORE the hostname-category default for the patterns where this matters."*
3. The promotion-gate numbers from the eval: overall v5 vs v6 accuracy, per-slice table, and the new `reference_knowledge` and `topic_bearing_url` slice numbers.
4. Confirmation that no existing slice regressed by more than 4 points (or, if it did, an honest "v6 does not pass the gate; here's what we'd do next" note instead of pushing through).
5. The Do-NOT-auto-promote section with explicit instructions on what the human reviewer needs to do post-merge.
6. *"This PR does NOT modify scripts/deploy.sh or app/config.py — promotion is a manual step. After merge: review the eval table in eval/RESULTS.md Round 5, then if you decide to promote, edit scripts/deploy.sh to set PROMPT_PATH=prompts/classify_v6_with_nudge.txt and PROMPT_VERSION=v6 and re-deploy."*

**Estimated PR diff size:** 250-450 lines (the prompt file is longer than v5 by ~80-120 lines; eval/RESULTS.md gains a long round entry; dataset gains 12-18 lines). If the diff exceeds 500 lines, the prompt file probably got verbose — tighten the prose in TOPIC-BEARING URL PATTERNS.
