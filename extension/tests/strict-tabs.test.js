import { describe, expect, it } from "vitest";

import { groupTabsByClassification } from "../service_worker.js";
import { decideTabSectionsVisibility } from "../strict/strict.js";

// Same cache key pattern as the service worker writes via setCached().
function _cacheEntry(canonicalUrl, classification, matched_goal = null) {
  return {
    [canonicalUrl]: {
      result: { classification, matched_goal },
      ts: Date.now(),
    },
  };
}

// Default identity canonicaliser so tests don't depend on the real
// url-canonical's tracking-param stripping. The pure helper accepts
// `opts.canonicalize` for exactly this reason.
const id = (u) => u;

function _tab(over = {}) {
  return {
    id: 1,
    windowId: 100,
    url: "https://example.com/a",
    title: "Example",
    favIconUrl: "https://example.com/icon.png",
    incognito: false,
    ...over,
  };
}

describe("groupTabsByClassification — bucketing", () => {
  it("PRODUCTIVE tabs land in the productive bucket; NEUTRAL in neutral", () => {
    const tabs = [
      _tab({ id: 1, url: "https://prod.example/x", title: "Prod" }),
      _tab({ id: 2, url: "https://neut.example/x", title: "Neut" }),
    ];
    const cache = {
      ..._cacheEntry("https://prod.example/x", "PRODUCTIVE", "Finish midterm"),
      ..._cacheEntry("https://neut.example/x", "NEUTRAL"),
    };
    const out = groupTabsByClassification(tabs, cache, { canonicalize: id });
    expect(out.productive).toHaveLength(1);
    expect(out.productive[0].tabId).toBe(1);
    expect(out.productive[0].matched_goal).toBe("Finish midterm");
    expect(out.neutral).toHaveLength(1);
    expect(out.neutral[0].tabId).toBe(2);
    expect(out.neutral[0].matched_goal).toBeNull();
  });

  it("UNPRODUCTIVE + ESSENTIAL are skipped entirely", () => {
    const tabs = [
      _tab({ id: 1, url: "https://t/u" }),
      _tab({ id: 2, url: "https://t/e" }),
      _tab({ id: 3, url: "https://t/p" }),
    ];
    const cache = {
      ..._cacheEntry("https://t/u", "UNPRODUCTIVE"),
      ..._cacheEntry("https://t/e", "ESSENTIAL"),
      ..._cacheEntry("https://t/p", "PRODUCTIVE"),
    };
    const out = groupTabsByClassification(tabs, cache, { canonicalize: id });
    expect(out.productive.map((c) => c.tabId)).toEqual([3]);
    expect(out.neutral).toEqual([]);
  });

  it("uncached tabs land in neutral with matched_goal=null", () => {
    const tabs = [_tab({ id: 1, url: "https://unseen.example/x" })];
    const out = groupTabsByClassification(tabs, {}, { canonicalize: id });
    expect(out.productive).toEqual([]);
    expect(out.neutral).toHaveLength(1);
    expect(out.neutral[0].matched_goal).toBeNull();
  });

  it("preserves the input order within each bucket", () => {
    const tabs = [
      _tab({ id: 10, url: "https://p1/" }),
      _tab({ id: 11, url: "https://n1/" }),
      _tab({ id: 12, url: "https://p2/" }),
      _tab({ id: 13, url: "https://n2/" }),
    ];
    const cache = {
      ..._cacheEntry("https://p1/", "PRODUCTIVE"),
      ..._cacheEntry("https://p2/", "PRODUCTIVE"),
      ..._cacheEntry("https://n1/", "NEUTRAL"),
      ..._cacheEntry("https://n2/", "NEUTRAL"),
    };
    const out = groupTabsByClassification(tabs, cache, { canonicalize: id });
    expect(out.productive.map((c) => c.tabId)).toEqual([10, 12]);
    expect(out.neutral.map((c) => c.tabId)).toEqual([11, 13]);
  });
});

describe("groupTabsByClassification — skip rules", () => {
  it("skips the tab matching skipTabId (the strict page itself)", () => {
    const tabs = [
      _tab({ id: 42, url: "https://strict-page/" }),
      _tab({ id: 1, url: "https://other.example/" }),
    ];
    const cache = _cacheEntry("https://other.example/", "PRODUCTIVE");
    const out = groupTabsByClassification(tabs, cache, {
      skipTabId: 42,
      canonicalize: id,
    });
    expect(out.productive.map((c) => c.tabId)).toEqual([1]);
    expect(out.neutral).toEqual([]);
  });

  it("skips incognito tabs when the strict page is in a normal window", () => {
    const tabs = [
      _tab({ id: 1, url: "https://p/", incognito: false }),
      _tab({ id: 2, url: "https://q/", incognito: true }),
    ];
    const cache = {
      ..._cacheEntry("https://p/", "PRODUCTIVE"),
      ..._cacheEntry("https://q/", "PRODUCTIVE"),
    };
    const out = groupTabsByClassification(tabs, cache, {
      allowIncognito: false,
      canonicalize: id,
    });
    expect(out.productive.map((c) => c.tabId)).toEqual([1]);
  });

  it("includes incognito tabs when the strict page IS in an incognito window", () => {
    const tabs = [
      _tab({ id: 1, url: "https://p/", incognito: true }),
      _tab({ id: 2, url: "https://q/", incognito: true }),
    ];
    const cache = {
      ..._cacheEntry("https://p/", "PRODUCTIVE"),
      ..._cacheEntry("https://q/", "NEUTRAL"),
    };
    const out = groupTabsByClassification(tabs, cache, {
      allowIncognito: true,
      canonicalize: id,
    });
    expect(out.productive.map((c) => c.tabId)).toEqual([1]);
    expect(out.neutral.map((c) => c.tabId)).toEqual([2]);
  });

  it("skips non-classifiable URLs (chrome://, file://, denylist hosts)", () => {
    const tabs = [
      _tab({ id: 1, url: "chrome://newtab/" }),
      _tab({ id: 2, url: "file:///tmp/x.html" }),
      _tab({ id: 3, url: "https://chrome.google.com/webstore" }),
      _tab({ id: 4, url: "https://real.example/" }),
    ];
    const out = groupTabsByClassification(
      tabs,
      _cacheEntry("https://real.example/", "PRODUCTIVE"),
      { canonicalize: id },
    );
    expect(out.productive.map((c) => c.tabId)).toEqual([4]);
    expect(out.neutral).toEqual([]);
  });

  it("skips tabs with missing/invalid url and entries with no id", () => {
    const tabs = [
      _tab({ id: undefined, url: "https://no-id/" }),
      _tab({ id: 2, url: "" }),
      _tab({ id: 3, url: null }),
      _tab({ id: 4, url: "https://ok/" }),
    ];
    const out = groupTabsByClassification(
      tabs,
      _cacheEntry("https://ok/", "PRODUCTIVE"),
      { canonicalize: id },
    );
    expect(out.productive.map((c) => c.tabId)).toEqual([4]);
  });
});

