// Renderer for the in-page nudge overlay. Injected via
// chrome.scripting.executeScript with `args: [{ message, countdownSeconds,
// videoUrl, extensionId }]`.
//
// The function runs in the target page's context (NOT the extension's),
// so it can't import from extension modules. Everything it needs comes
// in via the `payload` arg or via lookups on `window`.
//
// The overlay creates intentional friction: a blur layer over the page,
// a centered card with a cats-herded video, a countdown timer, and a
// single "Stay on this page" intervene button. If the user intervenes,
// a 5-minute per-domain cooldown is set. If the countdown completes
// without intervention, the overlay fades and no cooldown is recorded.
//
// All DOM is built via document.createElement + textContent — never
// innerHTML — so the overlay works on pages with strict CSP that block
// inline scripts/HTML strings injected into the page DOM.

function renderNudgeOverlay(payload) {
  const ROOT_ID = "hc-nudge-overlay";
  const SHOW_CLASS = "hc-show";
  const HIDE_CLASS = "hc-hide";

  // Guard against double-injection. The service worker may fire
  // executeScript twice in fast succession on SPA route changes; we
  // want exactly one overlay, not a stack.
  if (typeof window === "undefined") return;
  if (window.__hcNudgeOverlayInjected) return;
  window.__hcNudgeOverlayInjected = true;

  const message =
    (payload && payload.message) || "Off task — back to it?";
  const countdownSeconds = Math.max(
    1,
    Number(payload && payload.countdownSeconds) || 7,
  );
  const videoUrl = (payload && payload.videoUrl) || "";
  const extId = (payload && payload.extensionId) || "";

  // Idempotent: blow away any prior overlay so re-firing on the same
  // tab doesn't stack.
  const stale = document.getElementById(ROOT_ID);
  if (stale) stale.remove();

  // ---------------------------------------------------------------------
  // DOM construction
  // ---------------------------------------------------------------------
  const root = document.createElement("div");
  root.id = ROOT_ID;
  root.setAttribute("role", "alertdialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Herding Cats nudge");

  // Blur background — a full-viewport tinted layer with backdrop-filter
  // applied. Its own div so the opacity-fade animation has a clean
  // target and the card animation runs independently.
  const blurBg = document.createElement("div");
  blurBg.className = "hc-nudge-overlay-blur-bg";

  const card = document.createElement("div");
  card.className = "hc-nudge-overlay-card";

  // Video element. Set src last; let the browser fire `error` if the
  // URL 404s (e.g. asset not yet committed) so the fallback emoji
  // shows in place of a black box.
  const video = document.createElement("video");
  video.className = "hc-nudge-overlay-video";
  video.autoplay = true;
  video.loop = true;
  video.muted = false;
  video.playsInline = true;
  video.setAttribute("playsinline", "");

  const fallback = document.createElement("span");
  fallback.className = "hc-nudge-overlay-fallback";
  fallback.textContent = "\u{1F408}";
  fallback.setAttribute("aria-hidden", "true");
  fallback.style.display = "none";

  const showFallback = () => {
    video.style.display = "none";
    fallback.style.display = "block";
  };

  if (videoUrl) {
    video.addEventListener("error", showFallback, { once: true });
    video.src = videoUrl;
  } else {
    showFallback();
  }

  const msgEl = document.createElement("p");
  msgEl.className = "hc-nudge-overlay-message";
  msgEl.setAttribute("aria-live", "assertive");
  msgEl.textContent = message;

  const actionRow = document.createElement("div");
  actionRow.className = "hc-nudge-overlay-action-row";

  const countdownEl = document.createElement("div");
  countdownEl.className = "hc-nudge-overlay-countdown";
  countdownEl.setAttribute("aria-hidden", "true");
  countdownEl.textContent = String(countdownSeconds);

  const interveneBtn = document.createElement("button");
  interveneBtn.className = "hc-nudge-overlay-intervene";
  interveneBtn.type = "button";
  interveneBtn.textContent = "Stay on this page";

  actionRow.append(countdownEl, interveneBtn);
  card.append(video, fallback, msgEl, actionRow);
  blurBg.appendChild(card);
  root.appendChild(blurBg);

  // ---------------------------------------------------------------------
  // State + lifecycle
  // ---------------------------------------------------------------------
  let remaining = countdownSeconds;
  let tickTimer = null;
  let closed = false;

  // Focus trap rationale: keyboard users who land on a distracting page
  // mid-flow shouldn't have to Tab through host-page chrome to reach
  // the intervene button. Steal focus on mount and re-claim it on any
  // focusin that escapes the overlay subtree.
  const lastActive =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  function trapFocus(e) {
    if (closed) return;
    if (!root.contains(e.target)) {
      e.stopPropagation();
      interveneBtn.focus();
    }
  }

  function onKeydown(e) {
    if (closed) return;
    if (e.key === "Enter" || e.key === " ") {
      // Treat Enter / Space as activate-intervene when focus is on the
      // overlay subtree. The button itself handles its own activation
      // for mouse clicks; this catches the case where focus has been
      // forcibly trapped on the overlay root.
      if (document.activeElement === interveneBtn) return;
      e.preventDefault();
      onIntervene();
    }
  }

  function clearTick() {
    if (tickTimer !== null) {
      clearTimeout(tickTimer);
      tickTimer = null;
    }
  }

  function teardown() {
    if (closed) return;
    closed = true;
    clearTick();
    document.removeEventListener("focusin", trapFocus, true);
    document.removeEventListener("keydown", onKeydown, true);

    root.classList.add(HIDE_CLASS);
    root.classList.remove(SHOW_CLASS);
    setTimeout(() => {
      try {
        root.remove();
      } catch {
        /* ignore */
      }
      try {
        delete window.__hcNudgeOverlayInjected;
      } catch {
        window.__hcNudgeOverlayInjected = false;
      }
      if (lastActive && typeof lastActive.focus === "function") {
        try { lastActive.focus(); } catch { /* ignore */ }
      }
    }, 280);
  }

  function onIntervene() {
    if (closed) return;
    try {
      if (
        typeof chrome !== "undefined" &&
        chrome.runtime &&
        chrome.runtime.sendMessage
      ) {
        const msg = {
          type: "nudge_overlay_intervene",
          domain: location.hostname,
          url: location.href,
        };
        if (extId) {
          chrome.runtime.sendMessage(extId, msg);
        } else {
          chrome.runtime.sendMessage(msg);
        }
      }
    } catch {
      /* best-effort — overlay still closes if the SW is gone */
    }
    teardown();
  }

  function tick() {
    if (closed) return;
    remaining -= 1;
    if (remaining <= 0) {
      countdownEl.textContent = "0";
      // Countdown expired without intervention. No message to the
      // service worker — the next eligible navigation can re-fire.
      teardown();
      return;
    }
    countdownEl.textContent = String(remaining);
    tickTimer = setTimeout(tick, 1000);
  }

  interveneBtn.addEventListener("click", onIntervene);
  document.addEventListener("focusin", trapFocus, true);
  document.addEventListener("keydown", onKeydown, true);

  // Attach to <html> rather than <body> — some sites swap body
  // contents on route change and would orphan the overlay; <html>
  // is stable across SPA navigations within the same document.
  (document.documentElement || document.body).appendChild(root);

  // Mount animation: add SHOW_CLASS on the next frame so the transition
  // from initial (opacity 0 + scale 0.96) to final state runs cleanly.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      root.classList.add(SHOW_CLASS);
    });
  });

  // Focus the intervene button so keyboard users can hit Enter
  // immediately to dismiss.
  try {
    interveneBtn.focus({ preventScroll: true });
  } catch {
    interveneBtn.focus();
  }

  tickTimer = setTimeout(tick, 1000);
}
