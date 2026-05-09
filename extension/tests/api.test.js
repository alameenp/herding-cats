import { describe, it, expect, vi } from "vitest";

import {
  HerdingCatsAPI,
  QuotaExceededError,
  ServiceDegradedError,
  DEFAULT_BACKEND_URL,
} from "../lib/api.js";

function fakeFetch(response) {
  return vi.fn().mockResolvedValue(response);
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    json: async () => body,
  };
}

describe("HerdingCatsAPI", () => {
  it("predict returns parsed body on 200", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(
        jsonResponse(200, {
          classification: "PRODUCTIVE",
          matched_goal: "study",
          confidence: 0.9,
          reason: "matches study goal",
          prompt_version: "v1",
        }),
      ),
    });
    const r = await api.predict({
      url: "https://x.com",
      page_title: "x",
      goals: ["study"],
      recent_events: [],
    });
    expect(r.classification).toBe("PRODUCTIVE");
    expect(r.matched_goal).toBe("study");
  });

  it("predict throws QuotaExceededError on 429", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(
        jsonResponse(429, { detail: "daily quota exceeded — bring your own API key" }),
      ),
    });
    await expect(
      api.predict({ url: "u", page_title: "t", goals: ["g"] }),
    ).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it("predict throws ServiceDegradedError on 503", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(
        jsonResponse(503, { detail: "service paused — daily budget reached" }),
      ),
    });
    await expect(
      api.predict({ url: "u", page_title: "t", goals: ["g"] }),
    ).rejects.toBeInstanceOf(ServiceDegradedError);
  });

  it("predict includes X-User-API-Key header when set", async () => {
    const fetchSpy = fakeFetch(
      jsonResponse(200, {
        classification: "NEUTRAL",
        matched_goal: null,
        confidence: 0.5,
        reason: "r",
        prompt_version: "v1",
      }),
    );
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fetchSpy,
      userApiKey: "sk-mine",
    });
    await api.predict({ url: "u", page_title: "t", goals: ["g"] });
    const init = fetchSpy.mock.calls[0][1];
    expect(init.headers["X-User-API-Key"]).toBe("sk-mine");
  });

  it("predict includes user_profile in body when supplied with a non-empty name", async () => {
    const fetchSpy = fakeFetch(
      jsonResponse(200, {
        classification: "UNPRODUCTIVE",
        matched_goal: null,
        confidence: 0.9,
        reason: "r",
        prompt_version: "v3",
        nudge: "Hey Alex, save this for later?",
      }),
    );
    const api = new HerdingCatsAPI("https://api.example", { fetchImpl: fetchSpy });
    const r = await api.predict({
      url: "https://x.com",
      page_title: "t",
      goals: ["g"],
      user_profile: { name: "Alex", tone: "gentle" },
    });
    const sent = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sent.user_profile).toEqual({ name: "Alex", tone: "gentle" });
    expect(r.nudge).toBe("Hey Alex, save this for later?");
  });

  it("predict omits user_profile when name is empty", async () => {
    const fetchSpy = fakeFetch(
      jsonResponse(200, {
        classification: "NEUTRAL",
        matched_goal: null,
        confidence: 0.5,
        reason: "r",
        prompt_version: "v3",
        nudge: null,
      }),
    );
    const api = new HerdingCatsAPI("https://api.example", { fetchImpl: fetchSpy });
    await api.predict({
      url: "https://x.com",
      page_title: "t",
      goals: ["g"],
      user_profile: { name: "", tone: "gentle" },
    });
    const sent = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sent.user_profile).toBeUndefined();
  });

  it("predict response surfaces the nudge field unchanged", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(
        jsonResponse(200, {
          classification: "UNPRODUCTIVE",
          matched_goal: null,
          confidence: 0.9,
          reason: "r",
          prompt_version: "v3",
          nudge: "Sam, off-track.",
        }),
      ),
    });
    const r = await api.predict({
      url: "u",
      page_title: "t",
      goals: ["g"],
      user_profile: { name: "Sam", tone: "direct" },
    });
    expect(r.nudge).toBe("Sam, off-track.");
  });

  it("predict omits X-User-API-Key header when not set", async () => {
    const fetchSpy = fakeFetch(
      jsonResponse(200, {
        classification: "NEUTRAL",
        matched_goal: null,
        confidence: 0.5,
        reason: "r",
        prompt_version: "v1",
      }),
    );
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fetchSpy,
    });
    await api.predict({ url: "u", page_title: "t", goals: ["g"] });
    const init = fetchSpy.mock.calls[0][1];
    expect(init.headers["X-User-API-Key"]).toBeUndefined();
  });

  it("extractGoals POSTs the text and returns parsed goals", async () => {
    const fetchSpy = fakeFetch(
      jsonResponse(200, {
        goals: ["Finish ARIMA homework", "Review PR #482"],
      }),
    );
    const api = new HerdingCatsAPI("https://api.example", { fetchImpl: fetchSpy });
    const r = await api.extractGoals("Standup notes ...");
    expect(r.goals).toEqual(["Finish ARIMA homework", "Review PR #482"]);
    const url = fetchSpy.mock.calls[0][0];
    const init = fetchSpy.mock.calls[0][1];
    expect(url).toBe("https://api.example/extract-goals");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ text: "Standup notes ..." });
  });

  it("extractGoals throws QuotaExceededError on 429", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(429, { detail: "daily quota exceeded" })),
    });
    await expect(api.extractGoals("text")).rejects.toBeInstanceOf(
      QuotaExceededError,
    );
  });

  it("extractGoals throws ServiceDegradedError on 503", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(503, { detail: "budget" })),
    });
    await expect(api.extractGoals("text")).rejects.toBeInstanceOf(
      ServiceDegradedError,
    );
  });

  it("extractGoals throws generic Error on other failures", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(500, { detail: "boom" })),
    });
    await expect(api.extractGoals("text")).rejects.toThrow(/extract-goals 500/);
  });

  it("health returns the parsed body on 200", async () => {
    const body = {
      status: "healthy",
      llm_connected: true,
      llm_provider: "gemini",
      llm_model: "gemini-2.0-flash",
      model_loaded: true,
    };
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(200, body)),
    });
    const got = await api.health();
    expect(got).toEqual(body);
  });

  it("health returns the parsed body on 503 (same shape)", async () => {
    const body = {
      status: "degraded",
      llm_connected: false,
      llm_provider: "gemini",
      llm_model: "gemini-2.0-flash",
      model_loaded: true,
    };
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(503, body)),
    });
    const got = await api.health();
    expect(got).toEqual(body);
    expect(got.llm_connected).toBe(false);
  });

  it("health returns null on network error", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    });
    expect(await api.health()).toBeNull();
  });

  it("health returns null on non-200/503 response", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(404, { detail: "nope" })),
    });
    expect(await api.health()).toBeNull();
  });

  it("falls back to DEFAULT_BACKEND_URL when constructor passed empty string", async () => {
    const fetchSpy = fakeFetch(jsonResponse(200, { ok: true }));
    const api = new HerdingCatsAPI("", { fetchImpl: fetchSpy });
    await api.health();
    const url = fetchSpy.mock.calls[0][0];
    expect(url.startsWith(DEFAULT_BACKEND_URL)).toBe(true);
  });

  it("trims trailing slash from backend URL", async () => {
    const fetchSpy = fakeFetch(jsonResponse(200, { ok: true }));
    const api = new HerdingCatsAPI("https://api.example/", {
      fetchImpl: fetchSpy,
    });
    await api.health();
    expect(fetchSpy.mock.calls[0][0]).toBe("https://api.example/health");
  });
});
