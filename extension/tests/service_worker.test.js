import { describe, it, expect } from "vitest";

import {
  shouldClassifyUrl,
  shouldThrottle,
  recordClassification,
  buildRequestBody,
} from "../service_worker.js";
import { THROTTLE_WINDOW_MS } from "../lib/config.js";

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

describe("buildRequestBody", () => {
  it("uses page_title when available", () => {
    const body = buildRequestBody(
      { url: "https://x", title: "X site" },
      ["read paper"],
      [],
    );
    expect(body.url).toBe("https://x");
    expect(body.page_title).toBe("X site");
    expect(body.goals).toEqual(["read paper"]);
    expect(body.recent_events).toEqual([]);
  });

  it("falls back to url when title missing", () => {
    const body = buildRequestBody({ url: "https://x" }, ["g"], []);
    expect(body.page_title).toBe("https://x");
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
