import { describe, it, expect } from "vitest";

import {
  ESSENTIAL_HOST_SUFFIXES,
  isEssentialUrl,
} from "../lib/essential-domains.js";

describe("isEssentialUrl: banking", () => {
  it("matches well-known US banks", () => {
    expect(isEssentialUrl("https://www.chase.com/")).toBe(true);
    expect(isEssentialUrl("https://www.bankofamerica.com/login")).toBe(true);
    expect(isEssentialUrl("https://www.wellsfargo.com/")).toBe(true);
  });

  it("matches subdomains via host suffix", () => {
    expect(isEssentialUrl("https://m.chase.com/account")).toBe(true);
    expect(isEssentialUrl("https://online.bankofamerica.com/")).toBe(true);
    expect(isEssentialUrl("https://secure.fidelity.com/x")).toBe(true);
  });

  it("matches without www", () => {
    expect(isEssentialUrl("https://chase.com/")).toBe(true);
    expect(isEssentialUrl("https://www.chase.com/")).toBe(true);
  });

  it("matches international banks listed in the suffixes", () => {
    expect(isEssentialUrl("https://www.hsbc.com/")).toBe(true);
    expect(isEssentialUrl("https://www.lloydsbank.com/")).toBe(true);
  });
});

describe("isEssentialUrl: payment processors", () => {
  it("matches paypal/stripe/venmo", () => {
    expect(isEssentialUrl("https://www.paypal.com/")).toBe(true);
    expect(isEssentialUrl("https://stripe.com/dashboard")).toBe(true);
    expect(isEssentialUrl("https://venmo.com/")).toBe(true);
  });
});

describe("isEssentialUrl: government suffixes", () => {
  it("matches any .gov host", () => {
    expect(isEssentialUrl("https://www.irs.gov/payments")).toBe(true);
    expect(isEssentialUrl("https://ca.gov/anything")).toBe(true);
    expect(isEssentialUrl("https://anything.state.ny.gov/")).toBe(true);
  });

  it("matches .gov.uk and .gov.au", () => {
    expect(isEssentialUrl("https://www.hmrc.gov.uk/")).toBe(true);
    expect(isEssentialUrl("https://my.gov.au/")).toBe(true);
  });

  it("matches gov.uk service hosts", () => {
    expect(isEssentialUrl("https://www.gov.uk/check-vehicle-tax")).toBe(true);
  });

  it("matches the EU domain", () => {
    expect(isEssentialUrl("https://ec.europa.eu/anything")).toBe(true);
  });
});

describe("isEssentialUrl: healthcare", () => {
  it("matches MyChart and patient portal hosts", () => {
    expect(isEssentialUrl("https://mychart.com/")).toBe(true);
    expect(isEssentialUrl("https://anything.mychart.com/")).toBe(true);
    // CONTAINS layer catches `patientportal` anywhere in the hostname.
    expect(isEssentialUrl("https://my.patientportal.example.com/")).toBe(true);
  });

  it("matches `mychart` substring in hostname", () => {
    // The CONTAINS layer catches mid-host occurrences like
    // mychart.somehospital.org.
    expect(isEssentialUrl("https://mychart.somehospital.org/")).toBe(true);
  });

  it("matches insurer/healthcare top-levels", () => {
    expect(isEssentialUrl("https://www.cigna.com/")).toBe(true);
    expect(isEssentialUrl("https://www.uhc.com/")).toBe(true);
    expect(isEssentialUrl("https://www.healthcare.gov/")).toBe(true);
    expect(isEssentialUrl("https://www.nhs.uk/")).toBe(true);
  });
});

describe("isEssentialUrl: utility billing & package tracking", () => {
  it("matches utilities", () => {
    expect(isEssentialUrl("https://www.att.com/")).toBe(true);
    expect(isEssentialUrl("https://www.pge.com/")).toBe(true);
  });

  it("matches package carriers", () => {
    expect(isEssentialUrl("https://www.fedex.com/tracking")).toBe(true);
    expect(isEssentialUrl("https://www.ups.com/")).toBe(true);
    expect(isEssentialUrl("https://www.dhl.com/track")).toBe(true);
  });
});

describe("isEssentialUrl: path patterns", () => {
  it("matches /login on any host", () => {
    expect(isEssentialUrl("https://example.com/login")).toBe(true);
    expect(isEssentialUrl("https://example.com/Login/2fa")).toBe(true);
  });

  it("matches /checkout, /billing, /payments", () => {
    expect(isEssentialUrl("https://shop.example.com/checkout/step-2")).toBe(true);
    expect(isEssentialUrl("https://example.com/billing")).toBe(true);
    expect(isEssentialUrl("https://example.com/account/payments")).toBe(true);
  });

  it("does NOT match unrelated paths", () => {
    expect(isEssentialUrl("https://example.com/blog/post")).toBe(false);
    expect(isEssentialUrl("https://example.com/about")).toBe(false);
  });
});

describe("isEssentialUrl: negatives", () => {
  it("returns false for shopping / social / news", () => {
    expect(isEssentialUrl("https://www.amazon.com/dp/B08N5WRWNW")).toBe(false);
    expect(isEssentialUrl("https://twitter.com/elonmusk")).toBe(false);
    expect(isEssentialUrl("https://www.cnn.com/news/world")).toBe(false);
    expect(isEssentialUrl("https://www.youtube.com/watch?v=ABC")).toBe(false);
  });

  it("returns false for invalid input", () => {
    expect(isEssentialUrl("")).toBe(false);
    expect(isEssentialUrl(null)).toBe(false);
    expect(isEssentialUrl(undefined)).toBe(false);
    expect(isEssentialUrl("not a url")).toBe(false);
  });

  it("returns false for non-http schemes", () => {
    expect(isEssentialUrl("file:///Users/me/x.html")).toBe(false);
    expect(isEssentialUrl("chrome://settings")).toBe(false);
  });
});

describe("ESSENTIAL_HOST_SUFFIXES", () => {
  it("is a non-empty array of strings", () => {
    expect(Array.isArray(ESSENTIAL_HOST_SUFFIXES)).toBe(true);
    expect(ESSENTIAL_HOST_SUFFIXES.length).toBeGreaterThan(20);
    for (const s of ESSENTIAL_HOST_SUFFIXES) {
      expect(typeof s).toBe("string");
      expect(s.length).toBeGreaterThan(0);
    }
  });
});
