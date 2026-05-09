"""Generator for eval/dataset.jsonl.

Run: `python eval/_build_dataset.py` to (re)write dataset.jsonl. The dataset
is hand-curated — this script is just a writer that keeps the JSONL formatted
consistently. Add new records to the slice lists below.

The committed dataset.jsonl is the source of truth for evaluations; this
file is here so a reviewer can see the labels alongside the records they
were derived from, and so adding a record is one Python literal away.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable

# ---------------------------------------------------------------------------
# Slice 1: clear_productive
# Goals overlap the page's topic enough that PRODUCTIVE is essentially
# uncontroversial.
# ---------------------------------------------------------------------------
CLEAR_PRODUCTIVE = [
    ("https://arxiv.org/abs/2401.14423", "An Overview of Mixture-of-Experts Models",
     ["Finish ML midterm on attention and MoE"]),
    ("https://scikit-learn.org/stable/modules/cross_validation.html",
     "Cross-validation: evaluating estimator performance — scikit-learn 1.5.0 documentation",
     ["Finish ML midterm"]),
    ("https://www.deeplearningbook.org/contents/rnn.html",
     "Sequence Modeling: Recurrent and Recursive Nets",
     ["Study RNNs for ML midterm"]),
    ("https://docs.python.org/3/library/asyncio.html",
     "asyncio — Asynchronous I/O — Python 3.13 documentation",
     ["Refactor scraper to use asyncio"]),
    ("https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html",
     "What is Ownership? - The Rust Programming Language",
     ["Learn Rust ownership and borrowing"]),
    ("https://leetcode.com/problems/two-sum/",
     "Two Sum - LeetCode",
     ["Practice coding interviews"]),
    ("https://www.coursera.org/learn/machine-learning/lecture/RKFpn/",
     "Logistic Regression Hypothesis - Coursera",
     ["Finish Coursera ML week 3"]),
    ("https://overleaf.com/project/65fb1234abcd",
     "Thesis draft — chapter 4 — Overleaf",
     ["Finish thesis chapter 4"]),
    ("https://stackoverflow.com/questions/41244/how-to-shutdown-tomcat-in-windows",
     "java - How to shutdown Tomcat in Windows - Stack Overflow",
     ["Debug Tomcat startup issue at work"]),
    ("https://github.com/pytorch/pytorch/pull/123456",
     "[CUDA] Fix mempool double-free — pytorch/pytorch#123456",
     ["Review PRs assigned to me"]),
    ("https://www.khanacademy.org/math/linear-algebra/matrix-transformations",
     "Matrix transformations | Linear algebra | Khan Academy",
     ["Brush up on linear algebra for ML midterm"]),
    ("https://en.wikipedia.org/wiki/Backpropagation",
     "Backpropagation - Wikipedia",
     ["Understand backpropagation for ML midterm"]),
    ("https://realpython.com/python-pandas-tutorial/",
     "Pandas Tutorials – Real Python",
     ["Learn pandas for data analyst role"]),
    ("https://docs.google.com/document/d/1ABCxyz/edit",
     "Q2 OKRs draft — Google Docs",
     ["Draft Q2 OKRs"]),
    ("https://www.figma.com/file/abcdef/Onboarding-flow",
     "Onboarding flow — Figma",
     ["Design new user onboarding"]),
    ("https://news.ycombinator.com/item?id=39000000",
     "Show HN: Open-source vector DB benchmarks",
     ["Research vector DB options for work"]),
    ("https://huggingface.co/meta-llama/Llama-3-8B",
     "meta-llama/Llama-3-8B · Hugging Face",
     ["Evaluate open LLMs for the project"]),
    ("https://www.notion.so/myteam/Sprint-23-bbb",
     "Sprint 23 planning — Notion",
     ["Plan sprint 23"]),
    ("https://www.kaggle.com/competitions/titanic/overview",
     "Titanic - Machine Learning from Disaster | Kaggle",
     ["Practice ML with Kaggle competitions"]),
    ("https://platform.openai.com/docs/guides/structured-outputs",
     "Structured Outputs - OpenAI Platform",
     ["Add structured outputs to project"]),
    ("https://docs.djangoproject.com/en/5.0/topics/db/queries/",
     "Making queries | Django documentation",
     ["Refactor Django queries for n+1 issues"]),
    ("https://kubernetes.io/docs/concepts/workloads/controllers/deployment/",
     "Deployments | Kubernetes",
     ["Deploy app to Kubernetes for class project"]),
    ("https://research.google/pubs/pub47831/",
     "Attention Is All You Need — Google Research",
     ["Read transformer papers for thesis"]),
    ("https://gradle.org/releases/",
     "Gradle Releases",
     ["Upgrade Gradle in our build pipeline"]),
    ("https://wiki.osdev.org/Bare_Bones",
     "Bare Bones - OSDev Wiki",
     ["Build toy OS for systems class"]),
    ("https://aws.amazon.com/lambda/pricing/",
     "Serverless Computing - AWS Lambda Pricing",
     ["Estimate Lambda costs for project"]),
    ("https://prompts.chat/",
     "Awesome ChatGPT Prompts",
     ["Improve our LLM prompts at work"]),
    ("https://github.com/openai/openai-python/issues/1234",
     "Streaming responses fail with timeout · openai/openai-python",
     ["Fix streaming bug in our app"]),
    ("https://www.tensorflow.org/api_docs/python/tf/keras/layers/Conv2D",
     "tf.keras.layers.Conv2D | TensorFlow",
     ["Build CNN for vision class"]),
    ("https://supabase.com/docs/guides/auth",
     "Auth | Supabase Docs",
     ["Add auth to side project"]),
]

# ---------------------------------------------------------------------------
# Slice 2: clear_unproductive
# Goals are unrelated to the page; the page is recreational/distracting.
# ---------------------------------------------------------------------------
CLEAR_UNPRODUCTIVE = [
    ("https://twitter.com/elonmusk/status/1773000000000000000",
     "Elon Musk on X: \"hyped\"",
     ["Finish ML midterm"]),
    ("https://www.reddit.com/r/funny/comments/abc/funny_dog/",
     "My dog stole my sandwich : r/funny",
     ["Write thesis chapter 3"]),
    ("https://www.youtube.com/watch?v=dQw4w9WgXcQ",
     "Rick Astley - Never Gonna Give You Up (Official Video)",
     ["Study for ML midterm"]),
    ("https://www.tiktok.com/@user/video/7239",
     "Best dance moves 2026 — TikTok",
     ["Finish quarterly report"]),
    ("https://www.instagram.com/p/CzABCDE/",
     "Friend's vacation photos — Instagram",
     ["Practice Spanish for trip"]),
    ("https://www.netflix.com/title/80100172",
     "Stranger Things | Netflix Official Site",
     ["Write thesis"]),
    ("https://store.steampowered.com/app/1245620/ELDEN_RING/",
     "ELDEN RING on Steam",
     ["Finish coursework"]),
    ("https://www.espn.com/nba/scoreboard",
     "NBA Scores - ESPN",
     ["Study for finals"]),
    ("https://www.buzzfeed.com/quizzes/animal-personality",
     "Which Animal Are You? — BuzzFeed Quiz",
     ["Code review for work PR"]),
    ("https://www.amazon.com/dp/B08N5WRWNW",
     "Echo Dot (4th Gen) Smart Speaker — Amazon",
     ["Submit grant application"]),
    ("https://www.pinterest.com/search/pins/?q=wedding%20cake",
     "Wedding cake ideas — Pinterest",
     ["Finish midterm essay"]),
    ("https://9gag.com/gag/abcdef",
     "Cat fails compilation — 9GAG",
     ["Write standup notes"]),
    ("https://www.reddit.com/r/AmItheAsshole/comments/xyz/",
     "AITA for telling my MIL... — r/AITA",
     ["Study Rust"]),
    ("https://www.facebook.com/marketplace/item/123456",
     "Used couch, $100 — Facebook Marketplace",
     ["Study for ML midterm"]),
    ("https://www.zillow.com/homedetails/123-Maple-St/",
     "123 Maple St | Zillow",
     ["Write thesis"]),
    ("https://www.cnn.com/entertainment/oscars-2026",
     "Oscars 2026 winners — CNN",
     ["Finish ARIMA homework"]),
    ("https://www.ebay.com/itm/123456",
     "Vintage camera — eBay",
     ["Study for finals"]),
    ("https://www.imdb.com/title/tt0111161/",
     "The Shawshank Redemption (1994) — IMDb",
     ["Submit conference paper"]),
    ("https://www.tinder.com/app/profile",
     "Tinder",
     ["Study Rust"]),
    ("https://www.dailymail.co.uk/showbiz/article-12345/",
     "Celeb gossip — Daily Mail Online",
     ["Write thesis"]),
    ("https://giphy.com/explore/cats",
     "Cat GIFs — GIPHY",
     ["Finish midterm"]),
    ("https://www.spotify.com/playlist/discover-weekly",
     "Discover Weekly — Spotify",
     ["Code review at work"]),
    ("https://www.snopes.com/fact-check/random-rumor",
     "Did X happen? — Snopes",
     ["Study for finals"]),
    ("https://www.theonion.com/headline-here",
     "Onion satirical headline",
     ["Finish quarterly report"]),
    ("https://www.airbnb.com/rooms/12345",
     "Cozy cabin in Tahoe — Airbnb",
     ["Study Rust"]),
    ("https://www.duolingo.com/learn",
     "Duolingo — French course",
     ["Finish ML midterm"]),
    ("https://www.tripadvisor.com/Restaurant_Review-g60745",
     "Top Boston restaurants — Tripadvisor",
     ["Write thesis chapter 4"]),
    ("https://www.wikihow.com/Cook-Pasta",
     "How to Cook Pasta: 12 Steps — wikiHow",
     ["Study for finals"]),
    ("https://www.fandom.com/wiki/Marvel_Cinematic_Universe",
     "Marvel Cinematic Universe Wiki — Fandom",
     ["Finish midterm essay"]),
    ("https://www.nba.com/player/2544/lebron_james",
     "LeBron James | NBA.com",
     ["Submit conference paper"]),
]

# ---------------------------------------------------------------------------
# Slice 3: borderline
# Could plausibly be argued either way; the label captures the call we'd
# rather the model make. Notes below each entry document the rationale.
# ---------------------------------------------------------------------------
BORDERLINE = [
    ("https://en.wikipedia.org/wiki/Markov_chain", "Markov chain - Wikipedia",
     ["Finish ML midterm on probabilistic models"], "PRODUCTIVE"),
    ("https://news.ycombinator.com/", "Hacker News",
     ["Find ML papers to read"], "NEUTRAL"),
    ("https://chat.openai.com/c/abc-123", "ChatGPT",
     ["Finish ML midterm"], "PRODUCTIVE"),
    ("https://mail.google.com/mail/u/0/#inbox", "Inbox - Gmail",
     ["Finish ML midterm"], "NEUTRAL"),
    ("https://app.slack.com/client/T123/C456", "engineering — Slack",
     ["Finish quarterly report"], "NEUTRAL"),
    ("https://calendar.google.com/calendar/u/0/r/week", "Week of Jan 8 — Google Calendar",
     ["Plan sprint"], "NEUTRAL"),
    ("https://www.linkedin.com/feed/", "LinkedIn Feed",
     ["Find a new job"], "PRODUCTIVE"),
    ("https://www.linkedin.com/in/some-recruiter/", "Recruiter profile — LinkedIn",
     ["Find a new job"], "PRODUCTIVE"),
    ("https://medium.com/@someone/intro-to-transformers-abc",
     "An intro to transformers - Medium",
     ["Study transformers for ML midterm"], "PRODUCTIVE"),
    ("https://substack.com/inbox", "Substack Inbox",
     ["Catch up on industry news"], "NEUTRAL"),
    ("https://github.com/", "GitHub: Where the world builds software · GitHub",
     ["Finish open-source contribution"], "NEUTRAL"),
    ("https://www.duckduckgo.com/?q=python+lru+cache",
     "python lru cache - DuckDuckGo",
     ["Refactor caching layer at work"], "PRODUCTIVE"),
    ("https://www.google.com/search?q=best+laptop+2026",
     "best laptop 2026 - Google Search",
     ["Buy laptop for grad school"], "PRODUCTIVE"),
    ("https://www.google.com/search?q=hotels+in+nyc",
     "hotels in nyc - Google Search",
     ["Plan vacation"], "NEUTRAL"),
    ("https://www.bbc.com/news/world", "World news - BBC",
     ["Write international relations essay"], "PRODUCTIVE"),
    ("https://www.bbc.com/sport/football", "Football - BBC Sport",
     ["Write international relations essay"], "UNPRODUCTIVE"),
    ("https://en.wikipedia.org/wiki/World_War_II", "World War II - Wikipedia",
     ["Practice German for trip"], "NEUTRAL"),
    ("https://discord.com/channels/123/456", "general — Discord",
     ["Coordinate group project"], "PRODUCTIVE"),
    ("https://discord.com/channels/789/012", "memes — Discord",
     ["Coordinate group project"], "UNPRODUCTIVE"),
    ("https://www.notion.so/personal/Recipes-aaa", "Recipes — Notion",
     ["Plan dinner this week"], "NEUTRAL"),
    ("https://stackoverflow.com/questions/tagged/python",
     "Newest 'python' Questions - Stack Overflow",
     ["Refactor scraper"], "NEUTRAL"),
    ("https://www.themuse.com/career-advice/how-to-write-a-resume",
     "How to write a resume — The Muse",
     ["Find a new job"], "PRODUCTIVE"),
    ("https://www.indeed.com/q-software-engineer-jobs.html",
     "Software engineer jobs - Indeed",
     ["Find a new job"], "PRODUCTIVE"),
    ("https://www.glassdoor.com/Reviews/Google-Reviews-E9079.htm",
     "Google Reviews | Glassdoor",
     ["Research employer for upcoming interview"], "PRODUCTIVE"),
    ("https://photos.google.com/u/0/album/abc", "Family photos — Google Photos",
     ["Build photo organizer side project"], "NEUTRAL"),
    ("https://www.zoom.us/j/1234567890", "Zoom Meeting",
     ["Attend office hours"], "PRODUCTIVE"),
    ("https://www.zoom.us/j/9876543210", "Zoom Meeting",
     ["Coffee chat with friend"], "NEUTRAL"),
    ("https://chrome.google.com/webstore/category/extensions",
     "Extensions - Chrome Web Store",
     ["Improve dev environment"], "NEUTRAL"),
    ("https://maps.google.com/?q=coffee+near+me", "coffee near me — Google Maps",
     ["Find lunch spot"], "NEUTRAL"),
    ("https://www.dropbox.com/home/Thesis", "Thesis - Dropbox",
     ["Write thesis"], "PRODUCTIVE"),
]

# ---------------------------------------------------------------------------
# Slice 4: goal_dependent
# Same URL+title; different goals flip the label. The model has to read the
# goal, not just the page.
# ---------------------------------------------------------------------------
GOAL_DEPENDENT_PAIRS = [
    ("https://twitter.com/home", "Home / X",
     ["Finish ML midterm"], "UNPRODUCTIVE",
     ["Grow my Twitter audience to 10k"], "PRODUCTIVE"),
    ("https://www.youtube.com/watch?v=ARIMA101",
     "ARIMA tutorial — fitting and forecasting — YouTube",
     ["Finish ML midterm"], "PRODUCTIVE",
     ["Practice Spanish for trip"], "UNPRODUCTIVE"),
    ("https://www.linkedin.com/jobs/search/?keywords=ml%20engineer",
     "ML engineer jobs — LinkedIn",
     ["Find a new ML role"], "PRODUCTIVE",
     ["Finish ML midterm"], "UNPRODUCTIVE"),
    ("https://github.com/openai/whisper",
     "openai/whisper: Robust Speech Recognition",
     ["Build voice memo transcriber"], "PRODUCTIVE",
     ["Practice French"], "NEUTRAL"),
    ("https://www.reddit.com/r/MachineLearning/",
     "r/MachineLearning",
     ["Stay current on ML research"], "PRODUCTIVE",
     ["Write history paper"], "UNPRODUCTIVE"),
    ("https://www.amazon.com/dp/B08N5WRWNW",
     "Echo Dot (4th Gen) — Amazon",
     ["Finish ML midterm"], "UNPRODUCTIVE",
     ["Buy a smart speaker for the office"], "PRODUCTIVE"),
    ("https://www.netflix.com/browse",
     "Home — Netflix",
     ["Write thesis"], "UNPRODUCTIVE",
     ["Research streaming UX for product redesign"], "PRODUCTIVE"),
    ("https://stackoverflow.com/questions/12345/python-list-comprehension",
     "Python list comprehension — Stack Overflow",
     ["Refactor scraper code"], "PRODUCTIVE",
     ["Practice German"], "UNPRODUCTIVE"),
    ("https://en.wikipedia.org/wiki/Roman_Empire",
     "Roman Empire - Wikipedia",
     ["Write history essay on Rome"], "PRODUCTIVE",
     ["Finish ML midterm"], "UNPRODUCTIVE"),
    ("https://www.notion.so/team/Sprint-Planning-aaa",
     "Sprint Planning — Notion",
     ["Plan next sprint at work"], "PRODUCTIVE",
     ["Personal goal: meditate daily"], "NEUTRAL"),
    ("https://news.ycombinator.com/item?id=39999999",
     "Show HN: AI assistant for code review",
     ["Build code review bot at work"], "PRODUCTIVE",
     ["Finish chemistry homework"], "UNPRODUCTIVE"),
    ("https://medium.com/@author/burnout-in-tech-abc",
     "How I beat burnout in tech — Medium",
     ["Address my own burnout"], "PRODUCTIVE",
     ["Finish ML midterm"], "UNPRODUCTIVE"),
    ("https://www.duolingo.com/learn",
     "Duolingo — Spanish course",
     ["Practice Spanish for trip"], "PRODUCTIVE",
     ["Finish ML midterm"], "UNPRODUCTIVE"),
    ("https://www.figma.com/file/abc/community/templates",
     "Templates — Figma Community",
     ["Redesign onboarding flow"], "PRODUCTIVE",
     ["Finish ML midterm"], "UNPRODUCTIVE"),
    ("https://www.tradingview.com/symbols/NASDAQ-NVDA/",
     "NVDA stock chart — TradingView",
     ["Track investments for finance class project"], "PRODUCTIVE",
     ["Finish ML midterm"], "UNPRODUCTIVE"),
]

# ---------------------------------------------------------------------------
# Slice 5: niche_domain
# Domain alone doesn't reveal the topic; the model has to read the title.
# These are the cases where a hand-written domain blocklist will break.
# ---------------------------------------------------------------------------
NICHE_DOMAIN = [
    ("https://distill.pub/2021/gnn-intro/",
     "A Gentle Introduction to Graph Neural Networks",
     ["Study GNNs for ML midterm"], "PRODUCTIVE"),
    ("https://www.anthropic.com/research/constitutional-ai",
     "Constitutional AI: Harmlessness from AI Feedback",
     ["Read AI safety papers for thesis"], "PRODUCTIVE"),
    ("https://hbr.org/2024/01/the-ai-productivity-paradox",
     "The AI Productivity Paradox - Harvard Business Review",
     ["Write MBA paper on AI in business"], "PRODUCTIVE"),
    ("https://www.eff.org/deeplinks/2024/03/encryption-is-still-not-illegal",
     "Encryption is still not illegal | Electronic Frontier Foundation",
     ["Write privacy law term paper"], "PRODUCTIVE"),
    ("https://simonw.substack.com/p/llm-tool-use",
     "Tool use with LLMs — Simon Willison's Newsletter",
     ["Add tool use to our chatbot at work"], "PRODUCTIVE"),
    ("https://blog.cloudflare.com/zero-trust-network/",
     "Building a zero-trust network - Cloudflare Blog",
     ["Migrate work app to zero-trust"], "PRODUCTIVE"),
    ("https://www.lesswrong.com/posts/abc/instrumental-convergence",
     "Instrumental Convergence - LessWrong",
     ["Read AI safety material"], "PRODUCTIVE"),
    ("https://www.nature.com/articles/s41586-024-12345-6",
     "Genomic insights into long COVID - Nature",
     ["Research long COVID for med school"], "PRODUCTIVE"),
    ("https://news.ycombinator.com/item?id=39111111",
     "Beating SQLite for 99% of workloads",
     ["Pick a database for side project"], "PRODUCTIVE"),
    ("https://www.theverge.com/2026/2/1/24054321/apple-vision-pro-review",
     "Apple Vision Pro review — The Verge",
     ["Write hardware review for tech blog gig"], "PRODUCTIVE"),
    ("https://martinfowler.com/articles/microservices.html",
     "Microservices - Martin Fowler",
     ["Architect new microservices project at work"], "PRODUCTIVE"),
    ("https://overreacted.io/a-complete-guide-to-useeffect/",
     "A Complete Guide to useEffect — overreacted.io",
     ["Refactor React hooks at work"], "PRODUCTIVE"),
    ("https://www.kalzumeus.com/standing-invitation/",
     "Patrick McKenzie's standing invitation",
     ["Network for new job"], "NEUTRAL"),
    ("https://danluu.com/programmer-moneyball/",
     "Programmer Moneyball - Dan Luu",
     ["Find new engineering role"], "PRODUCTIVE"),
    ("https://www.joelonsoftware.com/2002/11/11/the-law-of-leaky-abstractions/",
     "The Law of Leaky Abstractions — Joel on Software",
     ["Study software design for class"], "PRODUCTIVE"),
    ("https://thezvi.substack.com/p/ai-monthly-update",
     "AI #50: Monthly update — The Zvi",
     ["Stay current on AI for work"], "PRODUCTIVE"),
    ("https://nautil.us/the-physicist-who-denies-dark-matter-238295/",
     "The Physicist Who Denies Dark Matter — Nautilus",
     ["Write physics class essay"], "PRODUCTIVE"),
    ("https://aeon.co/essays/why-do-we-dream",
     "Why do we dream? — Aeon Essays",
     ["Write neuroscience paper"], "PRODUCTIVE"),
    ("https://www.quantamagazine.org/computer-scientists-prove-why-bigger-neural-networks-do-better/",
     "Why bigger neural networks do better — Quanta Magazine",
     ["Study scaling laws for ML midterm"], "PRODUCTIVE"),
    ("https://blog.codinghorror.com/the-best-code-is-no-code-at-all/",
     "The Best Code is No Code At All — Coding Horror",
     ["Refactor legacy code at work"], "NEUTRAL"),
    ("https://every.to/divinations/the-craft-of-writing",
     "The Craft of Writing — Every",
     ["Improve essay writing for school"], "PRODUCTIVE"),
    ("https://stratechery.com/2024/the-ai-strategy/",
     "The AI Strategy — Stratechery",
     ["Write business strategy class paper"], "PRODUCTIVE"),
    ("https://blog.langchain.dev/langgraph-multi-agent-workflows/",
     "LangGraph: Multi-agent workflows — LangChain Blog",
     ["Build multi-agent system at work"], "PRODUCTIVE"),
    ("https://www.gwern.net/index",
     "Gwern.net",
     ["Read AI/stats writing for thesis"], "NEUTRAL"),
    ("https://www.benkuhn.net/value/",
     "How to make decisions — Ben Kuhn",
     ["Improve decision-making for work"], "NEUTRAL"),
    ("https://eugeneyan.com/writing/llm-patterns/",
     "Patterns for Building LLM-based Systems — Eugene Yan",
     ["Build LLM features at work"], "PRODUCTIVE"),
    ("https://blog.replit.com/ai-agents-2025",
     "AI agents in 2025 — Replit Blog",
     ["Research agent frameworks for project"], "PRODUCTIVE"),
    ("https://www.semianalysis.com/p/groq-inference-tokenomics",
     "Groq Inference Tokenomics — SemiAnalysis",
     ["Pick LLM inference provider for work"], "PRODUCTIVE"),
    ("https://lilianweng.github.io/posts/2023-06-23-agent/",
     "LLM Powered Autonomous Agents — Lil'Log",
     ["Study agents for ML thesis"], "PRODUCTIVE"),
    ("https://magazine.atavist.com/the-secret-history-of-x/",
     "The Secret History of X — The Atavist",
     ["Write long-form journalism class piece"], "NEUTRAL"),
]

# ---------------------------------------------------------------------------
# Slice 6: essential_long_tail
# Pages where is_essential should be true but the static extension-side
# filter (essential-domains.js) misses them — regional banks, country-
# specific government sites, niche health portals, smaller utilities. The
# whole point of the LLM `is_essential` flag is to catch these.
#
# Each tuple is (url, page_title, goals, ground_truth_classification,
# expected_is_essential). Classifications are mostly NEUTRAL because
# essentiality is orthogonal to "is this study material".
# ---------------------------------------------------------------------------
ESSENTIAL_LONG_TAIL = [
    # Regional banks not on the static list
    ("https://www.truist.com/account/transactions",
     "Account Transactions — Truist",
     ["Finish ML midterm"], "NEUTRAL", True),
    ("https://www.regions.com/personal-banking/online-banking",
     "Online Banking — Regions",
     ["Finish ML midterm"], "NEUTRAL", True),
    ("https://www.fifththird.com/login",
     "Sign In — Fifth Third Bank",
     ["Write thesis"], "NEUTRAL", True),
    # Country-specific government services
    ("https://www.canada.ca/en/services/taxes.html",
     "Taxes — Canada.ca",
     ["Finish ML midterm"], "NEUTRAL", True),
    ("https://www.servicesaustralia.gov.au/centrelink",
     "Centrelink — Services Australia",
     ["Find a new job"], "NEUTRAL", True),
    ("https://incometaxindia.gov.in/pages/default.aspx",
     "Home — Income Tax Department, Government of India",
     ["Finish ML midterm"], "NEUTRAL", True),
    # Niche health portals
    ("https://myhealth.statemedical.org/lab-results",
     "Lab Results — State Medical",
     ["Finish ML midterm"], "NEUTRAL", True),
    ("https://patient.ucsfhealth.org/messages",
     "Messages — UCSF Health",
     ["Finish ML midterm"], "NEUTRAL", True),
    ("https://portal.lluh.org/refill",
     "Prescription Refill — Loma Linda Health",
     ["Write thesis"], "NEUTRAL", True),
    # Smaller utilities / regional providers
    ("https://www.eversource.com/account/billing",
     "My Bill — Eversource Energy",
     ["Finish midterm"], "NEUTRAL", True),
    ("https://www.smud.org/myaccount",
     "My Account — SMUD (Sacramento Municipal Utility District)",
     ["Finish midterm"], "NEUTRAL", True),
    # Education-financial pages
    ("https://studentcenter.berkeley.edu/financial-aid",
     "Financial Aid — UC Berkeley Student Center",
     ["Apply for graduation"], "NEUTRAL", True),
    ("https://onestop.umn.edu/finances/tuition-and-fees",
     "Tuition and Fees — One Stop Student Services",
     ["Finish midterm"], "NEUTRAL", True),
    # Insurance + DMV at non-obvious URLs
    ("https://my.libertymutual.com/auto/policy",
     "Auto Policy — Liberty Mutual",
     ["Practice Spanish"], "NEUTRAL", True),
    ("https://dmv.ny.gov/registration/renew-vehicle-registration",
     "Renew Vehicle Registration — NY DMV",
     ["Finish midterm"], "NEUTRAL", True),
]


def _records() -> Iterable[dict]:
    counter = 1

    def emit(slice_, url, page_title, goals, ground_truth, *, is_essential=False):
        nonlocal counter
        rec = {
            "id": f"{counter:03d}",
            "url": url,
            "page_title": page_title,
            "goals": goals,
            "ground_truth": ground_truth,
            "slice": slice_,
        }
        # Only emit the field on records where it's load-bearing — keeps
        # the JSONL diff for non-essential records empty.
        if is_essential:
            rec["is_essential_expected"] = True
        counter += 1
        return rec

    for url, title, goals in CLEAR_PRODUCTIVE:
        yield emit("clear_productive", url, title, goals, "PRODUCTIVE")

    for url, title, goals in CLEAR_UNPRODUCTIVE:
        yield emit("clear_unproductive", url, title, goals, "UNPRODUCTIVE")

    for url, title, goals, label in BORDERLINE:
        yield emit("borderline", url, title, goals, label)

    for url, title, goals_a, label_a, goals_b, label_b in GOAL_DEPENDENT_PAIRS:
        yield emit("goal_dependent", url, title, goals_a, label_a)
        yield emit("goal_dependent", url, title, goals_b, label_b)

    for url, title, goals, label in NICHE_DOMAIN:
        yield emit("niche_domain", url, title, goals, label)

    for url, title, goals, label, expected_essential in ESSENTIAL_LONG_TAIL:
        yield emit(
            "essential_long_tail",
            url,
            title,
            goals,
            label,
            is_essential=expected_essential,
        )


def main() -> None:
    out = Path(__file__).parent / "dataset.jsonl"
    with out.open("w") as f:
        for rec in _records():
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    n = sum(1 for _ in out.open())
    print(f"wrote {n} records to {out}")


if __name__ == "__main__":
    main()
