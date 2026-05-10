import { describe, it, expect, vi } from "vitest";

import { IDLE_THRESHOLD_S } from "../lib/config.js";
import { isUserActive, setupIdleListener } from "../lib/idle.js";

// Build a chrome.idle stub that drives queryState's callback with the
// supplied state and records what threshold was passed in.
function fakeIdle(state) {
  const calls = { queryState: [], setDetectionInterval: [], listeners: [] };
  return {
    queryState: vi.fn((threshold, cb) => {
      calls.queryState.push(threshold);
      cb(state);
    }),
    setDetectionInterval: vi.fn((s) => {
      calls.setDetectionInterval.push(s);
    }),
    onStateChanged: {
      addListener: vi.fn((fn) => {
        calls.listeners.push(fn);
      }),
    },
    _calls: calls,
  };
}

describe("isUserActive", () => {
  it("returns true when chrome.idle reports 'active'", async () => {
    const idle = fakeIdle("active");
    await expect(isUserActive({ idle })).resolves.toBe(true);
    // Threshold is the configured constant, not a hardcoded literal.
    expect(idle.queryState).toHaveBeenCalledTimes(1);
    expect(idle._calls.queryState[0]).toBe(IDLE_THRESHOLD_S);
  });

  it("returns false for 'idle'", async () => {
    const idle = fakeIdle("idle");
    await expect(isUserActive({ idle })).resolves.toBe(false);
  });

  it("returns false for 'locked'", async () => {
    const idle = fakeIdle("locked");
    await expect(isUserActive({ idle })).resolves.toBe(false);
  });

  it("defaults to active when chrome.idle is missing (graceful degrade)", async () => {
    // Pass no deps and no chrome global — the wrapper should resolve true
    // rather than block the nudge path forever.
    await expect(isUserActive({ idle: null })).resolves.toBe(true);
    await expect(isUserActive({ idle: {} })).resolves.toBe(true);
  });
});

describe("setupIdleListener", () => {
  it("registers the callback and is invoked on state change", () => {
    const idle = fakeIdle("active");
    const cb = vi.fn();
    setupIdleListener(cb, { idle });

    expect(idle.onStateChanged.addListener).toHaveBeenCalledTimes(1);
    expect(idle.setDetectionInterval).toHaveBeenCalledWith(IDLE_THRESHOLD_S);

    // Simulate Chrome firing the listener.
    idle._calls.listeners[0]("idle");
    expect(cb).toHaveBeenCalledWith("idle");
  });

  it("is a no-op when chrome.idle is missing", () => {
    // Should not throw; the existing fakeIdle calls would all be untouched.
    expect(() => setupIdleListener(() => {}, { idle: null })).not.toThrow();
    expect(() => setupIdleListener(() => {}, { idle: {} })).not.toThrow();
  });
});
