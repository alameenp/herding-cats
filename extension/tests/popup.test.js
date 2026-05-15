import { beforeEach, describe, expect, it } from "vitest";

import {
  goalReviewClearAll,
  goalReviewSnooze,
  shouldRenderGoalReviewCard,
  todayLocal,
} from "../lib/goal-review.js";
import { Storage } from "../lib/storage.js";

// Minimal in-memory shim that mimics chrome.storage.local — same shape
// the other test files use. Local copy keeps this self-contained.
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

// ---------------------------------------------------------------------------
// shouldRenderGoalReviewCard — pure decision helper. The DOM render in
// popup.js delegates to this; covering it directly pins the contract.
// ---------------------------------------------------------------------------

describe("shouldRenderGoalReviewCard", () => {
  it("returns false when there are no completed goals", () => {
    expect(
      shouldRenderGoalReviewCard({ lastGoalReviewDate: null }, 0, "2026-05-14"),
    ).toBe(false);
  });

  it("returns false when lastGoalReviewDate equals today", () => {
    expect(
      shouldRenderGoalReviewCard(
        { lastGoalReviewDate: "2026-05-14" },
        3,
        "2026-05-14",
      ),
    ).toBe(false);
  });

  it("returns true when lastGoalReviewDate is null and >0 completed goals exist", () => {
    expect(
      shouldRenderGoalReviewCard({ lastGoalReviewDate: null }, 1, "2026-05-14"),
    ).toBe(true);
  });

  it("returns true when lastGoalReviewDate is yesterday and >0 completed goals exist", () => {
    expect(
      shouldRenderGoalReviewCard(
        { lastGoalReviewDate: "2026-05-13" },
        2,
        "2026-05-14",
      ),
    ).toBe(true);
  });

  it("returns true when lastGoalReviewDate is much older", () => {
    // Strict YYYY-MM-DD inequality — a stamp from days/weeks ago should
    // still trigger the card today.
    expect(
      shouldRenderGoalReviewCard(
        { lastGoalReviewDate: "2026-04-01" },
        1,
        "2026-05-14",
      ),
    ).toBe(true);
  });

  it("treats a settings object without lastGoalReviewDate the same as null", () => {
    // Defensive: settings written before this PR shipped won't have
    // the field at all. The card should still render on the first
    // post-merge popup open if completed goals are present.
    expect(shouldRenderGoalReviewCard({}, 2, "2026-05-14")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// goalReviewClearAll / goalReviewSnooze — side-effect helpers.
// ---------------------------------------------------------------------------

describe("morning review actions", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("Clear all deletes all completed goals AND stamps lastGoalReviewDate", async () => {
    await storage.setGoals([
      { id: "a", text: "Active goal", createdAt: "2026-05-10T10:00:00Z", completedAt: null },
      { id: "b", text: "Done one", createdAt: "2026-05-09T09:00:00Z", completedAt: "2026-05-13T18:00:00Z" },
      { id: "c", text: "Done two", createdAt: "2026-05-08T08:00:00Z", completedAt: "2026-05-13T17:00:00Z" },
    ]);

    await goalReviewClearAll(storage, "2026-05-14");

    const remaining = await storage.getGoals();
    expect(remaining.map((g) => g.id)).toEqual(["a"]);
    const settings = await storage.getSettings();
    expect(settings.lastGoalReviewDate).toBe("2026-05-14");
  });

  it("Remind tomorrow stamps lastGoalReviewDate WITHOUT deleting anything", async () => {
    await storage.setGoals([
      { id: "a", text: "Active", createdAt: "2026-05-10T10:00:00Z", completedAt: null },
      { id: "b", text: "Done", createdAt: "2026-05-09T09:00:00Z", completedAt: "2026-05-13T18:00:00Z" },
    ]);

    await goalReviewSnooze(storage, "2026-05-14");

    const remaining = await storage.getGoals();
    expect(remaining.map((g) => g.id)).toEqual(["a", "b"]);
    const settings = await storage.getSettings();
    expect(settings.lastGoalReviewDate).toBe("2026-05-14");
  });

  it("after Snooze, shouldRenderGoalReviewCard returns false for today", async () => {
    await storage.setGoals([
      { id: "b", text: "Done", createdAt: "2026-05-09T09:00:00Z", completedAt: "2026-05-13T18:00:00Z" },
    ]);
    await goalReviewSnooze(storage, "2026-05-14");

    const settings = await storage.getSettings();
    const completed = await storage.getCompletedGoals();
    expect(
      shouldRenderGoalReviewCard(settings, completed.length, "2026-05-14"),
    ).toBe(false);
    // ...but tomorrow it should fire again.
    expect(
      shouldRenderGoalReviewCard(settings, completed.length, "2026-05-15"),
    ).toBe(true);
  });
});
