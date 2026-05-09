// Layer 1 of essential-page detection: a hand-curated denylist of domains
// the extension should never nudge on. Banking, payment, healthcare,
// government, insurance, package tracking, utility billing, etc. — the
// kind of pages where an overlay or notification feels intrusive.
//
// Hits here short-circuit the entire predict path: no cache lookup, no
// LLM call, no network at all. Layer 2 (the LLM-derived `is_essential`
// flag in PredictResponse) catches the long tail (regional banks,
// niche health portals, country-specific gov) that this list can't.
//
// Suffixes vs contains vs path:
//   - SUFFIX matches `host.endsWith(...)` after stripping `www.`. Catches
//     subdomain variants (m.chase.com, online.bankofamerica.com).
//   - CONTAINS matches `host.includes(...)`. Use sparingly — it's a
//     coarser filter, only for tokens that are unlikely to false-positive
//     ("paypal" inside example-paypal.com is acceptable; "bank" alone is
//     not).
//   - PATH matches against the URL pathname (lowercased). The page's
//     domain might be benign but the path makes it essential
//     (e.g. mybank.com/login/2fa).

export const ESSENTIAL_HOST_SUFFIXES = [
  // ----- Banking / brokerage -----
  "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com",
  "usbank.com", "capitalone.com", "discover.com", "americanexpress.com",
  "amex.com", "barclays.com", "barclaycardus.com", "schwab.com",
  "fidelity.com", "vanguard.com", "etrade.com", "robinhood.com",
  "ally.com", "synchrony.com", "marcus.com", "sofi.com", "venmo.com",
  "cash.app", "wise.com", "revolut.com", "monzo.com", "chime.com",

  // UK / EU
  "hsbc.com", "natwest.com", "lloydsbank.com", "santander.com",
  "halifax.co.uk", "starlingbank.com", "tide.co",
  "deutsche-bank.de", "commerzbank.de", "bnpparibas.com",

  // ----- Payment processors -----
  "paypal.com", "stripe.com", "square.com", "squareup.com",
  "applepay.apple.com", "pay.google.com", "klarna.com",
  "afterpay.com", "affirm.com",

  // ----- Healthcare / patient portals -----
  "mychart.com", "mychart.org", "patientportal.com", "kp.org",
  "cigna.com", "uhc.com", "unitedhealthcare.com", "aetna.com",
  "anthem.com", "humana.com", "bcbs.com", "bluecrossblueshield.com",
  "healthcare.gov", "medicare.gov", "medicaid.gov",
  "goodrx.com", "cvs.com", "walgreens.com",
  "teladoc.com", "amwell.com", "1life.com",
  "nhs.uk",

  // ----- Insurance (auto, home, life) -----
  "geico.com", "progressive.com", "statefarm.com", "allstate.com",
  "libertymutual.com", "farmers.com", "nationwide.com", "esurance.com",
  "metlife.com", "prudential.com", "newyorklife.com",

  // ----- Utility billing -----
  "att.com", "verizon.com", "tmobile.com", "spectrum.com",
  "xfinity.com", "comcast.com", "cox.com", "centurylink.com",
  "duke-energy.com", "pge.com", "coned.com", "nationalgridus.com",
  "edfenergy.com", "octopus.energy",

  // ----- Package tracking -----
  "ups.com", "fedex.com", "usps.com", "dhl.com", "purolator.com",
  "auspost.com.au", "royalmail.com", "deutschepost.de",

  // ----- Government top-levels -----
  ".gov", ".gov.uk", ".gov.au", ".gov.in", ".gc.ca", ".gov.sg",
  ".europa.eu",

  // ----- Specific government services often reached via subdomains -----
  "irs.gov", "ssa.gov", "dmv.org", "uscis.gov", "studentaid.gov",
  "hmrc.gov.uk", "gov.uk", "service.gov.uk",

  // ----- Real estate / lease payments -----
  "zillow.com/myzillow", "redfin.com/account", "rent.com/account",
  "appfolio.com",
];

export const ESSENTIAL_HOST_CONTAINS = [
  // Reasonably unique tokens that survive substring matching without
  // common false-positives.
  "patientportal", "mychart", "myaccount.bank", "online.bank",
  "billpay", "bill-pay",
];

export const ESSENTIAL_PATH_PATTERNS = [
  // Sensitive flows on otherwise-mixed sites.
  /\/login(\/|$)/i,
  /\/signin(\/|$)/i,
  /\/2fa(\/|$)/i,
  /\/checkout(\/|$)/i,
  /\/billing(\/|$)/i,
  /\/payment(s)?(\/|$)/i,
  /\/account\/(security|password|profile)(\/|$)/i,
  /\/tax(es)?(\/|$)/i,
];

function _stripWww(host) {
  return host.startsWith("www.") ? host.slice(4) : host;
}

function _hostMatchesSuffix(host, suffix) {
  // Suffixes that start with "." (like ".gov") match any host that ends
  // with the suffix or equals it without the leading dot. Suffixes
  // without a leading dot match the exact host or any subdomain.
  if (suffix.startsWith(".")) {
    return host === suffix.slice(1) || host.endsWith(suffix);
  }
  return host === suffix || host.endsWith("." + suffix);
}

export function isEssentialUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return false;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (!/^https?:$/i.test(u.protocol)) return false;

  const host = _stripWww(u.hostname.toLowerCase());
  for (const suffix of ESSENTIAL_HOST_SUFFIXES) {
    if (_hostMatchesSuffix(host, suffix.toLowerCase())) return true;
  }
  for (const token of ESSENTIAL_HOST_CONTAINS) {
    if (host.includes(token.toLowerCase())) return true;
  }

  const path = u.pathname.toLowerCase();
  for (const pattern of ESSENTIAL_PATH_PATTERNS) {
    if (pattern.test(path)) return true;
  }

  return false;
}