describe("groupTabsByClassification — card shape", () => {
  it("preserves favIconUrl when present; empty string when absent", () => {
    const tabs = [
      _tab({ id: 1, url: "https://a/", favIconUrl: "https://a/i.png" }),
      _tab({ id: 2, url: "https://b/", favIconUrl: "" }),
      _tab({ id: 3, url: "https://c/", favIconUrl: undefined }),
    ];
    const cache = {
      ..._cacheEntry("https://a/", "PRODUCTIVE"),
      ..._cacheEntry("https://b/", "PRODUCTIVE"),
      ..._cacheEntry("https://c/", "PRODUCTIVE"),
    };
    const out = groupTabsByClassification(tabs, cache, { canonicalize: id });
    expect(out.productive[0].favIconUrl).toBe("https://a/i.png");
    expect(out.productive[1].favIconUrl).toBe("");
    // undefined collapses to "" so the renderer can pass it straight to
    // an <img src> without a "src='undefined'" leak.
    expect(out.productive[2].favIconUrl).toBe("");
  });

  it("includes hostname derived from the URL", () => {
    const tabs = [_tab({ id: 1, url: "https://example.com/path?q=1" })];
    const out = groupTabsByClassification(
      tabs,
      _cacheEntry("https://example.com/path?q=1", "PRODUCTIVE"),
      { canonicalize: id },
    );
    expect(out.productive[0].hostname).toBe("example.com");
  });

  it("title and windowId are forwarded as-is", () => {
    const tabs = [
      _tab({ id: 7, windowId: 99, url: "https://x/", title: "X — Tab" }),
    ];
    const out = groupTabsByClassification(
      tabs,
      _cacheEntry("https://x/", "PRODUCTIVE"),
      { canonicalize: id },
    );
    expect(out.productive[0].windowId).toBe(99);
    expect(out.productive[0].title).toBe("X — Tab");
  });
});

describe("groupTabsByClassification — defensive", () => {
  it("returns empty buckets for empty/null/undefined input", () => {
    expect(groupTabsByClassification([], {})).toEqual({
      productive: [],
      neutral: [],
    });
    expect(groupTabsByClassification(null, {})).toEqual({
      productive: [],
      neutral: [],
    });
    expect(groupTabsByClassification(undefined, null)).toEqual({
      productive: [],
      neutral: [],
    });
  });
});

// ---------------------------------------------------------------------------
// decideTabSectionsVisibility — the spec's "promote goals CTA when no
// productive tabs" rule lives here.
// ---------------------------------------------------------------------------

describe("decideTabSectionsVisibility", () => {
  it("hides both sections + shows empty message when nothing productive", () => {
    const d = decideTabSectionsVisibility({ productive: [], neutral: [] });
    expect(d.showProductive).toBe(false);
    expect(d.showNeutral).toBe(false);
    expect(d.showEmptyMessage).toBe(true);
    expect(d.primaryAction).toBe("goalsLink");
  });

  it("shows productive + Back primary when productive tabs are present", () => {
    const d = decideTabSectionsVisibility({
      productive: [{ tabId: 1 }],
      neutral: [],
    });
    expect(d.showProductive).toBe(true);
    expect(d.showEmptyMessage).toBe(false);
    expect(d.primaryAction).toBe("back");
  });

  it("neutral-only still shows the empty productive message (no productive switch)", () => {
    const d = decideTabSectionsVisibility({
      productive: [],
      neutral: [{ tabId: 9 }],
    });
    expect(d.showProductive).toBe(false);
    expect(d.showNeutral).toBe(true);
    expect(d.showEmptyMessage).toBe(true);
    // No productive option to bounce back to → goals is the primary CTA.
    expect(d.primaryAction).toBe("goalsLink");
  });

  it("handles null/undefined input without throwing", () => {
    expect(decideTabSectionsVisibility(null).showProductive).toBe(false);
    expect(decideTabSectionsVisibility(undefined).primaryAction).toBe("goalsLink");
  });
});
