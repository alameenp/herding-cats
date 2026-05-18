// Nudge overlay v2 renderer — lifted from
// claude-code-prompts/specs/nudge-design.html.
//
// Exposes window.renderNudgeOverlay(payload) for the service worker to
// invoke via chrome.scripting.executeScript. Builds a card with:
//   - brand header (logo + wordmark, replay + dismiss buttons)
//   - typewriter AI message (payload.message, falls back to a static list)
//   - 7-second countdown (big number + animated cat, one cat per tick)
//   - gradient progress bar
//   - actions: Quick dismiss / "Not a distraction? Add to goals"
//   - "Time's up" + Watch again replay button after countdown completes
//
// DOM is built via document.createElement + textContent + appendChild only
// — no innerHTML — because pages with Trusted Types (claude.ai, github.com,
// etc.) reject HTML string assignments even from a content script's
// isolated world. SVG illustrations are parsed via DOMParser (which is
// Trusted-Types-safe) and grafted in with importNode.

(function () {
  if (window.__hcNudgeOverlayInjected) return;
  window.__hcNudgeOverlayInjected = true;

  /* ============================================================
     Cat SVG markup — lifted byte-for-byte from the design.
     Each function returns an inline SVG string for a 220x110 stage.
     We render via DOMParser+importNode instead of innerHTML so the
     content survives strict-CSP / Trusted-Types pages.
     ============================================================ */

  function cat7_yarnChase() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g class="yarn-spin" style="transform-origin: 40px 88px;">
        <circle cx="40" cy="88" r="11" fill="#C8B8E5"/>
        <path d="M 30 88 Q 40 78 50 88 Q 40 98 30 88 M 35 80 Q 45 90 35 96" stroke="#9A87C5" stroke-width="1" fill="none"/>
      </g>
      <path d="M 51 88 Q 65 80 80 86 Q 95 92 110 84" stroke="#9A87C5" stroke-width="1.2" fill="none" stroke-linecap="round"/>
      <g class="pounce" style="transform-origin: 150px 95px;">
        <g class="tail-wag" style="transform-origin: 195px 78px;">
          <path d="M 195 78 Q 210 60 205 40" stroke="#D88FB0" stroke-width="7" stroke-linecap="round" fill="none"/>
        </g>
        <ellipse cx="160" cy="82" rx="32" ry="16" fill="#D88FB0"/>
        <rect x="125" y="85" width="7" height="14" rx="3" fill="#D88FB0"/>
        <rect x="135" y="87" width="7" height="12" rx="3" fill="#D88FB0"/>
        <rect x="170" y="90" width="7" height="10" rx="3" fill="#D88FB0"/>
        <rect x="180" y="90" width="7" height="10" rx="3" fill="#D88FB0"/>
        <circle cx="118" cy="78" r="15" fill="#D88FB0"/>
        <path d="M 109 70 L 105 63 L 113 68 Z" fill="#D88FB0"/>
        <path d="M 124 70 L 130 64 L 122 68 Z" fill="#D88FB0"/>
        <path d="M 111 69 L 108 65 L 113 68 Z" fill="#B86A92"/>
        <path d="M 124 69 L 128 66 L 122 68 Z" fill="#B86A92"/>
        <ellipse cx="112" cy="78" rx="2.4" ry="2.8" fill="#3A2E4D"/>
        <ellipse cx="122" cy="78" rx="2.4" ry="2.8" fill="#3A2E4D"/>
        <circle cx="112.6" cy="77.2" r="0.8" fill="white"/>
        <circle cx="122.6" cy="77.2" r="0.8" fill="white"/>
        <ellipse cx="117" cy="84" rx="1.6" ry="1.2" fill="#7A4A6A"/>
      </g>
    </svg>`;
  }

  function cat6_chasingButterfly() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g class="pounce" style="transform-origin: 60px 30px; animation-duration: 0.4s;">
        <path d="M 60 30 L 50 22 Q 44 26 50 32 Z M 60 30 L 70 22 Q 76 26 70 32 Z M 60 30 L 52 38 Q 54 42 60 38 Z M 60 30 L 68 38 Q 66 42 60 38 Z" fill="#A8C0E0"/>
        <ellipse cx="60" cy="30" rx="1.2" ry="3" fill="#3A2E4D"/>
      </g>
      <g class="pounce" style="transform-origin: 135px 100px; animation-duration: 0.6s;">
        <g class="tail-wag" style="transform-origin: 165px 85px;">
          <path d="M 165 85 Q 180 75 175 60" stroke="#C8B8E5" stroke-width="6" stroke-linecap="round" fill="none"/>
        </g>
        <path d="M 115 95 Q 110 70 125 60 L 145 60 Q 160 70 155 95 Z" fill="#C8B8E5"/>
        <rect x="122" y="48" width="6" height="14" rx="3" fill="#C8B8E5" transform="rotate(-12 125 55)"/>
        <rect x="142" y="48" width="6" height="14" rx="3" fill="#C8B8E5" transform="rotate(12 145 55)"/>
        <circle cx="135" cy="50" r="14" fill="#C8B8E5"/>
        <path d="M 124 41 L 122 32 L 130 40 Z" fill="#C8B8E5"/>
        <path d="M 146 41 L 148 32 L 140 40 Z" fill="#C8B8E5"/>
        <path d="M 126 40 L 125 35 L 130 40 Z" fill="#9A87C5"/>
        <path d="M 144 40 L 145 35 L 140 40 Z" fill="#9A87C5"/>
        <ellipse cx="129" cy="49" rx="2" ry="2.4" fill="#3A2E4D"/>
        <ellipse cx="141" cy="49" rx="2" ry="2.4" fill="#3A2E4D"/>
        <circle cx="129.5" cy="48.2" r="0.7" fill="white"/>
        <circle cx="141.5" cy="48.2" r="0.7" fill="white"/>
        <path d="M 133 55 L 137 55 L 135 57 Z" fill="#7A4A6A"/>
      </g>
    </svg>`;
  }

  function cat5_lookingAway() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g style="opacity: 0.7;">
        <rect x="186" y="36" width="20" height="28" rx="3" fill="#A8C0E0"/>
        <rect x="189" y="40" width="14" height="3" rx="0.5" fill="#7A95C5"/>
        <rect x="189" y="46" width="10" height="2" rx="0.5" fill="#7A95C5"/>
        <rect x="189" y="51" width="12" height="2" rx="0.5" fill="#7A95C5"/>
      </g>
      <g class="breathe">
        <g class="tail-wag" style="transform-origin: 70px 90px;">
          <path d="M 70 90 Q 55 80 60 65" stroke="#D88FB0" stroke-width="6" stroke-linecap="round" fill="none"/>
        </g>
        <path d="M 85 100 Q 75 70 90 60 L 130 60 Q 145 70 135 100 Z" fill="#D88FB0"/>
        <circle cx="135" cy="58" r="16" fill="#D88FB0"/>
        <path d="M 124 49 L 122 39 L 132 47 Z" fill="#D88FB0"/>
        <path d="M 146 49 L 148 39 L 140 47 Z" fill="#D88FB0"/>
        <path d="M 126 47 L 125 41 L 132 47 Z" fill="#B86A92"/>
        <path d="M 144 47 L 145 41 L 140 47 Z" fill="#B86A92"/>
        <ellipse cx="146" cy="58" rx="2.2" ry="2.6" fill="#3A2E4D"/>
        <ellipse cx="138" cy="58" rx="2.2" ry="2.6" fill="#3A2E4D"/>
        <circle cx="146.7" cy="57.2" r="0.7" fill="white"/>
        <circle cx="138.7" cy="57.2" r="0.7" fill="white"/>
        <path d="M 141 64 L 145 64 L 143 66 Z" fill="#7A4A6A"/>
      </g>
    </svg>`;
  }

  function cat4_headTurning() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g class="breathe">
        <g class="tail-calm" style="transform-origin: 70px 92px;">
          <path d="M 70 92 Q 58 84 64 70" stroke="#A8C0E0" stroke-width="6" stroke-linecap="round" fill="none"/>
        </g>
        <path d="M 80 100 Q 72 68 100 56 L 130 56 Q 152 68 144 100 Z" fill="#A8C0E0"/>
        <circle cx="112" cy="50" r="17" fill="#A8C0E0"/>
        <path d="M 100 40 L 98 30 L 108 38 Z" fill="#A8C0E0"/>
        <path d="M 124 40 L 126 30 L 116 38 Z" fill="#A8C0E0"/>
        <path d="M 102 38 L 101 33 L 108 38 Z" fill="#7A95C5"/>
        <path d="M 122 38 L 123 33 L 116 38 Z" fill="#7A95C5"/>
        <path d="M 108 45 Q 110 43.5 112 45 Q 114 43.5 116 45" stroke="#7A95C5" stroke-width="1" stroke-linecap="round" fill="none" opacity="0.5"/>
        <ellipse cx="108" cy="50" rx="2.2" ry="2.6" fill="#3A2E4D"/>
        <ellipse cx="118" cy="50" rx="2.2" ry="2.6" fill="#3A2E4D"/>
        <circle cx="108.5" cy="49.2" r="0.7" fill="white"/>
        <circle cx="118.5" cy="49.2" r="0.7" fill="white"/>
        <path d="M 110 56 L 114 56 L 112 58 Z" fill="#7A4A6A"/>
        <path d="M 112 58 Q 110 60 108 59 M 112 58 Q 114 60 116 59" stroke="#3A2E4D" stroke-width="1" fill="none" stroke-linecap="round"/>
      </g>
    </svg>`;
  }

  function cat3_approachingBook() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g>
        <rect x="158" y="74" width="46" height="24" rx="2" fill="#FFFFFF" stroke="#DDD0E0" stroke-width="1.4"/>
        <line x1="181" y1="74" x2="181" y2="98" stroke="#DDD0E0" stroke-width="1"/>
        <path d="M 165 80 L 178 80 M 165 85 L 175 85 M 165 90 L 177 90" stroke="#B5A8C5" stroke-width="0.8" stroke-linecap="round"/>
        <path d="M 186 80 L 199 80 M 186 85 L 196 85 M 186 90 L 198 90" stroke="#B5A8C5" stroke-width="0.8" stroke-linecap="round"/>
      </g>
      <g class="breathe">
        <g class="tail-calm" style="transform-origin: 32px 76px;">
          <path d="M 32 76 Q 20 64 26 50" stroke="#C8B8E5" stroke-width="6" stroke-linecap="round" fill="none"/>
        </g>
        <ellipse cx="80" cy="80" rx="42" ry="18" fill="#C8B8E5"/>
        <rect x="50" y="92" width="7" height="10" rx="3" fill="#C8B8E5"/>
        <rect x="64" y="92" width="7" height="10" rx="3" fill="#C8B8E5"/>
        <rect x="90" y="92" width="7" height="10" rx="3" fill="#C8B8E5"/>
        <rect x="104" y="92" width="7" height="10" rx="3" fill="#C8B8E5"/>
        <circle cx="120" cy="68" r="16" fill="#C8B8E5"/>
        <path d="M 108 58 L 106 48 L 116 56 Z" fill="#C8B8E5"/>
        <path d="M 132 58 L 134 48 L 124 56 Z" fill="#C8B8E5"/>
        <path d="M 110 56 L 109 50 L 116 56 Z" fill="#9A87C5"/>
        <path d="M 130 56 L 131 50 L 124 56 Z" fill="#9A87C5"/>
        <ellipse cx="115" cy="68" rx="2.2" ry="2.6" fill="#3A2E4D"/>
        <ellipse cx="125" cy="68" rx="2.2" ry="2.6" fill="#3A2E4D"/>
        <circle cx="115.6" cy="67.2" r="0.7" fill="white"/>
        <circle cx="125.6" cy="67.2" r="0.7" fill="white"/>
        <path d="M 118 73 L 122 73 L 120 75 Z" fill="#7A4A6A"/>
      </g>
    </svg>`;
  }

  function cat2_loafedReading() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g>
        <path d="M 80 96 L 80 76 L 110 78 L 110 96 Z" fill="#FFFFFF" stroke="#DDD0E0" stroke-width="1.4"/>
        <path d="M 110 78 L 140 76 L 140 96 L 110 96 Z" fill="#FFFFFF" stroke="#DDD0E0" stroke-width="1.4"/>
        <path d="M 85 82 L 105 83 M 85 86 L 103 87 M 85 90 L 105 91" stroke="#B5A8C5" stroke-width="0.8" stroke-linecap="round"/>
        <path d="M 115 83 L 135 82 M 115 87 L 133 86 M 115 91 L 135 90" stroke="#B5A8C5" stroke-width="0.8" stroke-linecap="round"/>
      </g>
      <g class="breathe" style="animation-duration: 3s;">
        <path d="M 175 76 Q 185 74 185 64 Q 184 56 174 58" stroke="#D88FB0" stroke-width="6" stroke-linecap="round" fill="none"/>
        <path d="M 145 78 Q 145 56 165 50 L 170 50 Q 192 56 192 78 Z" fill="#D88FB0"/>
        <circle cx="160" cy="52" r="13" fill="#D88FB0"/>
        <path d="M 151 44 L 149 36 L 156 42 Z" fill="#D88FB0"/>
        <path d="M 169 44 L 171 36 L 164 42 Z" fill="#D88FB0"/>
        <path d="M 153 42 L 152 38 L 156 42 Z" fill="#B86A92"/>
        <path d="M 167 42 L 168 38 L 164 42 Z" fill="#B86A92"/>
        <path d="M 155 47 Q 158 45 160 47 Q 162 45 165 47" stroke="#B86A92" stroke-width="0.8" stroke-linecap="round" fill="none" opacity="0.55"/>
        <ellipse cx="156" cy="53" rx="1.8" ry="2.2" fill="#3A2E4D"/>
        <ellipse cx="164" cy="53" rx="1.8" ry="2.2" fill="#3A2E4D"/>
        <circle cx="156.4" cy="52.4" r="0.6" fill="white"/>
        <circle cx="164.4" cy="52.4" r="0.6" fill="white"/>
        <path d="M 158.5 57 L 161.5 57 L 160 59 Z" fill="#7A4A6A"/>
      </g>
    </svg>`;
  }

  function cat1_focused() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g>
        <path d="M 86 96 L 86 70 L 110 72 L 110 96 Z" fill="#FFFFFF" stroke="#DDD0E0" stroke-width="1.4"/>
        <path d="M 110 72 L 134 70 L 134 96 L 110 96 Z" fill="#FFFFFF" stroke="#DDD0E0" stroke-width="1.4"/>
        <line x1="110" y1="72" x2="110" y2="96" stroke="#DDD0E0" stroke-width="1"/>
        <path class="text-line" d="M 90 78 L 106 78" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round"/>
        <path class="text-line" d="M 90 82 L 104 82" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round" style="animation-delay: -0.6s;"/>
        <path class="text-line" d="M 90 86 L 106 86" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round" style="animation-delay: -1.2s;"/>
        <path class="text-line" d="M 90 90 L 102 90" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round" style="animation-delay: -1.8s;"/>
        <path class="text-line" d="M 114 78 L 130 78" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round" style="animation-delay: -0.3s;"/>
        <path class="text-line" d="M 114 82 L 128 82" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round" style="animation-delay: -0.9s;"/>
        <path class="text-line" d="M 114 86 L 130 86" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round" style="animation-delay: -1.5s;"/>
      </g>
      <g class="breathe" style="animation-duration: 3.6s;">
        <path d="M 38 96 Q 22 86 30 70 Q 42 56 70 60 Q 82 64 78 78 Q 76 92 60 94 Q 48 96 38 96 Z" fill="#A8C0E0"/>
        <circle cx="60" cy="56" r="14" fill="#A8C0E0"/>
        <path d="M 50 48 L 48 38 L 56 46 Z" fill="#A8C0E0"/>
        <path d="M 70 48 L 72 38 L 64 46 Z" fill="#A8C0E0"/>
        <path d="M 52 46 L 51 41 L 56 46 Z" fill="#7A95C5"/>
        <path d="M 68 46 L 69 41 L 64 46 Z" fill="#7A95C5"/>
        <path d="M 54 56 Q 56 58 58 56" stroke="#3A2E4D" stroke-width="1.4" fill="none" stroke-linecap="round"/>
        <path d="M 62 56 Q 64 58 66 56" stroke="#3A2E4D" stroke-width="1.4" fill="none" stroke-linecap="round"/>
        <path d="M 58.5 61 L 61.5 61 L 60 63 Z" fill="#7A4A6A"/>
        <path d="M 40 58 L 50 58 M 40 61 L 50 61 M 70 58 L 80 58 M 70 61 L 80 61" stroke="#3A2E4D" stroke-width="0.5" stroke-linecap="round" opacity="0.3"/>
      </g>
    </svg>`;
  }

  function cat0_triumph() {
    return `<svg width="220" height="110" viewBox="0 0 220 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g>
        <path d="M 86 96 L 86 70 L 110 72 L 110 96 Z" fill="#FFFFFF" stroke="#DDD0E0" stroke-width="1.4"/>
        <path d="M 110 72 L 134 70 L 134 96 L 110 96 Z" fill="#FFFFFF" stroke="#DDD0E0" stroke-width="1.4"/>
        <line x1="110" y1="72" x2="110" y2="96" stroke="#DDD0E0" stroke-width="1"/>
        <path d="M 90 78 L 106 78 M 90 82 L 104 82 M 90 86 L 106 86 M 114 78 L 130 78 M 114 82 L 128 82 M 114 86 L 130 86" stroke="#B5A8C5" stroke-width="1" stroke-linecap="round"/>
      </g>
      <g class="pounce" style="transform-origin: 165px 35px; animation-duration: 0.9s;">
        <circle cx="165" cy="35" r="14" fill="#D88FB0"/>
        <path d="M 159 36 L 163 40 L 171 31" stroke="white" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
      <circle cx="148" cy="22" r="1.6" fill="#D88FB0" opacity="0.8"/>
      <circle cx="182" cy="50" r="1.2" fill="#A8C0E0" opacity="0.8"/>
      <circle cx="178" cy="22" r="1" fill="#C8B8E5" opacity="0.8"/>
      <g class="breathe" style="animation-duration: 3.6s;">
        <path d="M 38 96 Q 22 86 30 70 Q 42 56 70 60 Q 82 64 78 78 Q 76 92 60 94 Q 48 96 38 96 Z" fill="#D88FB0"/>
        <circle cx="60" cy="56" r="14" fill="#D88FB0"/>
        <path d="M 50 48 L 48 38 L 56 46 Z" fill="#D88FB0"/>
        <path d="M 70 48 L 72 38 L 64 46 Z" fill="#D88FB0"/>
        <path d="M 52 46 L 51 41 L 56 46 Z" fill="#B86A92"/>
        <path d="M 68 46 L 69 41 L 64 46 Z" fill="#B86A92"/>
        <path d="M 54 55 Q 56 58 58 55" stroke="#3A2E4D" stroke-width="1.4" fill="none" stroke-linecap="round"/>
        <path d="M 62 55 Q 64 58 66 55" stroke="#3A2E4D" stroke-width="1.4" fill="none" stroke-linecap="round"/>
        <path d="M 58.5 61 L 61.5 61 L 60 63 Z" fill="#7A4A6A"/>
        <path d="M 60 63 Q 58 65 56 64 M 60 63 Q 62 65 64 64" stroke="#3A2E4D" stroke-width="1" fill="none" stroke-linecap="round"/>
      </g>
    </svg>`;
  }

  const cats = [
    cat7_yarnChase,
    cat6_chasingButterfly,
    cat5_lookingAway,
    cat4_headTurning,
    cat3_approachingBook,
    cat2_loafedReading,
    cat1_focused,
    cat0_triumph,
  ];

  // Brand logo SVG (the cat head with mauve ears + wordmark in the brand
  // row). Lifted byte-for-byte from the design's <body>.
  const BRAND_LOGO_SVG = `<svg width="32" height="29" viewBox="0 0 40 36" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M 8 14 L 12 7 L 16 13 Z" fill="#D88FB0" stroke="#D88FB0" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"></path>
    <path d="M 32 14 L 28 7 L 24 13 Z" fill="#D88FB0" stroke="#D88FB0" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"></path>
    <path d="M 11 13 L 13 9 L 15 12 Z" fill="#B86A92" stroke="#B86A92" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"></path>
    <path d="M 29 13 L 27 9 L 25 12 Z" fill="#B86A92" stroke="#B86A92" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"></path>
    <ellipse cx="20" cy="22" rx="13.5" ry="11.5" fill="#D88FB0"></ellipse>
    <path d="M 16.5 17 Q 18.5 15 20 16.5 Q 21.5 15 23.5 17" stroke="#B86A92" stroke-width="1.2" stroke-linecap="round" fill="none" opacity="0.55"></path>
    <ellipse cx="14.5" cy="22" rx="2.3" ry="2.7" fill="#3A2E4D"></ellipse>
    <circle cx="15.2" cy="21.1" r="0.9" fill="white"></circle>
    <ellipse cx="25.5" cy="22" rx="2.3" ry="2.7" fill="#3A2E4D"></ellipse>
    <circle cx="26.2" cy="21.1" r="0.9" fill="white"></circle>
    <path d="M 18.5 26 Q 20 27.5 21.5 26 Q 21 25 20 25 Q 19 25 18.5 26 Z" fill="#7A4A6A"></path>
    <path d="M 20 27.5 Q 18.5 29.5 17 28.5 M 20 27.5 Q 21.5 29.5 23 28.5" stroke="#3A2E4D" stroke-width="1.1" fill="none" stroke-linecap="round"></path>
  </svg>`;

  const REPLAY_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
    <path d="M 2 6 A 4 4 0 1 1 6 10"></path>
    <path d="M 2 3 L 2 6 L 5 6"></path>
  </svg>`;

  const DISMISS_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" xmlns="http://www.w3.org/2000/svg">
    <path d="M 3 3 L 11 11 M 11 3 L 3 11"></path>
  </svg>`;

  const PAW_ICON_SVG = `<svg class="paw" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="3.5" cy="5" rx="1.4" ry="1.7"></ellipse>
    <ellipse cx="7.2" cy="3.2" rx="1.4" ry="1.7"></ellipse>
    <ellipse cx="11" cy="4.2" rx="1.4" ry="1.7"></ellipse>
    <ellipse cx="13.6" cy="7.2" rx="1.2" ry="1.4"></ellipse>
    <path d="M 4.5 11.5 Q 4.5 8 8 8 Q 11.5 8 11.5 11.5 Q 11.5 14 8 14 Q 4.5 14 4.5 11.5 Z"></path>
  </svg>`;

  /* ============================================================
     Fallback nudge text — used when payload.message is empty (rare,
     e.g. on cache hits with no nudge text). Short dry-humor lines.
     ============================================================ */
  const FALLBACK_MESSAGES = [
    "You wandered onto Reddit. Your goal hasn't moved.",
    "Tab swap detected. Your work is still where you left it.",
    "Hacker News will still be there at 5 PM.",
    "You opened this without intent. The intent is to refocus.",
    "Three seconds ago you had a goal. It's still your goal.",
    "Twitter again — this is the fourth visit in an hour.",
    "YouTube is open. The deadline still doesn't watch itself.",
  ];

  /* ============================================================
     SVG parsing helper — DOMParser is Trusted-Types-safe because it
     parses to a separate Document and we import nodes into the live
     DOM via document.importNode. No string ever touches innerHTML.
     ============================================================ */
  function _svgFromString(svgString) {
    const doc = new DOMParser().parseFromString(svgString, "image/svg+xml");
    const root = doc.documentElement;
    return document.importNode(root, true);
  }

  function _el(tag, opts, ...children) {
    const node = document.createElement(tag);
    if (opts) {
      if (opts.className) node.className = opts.className;
      if (opts.id) node.id = opts.id;
      if (opts.text != null) node.textContent = opts.text;
      if (opts.attrs) {
        for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, v);
      }
    }
    for (const c of children) {
      if (c == null) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  /* ============================================================
     The exported renderer. The service worker calls this via
     chrome.scripting.executeScript({ func: () => renderNudgeOverlay(payload) }).
     Idempotent — repeat invocations on the same tab tear down the
     existing overlay and rebuild it (handy for the replay path).
     ============================================================ */
  window.renderNudgeOverlay = function renderNudgeOverlay(payload) {
    payload = payload || {};
    const countdownSeconds = Number(payload.countdownSeconds) || 7;
    const tabId = payload.tabId;
    const messageText =
      payload.message && String(payload.message).trim()
        ? String(payload.message).trim()
        : FALLBACK_MESSAGES[Math.floor(Math.random() * FALLBACK_MESSAGES.length)];

    // Tear down any prior instance (replay path or double-injection).
    const prior = document.getElementById("hc-nudge-host");
    if (prior) prior.remove();

    // Mount on document.documentElement — some pages run content scripts
    // before <body> exists.
    const hostDiv = _el("div", { id: "hc-nudge-host" });
    document.documentElement.appendChild(hostDiv);

    const backdrop = _el("div", { className: "hc-nudge-backdrop" });
    hostDiv.appendChild(backdrop);

    const nudgeCard = _el("div", { className: "nudge", id: "nudge" });
    backdrop.appendChild(nudgeCard);

    /* --- Brand header ---------------------------------------- */
    const brand = _el("div", { className: "brand" });
    const brandLeft = _el("div", { className: "brand-left" });
    brandLeft.appendChild(_svgFromString(BRAND_LOGO_SVG));
    brandLeft.appendChild(_el("span", { className: "wordmark", text: "Herding Cats" }));
    brand.appendChild(brandLeft);

    const replayBtn = _el("button", {
      className: "replay",
      id: "replayBtn",
      attrs: { "aria-label": "Watch again", type: "button" },
    });
    replayBtn.appendChild(_svgFromString(REPLAY_ICON_SVG));
    replayBtn.appendChild(document.createTextNode(" Watch again"));
    brand.appendChild(replayBtn);

    const dismissBtn = _el("button", {
      className: "dismiss",
      id: "dismissBtn",
      attrs: { "aria-label": "Dismiss", type: "button" },
    });
    dismissBtn.appendChild(_svgFromString(DISMISS_ICON_SVG));
    brand.appendChild(dismissBtn);

    nudgeCard.appendChild(brand);

    /* --- AI message (typewriter target) ---------------------- */
    const aiMessage = _el("p", { className: "ai-message", id: "aiMessage" });
    const aiText = _el("span", { id: "aiText" });
    const cursor = _el("span", { className: "typing-cursor", id: "cursor" });
    aiMessage.appendChild(aiText);
    aiMessage.appendChild(cursor);
    nudgeCard.appendChild(aiMessage);

    /* --- Countdown panel ------------------------------------- */
    const countdown = _el("div", { className: "countdown" });
    const countNum = _el("div", { className: "count-num", id: "countNum" });
    countNum.appendChild(_el("span", { className: "swap", text: String(countdownSeconds) }));
    countdown.appendChild(countNum);

    const catFrame = _el("div", { className: "cat-frame" });
    const catStage = _el("div", { className: "cat-stage", id: "catStage" });
    catFrame.appendChild(catStage);
    countdown.appendChild(catFrame);
    nudgeCard.appendChild(countdown);

    /* --- Progress bar ---------------------------------------- */
    const progress = _el("div", { className: "progress" });
    const progressBar = _el("span", { id: "progressBar" });
    progress.appendChild(progressBar);
    nudgeCard.appendChild(progress);

    /* --- Action buttons -------------------------------------- */
    const actions = _el("div", { className: "actions" });
    const quickDismiss = _el("button", {
      className: "btn btn-quiet",
      id: "quickDismiss",
      text: "Quick dismiss",
      attrs: { type: "button" },
    });
    const addToGoals = _el("button", {
      className: "btn btn-primary",
      id: "addToGoals",
      attrs: { type: "button" },
    });
    addToGoals.appendChild(_svgFromString(PAW_ICON_SVG));
    addToGoals.appendChild(document.createTextNode(" Not a distraction? Add to goals"));
    actions.appendChild(quickDismiss);
    actions.appendChild(addToGoals);
    nudgeCard.appendChild(actions);

    /* --- Footnote -------------------------------------------- */
    const footnote = _el("p", { className: "footnote", id: "footnote" });
    _renderFootnote(footnote, countdownSeconds);
    nudgeCard.appendChild(footnote);

    /* --- Toast ----------------------------------------------- */
    const toast = _el("div", {
      className: "toast",
      id: "toast",
      text: "Added to your goals",
    });
    backdrop.appendChild(toast);

    /* ============================================================
       Typewriter — substitutes the design's window.claude.complete
       mock with payload.message (= result.nudge from /predict).
       ============================================================ */
    let typeTimer = null;
    function runTypewriter(text) {
      cursor.style.display = "inline-block";
      aiText.textContent = "";
      let i = 0;
      function tick() {
        if (i <= text.length) {
          aiText.textContent = text.slice(0, i);
          i++;
          typeTimer = setTimeout(tick, 22);
        } else {
          setTimeout(() => { cursor.style.display = "none"; }, 400);
          typeTimer = null;
        }
      }
      tick();
    }

    /* ============================================================
       Countdown machinery
       ============================================================ */
    let currentSecond = countdownSeconds;
    let interval = null;

    function renderTick() {
      // Number
      const newCountNum = _el("span", {
        className: "swap",
        text: String(currentSecond),
      });
      countNum.textContent = "";
      countNum.appendChild(newCountNum);
      if (currentSecond === 0) countNum.classList.add("zero");
      else countNum.classList.remove("zero");

      // Cat — index = (total - currentSecond), capped to 7 (cat0_triumph).
      const idx = Math.min(cats.length - 1, countdownSeconds - currentSecond);
      catStage.textContent = "";
      catStage.appendChild(_svgFromString(cats[idx]()));

      // Progress bar
      const pct = ((countdownSeconds - currentSecond) / countdownSeconds) * 100;
      progressBar.style.transform = `scaleX(${pct / 100})`;

      // Footnote
      if (currentSecond > 0) {
        _renderFootnote(footnote, currentSecond);
      } else {
        footnote.textContent = "Time's up — back to your goal";
        nudgeCard.classList.add("finished");
      }
    }

    function startCountdown() {
      currentSecond = countdownSeconds;
      nudgeCard.classList.remove("finished");
      nudgeCard.style.transition = "";
      nudgeCard.style.opacity = "";
      nudgeCard.style.transform = "";
      renderTick();
      interval = setInterval(() => {
        currentSecond -= 1;
        if (currentSecond < 0) {
          clearInterval(interval);
          interval = null;
          // Hold the final cat. No runtime message — passive timeout
          // does not engage the strict-mode cooldown.
          return;
        }
        renderTick();
      }, 1000);
    }

    /* ============================================================
       Engage + close paths
       ============================================================ */
    function fadeOut() {
      nudgeCard.style.transition = "opacity 300ms ease, transform 300ms ease";
      nudgeCard.style.opacity = "0";
      nudgeCard.style.transform = "translateY(8px) scale(0.98)";
      backdrop.classList.add("hc-fade-out");
    }

    function engageAndClose(action) {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      if (typeTimer) {
        clearTimeout(typeTimer);
        typeTimer = null;
      }
      try {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage({
            type: "nudge_overlay_action",
            action,
            domain: location.hostname,
            tabId,
          });
        }
      } catch {
        /* Some pages (chrome://, view-source) reject sendMessage. Best
         * effort — the overlay should still close. */
      }
      fadeOut();
      setTimeout(() => {
        const host = document.getElementById("hc-nudge-host");
        if (host) host.remove();
      }, 320);
    }

    dismissBtn.addEventListener("click", () => engageAndClose("dismiss"));
    quickDismiss.addEventListener("click", () => engageAndClose("dismiss"));
    addToGoals.addEventListener("click", () => {
      toast.classList.add("show");
      setTimeout(() => toast.classList.remove("show"), 2400);
      engageAndClose("add_to_goals");
    });
    replayBtn.addEventListener("click", () => {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      startCountdown();
    });

    /* Focus the primary action so a keyboard user can Enter-to-engage. */
    try {
      addToGoals.focus();
    } catch {
      /* a fresh document.documentElement append in some embedded
       * iframes throws; safe to ignore. */
    }

    /* Kickoff */
    runTypewriter(messageText);
    startCountdown();
  };

  function _renderFootnote(footnoteEl, seconds) {
    // Clear + rebuild: "Nudge · auto-dismiss in <n>s"
    footnoteEl.textContent = "";
    footnoteEl.appendChild(document.createTextNode("Nudge · auto-dismiss in "));
    const span = _el("span", { id: "ftCount", text: String(seconds) });
    footnoteEl.appendChild(span);
    footnoteEl.appendChild(document.createTextNode("s"));
  }
})();
