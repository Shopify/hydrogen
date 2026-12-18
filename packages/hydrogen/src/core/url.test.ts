import { describe, it, expect } from "vitest";

import {
  SFAPI_RE,
  BUY_PERMALINK_RE,
  getSameOriginPath,
  isHydrogenServerHandoffPath,
  normalizeStoreDomain,
} from "./url";

describe("SFAPI_RE", () => {
  it("matches valid SFAPI paths", () => {
    expect(SFAPI_RE.test("/api/2025-01/graphql.json")).toBe(true);
    expect(SFAPI_RE.test("/api/unstable/graphql.json")).toBe(true);
    expect(SFAPI_RE.test("/api/2024-10/graphql.json")).toBe(true);
  });

  it("rejects invalid paths", () => {
    expect(SFAPI_RE.test("/api/mcp")).toBe(false);
    expect(SFAPI_RE.test("/api/graphql.json")).toBe(false);
    expect(SFAPI_RE.test("/api/20-01/graphql.json")).toBe(false);
    expect(SFAPI_RE.test("/api/2025-01/graphql.json/")).toBe(false);
    expect(SFAPI_RE.test("/api/2025-01/graphql.json?q=1")).toBe(false);
  });

  it("captures the API version", () => {
    const match = "/api/2025-01/graphql.json".match(SFAPI_RE);
    expect(match?.[1]).toBe("2025-01");
  });
});

describe("BUY_PERMALINK_RE", () => {
  it.each([
    "/buy/123:1",
    "/buy/123:2,456:1",
    "/buy/sku_ab-1.2:3",
    "/buy/~Z2lkOi8vc2hvcGlmeS9Qcm9kdWN0VmFyaWFudC80NTY:1",
    "/buy/123:2,~Z2lkOi8vc2hvcGlmeS9Qcm9kdWN0VmFyaWFudC80NTY:1",
  ])("matches %s", (pathname) => {
    expect(BUY_PERMALINK_RE.test(pathname)).toBe(true);
  });

  it.each([
    "/buy",
    "/buy/",
    "/buy/123",
    "/buy/123:0",
    "/buy/123:01",
    "/buy/123:1,",
    "/buy/~:1",
    "/buy/123:1/",
    "/buy/123:1/extra",
    "/en/buy/123:1",
  ])("does not match %s", (pathname) => {
    expect(BUY_PERMALINK_RE.test(pathname)).toBe(false);
  });
});

describe("isHydrogenServerHandoffPath", () => {
  it.each([
    "/checkout",
    "/cart/123:1",
    "/buy/123:1",
    "/discount/SUMMER20",
    "/discount/SUMMER20/",
    "/Discount/SUMMER20",
    "/account/login",
  ])("hands %s off to the server", (pathname) => {
    expect(isHydrogenServerHandoffPath(pathname)).toBe(true);
  });

  it.each([
    "/cart",
    "/buy",
    "/discount",
    "/discount/",
    "/discount//",
    "/discount/a/b",
    "/account",
    "/account/widget-data",
    "/products/snowboard",
  ])("keeps %s with the app", (pathname) => {
    expect(isHydrogenServerHandoffPath(pathname)).toBe(false);
  });

  // The client can't list the locales, and a locale prefix can have more than one segment.
  it.each([
    ["/fr-ca/discount/SUMMER20", true],
    ["/FR-CA/discount/SUMMER20", true],
    ["/en-ca/discount/SUMMER20/", true],
    ["/ca/fr/discount/SUMMER20", true],
    ["/fr-ca/discount", false],
    ["/fr-ca/discount/a/b", false],
    ["/ca/fr/discount", false],
  ])("hands the discount link %s off: %s", (pathname, expected) => {
    expect(isHydrogenServerHandoffPath(pathname)).toBe(expected);
  });
});
describe("normalizeStoreDomain", () => {
  it("prepends https:// when missing", () => {
    expect(normalizeStoreDomain("my-store.myshopify.com")).toBe("https://my-store.myshopify.com");
  });

  it("preserves existing https://", () => {
    expect(normalizeStoreDomain("https://my-store.myshopify.com")).toBe(
      "https://my-store.myshopify.com",
    );
  });

  it("preserves existing http://", () => {
    expect(normalizeStoreDomain("http://localhost:3000")).toBe("http://localhost:3000");
  });

  it("strips trailing slashes", () => {
    expect(normalizeStoreDomain("my-store.myshopify.com/")).toBe("https://my-store.myshopify.com");
  });

  it("throws on missing domain", () => {
    expect(() => normalizeStoreDomain(undefined as unknown as string)).toThrow(/storeDomain/);
    expect(() => normalizeStoreDomain("")).toThrow(/storeDomain/);
  });
});

describe("getSameOriginPath", () => {
  const origin = "https://shop.example";

  it.each([
    ["/account/orders?page=2#latest", "/account/orders?page=2#latest"],
    ["/x/../account", "/account"],
    ["/search?q=https://evil.example", "/search?q=https://evil.example"],
    [`${origin}/account/orders`, "/account/orders"],
  ])("accepts %s as %s", (target, expected) => {
    expect(getSameOriginPath(target, origin)).toBe(expected);
  });

  it.each([
    [null],
    [""],
    ["account"],
    ["javascript:alert(1)"],
    ["https://evil.example/p"],
    ["https:evil.example/p"],
    ["//evil.example/p"],
    ["/\\evil.example/p"],
    // Each of these stays on `origin` but normalizes to a `//evil.example/p` pathname.
    [`${origin}//evil.example/p`],
    ["//shop.example//evil.example/p"],
    ["/x/..//evil.example/p"],
    ["/x/../\\evil.example/p"],
    ["/./\t/evil.example/p"],
    // A `blob:` URL reports the origin of the URL it wraps, and its path is that whole URL.
    [`blob:${origin}/p`],
    ["https://user@shop.example/p"],
  ])("rejects %s", (target) => {
    expect(getSameOriginPath(target, origin)).toBeUndefined();
  });
});
