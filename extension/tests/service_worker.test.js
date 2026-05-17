import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

import {
  _safePageTitle,
  buildRequestBody,
  cancelPendingTabUpdate,
  debouncedTabUpdate,
  handleTabUpdate,
  recordClassification,
  shouldClassifyUrl,
  shouldThrottle,
} from "../service_worker.js";
import { TAB_UPDATE_DEBOUNCE_MS, THROTTLE_WINDOW_MS } from "../lib/config.js";
import { Storage } from "../lib/storage.js";

describe("shouldClassifyUrl", () => {
  it("accepts http and https URLs", () => {
    expect(shouldClassifyUrl("https://example.com/a")).toBe(true);
    expect(shouldClassifyUrl("http://localhost:8000/")).toBe(true);
  });

  it("rejects browser-internal schemes", () => {
    expect(shouldClassifyUrl("chrome://extensions")).toBe(false);
    expect(shouldClassifyUrl("chrome-extension://abc/popup.html")).toBe(false);
    expect(shouldClassifyUrl("about:blank")).toBe(false);
    expect(shouldClassifyUrl("file:///Users/me/x.html")).toBe(false);
    expect(shouldClassifyUrl("view-source:https://x")).toBe(false);
    expect(shouldClassifyUrl("devtools://devtools/")).toBe(false);
  });

  it("rejects empty / non-string / malformed", () => {
    expect(shouldClassifyUrl("")).toBe(false);
    expect(shouldClassifyUrl(null)).toBe(false);
    expect(shouldClassifyUrl(undefined)).toBe(false);
    expect(shouldClassifyUrl(123)).toBe(false);
    expect(shouldClassifyUrl("not a url")).toBe(false);
  });

  it("rejects denylisted hosts (Chrome Web Store)", () => {
    expect(shouldClassifyUrl("https://chrome.google.com/webstore/category/x")).toBe(false);
    expect(shouldClassifyUrl("https://chromewebstore.google.com/")).toBe(false);
  });
});

describe("throttle", () => {
  it("does not throttle when no prior entry", () => {
    const m = new Map();
    expect(shouldThrottle(1, "https://x", m, 1000)).toBe(false);
  });

  it("throttles within the window for the same tab+url", () => {
    const m = new Map();
    recordClassification(1, "https://x", m, 0);
    expect(shouldThrottle(1, "https://x", m, 5_000)).toBe(true);
    expect(shouldThrottle(1, "https://x", m, THROTTLE_WINDOW_MS - 1)).toBe(true);
  });

  it("does not throttle past the window", () => {
    const m = new Map();
    recordClassification(1, "https://x", m, 0);
    expect(shouldThrottle(1, "https://x", m, THROTTLE_WINDOW_MS)).toBe(false);
    expect(shouldThrottle(1, "https://x", m, THROTTLE_WINDOW_MS * 2)).toBe(false);
  });

  it("does not throttle if the tab navigates to a different url", () => {
    const m = new Map();
    recordClassification(1, "https://a", m, 0);
    expect(shouldThrottle(1, "https://b", m, 1_000)).toBe(false);
  });

  it("throttle is per-tab", () => {
    const m = new Map();
    recordClassification(1, "https://x", m, 0);
    expect(shouldThrottle(2, "https://x", m, 1_000)).toBe(false);
  });
});

describe("_safePageTitle", () => {
  it("uses trimmed tab.title when non-empty", () => {
    expect(_safePageTitle({ title: "  Hello  ", url: "https://x.com/" })).toBe(
      "Hello",
    );
  });

  it("truncates a long title at PAGE_TITLE_MAX_CHARS (80)", () => {
    const long = "y".repeat(200);
    expect(_safePageTitle({ title: long, url: "https://x.com/" })).toHaveLength(
      80,
    );
  });

  it("falls back to hostname when title is empty", () => {
    expect(_safePageTitle({ title: "", url: "https://example.com/path" })).toBe(
      "example.com",
    );
  });

  it("falls back to '' when title is empty and url is unparseable", () => {
    expect(_safePageTitle({ title: "", url: "not a url" })).toBe("");
  });

  it("never returns the full URL", () => {
    const out = _safePageTitle({
      title: "",
      url: "https://example.com/very/long/path?a=1&b=2",
    });
    expect(out).not.toContain("/very/long");
    expect(out).toBe("example.com");
  });
});

