import { describe, expect, it } from "vitest";

import type { RunResult as RunResultOf } from "../run.ts";
import type { Pinned } from "../tests.ts";
import { buildReport, type ReportRun, type ReportTest } from "./html.ts";

type RunResult = RunResultOf<Pinned>;
type AgentResult = Extract<RunResult, { status: "pass" | "fail" }>;
const KEY = "sk-report-key";
const EVIL = `<script>alert("x")</script>'"&`;
const ESCAPED_EVIL = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&quot;&amp;";
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const JPEG_URI = `data:image/jpeg;base64,${Buffer.from(JPEG).toString("base64")}`;
const FINAL_JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
const FINAL_URI = `data:image/jpeg;base64,${Buffer.from(FINAL_JPEG).toString("base64")}`;

/** A result with every text field set to `text`, and `overrides`. */
function resultWith(text: string, overrides: Partial<AgentResult> = {}): RunResult {
  return {
    status: "fail",
    reason: `Reason ${text}`,
    context: {
      country: "CA",
      language: "FR",
      countryName: `Country ${text}`,
      languageName: `Language ${text}`,
      currency: `Cur${text}`,
    },
    pinned: {
      productHandle: `handle${text}`,
      productTitle: `Title ${text}`,
      variantId: "gid://shopify/ProductVariant/1",
      selectedOptions: [{ name: `Size ${text}`, value: `Value ${text}` }],
    },
    agent: { completed: false, reason: `Agent ${text}`, message: `Message ${text}` },
    friction: [{ step: 2, note: `Excerpt ${text}` }],
    interview: { status: "blocked", reason: `Interview ${text}` },
    ...overrides,
  };
}

function run(tests: ReportTest[], overrides: Partial<ReportRun> = {}): ReportRun {
  return {
    storefront: "https://shop.example/",
    startedAt: new Date("2026-11-12T10:00:00.000Z"),
    durationMs: 12_345,
    exitCode: 1,
    tests,
    apiKey: KEY,
    ...overrides,
  };
}

const STEPS = [
  {
    step: 1,
    actions: ["act: click the Size Large button"],
    text: "I select Large.",
    screenshot: JPEG,
  },
  {
    step: 2,
    actions: ["read the page text", "act: click Add to cart"],
    text: "Let me try again.",
  },
];

