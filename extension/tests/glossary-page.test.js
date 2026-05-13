import { describe, expect, it } from "vitest";

import {
  filterEntries,
  formatRelativeDate,
  groupByLetter,
  letterBucket,
  truncate,
} from "../glossary/glossary.js";

// Minimal entry factory — matches GlossaryStore's persisted shape.
function _entry(term, over = {}) {
  return {
    term,
    definition: `def for ${term}`,
    example: `example using ${term}`,
    synonyms: [],
    source_url: `https://example.com/${term.toLowerCase()}`,
    source_title: `${term} page`,
    captured_at: "2026-05-12T10:00:00Z",
    source: "manual",
    manually_edited: false,
    ...over,
  };
}

describe("letterBucket", () => {
  it("uppercases the first alphabetic char", () => {
    expect(letterBucket("FIR")).toBe("F");
    expect(letterBucket("fir")).toBe("F");
    expect(letterBucket("Spline")).toBe("S");
  });

  it("non-letter first chars collapse to #", () => {
    expect(letterBucket("100GbE")).toBe("#");
    expect(letterBucket("3D")).toBe("#");
    expect(letterBucket("@home")).toBe("#");
  });

  it("empty / null is # (defensive)", () => {
    expect(letterBucket("")).toBe("#");
    expect(letterBucket(null)).toBe("#");
    expect(letterBucket("   ")).toBe("#");
  });
});

describe("groupByLetter", () => {
  it("groups by first letter, sorts within group, alphabetises sections", () => {
    const list = [
      _entry("FFT"),
      _entry("ARIMA"),
      _entry("FIR"),
      _entry("Bessel"),
    ];
    const out = groupByLetter(list);
    expect(out.map((g) => g.letter)).toEqual(["A", "B", "F"]);
    expect(out[2].entries.map((e) => e.term)).toEqual(["FFT", "FIR"]);
  });

  it("'#' bucket sorts last so the alphabet stays left-to-right", () => {
    const list = [
      _entry("ARIMA"),
      _entry("123Spline"),
      _entry("Bessel"),
    ];
    const out = groupByLetter(list);
    expect(out.map((g) => g.letter)).toEqual(["A", "B", "#"]);
  });

  it("within-group sort is case-insensitive", () => {
    const list = [_entry("dropout"), _entry("DSP"), _entry("decoder")];
    const out = groupByLetter(list);
    expect(out[0].entries.map((e) => e.term)).toEqual([
      "decoder",
      "dropout",
      "DSP",
    ]);
  });

  it("handles null/empty/missing-term entries without crashing", () => {
    const list = [_entry("ARIMA"), null, { term: "" }, _entry("Bessel")];
    const out = groupByLetter(list);
    expect(out.map((g) => g.letter)).toEqual(["A", "B"]);
  });

  it("empty input returns []", () => {
    expect(groupByLetter([])).toEqual([]);
    expect(groupByLetter(null)).toEqual([]);
  });
});

describe("filterEntries", () => {
  const list = [
    _entry("FIR", { definition: "Finite impulse response filter." }),
    _entry("IIR", { definition: "Infinite impulse response." }),
    _entry("Spline", { definition: "Smooth piecewise polynomial." }),
  ];

  it("returns the input untouched on empty query", () => {
    expect(filterEntries(list, "")).toEqual(list);
    expect(filterEntries(list, "   ")).toEqual(list);
    expect(filterEntries(list, null)).toEqual(list);
  });

  it("case-insensitive substring match on the term", () => {
    const r = filterEntries(list, "fir");
    expect(r.map((e) => e.term)).toEqual(["FIR"]);
  });

  it("matches against the definition body too", () => {
    const r = filterEntries(list, "piecewise");
    expect(r.map((e) => e.term)).toEqual(["Spline"]);
  });

  it("matches against the example body too", () => {
    const list2 = [
      _entry("ARIMA", { example: "monthly sales forecast" }),
      _entry("MA", { example: "moving average" }),
    ];
    const r = filterEntries(list2, "monthly");
    expect(r.map((e) => e.term)).toEqual(["ARIMA"]);
  });

  it("empty result when nothing matches", () => {
    expect(filterEntries(list, "nope-zzzz")).toEqual([]);
  });
});

describe("formatRelativeDate", () => {
  const NOW = Date.parse("2026-05-12T12:00:00Z");

  it("just-now bucket for <60s ago", () => {
    const t = new Date(NOW - 30 * 1000).toISOString();
    expect(formatRelativeDate(t, NOW)).toBe("just now");
  });

  it("minutes bucket — pluralisation handled", () => {
    expect(formatRelativeDate(new Date(NOW - 60_000).toISOString(), NOW)).toBe(
      "1 minute ago",
    );
    expect(formatRelativeDate(new Date(NOW - 5 * 60_000).toISOString(), NOW)).toBe(
      "5 minutes ago",
    );
  });

  it("hours / days buckets up to a week", () => {
    expect(
      formatRelativeDate(new Date(NOW - 2 * 3600_000).toISOString(), NOW),
    ).toBe("2 hours ago");
    expect(
      formatRelativeDate(new Date(NOW - 3 * 86_400_000).toISOString(), NOW),
    ).toBe("3 days ago");
  });

  it("absolute date for > 1 week ago", () => {
    const t = new Date(NOW - 30 * 86_400_000).toISOString();
    const r = formatRelativeDate(t, NOW);
    // Locale-dependent; just check it's not a "X ago" string.
    expect(r).not.toMatch(/ago/);
    // Whatever the locale, the year should be present somewhere.
    expect(r).toMatch(/2026/);
  });

  it("falls back to the input on unparseable strings", () => {
    expect(formatRelativeDate("not a date", NOW)).toBe("not a date");
    expect(formatRelativeDate(null, NOW)).toBe("");
  });
});

describe("truncate", () => {
  it("returns the input untouched when shorter than max", () => {
    expect(truncate("hi", 10)).toBe("hi");
  });

  it("appends a single-char ellipsis at the cutoff", () => {
    expect(truncate("hello world", 6)).toBe("hello…");
  });

  it("handles null/empty without crashing", () => {
    expect(truncate(null, 5)).toBe("");
    expect(truncate("", 5)).toBe("");
  });
});
