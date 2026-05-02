"""Two trivial baselines we measure the LLM-based classifier against.

Both implement the same `classify(url, page_title, goals) -> dict` shape as
`FocusLensClassifier.classify`, so the evaluation harness can swap them in
without special casing. They exist to anchor "is the LLM actually pulling
its weight?" — the rubric phrases this as "simpler model not better".

Neither baseline calls any external service, so they have no LLM cost and
near-zero latency.
"""

from __future__ import annotations

import re
from urllib.parse import urlparse

from app.constants import Classification

# Hand-curated. Not exhaustive — the point is "does a 30-line heuristic do
# the job?", not "build a great filter". If you want to extend it, fine, but
# don't kid yourself that it'll generalise to niche_domain.
_UNPRODUCTIVE_DOMAINS = frozenset(
    {
        "twitter.com",
        "x.com",
        "facebook.com",
        "instagram.com",
        "tiktok.com",
        "reddit.com",
        "youtube.com",
        "youtu.be",
        "netflix.com",
        "hulu.com",
        "disneyplus.com",
        "store.steampowered.com",
        "steamcommunity.com",
        "espn.com",
        "nba.com",
        "nfl.com",
        "buzzfeed.com",
        "9gag.com",
        "imgur.com",
        "pinterest.com",
        "tumblr.com",
        "snapchat.com",
        "twitch.tv",
        "tinder.com",
        "bumble.com",
        "imdb.com",
        "rottentomatoes.com",
        "spotify.com",
        "soundcloud.com",
        "giphy.com",
        "fandom.com",
        "wikia.com",
        "ebay.com",
        "amazon.com",
        "etsy.com",
        "wayfair.com",
        "ikea.com",
        "zillow.com",
        "redfin.com",
        "airbnb.com",
        "booking.com",
        "tripadvisor.com",
        "dailymail.co.uk",
        "tmz.com",
        "perezhilton.com",
        "theonion.com",
        "wikihow.com",
        "duolingo.com",
        "memrise.com",
    }
)


def _domain(url: str) -> str:
    try:
        host = urlparse(url).netloc.lower()
    except Exception:
        return ""
    if host.startswith("www."):
        host = host[4:]
    return host


def _result(label: str, reason: str, matched_goal=None, confidence: float = 0.5) -> dict:
    return {
        "classification": label,
        "matched_goal": matched_goal,
        "confidence": confidence,
        "reason": reason,
        "prompt_version": "baseline",
    }


class DomainBlocklistBaseline:
    """Hand-curated list of unproductive domains; ignores goals entirely.

    This is the dumbest plausible classifier. Anything in the blocklist is
    `UNPRODUCTIVE`, everything else is `NEUTRAL`. It will get the
    `clear_unproductive` slice mostly right, half of `goal_dependent`
    right (the half where the URL really is unproductive), and almost
    nothing else.
    """

    name = "baseline_blocklist"

    def classify(self, url: str, page_title: str, goals: list[str]) -> dict:
        host = _domain(url)
        # Match against the host *and* its parent domain — `chrome.google.com`
        # shouldn't trip on `google.com`, but `m.twitter.com` should trip on
        # `twitter.com`.
        parts = host.split(".") if host else []
        candidates = {host}
        for i in range(1, len(parts) - 1):
            candidates.add(".".join(parts[i:]))
        if any(c in _UNPRODUCTIVE_DOMAINS for c in candidates):
            return _result(
                Classification.UNPRODUCTIVE.value,
                f"domain_blocklist_match: {host}",
            )
        return _result(
            Classification.NEUTRAL.value,
            "domain_not_in_blocklist",
        )


_WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9]+")
_STOPWORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "with",
        "this",
        "that",
        "from",
        "your",
        "you",
        "are",
        "but",
        "all",
        "not",
        "into",
        "any",
        "out",
        "have",
        "has",
        "was",
        "were",
        "they",
        "them",
        "their",
        "what",
        "when",
        "how",
        "why",
        "where",
        "who",
        "today",
        "finish",
        "study",
        "learn",
        "build",
        "make",
        "write",
        "read",
        "watch",
        "review",
    }
)


def _tokens(s: str) -> set[str]:
    return {
        w.lower() for w in _WORD_RE.findall(s) if w.lower() not in _STOPWORDS and len(w) > 2
    }


class KeywordBaseline:
    """PRODUCTIVE if any non-stopword keyword from the goals appears in the
    page title; NEUTRAL otherwise. Ignores the URL.

    Heuristic version of "does the page topic match what the user said they
    want to do?" — strictly less powerful than the LLM since it can't handle
    synonyms or paraphrases (`finish ML midterm` vs page title
    `Cross-validation evaluating estimator performance`).
    """

    name = "baseline_keyword"

    def classify(self, url: str, page_title: str, goals: list[str]) -> dict:
        title_tokens = _tokens(page_title)
        for goal in goals:
            goal_tokens = _tokens(goal)
            shared = title_tokens & goal_tokens
            if shared:
                return _result(
                    Classification.PRODUCTIVE.value,
                    f"keyword_match: {sorted(shared)}",
                    matched_goal=goal,
                    confidence=0.7,
                )
        return _result(
            Classification.NEUTRAL.value,
            "no_keyword_match",
        )


def get_baseline(name: str):
    """Resolve a baseline by name (used by the evaluate_baselines CLI)."""
    if name == "blocklist":
        return DomainBlocklistBaseline()
    if name == "keyword":
        return KeywordBaseline()
    raise ValueError(f"unknown baseline: {name}")
