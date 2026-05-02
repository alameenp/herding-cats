# Herding Cats — Chrome extension

The browser side of [Herding Cats](../readme.md). When the user navigates to a
new page the extension classifies it against today's goals and surfaces the
result in the popup.

This is the **v0.1 skeleton** — vanilla MV3, no build step. The bar is
"demoable": load unpacked, set a goal, visit a site, see a classification.

## Layout

```
extension/
  manifest.json          MV3 manifest (with a stable dev `key`)
  service_worker.js      tabs.onUpdated -> backend predict
  lib/
    api.js               HerdingCatsAPI client + error classes
    storage.js           chrome.storage.local wrapper
  popup/                 360px popup UI (vanilla CSS)
  options/               Settings + goals + recent activity
  icons/                 Placeholder 16/48/128 PNGs
  tests/                 Vitest unit tests (Node, no Chrome)
```

## Develop

### Load unpacked into Chrome

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on (top right).
3. Click **Load unpacked** and pick this `extension/` directory.
4. Pin the icon to the toolbar so the popup is one click away.

The committed `manifest.json` includes a `key` field, so the extension ID
stays stable across reloads (and across machines, as long as everyone uses
this manifest). See "Stable extension ID" below.

### Switch backend URL

For per-user override (no rebuild), use the options page:

1. Run the backend at `http://localhost:8000` (the `host_permissions` already
   covers it).
2. Open the extension's options page → **Settings** tab.
3. Set **URL** to `http://localhost:8000`, hit **Save**, then **Test
   connection** — you should see "Connected.".

To go back to production, blank the URL field and save.

To change the *default* backend URL the extension ships pointing at — and
every other URL, magic number, or tunable — edit
[`lib/config.js`](lib/config.js). **That is the only file in the extension
where a URL or constant is set.** Don't hardcode in another file; if you
do, please move it back here.

### Run tests

```bash
cd extension
npm install
npm test
```

35 tests across `tests/api.test.js`, `tests/storage.test.js`, and
`tests/service_worker.test.js`. The service-worker tests cover the pure
helpers (`shouldClassifyUrl`, `shouldThrottle`, `buildRequestBody`) — the
event-handler glue is exercised manually for now.

## Stable extension ID

By default Chrome derives an unpacked extension's ID from its install path,
which means the ID changes whenever you re-clone or move the directory. That
breaks anything that hard-codes the ID (e.g. CORS allowlists or
`externally_connectable`).

The fix is the `"key"` field in `manifest.json`: a base64-encoded SubjectPublicKeyInfo
DER for an RSA key. Chrome derives the extension ID deterministically from
this public key, so the ID is the same on every machine that loads the
manifest. See <https://developer.chrome.com/docs/extensions/reference/manifest/key>.

The committed key is a development key — **not** the Web Store signing key.
The corresponding private `.pem` is intentionally not in the repo. Regenerate
your own with:

```bash
openssl genrsa -out herding-cats-dev.pem 2048
openssl rsa -in herding-cats-dev.pem -pubout -outform DER \
  | openssl base64 -A
```

Paste the base64 string into the `key` field, replacing the existing one.

## What's intentionally missing (v0.1)

* No auth / login flow.
* No onboarding wizard.
* No idle / focus detection — every navigation hits the backend (subject to
  the 30-second per-tab throttle).
* No daily summary, no streaks, no animations.
* Tailwind-via-CDN was in the original brief but MV3's content security
  policy blocks remote scripts in extension pages, so the popup uses
  hand-written CSS instead. (The design system is unchanged.)

These are upcoming PRs. See [`docs/architecture.md`](../docs/architecture.md)
for the bigger picture.
