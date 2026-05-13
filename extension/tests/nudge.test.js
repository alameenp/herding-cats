import { describe, it, expect, beforeEach, vi } from "vitest";

import {
  NUDGE_DELAY_MS,
  NUDGE_DELIVERY_DEFAULT,
  NUDGE_THROTTLE_MS,
} from "../lib/config.js";
import {
  GOAL_PREFILL_KEY,
  NUDGE_LOG_KEY,
  PENDING_NUDGE_PREFIX,
  _voiceFor,
  extractTopic,
  fireNudge,
  handleNudgeButtonClick,
  isThrottled,
  notificationIdFor,
  parseNotificationId,
  recordNudge,
  resolveDelivery,
  speakNudge,
} from "../lib/nudge.js";
import { Storage } from "../lib/storage.js";

// Same in-memory chrome.storage.local fake the other test files use.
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

function fakeNotifications() {
  const created = [];
  const cleared = [];
  return {
    create: vi.fn(async (id, opts) => {
      created.push({ id, opts });
    }),
    clear: vi.fn(async (id) => {
      cleared.push(id);
    }),
    _created: created,
    _cleared: cleared,
  };
}

function fakeScripting() {
  return {
    executeScript: vi.fn(async () => [{ result: undefined }]),
    insertCSS: vi.fn(async () => undefined),
  };
}

const NOOP_SLEEP = () => Promise.resolve();

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("extractTopic", () => {
  it("returns the first 6 words of a title", () => {
    expect(extractTopic("ARIMA Tutorial in Python — fitting and forecasting")).toBe(
      "ARIMA Tutorial in Python — fitting",
    );
  });

  it("returns shorter titles unchanged", () => {
    expect(extractTopic("Twitter")).toBe("Twitter");
  });

  it("collapses whitespace", () => {
    expect(extractTopic("  one   two  three  ")).toBe("one two three");
  });

  it("returns empty string for null / undefined", () => {
    expect(extractTopic(null)).toBe("");
    expect(extractTopic(undefined)).toBe("");
  });
});

