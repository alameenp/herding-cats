// Thin client for the Herding Cats backend. Designed to be testable in Node:
// the constructor takes pure values (no chrome.* access), and a static
// `fromStorage` factory wires it up at runtime.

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

// Production deployment. The Chrome Web Store build ships pointing here; users
// can override via the options page (e.g. to a local dev server).
export const DEFAULT_BACKEND_URL =
  "https://herding-cats-api-mlops-group-project.us-central1.run.app";

export class HerdingCatsAPI {
  constructor(
    backendUrl = DEFAULT_BACKEND_URL,
    { userApiKey = null, fetchImpl = null, timeoutMs = 30000 } = {}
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
    if (this.userApiKey) h["X-User-API-Key"] = this.userApiKey;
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

  async predict({ url, page_title, goals, recent_events }) {
    const resp = await this._request("/predict", {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify({ url, page_title, goals, recent_events }),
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

  async health() {
    try {
      const resp = await this._request("/health", { method: "GET" });
      return resp.ok;
    } catch {
      return false;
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
