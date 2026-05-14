import { describe, expect, it } from "vitest";

import { buildMatcher, MAX_MATCHER_VARIANTS } from "../lib/glossary.js";

// Tests cover the lib/glossary.js `buildMatcher` (the source of truth).
// The content script (extension/content/glossary_popup.js) carries an
// inline mirror of the same function — if these tests pass but the
// content-script behavior diverges, check the two copies are in sync.

function _entry(over) {
  return {
    term: "x",
    definition: "d",
    example: null,
    synonyms: [],
    source_url: "",
    source_title: "",
    captured_at: "2026-05-13T10:00:00Z",
    source: "manual",
    manually_edited: false,
    ...over,
  };
}

// Helper — runs the matcher's regex over `text` and returns a list
// of `{ stem, full, canonical }` records the highlighter would emit.
// Mirrors what the content script's `_wrapMatchesInTextNode` does:
// `m[1]` is the stem, `m[0]` is the visible match, lookup gives the
// canonical entry term.
function _matches(matcher, text) {
  if (!matcher) return [];
  const out = [];
  matcher.regex.lastIndex = 0;
  let m;
  while ((m = matcher.regex.exec(text)) !== null) {
    const stem = m[1].toLowerCase();
    out.push({
      stem,
      full: m[0],
      canonical: matcher.lookup.get(stem) || stem,
    });
    if (matcher.regex.lastIndex === m.index) matcher.regex.lastIndex += 1;
  }
  return out;
}

// =============================================================================
// Suffix matching (Layer 1)
// =============================================================================

describe("buildMatcher — suffix matching", () => {
  it("saved 'LUT' matches 'LUTs'; canonical resolves to LUT", () => {
    const m = buildMatcher([_entry({ term: "LUT" })]);
    const hits = _matches(m, "Pure LUTs can build anything.");
    expect(hits).toHaveLength(1);
    expect(hits[0].full).toBe("LUTs");
    expect(hits[0].stem).toBe("lut");
    expect(hits[0].canonical).toBe("lut");
  });

  it("saved 'filter' matches 'filtering' AND 'filtered' on the same text", () => {
    const m = buildMatcher([_entry({ term: "filter" })]);
    const hits = _matches(m, "We filtered the signal then kept filtering.");
    expect(hits.map((h) => h.full)).toEqual(["filtered", "filtering"]);
    for (const h of hits) {
      expect(h.canonical).toBe("filter");
    }
  });

  it("'fit' does NOT match 'fitting' — doubled-consonant orthography is out of scope", () => {
    // The naive suffix list is a literal concatenation. English drops
    // a final 'e' (move→moving) and doubles a final consonant
    // (fit→fitting / run→running) before -ing/-ed; we don't model
    // either, so "fit" matches "fits" / "fitted" but not "fitting".
    // That's an acceptable scope limit for v1 — a proper stemmer is
    // out of scope per the spec.
    const m = buildMatcher([_entry({ term: "fit" })]);
    const hits = _matches(m, "Try fitting a model.");
    expect(hits).toEqual([]);
    // Forms that DO follow naive concat still match.
    const hits2 = _matches(m, "The model fits well.");
    expect(hits2.map((h) => h.full)).toEqual(["fits"]);
    expect(hits2[0].canonical).toBe("fit");
  });

  it("acceptable false-positive: saved 'set' matches 'sets' even in unrelated contexts", () => {
    // The tooltip surfaces the saved 'set' definition in any "sets"
    // occurrence, even mid-sentence noun usage. That's the trade-off
    // for Layer 1's coverage — documented expected behavior.
    const m = buildMatcher([_entry({ term: "set" })]);
    const hits = _matches(m, "Pass two sets of unit tests to the runner.");
    expect(hits).toHaveLength(1);
    expect(hits[0].full).toBe("sets");
    expect(hits[0].canonical).toBe("set");
  });

  it("preserves visible casing while resolving to lowercased canonical", () => {
    const m = buildMatcher([_entry({ term: "FIR" })]);
    const hits = _matches(m, "Use a FIR filter; the FIRs are linear-phase.");
    expect(hits.map((h) => h.full)).toEqual(["FIR", "FIRs"]);
    for (const h of hits) expect(h.canonical).toBe("fir");
  });

  it("does not match a saved term inside a longer word (word boundary)", () => {
    const m = buildMatcher([_entry({ term: "FIR" })]);
    const hits = _matches(m, "FIRMWARE updates apply at boot.");
    // FIRMWARE should not produce a "FIRM" hit either. The suffix
    // group covers s/es/ed/ing/er/ers/'s — none of those join into
    // "FIRMWARE", so the \b at the end fails.
    expect(hits).toEqual([]);
  });
});

// =============================================================================
// Synonym matching (Layer 2)
// =============================================================================

