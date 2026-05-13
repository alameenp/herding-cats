import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  IDLE_AFTER_SAVED_MS,
  IDLE_LABEL,
  makeAutosaveIndicator,
  makeDebouncedSaver,
  validateBackendUrl,
} from "../options/options.js";

// =============================================================================
// validateBackendUrl
// =============================================================================

describe("validateBackendUrl", () => {
  it("empty string is OK — falls back to DEFAULT_BACKEND_URL downstream", () => {
    expect(validateBackendUrl("")).toEqual({ ok: true, value: "" });
    expect(validateBackendUrl("   ")).toEqual({ ok: true, value: "" });
    expect(validateBackendUrl(null)).toEqual({ ok: true, value: "" });
  });

  it("accepts http and https URLs", () => {
    expect(validateBackendUrl("https://example.com/api")).toEqual({
      ok: true,
      value: "https://example.com/api",
    });
    expect(validateBackendUrl("http://localhost:8000")).toEqual({
      ok: true,
      value: "http://localhost:8000",
    });
  });

  it("rejects URLs without an http/https scheme", () => {
    const r = validateBackendUrl("ftp://example.com");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/http/i);
  });

  it("rejects garbage strings", () => {
    expect(validateBackendUrl("not a url").ok).toBe(false);
    expect(validateBackendUrl("://broken").ok).toBe(false);
  });

  it("trims surrounding whitespace before validating", () => {
    expect(validateBackendUrl("  https://example.com  ")).toEqual({
      ok: true,
      value: "https://example.com",
    });
  });
});

// =============================================================================
// makeDebouncedSaver — uses fake timers so we can poke the schedule
// directly rather than wall-clock waiting.
// =============================================================================

describe("makeDebouncedSaver", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires the wrapped fn once after the delay window settles", () => {
    const fn = vi.fn();
    const s = makeDebouncedSaver(fn, 500);
    s.schedule();
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(499);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a second schedule inside the window resets the timer (coalesces)", () => {
    const fn = vi.fn();
    const s = makeDebouncedSaver(fn, 500);
    s.schedule();
    vi.advanceTimersByTime(300);
    s.schedule(); // reset
    vi.advanceTimersByTime(300);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("flush() runs immediately and cancels any pending schedule", () => {
    const fn = vi.fn();
    const s = makeDebouncedSaver(fn, 500);
    s.schedule();
    s.flush();
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    // The previously scheduled timer was cancelled by flush — no
    // duplicate fire.
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("cancel() drops a pending call without firing it", () => {
    const fn = vi.fn();
    const s = makeDebouncedSaver(fn, 500);
    s.schedule();
    s.cancel();
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
  });
});

// =============================================================================
// makeAutosaveIndicator — state-machine driver. Use a minimal DOM-ish
// stub so vitest's node env can exercise it.
// =============================================================================

function _fakeIndicatorEl() {
  return {
    textContent: "",
    _classes: new Set(),
    classList: {
      add(...cs) {
        for (const c of cs) {
          // Spec semantics — `add` with multiple args.
          this._set.add(c);
        }
      },
      remove(...cs) {
        for (const c of cs) this._set.delete(c);
      },
      contains(c) {
        return this._set.has(c);
      },
    },
  };
  // (classList wires up below — couldn't reference _classes inside literal)
}

// Helper: makes a real-ish indicator stub with classList bound to a
// Set so .contains() works after add/remove.
function _stubEl() {
  const set = new Set();
  return {
    textContent: "",
    classList: {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      contains: (c) => set.has(c),
    },
    _classes: set,
  };
}

describe("makeAutosaveIndicator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("idle paints the default 'All changes saved' label", () => {
    const el = _stubEl();
    const ind = makeAutosaveIndicator(el);
    ind.set("idle");
    expect(el.textContent).toBe(IDLE_LABEL);
    expect(el._classes.has("saving")).toBe(false);
    expect(el._classes.has("saved")).toBe(false);
    expect(el._classes.has("error")).toBe(false);
  });

  it("saving → saved transitions, saved fades back to idle after IDLE_AFTER_SAVED_MS", () => {
    const el = _stubEl();
    const ind = makeAutosaveIndicator(el);

    ind.set("saving");
    expect(el.textContent).toBe("Saving…");
    expect(el._classes.has("saving")).toBe(true);

    ind.set("saved");
    expect(el.textContent).toBe("Saved ✓");
    expect(el._classes.has("saved")).toBe(true);
    expect(el._classes.has("saving")).toBe(false);
    expect(ind._hasPendingFade()).toBe(true);

    vi.advanceTimersByTime(IDLE_AFTER_SAVED_MS - 1);
    expect(el.textContent).toBe("Saved ✓"); // hasn't faded yet
    vi.advanceTimersByTime(1);
    expect(el.textContent).toBe(IDLE_LABEL);
    expect(el._classes.has("saved")).toBe(false);
    expect(ind._hasPendingFade()).toBe(false);
  });

  it("error state persists with the supplied message and clears prior class state", () => {
    const el = _stubEl();
    const ind = makeAutosaveIndicator(el);
    ind.set("saving");
    ind.set("error", "Couldn't save (invalid URL)");
    expect(el.textContent).toBe("Couldn't save (invalid URL)");
    expect(el._classes.has("error")).toBe(true);
    expect(el._classes.has("saving")).toBe(false);

    // Stays on error — does NOT auto-fade to idle.
    vi.advanceTimersByTime(IDLE_AFTER_SAVED_MS * 2);
    expect(el.textContent).toBe("Couldn't save (invalid URL)");
    expect(el._classes.has("error")).toBe(true);
  });

  it("a fresh save after error clears the error and lands on saved", () => {
    const el = _stubEl();
    const ind = makeAutosaveIndicator(el);
    ind.set("error", "bad");
    expect(el._classes.has("error")).toBe(true);

    ind.set("saving");
    expect(el._classes.has("error")).toBe(false);

    ind.set("saved");
    expect(el._classes.has("saved")).toBe(true);
    expect(el._classes.has("error")).toBe(false);
  });

  it("a new set() while a fade is pending cancels the fade", () => {
    const el = _stubEl();
    const ind = makeAutosaveIndicator(el);
    ind.set("saved");
    expect(ind._hasPendingFade()).toBe(true);

    ind.set("saving");
    expect(ind._hasPendingFade()).toBe(false);
    // Original fade would have flipped to idle here if it hadn't been
    // cancelled — confirm the "Saving…" label sticks.
    vi.advanceTimersByTime(IDLE_AFTER_SAVED_MS * 2);
    expect(el.textContent).toBe("Saving…");
  });

  it("works without a real element (defensive — no DOM available)", () => {
    const ind = makeAutosaveIndicator(null);
    expect(() => ind.set("saving")).not.toThrow();
    expect(() => ind.set("saved")).not.toThrow();
  });
});