describe("buildRequestBody", () => {
  it("uses page_title when available", () => {
    const body = buildRequestBody(
      { url: "https://x", title: "X site" },
      ["read paper"],
      [],
    );
    // URL parser normalises bare-host URLs to include a trailing slash.
    // The classifier doesn't care about the slash; the test asserts the
    // contract (no path beyond /) rather than the literal string.
    expect(body.url).toBe("https://x/");
    expect(body.page_title).toBe("X site");
    expect(body.goals).toEqual(["read paper"]);
    expect(body.recent_events).toEqual([]);
  });

  it("falls back to url when title missing", () => {
    const body = buildRequestBody({ url: "https://x" }, ["g"], []);
    expect(body.page_title).toBe("https://x");
  });

  it("trims long URLs to hostname + 2 path segments before sending", () => {
    const body = buildRequestBody(
      {
        url: "https://www.linkedin.com/jobs/view/ml-engineer-3829471028?refId=abc&trackingId=xyz",
        title: "ML Engineer at Acme",
      },
      ["job search"],
      [],
    );
    expect(body.url).toBe("https://www.linkedin.com/jobs/view");
  });

  it("caps page_title at PAGE_TITLE_MAX_CHARS (80)", () => {
    const longTitle = "x".repeat(200);
    const body = buildRequestBody(
      { url: "https://example.com/", title: longTitle },
      ["g"],
      [],
    );
    expect(body.page_title).toHaveLength(80);
  });

  it("preserves the YouTube `v` param via the LLM allowlist", () => {
    const body = buildRequestBody(
      {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42&list=mix",
        title: "Tutorial - YouTube",
      },
      ["learn SARIMA"],
      [],
    );
    expect(body.url).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("trims recent_events to the last 5", () => {
    const events = [];
    for (let i = 0; i < 10; i++) {
      events.push({
        url: `https://e${i}`,
        page_title: `e${i}`,
        classification: "NEUTRAL",
        reasoning: "r",
        timestamp: "2026-05-02T00:00:00Z",
      });
    }
    const body = buildRequestBody({ url: "u", title: "t" }, ["g"], events);
    expect(body.recent_events).toHaveLength(5);
    expect(body.recent_events[0].url).toBe("https://e5");
    expect(body.recent_events[4].url).toBe("https://e9");
  });

  it("includes user_profile in the body when name is non-empty", () => {
    const body = buildRequestBody(
      { url: "https://x", title: "X" },
      ["g"],
      [],
      { name: "Alex", tone: "direct" },
    );
    expect(body.user_profile).toEqual({ name: "Alex", tone: "direct" });
  });

  it("omits user_profile when name is empty", () => {
    const body = buildRequestBody(
      { url: "https://x", title: "X" },
      ["g"],
      [],
      { name: "", tone: "gentle" },
    );
    expect(body.user_profile).toBeUndefined();
  });

  it("omits user_profile when no profile arg is passed", () => {
    const body = buildRequestBody({ url: "https://x", title: "X" }, ["g"], []);
    expect(body.user_profile).toBeUndefined();
  });

  it("defaults tone to gentle when omitted alongside a name", () => {
    const body = buildRequestBody(
      { url: "https://x", title: "X" },
      ["g"],
      [],
      { name: "Alex" }, // tone missing
    );
    expect(body.user_profile.tone).toBe("gentle");
  });

  it("normalises missing reasoning to null on each event", () => {
    const body = buildRequestBody(
      { url: "u", title: "t" },
      ["g"],
      [
        {
          url: "https://e",
          page_title: "e",
          classification: "PRODUCTIVE",
          timestamp: "2026-05-02T00:00:00Z",
        },
      ],
    );
    expect(body.recent_events[0].reasoning).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleTabUpdate end-to-end: prove that the cache + canonicalization
// actually stop repeat /predict calls.
// ---------------------------------------------------------------------------

function fakeChromeStorage() {
  const store = new Map();
  return {
    async get(key) {
      if (key == null) {
        const out = {};
        for (const [k, v] of store) out[k] = v;
        return out;
      }
      if (typeof key === "string") {
        return store.has(key) ? { [key]: store.get(key) } : {};
      }
      const out = {};
      for (const k of key) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(key) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    },
  };
}

const FAKE_RESULT = {
  classification: "PRODUCTIVE",
  matched_goal: "g",
  confidence: 0.9,
  reason: "r",
  prompt_version: "v2",
};

async function _seedStorage() {
  const storage = new Storage(fakeChromeStorage());
  await storage.setEnabled(true);
  // New goal-object shape (PR: goals-with-dates). No date constraints
  // here so getActiveGoals() returns this goal on any "today".
  await storage.setGoals([
    {
      id: "g1",
      text: "finish midterm",
      startDate: null,
      endDate: null,
      createdAt: "2026-05-01T00:00:00Z",
      completedAt: null,
    },
  ]);
  return storage;
}

describe("handleTabUpdate caching", () => {
  it("two consecutive calls for the same URL hit /predict only once", async () => {
    const storage = await _seedStorage();
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT) };

    const tab = { url: "https://example.com/article", title: "Article" };
    await handleTabUpdate(1, tab, { storage, api });
    await handleTabUpdate(1, tab, { storage, api });

    expect(api.predict).toHaveBeenCalledTimes(1);
  });

  it("the second call's tab result is marked cached", async () => {
    const storage = await _seedStorage();
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT) };
    const tab = { url: "https://example.com/x", title: "X" };

    await handleTabUpdate(1, tab, { storage, api });
    const first = await storage.getTabResult(1);
    expect(first.cached).toBeUndefined();

    await handleTabUpdate(1, tab, { storage, api });
    const second = await storage.getTabResult(1);
    expect(second.cached).toBe(true);
    expect(second.result).toEqual(FAKE_RESULT);
  });

  it("YouTube URLs differing only in tracking params share one cache entry", async () => {
    const storage = await _seedStorage();
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT) };

    // Three URLs, all the same canonical YouTube video
    await handleTabUpdate(1, {
      url: "https://www.youtube.com/watch?v=ABC&t=10",
      title: "v",
    }, { storage, api });
    await handleTabUpdate(2, {
      url: "https://www.youtube.com/watch?v=ABC&t=999&list=mix",
      title: "v",
    }, { storage, api });
    await handleTabUpdate(3, {
      url: "https://www.youtube.com/watch?v=ABC&utm_source=twitter",
      title: "v",
    }, { storage, api });

    expect(api.predict).toHaveBeenCalledTimes(1);
  });

  it("different canonical URLs each trigger their own /predict", async () => {
    const storage = await _seedStorage();
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT) };

    await handleTabUpdate(1, {
      url: "https://www.youtube.com/watch?v=ABC",
      title: "a",
    }, { storage, api });
    await handleTabUpdate(1, {
      url: "https://www.youtube.com/watch?v=DEF",
      title: "b",
    }, { storage, api });

    expect(api.predict).toHaveBeenCalledTimes(2);
  });

  it("disabled extension makes no /predict calls and writes nothing", async () => {
    const storage = await _seedStorage();
    await storage.setEnabled(false);
    const api = { predict: vi.fn() };

    await handleTabUpdate(1, {
      url: "https://example.com/",
      title: "x",
    }, { storage, api });
    expect(api.predict).not.toHaveBeenCalled();
  });

  it("missing goals skips /predict (badge path)", async () => {
    const storage = new Storage(fakeChromeStorage());
    await storage.setEnabled(true);
    // No goals set — handler should bail without calling the API.
    const api = { predict: vi.fn() };

    await handleTabUpdate(1, {
      url: "https://example.com/",
      title: "x",
    }, { storage, api });
    expect(api.predict).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ //
  // Active-goals filter: completed goals + goals outside their date
  // window must NOT be sent to /predict (and an empty active-set
  // skips the call entirely).
  // ------------------------------------------------------------------ //

  it("future startDate excludes the goal — empty active list skips /predict", async () => {
    const storage = new Storage(fakeChromeStorage());
    await storage.setEnabled(true);
    await storage.setGoals([
      {
        id: "g1",
        text: "tomorrow's goal",
        startDate: "2099-01-01",
        endDate: null,
        createdAt: "2026-05-01T00:00:00Z",
        completedAt: null,
      },
    ]);
    const api = { predict: vi.fn() };
    await handleTabUpdate(
      1,
      { url: "https://example.com/", title: "x" },
      { storage, api, today: "2026-05-12" },
    );
    expect(api.predict).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ //
  // page_title fallback: a navigation to a page with no <title> used to
  // persist tab.url as page_title, which 422'd subsequent /predict calls
  // because the backend's PageTitle validator rejects URL-length strings.
  // See audit findings C1-1 (call site) and C1-3 (storage validation).
  // ------------------------------------------------------------------ //

  it("handleTabUpdate persists hostname when tab.title is empty", async () => {
    const storage = await _seedStorage();
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT) };
    // Unique tabId+url so the module-level throttle map can't short-circuit
    // a follow-up test that also touches handleTabUpdate.
    await handleTabUpdate(
      501,
      { url: "https://hostname-fallback.example/path", title: "" },
      { storage, api },
    );
    const events = await storage.getEvents();
    expect(events[0].page_title).toBe("hostname-fallback.example");
  });

  it("handleTabUpdate persists the real title when present", async () => {
    const storage = await _seedStorage();
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT) };
    await handleTabUpdate(
      502,
      { url: "https://real-title.example/path", title: "Real Title" },
      { storage, api },
    );
    const events = await storage.getEvents();
    expect(events[0].page_title).toBe("Real Title");
  });

  it("completing a goal mid-day removes it from the next /predict body", async () => {
    const storage = await _seedStorage();
    // Add a second goal so the active list isn't emptied when we
    // complete the first — we want to assert the body shape, not the
    // skip path.
    const goals = await storage.getGoals();
    goals.push({
      id: "g2",
      text: "still active",
      startDate: null,
      endDate: null,
      createdAt: "2026-05-01T00:00:00Z",
      completedAt: null,
    });
    await storage.setGoals(goals);

    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT) };
    await handleTabUpdate(
      1,
      { url: "https://example.com/a", title: "A" },
      { storage, api },
    );
    expect(api.predict.mock.calls[0][0].goals).toEqual([
      "finish midterm",
      "still active",
    ]);

    // User checks one off mid-day. Next classification (different URL
    // so the cache doesn't short-circuit) excludes it.
    await storage.markGoalCompleted("g1");
    await handleTabUpdate(
      2,
      { url: "https://example.com/b", title: "B" },
      { storage, api },
    );
    expect(api.predict.mock.calls[1][0].goals).toEqual(["still active"]);
  });
});