describe("buildMatcher — synonym matching", () => {
  it("saved synonyms match; lookup resolves them to the canonical term", () => {
    const m = buildMatcher([
      _entry({
        term: "Finite Impulse Response",
        synonyms: ["FIR", "FIR filter"],
      }),
    ]);
    const hits = _matches(m, "Use a FIR for linear-phase smoothing.");
    expect(hits).toHaveLength(1);
    expect(hits[0].full).toBe("FIR");
    expect(hits[0].canonical).toBe("finite impulse response");
  });

  it("canonical text still matches itself when synonyms are present", () => {
    const m = buildMatcher([
      _entry({ term: "Finite Impulse Response", synonyms: ["FIR"] }),
    ]);
    const hits = _matches(
      m,
      "The Finite Impulse Response derivation is in section 3.",
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].full).toBe("Finite Impulse Response");
    expect(hits[0].canonical).toBe("finite impulse response");
  });

  it("longer synonym wins over shorter when both exist", () => {
    // Both "FIR filter" and "FIR" are in the variant set; alternation
    // is left-to-right and longest-first sort puts "FIR filter" first.
    const m = buildMatcher([
      _entry({
        term: "Finite Impulse Response",
        synonyms: ["FIR", "FIR filter"],
      }),
    ]);
    const hits = _matches(m, "Apply the FIR filter to the input.");
    expect(hits).toHaveLength(1);
    expect(hits[0].full).toBe("FIR filter");
    expect(hits[0].canonical).toBe("finite impulse response");
  });

  it("canonical wins on a collision between one entry's term and another's synonym", () => {
    // Entry A's canonical "FIR" should resolve to itself, even if
    // Entry B claims "FIR" as a synonym — A is the saved entry.
    const m = buildMatcher([
      _entry({ term: "FIR", definition: "Finite impulse response filter." }),
      _entry({
        term: "Finite Impulse Response",
        synonyms: ["FIR"],
      }),
    ]);
    const fir = m.lookup.get("fir");
    expect(fir).toBe("fir");
  });
});

// =============================================================================
// Defensive (Layer 3)
// =============================================================================

describe("buildMatcher — defensive guards", () => {
  it("empty entries → null (no regex to run)", () => {
    expect(buildMatcher([])).toBeNull();
    expect(buildMatcher(null)).toBeNull();
    expect(buildMatcher(undefined)).toBeNull();
  });

  it("entry with empty term contributes nothing", () => {
    const m = buildMatcher([
      _entry({ term: "" }),
      _entry({ term: "   " }),
    ]);
    expect(m).toBeNull();
  });

  it("synonyms with empty / whitespace-only strings are dropped silently", () => {
    const m = buildMatcher([
      _entry({ term: "FIR", synonyms: ["", "  ", "FIR-filter"] }),
    ]);
    expect(m).not.toBeNull();
    // Only "fir" (canonical) and "fir-filter" (the one usable synonym)
    // should be in the lookup map.
    expect(Array.from(m.lookup.keys()).sort()).toEqual(["fir", "fir-filter"]);
  });

  it("dedupes identical synonyms across entries (canonical priority preserved)", () => {
    const m = buildMatcher([
      _entry({ term: "filter" }),
      _entry({ term: "FIR", synonyms: ["filter"] }),
    ]);
    // "filter" is one entry's canonical AND another's synonym — the
    // canonical wins per pass-1-then-pass-2 ordering.
    expect(m.lookup.get("filter")).toBe("filter");
    // FIR is still its own canonical.
    expect(m.lookup.get("fir")).toBe("fir");
  });

  it("variant cap is respected — matcher stops adding past MAX_MATCHER_VARIANTS", () => {
    // Build a synthetic entry list with many synonyms to push past
    // the cap. We don't generate the full 5,000 in tests for speed —
    // instead we drop the cap by lowering it indirectly: every
    // variant counts, so 1 entry with N synonyms = N+1 variants.
    const synonyms = [];
    for (let i = 0; i < MAX_MATCHER_VARIANTS + 50; i++) {
      synonyms.push(`syn${i}`);
    }
    const m = buildMatcher([_entry({ term: "anchor", synonyms })]);
    expect(m.variantCount).toBe(MAX_MATCHER_VARIANTS);
  });

  it("regex source size stays linear in the variant count", () => {
    // A few-thousand-variant matcher should still produce a regex
    // whose source length is roughly proportional to the sum of
    // variant lengths — guard against any future quadratic blowup
    // (e.g., accidentally re-escaping in a nested loop).
    const synonyms = [];
    for (let i = 0; i < 1000; i++) synonyms.push(`s${i}`);
    const m = buildMatcher([_entry({ term: "anchor", synonyms })]);
    // Each "sN" is 2-4 chars; source overhead per variant is bounded
    // by ~5 chars (the variant + the "|" separator). 1000 variants ≈
    // 5 KB. Cap the assertion at 30 KB to leave plenty of slack.
    expect(m.regex.source.length).toBeLessThan(30_000);
  });
});
