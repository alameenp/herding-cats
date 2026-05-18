import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chartPalette, refreshGoalCapReminder } from "../options/options.js";

// =============================================================================
// chartPalette() — resolves the 4 chart colors from brand.css custom
// properties, falling back to the CATEGORY_COLORS literals when
// getComputedStyle is unavailable (Node test env doesn't define it).
// =============================================================================

describe("chartPalette", () => {
  const originalDocument = globalThis.document;
  const originalGetComputedStyle = globalThis.getComputedStyle;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalGetComputedStyle === undefined) {
      delete globalThis.getComputedStyle;
    } else {
      globalThis.getComputedStyle = originalGetComputedStyle;
    }
  });

  it("returns 4 hex strings when getComputedStyle is not available (Node fallback)", () => {
    delete globalThis.document;
    delete globalThis.getComputedStyle;
    const p = chartPalette();
    expect(Object.keys(p).sort()).toEqual(["azure", "clay", "mist", "sage"]);
    for (const v of Object.values(p)) {
      expect(typeof v).toBe("string");
      expect(v).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });

  it("falls back to brand.css-mirrored hexes (sage/mist/clay/azure), not orange", () => {
    delete globalThis.document;
    delete globalThis.getComputedStyle;
    const p = chartPalette();
    expect(p.sage.toUpperCase()).toBe("#93B5A8");
    expect(p.mist.toUpperCase()).toBe("#B5A8B8");
    expect(p.clay.toUpperCase()).toBe("#C5708B");
    expect(p.azure.toUpperCase()).toBe("#8FA5C8");
  });

  it("none of the four palette members are the legacy orange #C68B4F", () => {
    delete globalThis.document;
    delete globalThis.getComputedStyle;
    const p = chartPalette();
    for (const v of Object.values(p)) {
      expect(v.toUpperCase()).not.toBe("#C68B4F");
    }
  });

  it("reads from CSS custom properties when getComputedStyle is provided", () => {
    const stub = {
      getPropertyValue: (token) => {
        const map = {
          "--sage": " #112233 ",
          "--mist": " #445566 ",
          "--clay": " #778899 ",
          "--azure": " #aabbcc ",
        };
        return map[token] || "";
      },
    };
    globalThis.document = { documentElement: {} };
    globalThis.getComputedStyle = () => stub;
    const p = chartPalette();
    expect(p.sage).toBe("#112233");
    expect(p.mist).toBe("#445566");
    expect(p.clay).toBe("#778899");
    expect(p.azure).toBe("#aabbcc");
  });
});

// =============================================================================
// refreshGoalCapReminder(goals) — toggles `hidden` on #goalCapReminder
// based on the count of active (uncompleted) goals.
// =============================================================================

describe("refreshGoalCapReminder", () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
  });

  function withBanner(initialHidden = true) {
    const banner = { hidden: initialHidden };
    globalThis.document = {
      getElementById: (id) => (id === "goalCapReminder" ? banner : null),
    };
    return banner;
  }

  it("hides the banner when active goal count < 5", () => {
    const banner = withBanner(false);
    refreshGoalCapReminder([
      { completedAt: null },
      { completedAt: null },
      { completedAt: 123 },
    ]);
    expect(banner.hidden).toBe(true);
  });

  it("shows the banner when active goal count >= 5", () => {
    const banner = withBanner(true);
    refreshGoalCapReminder([
      { completedAt: null },
      { completedAt: null },
      { completedAt: null },
      { completedAt: null },
      { completedAt: null },
    ]);
    expect(banner.hidden).toBe(false);
  });

  it("shows the banner with 6 active and ignores completed", () => {
    const banner = withBanner(true);
    refreshGoalCapReminder([
      { completedAt: null },
      { completedAt: null },
      { completedAt: null },
      { completedAt: null },
      { completedAt: null },
      { completedAt: null },
      { completedAt: 1 },
      { completedAt: 1 },
    ]);
    expect(banner.hidden).toBe(false);
  });

  it("no-ops when the banner element is missing", () => {
    globalThis.document = { getElementById: () => null };
    expect(() => refreshGoalCapReminder([{ completedAt: null }])).not.toThrow();
  });

  it("handles an empty goals list", () => {
    const banner = withBanner(false);
    refreshGoalCapReminder([]);
    expect(banner.hidden).toBe(true);
  });
});