describe("notificationIdFor / parseNotificationId", () => {
  it("round-trips the tabId", () => {
    const id = notificationIdFor(42, 1730000000000);
    expect(id).toBe("nudge-42-1730000000000");
    expect(parseNotificationId(id)).toBe(42);
  });

  it("returns null for non-nudge notification ids", () => {
    expect(parseNotificationId("some-other-notif")).toBeNull();
    expect(parseNotificationId(null)).toBeNull();
    expect(parseNotificationId("")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Throttle (isThrottled / recordNudge)
// ---------------------------------------------------------------------------

describe("nudge throttle", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("isThrottled is false when domain has no log entry", async () => {
    expect(await isThrottled(storage, "twitter.com")).toBe(false);
  });

  it("isThrottled is true within the window after recordNudge", async () => {
    const now = 1_000_000;
    await recordNudge(storage, "twitter.com", now);
    expect(await isThrottled(storage, "twitter.com", now + 1000)).toBe(true);
    expect(await isThrottled(storage, "twitter.com", now + NUDGE_THROTTLE_MS - 1)).toBe(true);
  });

  it("isThrottled is false past the window", async () => {
    const now = 1_000_000;
    await recordNudge(storage, "twitter.com", now);
    expect(await isThrottled(storage, "twitter.com", now + NUDGE_THROTTLE_MS)).toBe(false);
  });

  it("throttle is per-domain", async () => {
    await recordNudge(storage, "twitter.com", 1_000_000);
    expect(await isThrottled(storage, "twitter.com", 1_001_000)).toBe(true);
    expect(await isThrottled(storage, "reddit.com", 1_001_000)).toBe(false);
  });

  it("recordNudge evicts entries older than the throttle window", async () => {
    const old = 1_000_000;
    const now = old + NUDGE_THROTTLE_MS + 1;
    await recordNudge(storage, "ancient.example", old);
    await recordNudge(storage, "fresh.example", now);
    const log = await storage.get(NUDGE_LOG_KEY);
    expect(log["fresh.example"]).toBe(now);
    expect(log["ancient.example"]).toBeUndefined();
  });

  it("missing/empty domain is a no-op", async () => {
    await recordNudge(storage, ""); // shouldn't throw
    expect(await isThrottled(storage, "")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// fireNudge — orchestration
// ---------------------------------------------------------------------------

describe("fireNudge", () => {
  let storage;
  beforeEach(async () => {
    storage = new Storage(fakeChromeStorage());
    // Tests in this block assert on `notifications.create` (the OS
    // surface) without passing a `scripting` mock. The product
    // default is `in_page` now, so we pin delivery to `os` here to
    // keep these assertions meaningful. Dispatch-routing coverage
    // lives in its own describe block below.
    await storage.setSettings({ nudgeDelivery: "os" });
  });

  it("does not fire when nudge is null/empty", async () => {
    const notifications = fakeNotifications();
    const r = await fireNudge(
      storage,
      { tabId: 1, url: "https://twitter.com/", title: "X", nudge: null },
      { sleep: NOOP_SLEEP, notifications },
    );
    expect(r.fired).toBe(false);
    expect(r.reason).toBe("no_nudge");
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it("does not fire when nudge is empty string", async () => {
    const notifications = fakeNotifications();
    const r = await fireNudge(
      storage,
      { tabId: 1, url: "https://twitter.com/", title: "X", nudge: "  " },
      { sleep: NOOP_SLEEP, notifications },
    );
    expect(r.fired).toBe(false);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it("fires when nudge is present and not throttled", async () => {
    const notifications = fakeNotifications();
    const r = await fireNudge(
      storage,
      {
        tabId: 5,
        url: "https://twitter.com/home",
        title: "Home / X",
        nudge: "Hey Alex, save this for later?",
      },
      { sleep: NOOP_SLEEP, notifications },
    );
    expect(r.fired).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(1);

    const [id, opts] = notifications.create.mock.calls[0];
    expect(id).toMatch(/^nudge-5-/);
    expect(opts.title).toBe("Herding Cats");
    expect(opts.message).toBe("Hey Alex, save this for later?");
    expect(opts.buttons).toHaveLength(2);
    expect(opts.buttons[0].title).toBe("Add to goals");
    expect(opts.buttons[1].title).toBe("Dismiss");
  });

  it("persists pending nudge context for the click handler", async () => {
    const notifications = fakeNotifications();
    await fireNudge(
      storage,
      {
        tabId: 7,
        url: "https://www.youtube.com/watch?v=ABC",
        title: "ARIMA Tutorial in Python — fitting and forecasting",
        nudge: "Hey Alex, drift detected.",
      },
      { sleep: NOOP_SLEEP, notifications },
    );
    const pending = await storage.get(`${PENDING_NUDGE_PREFIX}7`);
    expect(pending).toBeDefined();
    expect(pending.url).toBe("https://www.youtube.com/watch?v=ABC");
    expect(pending.suggestedGoal).toBe("ARIMA Tutorial in Python — fitting");
  });

  it("does not fire a second time within NUDGE_THROTTLE_MS for the same domain", async () => {
    const notifications = fakeNotifications();
    const args = {
      tabId: 1,
      url: "https://twitter.com/home",
      title: "X",
      nudge: "Hey Alex, drift.",
    };
    const a = await fireNudge(storage, args, { sleep: NOOP_SLEEP, notifications });
    const b = await fireNudge(storage, args, { sleep: NOOP_SLEEP, notifications });
    expect(a.fired).toBe(true);
    expect(b.fired).toBe(false);
    expect(b.reason).toBe("throttled");
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });

  it("waits NUDGE_DELAY_MS via the injected sleep before firing", async () => {
    const notifications = fakeNotifications();
    const sleepCalls = [];
    const sleep = (ms) => {
      sleepCalls.push(ms);
      return Promise.resolve();
    };
    await fireNudge(
      storage,
      { tabId: 1, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep, notifications },
    );
    expect(sleepCalls).toEqual([NUDGE_DELAY_MS]);
  });

  it("still records the nudge when both delivery surfaces fail", async () => {
    // Simulates the no-permission / no-scripting / test-runner case.
    // We still mark the domain as nudged so the next event's throttle
    // works as expected.
    const r = await fireNudge(
      storage,
      { tabId: 1, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications: null, scripting: null },
    );
    expect(r.fired).toBe(false);
    expect(r.reason).toBe("no_delivery_succeeded");
    expect(await isThrottled(storage, "x.com", Date.now())).toBe(true);
  });

  it("does not fire when the user is idle", async () => {
    // chrome.idle reports anything other than "active" → fireNudge
    // exits early with reason "user_idle" before touching the
    // notifications API, banner injection, or even the pending_nudge
    // storage write.
    const notifications = fakeNotifications();
    const idle = {
      queryState: vi.fn((_threshold, cb) => cb("idle")),
    };
    const r = await fireNudge(
      storage,
      { tabId: 9, url: "https://twitter.com/", title: "X", nudge: "drift" },
      { sleep: NOOP_SLEEP, notifications, idle },
    );
    expect(r.fired).toBe(false);
    expect(r.reason).toBe("user_idle");
    expect(notifications.create).not.toHaveBeenCalled();
    // No pending_nudge entry should leak — we exited before that write.
    const pending = await storage.get(`${PENDING_NUDGE_PREFIX}9`);
    expect(pending).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Delivery routing — `nudgeDelivery` setting picks os / in_page / both.
// ---------------------------------------------------------------------------

describe("resolveDelivery", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("returns the compile-time default when nothing is stored", async () => {
    expect(await resolveDelivery(storage)).toBe(NUDGE_DELIVERY_DEFAULT);
  });

  it("returns the saved value when valid", async () => {
    await storage.setSettings({ nudgeDelivery: "in_page" });
    expect(await resolveDelivery(storage)).toBe("in_page");
  });

  it("falls back to default for unknown values", async () => {
    await storage.setSettings({ nudgeDelivery: "smoke_signals" });
    expect(await resolveDelivery(storage)).toBe(NUDGE_DELIVERY_DEFAULT);
  });

  it("treats empty string as 'use default'", async () => {
    await storage.setSettings({ nudgeDelivery: "" });
    expect(await resolveDelivery(storage)).toBe(NUDGE_DELIVERY_DEFAULT);
  });
});

describe("fireNudge dispatch routing", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("delivery=os fires only the OS notification, never injects", async () => {
    await storage.setSettings({ nudgeDelivery: "os" });
    const notifications = fakeNotifications();
    const scripting = fakeScripting();

    const r = await fireNudge(
      storage,
      { tabId: 5, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications, scripting },
    );

    expect(r.fired).toBe(true);
    expect(r.osFired).toBe(true);
    expect(r.bannerFired).toBe(false);
    expect(notifications.create).toHaveBeenCalledTimes(1);
    expect(scripting.executeScript).not.toHaveBeenCalled();
  });

  it("delivery=in_page injects the banner, never fires OS", async () => {
    await storage.setSettings({ nudgeDelivery: "in_page" });
    const notifications = fakeNotifications();
    const scripting = fakeScripting();

    const r = await fireNudge(
      storage,
      { tabId: 9, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications, scripting },
    );

    expect(r.fired).toBe(true);
    expect(r.osFired).toBe(false);
    expect(r.bannerFired).toBe(true);
    expect(notifications.create).not.toHaveBeenCalled();
    // Two executeScript calls: one to load nudge_banner.js, one to call render
    expect(scripting.executeScript).toHaveBeenCalledTimes(2);
    expect(scripting.insertCSS).toHaveBeenCalledTimes(1);
  });

  it("delivery=both fires OS notification AND injects banner", async () => {
    await storage.setSettings({ nudgeDelivery: "both" });
    const notifications = fakeNotifications();
    const scripting = fakeScripting();

    const r = await fireNudge(
      storage,
      { tabId: 1, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications, scripting },
    );

    expect(r.osFired).toBe(true);
    expect(r.bannerFired).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(1);
    expect(scripting.executeScript).toHaveBeenCalled();
  });

  it("default (no setting) is 'in_page' — banner only, no OS notification", async () => {
    const notifications = fakeNotifications();
    const scripting = fakeScripting();

    const r = await fireNudge(
      storage,
      { tabId: 1, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications, scripting },
    );

    expect(r.delivery).toBe(NUDGE_DELIVERY_DEFAULT);
    expect(NUDGE_DELIVERY_DEFAULT).toBe("in_page");
    expect(notifications.create).not.toHaveBeenCalled();
    expect(scripting.executeScript).toHaveBeenCalled();
  });

  it("banner injection swallows scripting errors (page CSP / chrome:// page)", async () => {
    await storage.setSettings({ nudgeDelivery: "in_page" });
    const scripting = {
      executeScript: vi.fn().mockRejectedValue(new Error("page blocked")),
      insertCSS: vi.fn().mockRejectedValue(new Error("page blocked")),
    };
    const notifications = fakeNotifications();

    const r = await fireNudge(
      storage,
      { tabId: 1, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications, scripting },
    );

    expect(r.fired).toBe(false);
    expect(r.bannerFired).toBe(false);
    // Throttle still recorded so we don't retry on every navigation.
    expect(await isThrottled(storage, "x.com", Date.now())).toBe(true);
  });

  it("delivery=both gracefully degrades when only OS works", async () => {
    await storage.setSettings({ nudgeDelivery: "both" });
    const notifications = fakeNotifications();
    const scripting = {
      executeScript: vi.fn().mockRejectedValue(new Error("strict CSP")),
      insertCSS: vi.fn().mockRejectedValue(new Error("strict CSP")),
    };

    const r = await fireNudge(
      storage,
      { tabId: 1, url: "https://x.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications, scripting },
    );

    expect(r.fired).toBe(true);
    expect(r.osFired).toBe(true);
    expect(r.bannerFired).toBe(false);
  });

  it("pending context is written before delivery (no race for Add-to-goals)", async () => {
    await storage.setSettings({ nudgeDelivery: "os" });
    const notifications = {
      create: vi.fn(async () => {
        // At the moment notifications.create runs, the pending context
        // must already be in storage so a fast click on Add-to-goals
        // finds it.
        const pending = await storage.get(`${PENDING_NUDGE_PREFIX}1`);
        expect(pending).toBeDefined();
        expect(pending.suggestedGoal).toBe("ARIMA Tutorial in Python");
      }),
    };

    const r = await fireNudge(
      storage,
      {
        tabId: 1,
        url: "https://www.youtube.com/",
        title: "ARIMA Tutorial in Python",
        nudge: "Hey Alex",
      },
      { sleep: NOOP_SLEEP, notifications, scripting: null },
    );
    expect(r.fired).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// handleNudgeButtonClick
// ---------------------------------------------------------------------------

describe("handleNudgeButtonClick", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("ignores notifications it didn't create", async () => {
    const r = await handleNudgeButtonClick(storage, "some-other-id", 0);
    expect(r.handled).toBe(false);
  });

  it("Add to goals button writes goal_prefill and opens options page", async () => {
    await storage.set(`${PENDING_NUDGE_PREFIX}9`, {
      url: "https://www.youtube.com/watch?v=ABC",
      title: "ARIMA Tutorial",
      suggestedGoal: "ARIMA Tutorial",
    });
    const notifications = fakeNotifications();
    const runtime = { openOptionsPage: vi.fn(), getURL: (p) => `chrome-extension://x/${p}` };

    const r = await handleNudgeButtonClick(
      storage,
      notificationIdFor(9, 1730000000000),
      0,
      { notifications, runtime },
    );
    expect(r).toEqual({ handled: true, action: "add_to_goals", prefilled: true });
    expect(await storage.get(GOAL_PREFILL_KEY)).toBe("ARIMA Tutorial");
    expect(runtime.openOptionsPage).toHaveBeenCalledTimes(1);
    expect(notifications.clear).toHaveBeenCalledTimes(1);
  });

  it("Dismiss button just clears the notification", async () => {
    const notifications = fakeNotifications();
    const runtime = { openOptionsPage: vi.fn() };
    const r = await handleNudgeButtonClick(
      storage,
      notificationIdFor(3),
      1,
      { notifications, runtime },
    );
    expect(r.action).toBe("dismiss");
    expect(runtime.openOptionsPage).not.toHaveBeenCalled();
    expect(await storage.get(GOAL_PREFILL_KEY)).toBeNull();
  });

  it("Add to goals with no pending context still clears", async () => {
    const notifications = fakeNotifications();
    const r = await handleNudgeButtonClick(
      storage,
      notificationIdFor(11),
      0,
      { notifications, runtime: { openOptionsPage: vi.fn() } },
    );
    expect(r.action).toBe("add_to_goals");
    expect(r.prefilled).toBe(false);
    expect(notifications.clear).toHaveBeenCalledTimes(1);
  });

  it("Add to goals removes the pending_nudge_<tabId> entry afterwards", async () => {
    await storage.set(`${PENDING_NUDGE_PREFIX}13`, {
      url: "https://x.com/",
      title: "X",
      suggestedGoal: "Go to X",
    });
    await handleNudgeButtonClick(
      storage,
      notificationIdFor(13, 1730000000000),
      0,
      { notifications: fakeNotifications(), runtime: { openOptionsPage: vi.fn() } },
    );
    expect(await storage.get(`${PENDING_NUDGE_PREFIX}13`)).toBeNull();
  });

  it("Dismiss removes the pending_nudge_<tabId> entry too", async () => {
    await storage.set(`${PENDING_NUDGE_PREFIX}14`, {
      url: "https://x.com/",
      suggestedGoal: "Whatever",
    });
    await handleNudgeButtonClick(
      storage,
      notificationIdFor(14, 1730000000000),
      1,
      { notifications: fakeNotifications(), runtime: { openOptionsPage: vi.fn() } },
    );
    expect(await storage.get(`${PENDING_NUDGE_PREFIX}14`)).toBeNull();
  });

  it("cleanup runs even if the prefill write throws", async () => {
    // Simulate a transient storage failure on the goal_prefill write —
    // pending_nudge cleanup must still run (it's in the finally block).
    await storage.set(`${PENDING_NUDGE_PREFIX}15`, {
      suggestedGoal: "Read more",
    });
    const flakyStorage = {
      get: storage.get.bind(storage),
      set: vi.fn(async (key, value) => {
        if (key === GOAL_PREFILL_KEY) throw new Error("disk full");
        return storage.set(key, value);
      }),
      clearPendingNudge: storage.clearPendingNudge.bind(storage),
    };

    await expect(
      handleNudgeButtonClick(
        flakyStorage,
        notificationIdFor(15),
        0,
        { notifications: fakeNotifications(), runtime: { openOptionsPage: vi.fn() } },
      ),
    ).rejects.toThrow();
    expect(await storage.get(`${PENDING_NUDGE_PREFIX}15`)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// speakNudge — opt-in TTS layer on top of the visual surfaces.
// ---------------------------------------------------------------------------

function fakeTts() {
  const calls = [];
  return {
    speak: vi.fn((text, opts) => {
      calls.push({ text, opts });
    }),
    _calls: calls,
  };
}

describe("_voiceFor", () => {
  it("maps each known tone to its expected voice", () => {
    expect(_voiceFor("gentle").voiceName).toBe("Samantha");
    expect(_voiceFor("direct").voiceName).toBe("Alex");
    expect(_voiceFor("dry_humor").voiceName).toBe("Daniel");
  });

  it("falls back to the gentle voice for an unknown tone", () => {
    // Defensive: if storage somehow hands us a tone the LLM/options page
    // didn't sanitise, we still pick a voice rather than crash.
    expect(_voiceFor("__unknown__").voiceName).toBe("Samantha");
    expect(_voiceFor(undefined).voiceName).toBe("Samantha");
  });
});

describe("speakNudge", () => {
  it("calls chrome.tts.speak with the text and tone-mapped voice opts", async () => {
    const tts = fakeTts();
    const ok = await speakNudge("drift detected", "direct", { tts });
    expect(ok).toBe(true);
    expect(tts.speak).toHaveBeenCalledTimes(1);
    expect(tts._calls[0].text).toBe("drift detected");
    expect(tts._calls[0].opts.voiceName).toBe("Alex");
    expect(tts._calls[0].opts.lang).toBe("en-US");
    expect(tts._calls[0].opts.volume).toBeCloseTo(0.8);
  });

  it("returns false (no-op) when chrome.tts is missing — graceful degrade", async () => {
    await expect(speakNudge("x", "gentle", { tts: null })).resolves.toBe(false);
    await expect(speakNudge("x", "gentle", { tts: {} })).resolves.toBe(false);
  });

  it("returns false for empty text without calling speak", async () => {
    const tts = fakeTts();
    expect(await speakNudge("", "gentle", { tts })).toBe(false);
    expect(await speakNudge(null, "gentle", { tts })).toBe(false);
    expect(tts.speak).not.toHaveBeenCalled();
  });
});

describe("fireNudge → speakNudge wiring", () => {
  let storage;
  beforeEach(async () => {
    storage = new Storage(fakeChromeStorage());
    // Same rationale as the "fireNudge" describe — these tests care
    // about TTS, not the OS-vs-in-page split, but they don't mock
    // `scripting`, so we pin delivery to `os` to exercise the OS path
    // cleanly.
    await storage.setSettings({ nudgeDelivery: "os" });
  });

  it("does NOT speak when nudgeAudioEnabled is false (default)", async () => {
    const tts = fakeTts();
    const notifications = fakeNotifications();
    const r = await fireNudge(
      storage,
      { tabId: 20, url: "https://twitter.com/", title: "X", nudge: "n" },
      { sleep: NOOP_SLEEP, notifications, tts },
    );
    expect(r.fired).toBe(true);
    expect(tts.speak).not.toHaveBeenCalled();
  });

  it("speaks the nudge in the user's tone when nudgeAudioEnabled is true", async () => {
    await storage.setNudgeAudioEnabled(true);
    await storage.setProfile({ name: "Alex", tone: "dry_humor" });

    const tts = fakeTts();
    const notifications = fakeNotifications();
    await fireNudge(
      storage,
      { tabId: 21, url: "https://twitter.com/", title: "X", nudge: "drift" },
      { sleep: NOOP_SLEEP, notifications, tts },
    );
    expect(tts.speak).toHaveBeenCalledTimes(1);
    expect(tts._calls[0].text).toBe("drift");
    // dry_humor → Daniel per _voiceFor mapping.
    expect(tts._calls[0].opts.voiceName).toBe("Daniel");
  });
});
