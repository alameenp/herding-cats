import { HerdingCatsAPI } from "../lib/api.js";
import { DEFAULT_BACKEND_URL } from "../lib/config.js";
import { Storage } from "../lib/storage.js";

const TABS = ["goals", "settings", "stats"];

function selectTab(tab) {
  if (!TABS.includes(tab)) tab = "goals";
  for (const t of TABS) {
    document.getElementById(`tab-${t}`).hidden = t !== tab;
    const btn = document.querySelector(`.tab[data-tab="${t}"]`);
    if (btn) btn.setAttribute("aria-selected", String(t === tab));
  }
}

function initialTab() {
  const params = new URLSearchParams(location.search);
  return params.get("tab") || "goals";
}

async function renderGoals(storage) {
  const goals = await storage.getGoals();
  document.getElementById("goals").value = (goals || []).join("\n");
}

async function renderSettings(storage) {
  const s = await storage.getSettings();
  document.getElementById("backendUrl").value = s.backendUrl || "";
  document.getElementById("backendUrl").placeholder = DEFAULT_BACKEND_URL;
  document.getElementById("userApiKey").value = s.userApiKey || "";

  const profile = await storage.getProfile();
  document.getElementById("profileName").value = profile.name || "";
  // Tick the matching tone radio. Falls through to the first input if the
  // stored value is unknown (shouldn't happen — storage.setProfile
  // normalises — but defensive).
  const toneInputs = document.querySelectorAll(
    '#profileTone input[name="tone"]',
  );
  let matched = false;
  for (const r of toneInputs) {
    r.checked = r.value === profile.tone;
    if (r.checked) matched = true;
  }
  if (!matched && toneInputs.length > 0) toneInputs[0].checked = true;
}

function _selectedTone() {
  const checked = document.querySelector(
    '#profileTone input[name="tone"]:checked',
  );
  return checked ? checked.value : "gentle";
}

async function renderStats(storage) {
  const events = (await storage.getEvents()) || [];
  const ul = document.getElementById("events");
  ul.innerHTML = "";
  if (events.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No activity yet.";
    li.classList.add("muted");
    ul.appendChild(li);
    return;
  }
  for (const e of events.slice().reverse()) {
    const li = document.createElement("li");
    const cls = document.createElement("span");
    cls.className = "cls";
    cls.dataset.cls = e.classification;
    cls.textContent = e.classification;
    const title = document.createElement("span");
    title.textContent = e.page_title || e.url;
    const url = document.createElement("div");
    url.className = "url small";
    url.textContent = e.url;
    li.append(cls, title, url);
    ul.appendChild(li);
  }
}

function status(id, text, kind = "") {
  const el = document.getElementById(id);
  el.textContent = text;
  el.className = `status ${kind}`.trim();
}

async function main() {
  const storage = new Storage();

  for (const t of TABS) {
    document
      .querySelector(`.tab[data-tab="${t}"]`)
      .addEventListener("click", () => selectTab(t));
  }

  document.getElementById("saveGoals").addEventListener("click", async () => {
    const lines = document
      .getElementById("goals")
      .value.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    await storage.setGoals(lines);
    status("goalsStatus", `Saved ${lines.length} goal(s).`, "good");
  });

  document
    .getElementById("saveSettings")
    .addEventListener("click", async () => {
      await storage.setSettings({
        backendUrl: document.getElementById("backendUrl").value.trim(),
        userApiKey: document.getElementById("userApiKey").value.trim(),
      });
      await storage.setProfile({
        name: document.getElementById("profileName").value,
        tone: _selectedTone(),
      });
      status("connStatus", "Saved.", "good");
    });

  document
    .getElementById("testConnection")
    .addEventListener("click", async () => {
      status("connStatus", "Checking...");
      const url =
        document.getElementById("backendUrl").value.trim() ||
        DEFAULT_BACKEND_URL;
      const api = new HerdingCatsAPI(url);
      const body = await api.health();
      if (body == null) {
        status("connStatus", "✗ Service offline.", "bad");
        return;
      }
      const provider = body.llm_provider || "unknown";
      const model = body.llm_model || "unknown";
      if (body.llm_connected) {
        status(
          "connStatus",
          `✓ Connected to ${provider} (${model})`,
          "good",
        );
      } else {
        // 503 from /health — backend reachable but LLM probe failed.
        status(
          "connStatus",
          `✗ Reached backend but ${provider} (${model}) is down`,
          "bad",
        );
      }
    });

  document.getElementById("clearEvents").addEventListener("click", async () => {
    await storage.set("events", []);
    await renderStats(storage);
  });

  selectTab(initialTab());
  await Promise.all([
    renderGoals(storage),
    renderSettings(storage),
    renderStats(storage),
  ]);
}

main().catch((err) => console.error("[herding-cats options]", err));
