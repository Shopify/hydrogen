import { type APIResponse, setTestStore, sitePath, test, expect } from "../../fixtures";

setTestStore("hydrogenPreviewStorefront");

// The route redirects whether or not the code exists, so the test needs no real discount.
const DISCOUNT_LINK = "/discount/E2E-REDIRECT";

// When the interceptor misses a link, the app's 404 still redirects to `redirect` with a 301, so
// each test checks the 303 of a discount link too.
const DISCOUNT_REDIRECT_STATUS = 303;

function setCookieNames(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter(({ name }) => name.toLowerCase() === "set-cookie")
    .map(({ value }) => value.split("=")[0] ?? "");
}

// A browser resolves each of these to another host, though some look like paths.
const OFF_SITE_TARGETS = [
  "https://evil.example/sale",
  "//evil.example",
  "/\\evil.example",
  "\\\\evil.example",
  "/./\\evil.example",
  "/sale/..//evil.example",
  // URL parsers strip leading spaces and C0 controls and drop tabs anywhere.
  " /\\evil.example",
  "\t/\\evil.example",
  "/\t/evil.example",
  "\u0001/\\evil.example",
];

test.describe("Discount links", () => {
  test("redirect to the home page when the target leaves the site", async ({
    request,
    baseURL,
  }) => {
    // A `blob:` URL reports the origin of the URL it wraps.
    const targets = [
      ...OFF_SITE_TARGETS,
      `blob:${new URL("/sale", baseURL).href}`,
      "javascript:alert(1)",
    ];

    for (const target of targets) {
      const response = await request.get(DISCOUNT_LINK, {
        params: { redirect: target },
        maxRedirects: 0,
      });

      expect(response.status(), `redirect=${target}`).toBe(DISCOUNT_REDIRECT_STATUS);
      expect(sitePath(response.headers().location, baseURL), `redirect=${target}`).toBe("/");
    }
  });

  test("redirect to a target on the site and keep the other params", async ({
    request,
    baseURL,
  }) => {
    const response = await request.get(DISCOUNT_LINK, {
      params: { redirect: "/collections?sort_by=price", utm_source: "newsletter" },
      maxRedirects: 0,
    });

    expect(response.status()).toBe(DISCOUNT_REDIRECT_STATUS);
    expect(sitePath(response.headers().location, baseURL)).toBe(
      "/collections?sort_by=price&utm_source=newsletter",
    );
  });

  test("redirect to a target given as a path without its leading slash", async ({
    request,
    baseURL,
  }) => {
    const response = await request.get(DISCOUNT_LINK, {
      params: { redirect: "collections" },
      maxRedirects: 0,
    });

    expect(response.status()).toBe(DISCOUNT_REDIRECT_STATUS);
    expect(sitePath(response.headers().location, baseURL)).toBe("/collections");
  });

  test("hand the code to a cart permalink target", async ({ request, baseURL }) => {
    // A cart permalink builds its checkout from its own items, so the code goes in its URL.
    const response = await request.get(DISCOUNT_LINK, {
      params: { redirect: "/cart/123:1" },
      maxRedirects: 0,
    });

    expect(response.status()).toBe(DISCOUNT_REDIRECT_STATUS);
    expect(sitePath(response.headers().location, baseURL)).toBe(
      "/cart/123:1?discount=E2E-REDIRECT",
    );
  });

  // One test for each link, so each request starts with no cart and creates one.
  for (const link of [`${DISCOUNT_LINK}/`, DISCOUNT_LINK.replace("/discount/", "/Discount/")]) {
    test(`apply the code from ${link}`, async ({ request, baseURL }) => {
      const response = await request.get(link, {
        params: { redirect: "/collections" },
        maxRedirects: 0,
      });

      expect(response.status()).toBe(DISCOUNT_REDIRECT_STATUS);
      expect(sitePath(response.headers().location, baseURL)).toBe("/collections");
      expect(setCookieNames(response)).toContain("cart");
    });
  }

  test("apply the code when the shopper clicks a link that Chrome prefetched", async ({
    page,
    baseURL,
  }) => {
    // Chrome uses a prefetched redirect for the click, and the click then never reaches the
    // server. So the server refuses the prefetch, and the click requests the link again.
    const link = `${DISCOUNT_LINK}?redirect=/collections`;
    const cdp = await page.context().newCDPSession(page);
    // A prefetch has no visible effect, so the test waits for Chrome to report its result.
    const prefetchStatus = new Promise<string>((resolve) => {
      cdp.on("Preload.prefetchStatusUpdated", ({ status, prefetchStatus }) => {
        if (status === "Ready" || status === "Failure") resolve(prefetchStatus ?? status);
      });
    });
    await cdp.send("Preload.enable");
    await page.goto("/");

    await page.evaluate((href) => {
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.textContent = "Discount link";
      const rules = document.createElement("script");
      rules.type = "speculationrules";
      rules.textContent = JSON.stringify({
        prefetch: [{ source: "list", urls: [href], eagerness: "immediate" }],
      });
      document.body.append(anchor, rules);
    }, link);

    expect(await prefetchStatus).toBe("PrefetchFailedNon2XX");
    expect((await page.context().cookies()).map(({ name }) => name)).not.toContain("cart");

    await page.getByRole("link", { name: "Discount link" }).click();

    await expect(page).toHaveURL(new URL("/collections", baseURL).href);
    expect((await page.context().cookies()).map(({ name }) => name)).toContain("cart");
  });

  test("hand React Router data requests to a document load of the link", async ({ request }) => {
    // React Router requests the loader data of a link that a page prefetches or follows, such as a
    // menu link. The document load of the link then applies the code.
    const response = await request.get(`${DISCOUNT_LINK}.data`, {
      params: { redirect: "/collections" },
      maxRedirects: 0,
    });

    expect(response.status()).toBe(204);
    expect(response.headers()["x-remix-redirect"]).toBe(`${DISCOUNT_LINK}?redirect=%2Fcollections`);
    expect(response.headers()["x-remix-reload-document"]).toBe("true");
    expect(setCookieNames(response)).not.toContain("cart");
  });

  test("read the target from return_to with the same check", async ({ request, baseURL }) => {
    const getRedirect = async (target: string) => {
      const response = await request.get(DISCOUNT_LINK, {
        params: { return_to: target },
        maxRedirects: 0,
      });
      expect(response.status(), `return_to=${target}`).toBe(DISCOUNT_REDIRECT_STATUS);
      return sitePath(response.headers().location, baseURL);
    };

    expect(await getRedirect("/collections")).toBe("/collections");
    expect(await getRedirect("//evil.example")).toBe("/");
  });
});
