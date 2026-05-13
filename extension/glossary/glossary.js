import { GlossaryStore } from "../lib/glossary.js";

const store = new GlossaryStore();
const state = { query: "", editingKey: null };

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function matchesQuery(entry, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  return (
    entry.term.toLowerCase().includes(needle) ||
    (entry.definition || "").toLowerCase().includes(needle) ||
    (entry.example || "").toLowerCase().includes(needle)
  );
}

function renderRead(entry) {
  const source = entry.source === "ai" ? "ai" : "manual";
  const sourceLabel = source === "ai" ? "AI" : "Manual";
  return `
    <div class="entry-head">
      <h2 class="entry-term">${escapeHtml(entry.term)}</h2>
      <span class="entry-source-badge" data-source="${source}">${sourceLabel}</span>
    </div>
    <p class="entry-definition">${escapeHtml(entry.definition || "")}</p>
    ${entry.example ? `<p class="entry-example">${escapeHtml(entry.example)}</p>` : ""}
    <div class="entry-meta">
      ${entry.source_url ? `<a href="${escapeHtml(entry.source_url)}" target="_blank" rel="noreferrer">${escapeHtml(entry.source_title || hostnameOf(entry.source_url))}</a>` : ""}
    </div>
    <div class="entry-actions">
      <button data-act="edit">Edit</button>
      <button data-act="delete" class="danger">Delete</button>
    </div>
  `;
}

function renderEdit(entry) {
  return `
    <div class="entry-edit">
      <input type="text" data-field="term" value="${escapeHtml(entry.term)}" maxlength="100" />
      <textarea data-field="definition" maxlength="1500">${escapeHtml(entry.definition || "")}</textarea>
      <input type="text" data-field="example" value="${escapeHtml(entry.example || "")}" placeholder="Example (optional)" maxlength="400" />
    </div>
    <div class="entry-actions">
      <button class="primary" data-act="save">Save</button>
      <button data-act="cancel">Cancel</button>
    </div>
  `;
}

async function render() {
  const list = document.getElementById("entries");
  const empty = document.getElementById("emptyState");
  const count = document.getElementById("countTag");
  const all = await store.listEntries();
  const visible = all.filter((e) => matchesQuery(e, state.query));

  count.textContent = all.length
    ? `${all.length} term${all.length === 1 ? "" : "s"}`
    : "";
  empty.hidden = all.length > 0;
  list.innerHTML = "";

  for (const entry of visible) {
    const li = document.createElement("li");
    li.className = "entry";
    li.dataset.key = entry.term.toLowerCase();
    const editing = state.editingKey === li.dataset.key;
    li.innerHTML = editing ? renderEdit(entry) : renderRead(entry);

    // Action wiring.
    li.querySelectorAll("[data-act]").forEach((btn) => {
      const act = btn.dataset.act;
      btn.addEventListener("click", async () => {
        if (act === "edit") {
          state.editingKey = li.dataset.key;
          await render();
        } else if (act === "cancel") {
          state.editingKey = null;
          await render();
        } else if (act === "save") {
          const term = li.querySelector('[data-field="term"]').value.trim();
          const def = li.querySelector('[data-field="definition"]').value.trim();
          const ex = li.querySelector('[data-field="example"]').value.trim();
          if (!term || !def) return; // silently no-op on incomplete save
          // If the term text itself changed, treat it as rename: delete
          // the old key and save under the new one.
          const newKey = term.toLowerCase();
          if (newKey !== li.dataset.key) {
            await store.deleteEntry(entry.term);
            await store.saveEntry({
              ...entry,
              term,
              definition: def,
              example: ex || null,
              manually_edited: true,
            });
          } else {
            await store.updateEntry(entry.term, {
              term,
              definition: def,
              example: ex || null,
              manually_edited: true,
            });
          }
          state.editingKey = null;
          await render();
        } else if (act === "delete") {
          if (!confirm(`Delete "${entry.term}" from your glossary?`)) return;
          await store.deleteEntry(entry.term);
          await render();
        }
      });
    });

    list.appendChild(li);
  }
}

document.getElementById("search").addEventListener("input", (e) => {
  state.query = e.target.value.trim();
  render();
});

// Re-render when storage changes (the popup in another tab might have
// saved a new entry while this page is open).
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!changes || !changes.glossary_entries) return;
    render();
  });
} catch {
  /* swallow */
}

render().catch((err) => console.error("[herding-cats glossary]", err));
