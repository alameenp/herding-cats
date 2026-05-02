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

  it("health returns true on 200", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(200, { status: "healthy" })),
    });
    expect(await api.health()).toBe(true);
  });

  it("health returns false on 503", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: fakeFetch(jsonResponse(503, { status: "degraded" })),
    });
    expect(await api.health()).toBe(false);
  });

  it("health returns false on network error", async () => {
    const api = new HerdingCatsAPI("https://api.example", {
      fetchImpl: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    });
    expect(await api.health()).toBe(false);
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