describe("buildReport", () => {
  it("escapes every text field", () => {
    const steps = [{ step: 2, actions: [`act: ${EVIL}`], text: `Note ${EVIL}`, screenshot: JPEG }];

    const html = buildReport(
      run([{ test: "add-to-cart", result: resultWith(EVIL), capture: { steps } }], {
        storefront: `https://shop.example/${EVIL}`,
      }),
    );

    expect(html).not.toContain("<script");
    expect(html).not.toContain(`"x"`);
    for (const field of [
      "Reason",
      "Country",
      "Language",
      "Title",
      "Size",
      "Value",
      "Agent",
      "Message",
      "Excerpt",
      "Interview",
      "act:",
      "Note",
    ]) {
      expect(html).toContain(`${field} ${ESCAPED_EVIL}`);
    }
    expect(html).toContain(`https://shop.example/${ESCAPED_EVIL}`);
  });

  it("has a CSP, inlines every image as a JPEG data URI, and has no external URL in any src or href", () => {
    const html = buildReport(
      run([
        {
          test: "add-to-cart",
          result: resultWith(""),
          capture: { steps: STEPS, finalScreenshot: FINAL_JPEG },
        },
      ]),
    );

    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`,
    );
    const sources = [...html.matchAll(/\bsrc="([^"]*)"/g)].map((match) => match[1]);
    expect(sources).toEqual([JPEG_URI, FINAL_URI]);
    // Every link goes to a part of the same file.
    const links = [...html.matchAll(/\bhref="([^"]*)"/g)].map((match) => match[1]);
    for (const link of links) expect(html).toContain(`id="${link?.slice(1)}"`);
    expect(html).not.toMatch(/(?:src|href)="https?:/);
    expect(html).not.toContain("<link");
    expect(html).not.toContain("<script");
  });

  it("redacts the key in every text", () => {
    const steps = [{ step: 1, actions: [`act: ${KEY}`], text: `Note ${KEY}` }];

    const html = buildReport(
      run([{ test: "add-to-cart", result: resultWith(KEY), capture: { steps } }]),
    );

    expect(html).not.toContain(KEY);
    expect(html).toContain("Reason [redacted]");
    expect(html).toContain("act: [redacted]");
  });

  it("shows a step card with its screenshot, tool captions, note, and friction notes, in that order", () => {
    const result = resultWith("", { friction: [{ step: 1, note: "The picker was slow." }] });

    const html = buildReport(run([{ test: "add-to-cart", result, capture: { steps: STEPS } }]));

    expect(html).toContain('<li class="step has-friction">');
    expect(html).toContain(`<img src="${JPEG_URI}" alt="The page after step 1">`);
    // Under the screenshot: the actions, the agent's note, then the friction notes of the step.
    expect(html).toContain(
      '<li>act: click the Size Large button</li></ul><p class="note">I select Large.</p><p class="flag">Friction</p><ul class="flag-notes"><li>The picker was slow.</li></ul>',
    );
    expect(html).toContain("<li>read the page text</li><li>act: click Add to cart</li>");
    expect(html).toContain('<div class="shot no-image">No screenshot</div>');
    // The step label comes before the screenshot, also in the DOM.
    expect(html).toContain(
      '<li class="step has-friction"><p class="number">Step 1</p><div class="shot">',
    );
    expect(html).toContain(
      '<li class="step"><p class="number">Step 2</p><div class="shot no-image">',
    );
    // The zoom button has its own name, with the step, and opens the popover around it.
    expect(html).toContain(
      '<div class="zoom" id="test-add-to-cart-step-1-shot" popover><button type="button" popovertarget="test-add-to-cart-step-1-shot" aria-label="Zoom in or out: the page after step 1">',
    );
    // A friction link goes to the anchor at the bottom of the card.
    expect(html).toContain('<span class="anchor" id="test-add-to-cart-step-2"></span></li>');
  });

  it("says when a popup left out a step screenshot, and keeps the generic text otherwise", () => {
    const steps = [
      { ...STEPS[0], screenshot: JPEG },
      { ...STEPS[1], skippedForPopup: true as const },
    ];
    const capture = { steps, finalSkippedForPopup: true as const };

    const html = buildReport(run([{ test: "add-to-cart", result: resultWith(""), capture }]));

    expect(html).toContain(
      '<div class="shot no-image">No screenshot: a new tab or window opened.</div>',
    );
    // The step card already tells the popup: no second line for the End screenshot, and no End card.
    expect(html).not.toContain("No final screenshot");
    expect(html).not.toContain('class="step end"');
    // An image that is missing for another reason keeps the generic text.
    const plain = buildReport(
      run([{ test: "add-to-cart", result: resultWith(""), capture: { steps: STEPS } }]),
    );
    expect(plain).toContain('<div class="shot no-image">No screenshot</div>');
    expect(plain).not.toContain("a new tab or window opened");
  });

  it("says when a popup left out only the End screenshot, without an End card", () => {
    const capture = {
      steps: [{ ...STEPS[0], screenshot: JPEG }],
      finalSkippedForPopup: true as const,
    };

    const html = buildReport(run([{ test: "add-to-cart", result: resultWith(""), capture }]));

    expect(html).toContain(
      '</ol><p class="quiet after-film">No final screenshot: a new tab or window opened.</p>',
    );
    expect(html).not.toContain('class="step end"');
    expect(html).not.toContain("No screenshot: a new tab");
  });

  it("shows the final page as the last card of the strip, labelled End, also without steps", () => {
    const report = (steps: typeof STEPS) =>
      buildReport(
        run([
          {
            test: "add-to-cart",
            result: resultWith(""),
            capture: { steps, finalScreenshot: FINAL_JPEG },
          },
        ]),
      );
    /** The End card: the last card of the strip. */
    const endCard = (html: string) => {
      const start = html.indexOf('<ol class="film"');
      const film = html.slice(start, html.indexOf("</ol>", start));
      const card = film.slice(film.lastIndexOf("<li"));
      expect(card).toMatch(/^<li class="step end">/);
      return card;
    };

    for (const html of [report(STEPS), report([])]) {
      const card = endCard(html);
      // The label comes before the screenshot, which is the final page.
      expect(card.indexOf('<p class="number">End</p>')).toBeGreaterThan(-1);
      expect(card.indexOf('<p class="number">End</p>')).toBeLessThan(card.indexOf("<img"));
      expect(card).toContain(`<img src="${FINAL_URI}" alt="The final page">`);
      // The zoom button targets the card's own popover.
      expect(card).toContain('id="test-add-to-cart-end-shot"');
      expect(card).toContain('popovertarget="test-add-to-cart-end-shot"');
      expect(card).toContain('aria-label="Zoom in or out: the final page"');
    }
    const withoutSteps = report([]);
    expect(withoutSteps).toContain('<p class="quiet">No agent steps were recorded.</p>');
    // The strip can take keyboard focus and has a name.
    expect(withoutSteps).toContain(
      '<ol class="film" tabindex="0" aria-label="Steps of add-to-cart">',
    );
    expect(withoutSteps.match(/<li class="step/g)).toHaveLength(1);
  });

  it("links a friction note to its step card, and shows a note without a step as a run note", () => {
    const result = resultWith("", {
      friction: [
        { step: 1, note: "The size picker did not open at once." },
        { step: null, note: "A cookie banner covered the page." },
      ],
    });

    const html = buildReport(run([{ test: "add-to-cart", result, capture: { steps: STEPS } }]));

    expect(html).toContain('<a class="at" href="#test-add-to-cart-step-1">Step 1</a>');
    expect(html).toContain('<span class="at">Run</span>');
    expect(html).toContain("A cookie banner covered the page.");
  });

  it("says when no friction was found", () => {
    const html = buildReport(
      run([{ test: "add-to-cart", result: resultWith("", { friction: [] }) }]),
    );

    expect(html).toContain('<p class="quiet">No friction found.</p>');
  });

  it("says when friction was not measured", () => {
    const html = buildReport(
      run([{ test: "add-to-cart", result: resultWith("", { friction: undefined }) }]),
    );

    expect(html).toContain(
      '<p class="quiet">Friction was not measured: the debrief did not run or failed.</p>',
    );
  });

  it("renders a test with no steps and no screenshots", () => {
    const html = buildReport(
      run([
        {
          test: "add-to-cart",
          result: { status: "indeterminate", reason: "SHOPIFY_PROXY_KEY is not set." },
        },
      ]),
    );

    expect(html).toContain(
      '<p class="quiet">No agent outcome: the agent did not run, or an interrupt stopped it before it ended.</p>',
    );
    expect(html).not.toContain("Friction was not measured");
    expect(html).toContain('<p class="quiet">No agent steps were recorded.</p>');
    expect(html).not.toContain("<img");
    expect(html).not.toContain('<ol class="film">');
  });

  it("shows the collection and the product of browse-from-collection", () => {
    const pinned = {
      collectionHandle: "frontpage",
      productHandle: "board",
      productTitle: "Board",
    };

    const html = buildReport(
      run([{ test: "browse-from-collection", result: resultWith("", { pinned }) }]),
    );

    expect(html).toContain('<dt>Collection</dt><dd><span class="mono">frontpage</span></dd>');
    expect(html).toContain('<span class="product">Board</span>');
  });

  it("shows the collection and the filter value of filter-collection, with no product", () => {
    const pinned = {
      collectionHandle: "shoes",
      filterLabel: `Color ${EVIL}`,
      valueLabel: "Blue",
      productFilter: { variantOption: { name: "color", value: "Blue" } },
      count: 3,
    };

    const html = buildReport(
      run([{ test: "filter-collection", result: resultWith("", { pinned }) }]),
    );

    expect(html).toContain('<dt>Collection</dt><dd><span class="mono">shoes</span></dd>');
    expect(html).toContain(
      `<dt>Filter</dt><dd><span class="opt"><span>Color ${ESCAPED_EVIL}</span> Blue</span></dd>`,
    );
    expect(html).not.toContain("<dt>Product</dt>");
  });

  it("shows the product of search-for-product", () => {
    const pinned = { productHandle: "desk-lamp", productTitle: "Desk Lamp" };

    const html = buildReport(
      run([{ test: "search-for-product", result: resultWith("", { pinned }) }]),
    );

    expect(html).toContain('<span class="product">Desk Lamp</span>');
    expect(html).not.toContain("<dt>Collection</dt>");
  });

  it("counts the tests of each status, and shows one summary row for each test", () => {
    const html = buildReport(
      run([
        {
          test: "add-to-cart",
          result: resultWith("", { status: "pass" }),
          capture: { steps: STEPS },
        },
        {
          test: "choose-a-variant",
          result: { status: "skipped", reason: "No variant." } as RunResult,
        },
      ]),
    );

    expect(html).toContain('<li class="count total"><strong>2</strong> tests</li>');
    expect(html).toContain('<li class="count status-pass"><strong>1</strong> passed</li>');
    expect(html).toContain('<li class="count status-fail zero"><strong>0</strong> failed</li>');
    expect(html).toContain('<li class="count status-skipped"><strong>1</strong> skipped</li>');
    expect(html).toContain('href="#test-add-to-cart"');
    expect(html).toContain(
      '<span class="meta">2 steps <span class="pill">1 friction</span></span>',
    );
  });

  it("shows a step count only when the agent ran", () => {
    const html = buildReport(
      run([
        { test: "add-to-cart", result: resultWith("", { friction: [] }), capture: { steps: [] } },
        {
          test: "choose-a-variant",
          result: { status: "indeterminate", reason: "Interrupted by SIGINT." },
          capture: { steps: [] },
        },
      ]),
    );

    const rows = html.match(/<span class="meta">[^<]*<\/span>/g);
    expect(rows).toEqual(['<span class="meta">0 steps</span>', '<span class="meta"></span>']);
  });
});
