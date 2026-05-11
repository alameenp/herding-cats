// Renderer for the in-page nudge banner. Injected via
// chrome.scripting.executeScript with `args: [{ message, lingerMs }]`.
//
// The function runs in the target page's context (NOT the extension's),
// so it can't import from extension modules. Everything it needs comes
// in via the `payload` arg or via lookups on `window`.
//
// Side effect: removes any existing #herding-cats-nudge node before
// rendering so a stale banner doesn't double-up. Returns nothing — the
// service worker waits on chrome.runtime messages from the buttons,
// not on the function's return value.

function renderNudgeBanner(payload) {
  const ROOT_ID = "herding-cats-nudge";
  const SHOW_CLASS = "hc-show";
  const message = (payload && payload.message) || "Off task — back to it?";
  const lingerMs = (payload && payload.lingerMs) || 0;
  const extId = (payload && payload.extensionId) || "";

  // Idempotent: blow away any prior banner so re-firing on the same tab
  // doesn't stack.
  const stale = document.getElementById(ROOT_ID);
  if (stale) stale.remove();

  const root = document.createElement("div");
  root.id = ROOT_ID;
  root.setAttribute("role", "alertdialog");
  root.setAttribute("aria-live", "assertive");
  root.setAttribute("aria-label", "Herding Cats nudge");

  const row = document.createElement("div");
  row.className = "hc-row";

  // Brand mark + pill. Inline SVG (rather than <img src="../icons/...">)
  // because this banner is injected into arbitrary host pages and the
  // page's CSP may block extension-asset image loads. Inline SVG draws
  // from the page's DOM, no network/asset fetch involved.
  const brand = document.createElement("div");
  brand.className = "hc-brand";
  brand.innerHTML =
    '<svg viewBox="0 0 200 200" width="24" height="24" aria-hidden="true">' +
    '<rect width="200" height="200" rx="32" fill="#292966"/>' +
    '<path d="M 70 76 L 82 50 L 94 76 Z" fill="#E8E8FF"/>' +
    '<path d="M 106 76 L 118 50 L 130 76 Z" fill="#E8E8FF"/>' +
    '<path d="M 76 74 L 82 60 L 88 74 Z" fill="#292966"/>' +
    '<path d="M 112 74 L 118 60 L 124 74 Z" fill="#292966"/>' +
    '<ellipse cx="100" cy="110" rx="44" ry="42" fill="#E8E8FF"/>' +
    '<circle cx="86" cy="106" r="4.5" fill="#292966"/>' +
    '<circle cx="114" cy="106" r="4.5" fill="#292966"/>' +
    "</svg>" +
    '<span class="hc-pill">Off-task</span>';

  const text = document.createElement("div");
  text.className = "hc-text";
  const msg = document.createElement("p");
  msg.className = "hc-message";
  msg.textContent = message;
  const actions = document.createElement("div");
  actions.className = "hc-actions";

  const addBtn = document.createElement("button");
  addBtn.className = "hc-btn hc-btn-primary";
  addBtn.textContent = "Add to goals";

  const dismissBtn = document.createElement("button");
  dismissBtn.className = "hc-btn";
  dismissBtn.textContent = "Dismiss";

  const closeBtn = document.createElement("button");
  closeBtn.className = "hc-close";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.textContent = "×";

  actions.append(addBtn, dismissBtn);
  text.append(msg, actions);
  row.append(brand, text, closeBtn);
  root.appendChild(row);

  // Send a runtime message to the extension's service worker. The
  // service worker has the chrome.runtime listener that handles
  // "nudge_banner_action" messages — same Add-to-goals path the OS
  // notification uses.
  function send(action) {
    try {
      if (chrome && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(extId || undefined, {
          type: "nudge_banner_action",
          action,
          url: location.href,
          title: document.title,
        });
      }
    } catch (e) {
      // The service worker may have evicted; firing is best-effort.
    }
  }

  function dismiss(action) {
    send(action);
    root.classList.remove(SHOW_CLASS);
    setTimeout(() => root.remove(), 300);
  }

  addBtn.addEventListener("click", () => dismiss("add_to_goals"));
  dismissBtn.addEventListener("click", () => dismiss("dismiss"));
  closeBtn.addEventListener("click", () => dismiss("close"));

  document.documentElement.appendChild(root);
  // Force a reflow so the slide-in transition runs.
  // eslint-disable-next-line no-unused-expressions
  root.offsetHeight;
  root.classList.add(SHOW_CLASS);

  if (lingerMs > 0) {
    setTimeout(() => {
      if (document.body.contains(root)) dismiss("auto_fade");
    }, lingerMs);
  }
}
