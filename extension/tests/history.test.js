import { describe, expect, it } from "vitest";

import {
  applyFilters,
  formatRowTime,
  hostnameOf,
  rangeToCutoffMs,
} from "../history/history.js";

// Pure-helper coverage for the History page (PR 21 Phase D). DOM
// rendering tests aren't here — the project's vitest config runs in
// the node env without jsdom, so a full DOM smoke test would require a
// new test-env setup that's out of scope for this PR.

describe("rangeToCutoffMs", () => {
  it("returns local midnight for 'today'", () => {
    // Pick a known instant — 2026-05-17 15:42:00 in whatever the
    // host's local tz is. The cutoff is the most-recent local-midnight,
    // i.e. the start of the same calendar day in local time.
    const now = new Date(2026, 4, 17, 15, 42, 0).getTime(); // local
    const cutoff = rangeToCutoffMs("today", now);
    const expected = new Date(2026, 4, 17, 0, 0, 0, 0).getTime();
    expect(cutoff).toBe(expected);
  });

  it("returns now - 5 days for '5d'", () => {
    const now = 1_700_000_000_000;
    expect(rangeToCutoffMs("5d", now)).toBe(now - 5 * 24 * 60 * 60 * 1000);
  });

  it("returns now - 14 days for '2w'", () => {
    const now = 1_700_000_000_000;
    expect(rangeToCutoffMs("2w", now)).toBe(now - 14 * 24 * 60 * 60 * 1000);
  });

  it("returns 0 (show-everything) for unknown ranges", () => {
    expect(rangeToCutoffMs("forever", 1_700_000_000_000)).toBe(0);
  });
});

describe("hostnameOf", () => {
  it("extracts hostnames from valid URLs", () => {
    expect(hostnameOf("https://example.com/path")).toBe("example.com");
    expect(hostnameOf("https://www.youtube.com/watch?v=abc")).toBe("www.youtube.com");
  });

  it("returns '' for empty / non-URL input", () => {
    expect(hostnameOf("")).toBe("");
    expect(hostnameOf(null)).toBe("");
    expect(hostnameOf("not a url")).toBe("");
  });
});

describe("applyFilters", () => {
  const now = new Date(2026, 4, 17, 15, 0, 0).getTime();

  function event(overrides = {}) {
    return {
      url: "https://example.com/x",
      page_title: "Example page",
      classification: "PRODUCTIVE",
      timestamp: new Date(now).toISOString(),
      ...overrides,
    };
  }

  it("drops events older than the range cutoff", () => {
    const old = event({
      timestamp: new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const fresh = event();
    const out = applyFilters([old, fresh], { range: "today" }, now);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(fresh);
  });

  it("respects classification filter", () => {
    const a = event({ classification: "PRODUCTIVE" });
    const b = event({ classification: "UNPRODUCTIVE" });
    const out = applyFilters([a, b], { range: "today", classification: "UNPRODUCTIVE" }, now);
    expect(out).toEqual([b]);
  });

  it("classification 'ALL' is a pass-through", () => {
    const a = event({ classification: "PRODUCTIVE" });
    const b = event({ classification: "UNPRODUCTIVE" });
    const out = applyFilters([a, b], { range: "today", classification: "ALL" }, now);
    expect(out).toHaveLength(2);
  });

  it("search matches page title (case-insensitive)", () => {
    const a = event({ page_title: "ARIMA homework" });
    const b = event({ page_title: "TikTok feed" });
    const out = applyFilters([a, b], { range: "today", search: "arima" }, now);
    expect(out).toEqual([a]);
  });

  it("search matches hostname", () => {
    const a = event({ url: "https://github.com/foo" });
    const b = event({ url: "https://news.ycombinator.com" });
    const out = applyFilters([a, b], { range: "today", search: "github" }, now);
    expect(out).toEqual([a]);
  });

  it("returns [] when nothing matches", () => {
    const out = applyFilters([event()], { range: "today", search: "no such thing" }, now);
    expect(out).toEqual([]);
  });

  it("ignores events with unparseable timestamps", () => {
    const bad = event({ timestamp: "not-a-date" });
    const ok = event();
    const out = applyFilters([bad, ok], { range: "today" }, now);
    expect(out).toEqual([ok]);
  });
});

describe("formatRowTime", () => {
  it("returns '' for empty input", () => {
    expect(formatRowTime("")).toBe("");
    expect(formatRowTime(null)).toBe("");
  });

  it("renders time-only for same-day events", () => {
    const now = new Date(2026, 4, 17, 15, 0, 0).getTime();
    const sameDay = new Date(2026, 4, 17, 10, 42, 0).toISOString();
    const out = formatRowTime(sameDay, now);
    // Locale-dependent but should NOT contain "May" because it's the
    // same calendar day.
    expect(out).not.toMatch(/May/);
    expect(out).toMatch(/10/);
  });

  it("includes a date for older events", () => {
    const now = new Date(2026, 4, 17, 15, 0, 0).getTime();
    const older = new Date(2026, 4, 12, 10, 42, 0).toISOString();
    const out = formatRowTime(older, now);
    // Contains a comma between the date piece and the time piece.
    expect(out).toMatch(/,/);
  });
});
