import { describe, expect, it } from "vitest";

import { tooltipDescriptor } from "../lib/glossary.js";

// Tests cover the lib/glossary.js `tooltipDescriptor` (the source of
// truth). The content script (extension/content/glossary_popup.js)
// carries an inline mirror of the same function — if these tests
// pass but the rendered tooltip looks wrong, check the two copies
// haven't drifted.
//
// We deliberately don't test the DOM rendering itself: vitest's
// node env doesn't ship jsdom and the popup IIFE can't be imported.
// Splitting the shape decisions (badge visibility, source link
// fallback) into this descriptor keeps the load-bearing logic
// covered without that dependency.

function _entry(over = {}) {
  return {
    term: "FIR",
    definition: "Finite Impulse Response — a digital filter type.",
    example: null,
    synonyms: [],
    source_url: "https://example.com/dsp",
    source_title: "DSP basics",
    captured_at: "2026-05-13T10:00:00Z",
    source: "manual",
    manually_edited: false,
    ...over,
  };
}

describe("tooltipDescriptor — AI badge visibility", () => {
  it("source === 'ai' → badge.visible true with label 'AI'", () => {
    const d = tooltipDescriptor(_entry({ source: "ai" }));
    expect(d.badge.visible).toBe(true);
    expect(d.badge.label).toBe("AI");
  });

  it("source === 'manual' → badge.visible false; label is null", () => {
    const d = tooltipDescriptor(_entry({ source: "manual" }));
    expect(d.badge.visible).toBe(false);
    expect(d.badge.label).toBeNull();
  });

  it("missing source field → badge hidden (defensive)", () => {
    const d = tooltipDescriptor(_entry({ source: undefined }));
    expect(d.badge.visible).toBe(false);
  });

  it("unknown source string → badge hidden (only 'ai' surfaces it)", () => {
    const d = tooltipDescriptor(_entry({ source: "imported" }));
    expect(d.badge.visible).toBe(false);
  });
});

describe("tooltipDescriptor — source pill", () => {
  it("source_url present → returns { href, label } with the source title", () => {
    const d = tooltipDescriptor(
      _entry({
        source_url: "https://en.wikipedia.org/wiki/FIR",
        source_title: "FIR — Wikipedia",
      }),
    );
    expect(d.source).toEqual({
      href: "https://en.wikipedia.org/wiki/FIR",
      label: "FIR — Wikipedia",
    });
  });

  it("falls back to the URL hostname when source_title is empty", () => {
    const d = tooltipDescriptor(
      _entry({
        source_url: "https://en.wikipedia.org/wiki/FIR",
        source_title: "",
      }),
    );
    expect(d.source.label).toBe("en.wikipedia.org");
  });

  it("falls back to literal 'source' when both title and URL parsing fail", () => {
    const d = tooltipDescriptor(
      _entry({
        source_url: "not-a-url",
        source_title: "",
      }),
    );
    // Hostname parse fails; label degrades but the link still works.
    expect(d.source.href).toBe("not-a-url");
    expect(d.source.label).toBe("source");
  });

  it("source_url empty / missing → source is null (no pill rendered)", () => {
    const d1 = tooltipDescriptor(_entry({ source_url: "" }));
    const d2 = tooltipDescriptor(_entry({ source_url: undefined }));
    expect(d1.source).toBeNull();
    expect(d2.source).toBeNull();
  });

  it("trims whitespace-only source_url to empty (treated as missing)", () => {
    const d = tooltipDescriptor(_entry({ source_url: "   " }));
    expect(d.source).toBeNull();
  });
});

describe("tooltipDescriptor — defensive shape", () => {
  it("null/undefined entry doesn't throw; returns a safe empty descriptor", () => {
    for (const bad of [null, undefined, "string", 42]) {
      const d = tooltipDescriptor(bad);
      expect(d.term).toBe("");
      expect(d.definition).toBe("");
      expect(d.badge.visible).toBe(false);
      expect(d.source).toBeNull();
      expect(d.openLabel).toBe("Open card →");
    }
  });

  it("preserves the user's original term casing for display", () => {
    const d = tooltipDescriptor(_entry({ term: "Finite Impulse Response" }));
    expect(d.term).toBe("Finite Impulse Response");
  });

  it("trims whitespace around term and definition without lowercasing", () => {
    const d = tooltipDescriptor(
      _entry({ term: "  FIR  ", definition: "  defn  " }),
    );
    expect(d.term).toBe("FIR");
    expect(d.definition).toBe("defn");
  });
});
