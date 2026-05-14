import { describe, it, expect } from "vitest";

import { canonicalizeUrl, trimForLLM } from "../lib/url-canonical.js";

describe("canonicalizeUrl", () => {
  it("strips YouTube tracking params but keeps the video id", () => {
    const got = canonicalizeUrl(
      "https://www.youtube.com/watch?v=ABC123&t=42&list=PLxyz&ab_channel=SomeOne&si=tok",
    );
    // v= is semantic — it identifies the video.
    expect(got).toBe("https://www.youtube.com/watch?v=ABC123");
  });

  it("strips UTM params", () => {
    const got = canonicalizeUrl(
      "https://example.com/article?id=42&utm_source=twitter&utm_medium=social&utm_campaign=q2",
    );
    expect(got).toBe("https://example.com/article?id=42");
  });

  it("strips click identifiers (fbclid, gclid, msclkid)", () => {
    expect(
      canonicalizeUrl("https://example.com/?fbclid=xyz&gclid=abc&msclkid=q"),
    ).toBe("https://example.com/");
  });

  it("drops the fragment entirely", () => {
    expect(canonicalizeUrl("https://example.com/article#section-2")).toBe(
      "https://example.com/article",
    );
    expect(
      canonicalizeUrl("https://example.com/article?id=42#section-2"),
    ).toBe("https://example.com/article?id=42");
  });

  it("collapses URLs that differ only in tracking params to one canonical form", () => {
    const a = canonicalizeUrl(
      "https://www.youtube.com/watch?v=ABC&t=10",
    );
    const b = canonicalizeUrl(
      "https://www.youtube.com/watch?v=ABC&t=999&list=mix",
    );
    const c = canonicalizeUrl(
      "https://www.youtube.com/watch?v=ABC#t=42",
    );
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it("keeps URLs with no params unchanged", () => {
    expect(canonicalizeUrl("https://example.com/foo/bar")).toBe(
      "https://example.com/foo/bar",
    );
  });

  it("keeps URLs whose only params are semantic", () => {
    const got = canonicalizeUrl(
      "https://www.google.com/search?q=python+lru+cache&hl=en",
    );
    // Both q and hl are semantic; URL should round-trip unchanged (modulo
    // URL normalization e.g. `+` re-encoding).
    expect(got).toContain("q=python");
    expect(got).toContain("hl=en");
    expect(got).not.toContain("#");
  });

  it("returns input unchanged for malformed URLs", () => {
    expect(canonicalizeUrl("not a url")).toBe("not a url");
    expect(canonicalizeUrl("")).toBe("");
  });

  it("keeps the trailing slash on root paths", () => {
    expect(canonicalizeUrl("https://example.com/")).toBe(
      "https://example.com/",
    );
  });

  it("preserves duplicate semantic params", () => {
    // multi-valued ?tag=a&tag=b should keep both
    const got = canonicalizeUrl("https://example.com/?tag=a&tag=b&utm_source=x");
    expect(got).toContain("tag=a");
    expect(got).toContain("tag=b");
    expect(got).not.toContain("utm_source");
  });

  it("is case-insensitive on tracking param names", () => {
    expect(canonicalizeUrl("https://example.com/?UTM_SOURCE=x")).toBe(
      "https://example.com/",
    );
  });
});

describe("trimForLLM", () => {
  it("keeps hostname + first two path segments and drops the rest", () => {
    expect(
      trimForLLM(
        "https://www.linkedin.com/jobs/view/ml-engineer-3829471028?refId=abc&trackingId=xyz",
      ),
    ).toBe("https://www.linkedin.com/jobs/view");
  });

  it("preserves the YouTube video id via the allowlist and drops `t`", () => {
    expect(
      trimForLLM("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42"),
    ).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("strips deep path segments and the fragment together", () => {
    expect(
      trimForLLM("https://example.com/blog/post/2026/very-long-slug#section-3"),
    ).toBe("https://example.com/blog/post");
  });

  it("keeps the bare hostname when there is no path", () => {
    expect(trimForLLM("https://example.com/")).toBe("https://example.com/");
  });

  it("drops all params that aren't on the allowlist", () => {
    // `q` is allowlisted; `hl`, `sxsrf`, `bih` are not.
    expect(
      trimForLLM("https://www.google.com/search?q=python&hl=en&sxsrf=abc&bih=900"),
    ).toBe("https://www.google.com/search?q=python");
  });

  it("returns input unchanged for malformed URLs", () => {
    expect(trimForLLM("not a url")).toBe("not a url");
    expect(trimForLLM("")).toBe("");
  });

  it("is case-insensitive on allowed param names", () => {
    // `V` would normally fail the equality check; allowlist is lowered.
    expect(trimForLLM("https://www.youtube.com/watch?V=ABC&t=10")).toBe(
      "https://www.youtube.com/watch?V=ABC",
    );
  });
});
