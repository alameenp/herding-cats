// Thin client for the Herding Cats backend. Designed to be testable in Node:
// the constructor takes pure values (no chrome.* access), and a static
// `fromStorage` factory wires it up at runtime.

import {
  BYO_KEY_HEADER,
  DEFAULT_BACKEND_URL,
  REQUEST_TIMEOUT_MS,
} from "./config.js";

// Re-export so existing callers (and tests) that imported the URL from this
// module keep working — the canonical home is lib/config.js.
export { DEFAULT_BACKEND_URL };

export class QuotaExceededError extends Error {
  constructor(detail) {
    super(detail || "daily quota exceeded");
    this.name = "QuotaExceededError";
  }
}

export class ServiceDegradedError extends Error {
  constructor(detail) {
    super(detail || "service paused");
    this.name = "ServiceDegradedError";
  }
}

export class HerdingCatsAPI {
  constructor(
    backendUrl = DEFAULT_BACKEND_URL,
    { userApiKey = null, fetchImpl = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}
  ) {
    this.backendUrl = (backendUrl || DEFAULT_BACKEND_URL).replace(/\/$/, "");
    this.userApiKey = userApiKey || null;
    this.timeoutMs = timeoutMs;
    this._fetch = fetchImpl || globalThis.fetch.bind(globalThis);
  }

  static async fromStorage(storage) {
    const settings = await storage.getSettings();
    return new HerdingCatsAPI(settings.backendUrl || DEFAULT_BACKEND_URL, {
      userApiKey: settings.userApiKey || null,
    });
  }

  _headers() {
    const h = { "Content-Type": "application/json" };
    if (this.userApiKey) h[BYO_KEY_HEADER] = this.userApiKey;
    return h;
  }

  async _request(path, init = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await this._fetch(`${this.backendUrl}${path}`, {
        ...init,
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(t);
    }
  }

  async predict({ url, page_title, goals, recent_events, user_profile }) {
    // Only include user_profile if it has a non-empty name. The backend
    // treats a missing block as "fall back to defaults" — we'd rather
    // omit the field than send `{name: ""}` and rely on backend nullity.
    const body = { url, page_title, goals, recent_events };
    if (user_profile && user_profile.name && user_profile.name.length > 0) {
      body.user_profile = {
        name: user_profile.name,
        tone: user_profile.tone || "gentle",
      };
    }

    const resp = await this._request("/predict", {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify(body),
    });

    if (resp.status === 429) {
      const detail = await _detail(resp);
      throw new QuotaExceededError(detail);
    }
    if (resp.status === 503) {
      const detail = await _detail(resp);
      throw new ServiceDegradedError(detail);
    }
    if (!resp.ok) {
      const detail = await _detail(resp);
      throw new Error(`predict ${resp.status}: ${detail}`);
    }
    return await resp.json();
  }

  async summary({ events, focus_log, active_goals, user_profile }) {
    // Same shape rules as predict — only include user_profile when the
    // name is non-empty so the backend's defaults kick in for anonymous
    // installs.
    const body = {
      events: events || [],
      focus_log: focus_log || {},
      active_goals: active_goals || [],
    };
    if (user_profile && user_profile.name && user_profile.name.length > 0) {
      body.user_profile = {
        name: user_profile.name,
        tone: user_profile.tone || "gentle",
      };
    }

    const resp = await this._request("/summary", {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify(body),
    });
    if (resp.status === 429) {
      throw new QuotaExceededError(await _detail(resp));
    }
    if (resp.status === 503) {
      throw new ServiceDegradedError(await _detail(resp));
    }
    if (!resp.ok) {
      throw new Error(`summary ${resp.status}: ${await _detail(resp)}`);
    }
    return await resp.json();
  }

  // Accepts either a bare string (legacy) or an options bag so callers
  // can pass `user_name` + `user_aliases` for the v2 multi-person prompt.
  // Returns `{ goals, all_items }` — `all_items` is empty in the v1
  // fallback path (no user_name), populated when the v2 prompt fires.
  async extractGoals(input) {
    const opts = typeof input === "string" ? { text: input } : input || {};
    const body = {
      text: opts.text,
    };
    if (opts.user_name && opts.user_name.trim().length > 0) {
      body.user_name = opts.user_name.trim();
      body.user_aliases = Array.isArray(opts.user_aliases)
        ? opts.user_aliases.filter((a) => typeof a === "string" && a.trim().length > 0)
        : [];
    }

    const resp = await this._request("/extract-goals", {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify(body),
    });
    if (resp.status === 429) {
      throw new QuotaExceededError(await _detail(resp));
    }
    if (resp.status === 503) {
      throw new ServiceDegradedError(await _detail(resp));
    }
    if (!resp.ok) {
      throw new Error(`extract-goals ${resp.status}: ${await _detail(resp)}`);
    }
    return await resp.json();
  }

  // Single-term glossary lookup. Body shape mirrors the backend
  // GenerateDefinitionRequest exactly so this is a thin pass-through;
  // the popup builds the request from the user's selection + page
  // metadata + active goals.
  async generateDefinition({ term, context, url, page_title, goals }) {
    const body = {
      term: String(term || "").trim(),
      context: String(context || "").slice(0, 1000),
      url: String(url || "").slice(0, 2000),
      page_title: String(page_title || "").slice(0, 300),
      goals: Array.isArray(goals) ? goals.slice(0, 20) : [],
    };
    const resp = await this._request("/glossary/generate", {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify(body),
    });
    if (resp.status === 429) {
      throw new QuotaExceededError(await _detail(resp));
    }
    if (resp.status === 503) {
      throw new ServiceDegradedError(await _detail(resp));
    }
    if (!resp.ok) {
      throw new Error(`glossary/generate ${resp.status}: ${await _detail(resp)}`);
    }
    return await resp.json();
  }

  async health() {
    // Returns the parsed body on 200 *or* 503 — both carry the same shape,
    // and the caller wants to render "down with provider X" not just a
    // generic checkmark. Returns null on network error or malformed JSON.
    try {
      const resp = await this._request("/health", { method: "GET" });
      if (!resp.ok && resp.status !== 503) return null;
      return await resp.json();
    } catch {
      return null;
    }
  }
}

async function _detail(resp) {
  try {
    const body = await resp.json();
    return body.detail || JSON.stringify(body);
  } catch {
    return resp.statusText;
  }
}