// ---------------------------------------------------------------------------
// debouncedTabUpdate: SPAs (LinkedIn, Instagram, Twitter) fire onUpdated
// many times per "page load" with subtly different URLs. Coalesce them.
// Each test uses a unique tabId so the module-level pendingUpdates map
// can't cross-contaminate.
// ---------------------------------------------------------------------------
describe("debouncedTabUpdate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces two events within the window into one handler call with the latest tab", () => {
    const handler = vi.fn();
    const tab1 = { url: "https://linkedin.com/feed/?a=1", title: "LinkedIn" };
    const tab2 = { url: "https://linkedin.com/feed/?a=2", title: "LinkedIn" };

    debouncedTabUpdate(101, tab1, { handler });
    vi.advanceTimersByTime(TAB_UPDATE_DEBOUNCE_MS - 100);
    debouncedTabUpdate(101, tab2, { handler });
    // Still inside the window after the second call's reset.
    vi.advanceTimersByTime(TAB_UPDATE_DEBOUNCE_MS - 1);
    expect(handler).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2);
    expect(handler).toHaveBeenCalledTimes(1);
    // Latest tab object wins, not the first.
    expect(handler.mock.calls[0][1]).toBe(tab2);
  });

  it("two events spaced longer than the window each fire the handler", () => {
    const handler = vi.fn();
    const tab1 = { url: "https://example.com/a", title: "a" };
    const tab2 = { url: "https://example.com/b", title: "b" };

    debouncedTabUpdate(102, tab1, { handler });
    vi.advanceTimersByTime(TAB_UPDATE_DEBOUNCE_MS + 1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][1]).toBe(tab1);

    debouncedTabUpdate(102, tab2, { handler });
    vi.advanceTimersByTime(TAB_UPDATE_DEBOUNCE_MS + 1);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[1][1]).toBe(tab2);
  });

  it("cancelPendingTabUpdate during the window stops the handler from firing", () => {
    const handler = vi.fn();
    const tab = { url: "https://example.com/x", title: "x" };

    debouncedTabUpdate(103, tab, { handler });
    vi.advanceTimersByTime(TAB_UPDATE_DEBOUNCE_MS - 100);
    cancelPendingTabUpdate(103);
    vi.advanceTimersByTime(10_000); // way past the window

    expect(handler).not.toHaveBeenCalled();
  });
});
