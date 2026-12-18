// The journey report: one self-contained HTML file, with no scripts and no external resources.
import { redactKey } from "../agent/model-config.ts";
import type { AgentOutcome } from "../agent/stagehand-agent.ts";
import type { AgentFields, RunResult } from "../run.ts";
import type { StorefrontContext } from "../shopify/storefront.ts";
import type { Pinned } from "../tests.ts";
import type { ReportStep, TestCapture } from "./capture.ts";

export type ReportTest = {
  test: string;
  result: RunResult<Pinned>;
  /**
   * Absent without --report, or when SHOPIFY_PROXY_KEY is missing; empty when the agent did not
   * run.
   */
  capture?: TestCapture;
};

export type ReportRun = {
  /** Shown as plain text, never as a link. */
  storefront: string;
  startedAt: Date;
  durationMs: number;
  exitCode: number;
  tests: readonly ReportTest[];
  /** Redacted again from every text, as a last guard. */
  apiKey?: string;
};

/** The fields that some results have. */
type ResultDetails = { context?: StorefrontContext; pinned?: Pinned } & Partial<AgentFields>;

type Text = (value: string) => string;

const POPUP_STEP_COPY = "No screenshot: a new tab or window opened.";
const POPUP_FINAL_COPY = "No final screenshot: a new tab or window opened.";
type Status = RunResult<Pinned>["status"];

const STATUSES: readonly Status[] = ["pass", "fail", "indeterminate", "skipped"];
const STATUS_LABELS: Record<Status, string> = {
  pass: "passed",
  fail: "failed",
  indeterminate: "indeterminate",
  skipped: "skipped",
};

export function buildReport(run: ReportRun): string {
  const text: Text = (value) => escapeHtml(redactKey(value, run.apiKey));
  const iso = run.startedAt.toISOString();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>agentic-e2e journey report</title>
<style>${STYLES}</style>
</head>
<body>
<header class="run">
<p class="eyebrow">agentic-e2e</p>
<h1>Journey report</h1>
<dl class="run-facts">
<div><dt>Storefront</dt><dd class="mono">${text(run.storefront)}</dd></div>
<div><dt>Started</dt><dd><time datetime="${iso}">${text(formatLocalTime(run.startedAt))}</time></dd></div>
<div><dt>Duration</dt><dd>${text(formatDuration(run.durationMs))}</dd></div>
<div><dt>Exit code</dt><dd>${run.exitCode}</dd></div>
</dl>
${statusCounts(run.tests)}
<ol class="summary">
${run.tests.map((test) => summaryRow(test, text)).join("\n")}
</ol>
</header>
<main>
${run.tests.map((test) => testSection(test, text)).join("\n")}
</main>
</body>
</html>
`;
}

function statusCounts(tests: readonly ReportTest[]): string {
  const tiles = STATUSES.map((status) => {
    const count = tests.filter(({ result }) => result.status === status).length;
    return `<li class="count ${statusClass(status)}${count === 0 ? " zero" : ""}"><strong>${count}</strong> ${STATUS_LABELS[status]}</li>`;
  });
  const total = `<li class="count total"><strong>${tests.length}</strong> ${plural(tests.length, "test", "tests")}</li>`;
  return `<ul class="counts">${total}${tiles.join("")}</ul>`;
}

function summaryRow({ test, result, capture }: ReportTest, text: Text): string {
  const details: ResultDetails = result;
  const frictionCount = details.friction?.length ?? 0;
  // A step count only when the agent ran.
  const ran = details.agent !== undefined || (capture?.steps.length ?? 0) > 0;
  const count = capture?.steps.length ?? 0;
  const steps = ran ? `${count} ${plural(count, "step", "steps")}` : "";
  const friction =
    frictionCount === 0 ? "" : ` <span class="pill">${frictionCount} friction</span>`;
  return `<li><a class="row" href="#${anchor(test)}">${badge(result.status)}<span class="name">${text(test)}</span><span class="reason">${text(result.reason)}</span><span class="meta">${steps}${friction}</span></a></li>`;
}

function testSection({ test, result, capture }: ReportTest, text: Text): string {
  const details: ResultDetails = result;
  const steps = capture?.steps ?? [];
  // The notes of each step. A note without a step is only in the friction callout.
  const frictionSteps = new Map<number, string[]>();
  for (const { step, note } of details.friction ?? []) {
    if (step !== null) frictionSteps.set(step, [...(frictionSteps.get(step) ?? []), note]);
  }
  const stepIds = new Set(steps.map(({ step }) => step));
  const cards = steps.map((step) => stepCard(test, step, frictionSteps.get(step.step), text));
  // The last card of the strip, "End", is the final page.
  if (capture?.finalScreenshot !== undefined) {
    cards.push(
      `<li class="step end"><p class="number">End</p>${zoomShot(`${anchor(test)}-end-shot`, capture.finalScreenshot, "The final page", text)}</li>`,
    );
  }
  const none = steps.length === 0 ? '<p class="quiet">No agent steps were recorded.</p>' : "";
  // The strip can take keyboard focus, so it can be scrolled also when no card has a button.
  const film =
    cards.length === 0
      ? ""
      : `<ol class="film" tabindex="0" aria-label="Steps of ${text(test)}">${cards.join("")}</ol>`;
  return `<section id="${anchor(test)}" class="test ${statusClass(result.status)}">
<header class="test-head">
<h2>${badge(result.status)} <span class="name">${text(test)}</span></h2>
<p class="reason">${text(result.reason)}</p>
</header>
${resultFacts(details, text)}
<div class="callouts">${outcomeCallouts(details, text)}${frictionCallout(test, details, stepIds, text)}</div>
<h3>Steps${steps.length === 0 ? "" : ` <span class="n">${steps.length}</span>`}</h3>
${none}${film}${finalPopupNote(capture)}
</section>`;
}

/** A line when a popup left out only the End screenshot. A step card that tells it is enough. */
function finalPopupNote(capture: TestCapture | undefined): string {
  if (capture?.finalSkippedForPopup !== true) return "";
  if (capture.steps.some((step) => step.skippedForPopup === true)) return "";
  return `<p class="quiet after-film">${POPUP_FINAL_COPY}</p>`;
}

/**
 * The market and the pinned data, when present: the product and the options of a pinned variant,
 * the collection and the product of `browse-from-collection`, the collection and the filter value
 * of `filter-collection`, or the product of `search-for-product`.
 */
function resultFacts({ context, pinned }: ResultDetails, text: Text): string {
  const market =
    context === undefined
      ? ""
      : fact(
          "Market",
          text(
            `${context.countryName} (${context.country}) · ${context.languageName} (${context.language}) · ${context.currency}`,
          ),
        );
  const collection =
    pinned !== undefined && "collectionHandle" in pinned
      ? fact("Collection", `<span class="mono">${text(pinned.collectionHandle)}</span>`)
      : "";
  const options = (
    pinned !== undefined && "selectedOptions" in pinned ? pinned.selectedOptions : []
  )
    .map(({ name, value }) => `<span class="opt"><span>${text(name)}</span> ${text(value)}</span>`)
    .join(" ");
  const filter =
    pinned !== undefined && "filterLabel" in pinned
      ? fact(
          "Filter",
          `<span class="opt"><span>${text(pinned.filterLabel)}</span> ${text(pinned.valueLabel)}</span>`,
        )
      : "";
  const product =
    pinned === undefined || !("productTitle" in pinned)
      ? ""
      : fact("Product", `<span class="product">${text(pinned.productTitle)}</span> ${options}`);
  const facts = `${market}${collection}${filter}${product}`;
  return facts === "" ? "" : `<dl class="facts">${facts}</dl>`;
}

/** The agent outcome and the debrief's `interview`, when present. */
function outcomeCallouts({ agent, interview }: ResultDetails, text: Text): string {
  if (agent === undefined) {
    return '<p class="quiet">No agent outcome: the agent did not run, or an interrupt stopped it before it ended.</p>';
  }
  const answer =
    interview === undefined
      ? ""
      : callout(
          `interview-${interview.status}`,
          "Why it did not pass",
          `<p><strong>${text(interview.status)}</strong>: ${text(interview.reason)}</p>`,
        );
  return agentCallout(agent, text) + answer;
}

function agentCallout(agent: AgentOutcome, text: Text): string {
  if (agent.completed) {
    return callout(
      "agent completed",
      'Agent <span class="tag">completed</span>',
      `<p>${text(agent.summary)}</p>`,
    );
  }
  const message =
    agent.message === undefined
      ? ""
      : `<p class="label">Final message</p><p class="message">${text(agent.message)}</p>`;
  return callout(
    "agent",
    'Agent <span class="tag">not completed</span>',
    `<p>${text(agent.reason)}</p>${message}`,
  );
}

/**
 * The friction notes of the debrief. A note links to its step card when there is one; a note
 * without a step is about the whole run.
 */
function frictionCallout(
  test: string,
  { agent, friction }: ResultDetails,
  stepIds: ReadonlySet<number>,
  text: Text,
): string {
  if (agent === undefined) return "";
  if (friction === undefined) {
    return '<p class="quiet">Friction was not measured: the debrief did not run or failed.</p>';
  }
  if (friction.length === 0) return '<p class="quiet">No friction found.</p>';
  const items = friction.map(({ step, note }) => {
    const at =
      step === null
        ? '<span class="at">Run</span>'
        : stepIds.has(step)
          ? `<a class="at" href="#${stepAnchor(test, step)}">Step ${step}</a>`
          : `<span class="at">Step ${step}</span>`;
    return `<li>${at}<span class="what">${text(note)}</span></li>`;
  });
  return callout(
    "warn",
    `Friction <span class="tag">${friction.length}</span>`,
    `<ul class="friction">${items.join("")}</ul>`,
  );
}

function callout(kind: string, title: string, body: string): string {
  return `<div class="callout ${kind}"><p class="callout-title">${title}</p>${body}</div>`;
}

function stepCard(
  test: string,
  step: ReportStep,
  frictionNotes: string[] | undefined,
  text: Text,
): string {
  const image =
    step.screenshot === undefined
      ? `<div class="shot no-image">${step.skippedForPopup === true ? POPUP_STEP_COPY : "No screenshot"}</div>`
      : zoomShot(
          `${stepAnchor(test, step.step)}-shot`,
          step.screenshot,
          `The page after step ${step.step}`,
          text,
        );
  const flag =
    frictionNotes === undefined
      ? ""
      : `<p class="flag">Friction</p><ul class="flag-notes">${frictionNotes.map((note) => `<li>${text(note)}</li>`).join("")}</ul>`;
  const actions =
    step.actions.length === 0
      ? ""
      : `<ul class="actions">${step.actions.map((action) => `<li>${text(action)}</li>`).join("")}</ul>`;
  const note = step.text === "" ? "" : `<p class="note">${text(step.text)}</p>`;
  // The friction links go to the empty `.anchor` at the bottom of the card (see STYLES).
  return `<li class="step${frictionNotes === undefined ? "" : " has-friction"}"><p class="number">Step ${step.step}</p>${image}${actions}${note}${flag}<span class="anchor" id="${stepAnchor(test, step.step)}"></span></li>`;
}

/**
 * A screenshot with a zoom button, without scripts. The image is in the file once: the popover is
 * shown in its card while closed (see STYLES), and the button in it opens and closes it. Escape
 * and a click outside also close it. It is not a modal dialog. The button name fits both states,
 * because Chrome gives a button inside its own popover no expanded state.
 */
function zoomShot(id: string, jpeg: Uint8Array, alt: string, text: Text): string {
  const image = `<span class="frame"><img src="${dataUri(jpeg)}" alt="${text(alt)}"></span>`;
  const button = `<button type="button" popovertarget="${id}" aria-label="${text(`Zoom in or out: ${alt.toLowerCase()}`)}">${image}</button>`;
  return `<div class="shot"><div class="zoom" id="${id}" popover>${button}</div></div>`;
}

function fact(name: string, html: string): string {
  return `<dt>${name}</dt><dd>${html}</dd>`;
}

function badge(status: Status): string {
  return `<span class="badge ${statusClass(status)}">${status}</span>`;
}

function statusClass(status: Status): string {
  return `status-${status}`;
}

/** `one` for a count of 1, else `many`. */
function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** Test names are fixed identifiers, but the anchor keeps only safe characters anyway. */
function anchor(test: string): string {
  return `test-${test.replaceAll(/[^a-z0-9-]/gi, "")}`;
}

/** The id of the anchor of a step card, and the target of its friction links. */
function stepAnchor(test: string, step: number): string {
  return `${anchor(test)}-step-${step}`;
}

function dataUri(jpeg: Uint8Array): string {
  return `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
}

/**
 * The local time with its offset, such as `2026-11-12 05:00:00 -05:00`: the same clock and zone
 * as the default report file name.
 */
function formatLocalTime(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const zone = `${offset < 0 ? "-" : "+"}${twoDigits(Math.floor(Math.abs(offset) / 60))}:${twoDigits(Math.abs(offset) % 60)}`;
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())} ${zone}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f4f5f7; --card: #fff; --sunken: #f1f3f5; --line: #e1e4e8; --text: #1b1f24; --muted: #59636e; --faint: #656d76;
  --pass: #1a7f37; --pass-bg: #e3f4e7; --pass-text: #116329;
  --fail: #cf222e; --fail-bg: #fdeceb; --fail-text: #a40e26;
  --ind: #bf8700; --ind-bg: #fcf3d7; --ind-text: #7a4d00;
  --skip: #8c959f; --skip-bg: #edf0f3; --skip-text: #4b535d;
  --focus: #0969da; --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117; --card: #161b22; --sunken: #1d232c; --line: #2d333b; --text: #e6edf3; --muted: #9da7b3; --faint: #8b949e;
    --pass: #3fb950; --pass-bg: #2ea04329; --pass-text: #56d364;
    --fail: #f85149; --fail-bg: #f8514929; --fail-text: #ff7b72;
    --ind: #d29922; --ind-bg: #bb80092e; --ind-text: #e3b341;
    --skip: #8b949e; --skip-bg: #6e768133; --skip-text: #b1bac4; --focus: #4493f8;
  }
}
.callout { --c: var(--faint); --c-bg: var(--sunken); --c-text: var(--text); }
.status-pass { --c: var(--pass); --c-bg: var(--pass-bg); --c-text: var(--pass-text); }
.status-fail { --c: var(--fail); --c-bg: var(--fail-bg); --c-text: var(--fail-text); }
.status-indeterminate, .warn, .interview-gave-up { --c: var(--ind); --c-bg: var(--ind-bg); --c-text: var(--ind-text); }
.status-skipped { --c: var(--skip); --c-bg: var(--skip-bg); --c-text: var(--skip-text); }
.agent.completed { --c: var(--pass); --c-text: var(--pass-text); }
.interview-blocked { --c: var(--fail); --c-bg: var(--fail-bg); --c-text: var(--fail-text); }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 20px 64px; background: var(--bg); color: var(--text); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
a { color: inherit; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.run, .test { max-width: 1120px; margin: 0 auto 24px; padding: 28px 32px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
.eyebrow, .mono { font-family: var(--mono); }
.eyebrow, dt, .label, h3 { margin: 0; color: var(--muted); font-size: 12px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; }
h1 { margin: 6px 0 18px; font-size: 28px; letter-spacing: -.02em; }
dd { margin: 0; overflow-wrap: anywhere; }
.run-facts { display: flex; flex-wrap: wrap; gap: 10px 32px; margin: 0 0 22px; }
.counts { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin: 0 0 22px; padding: 0; list-style: none; }
.count { padding: 12px 16px; border-radius: 10px; background: var(--c-bg, var(--sunken)); color: var(--c-text, var(--muted)); font-size: 13px; font-weight: 600; }
.count strong { display: block; color: var(--c-text, var(--text)); font-size: 30px; line-height: 1.2; }
.count.zero, .count.zero strong { background: var(--sunken); color: var(--faint); }
.summary { margin: 0; padding: 0; list-style: none; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.summary li + li { border-top: 1px solid var(--line); }
.row { display: grid; grid-template-columns: 7.5rem minmax(0, 15rem) minmax(0, 1fr) auto; gap: 4px 16px; align-items: baseline; padding: 12px 16px; text-decoration: none; }
.row:hover { background: var(--sunken); }
.row:focus-visible, .film:focus-visible { outline-offset: -2px; }
.name { font-weight: 600; overflow-wrap: anywhere; }
.row .reason { color: var(--muted); font-size: 14px; }
.meta { color: var(--faint); font-size: 13px; white-space: nowrap; }
.pill, .badge, .tag, .n { padding: 1px 9px; border-radius: 99px; font-size: 12px; font-weight: 700; white-space: nowrap; }
.pill { margin-left: 6px; background: var(--ind-bg); color: var(--ind-text); }
.badge { display: inline-flex; align-items: center; gap: 6px; justify-self: start; background: var(--c-bg); color: var(--c-text); text-transform: capitalize; }
.badge::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--c); }
.test { position: relative; overflow: hidden; border-top: 4px solid var(--c); }
h2 { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 0; font-size: 21px; line-height: 1.3; }
.test-head { margin-bottom: 16px; }
.test-head .reason { margin: 8px 0 0; font-size: 16px; }
.facts { display: grid; grid-template-columns: max-content 1fr; gap: 8px 20px; align-items: baseline; margin: 0 0 16px; padding: 14px 16px; background: var(--sunken); border-radius: 10px; font-size: 14px; }
.product { margin-right: 4px; font-weight: 600; }
.opt { display: inline-block; margin: 2px 0; padding: 0 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); font-size: 13px; }
.opt span { color: var(--muted); }
.callouts { display: flex; flex-wrap: wrap; gap: 12px; }
.callout { flex: 1 1 300px; padding: 12px 16px; border-left: 3px solid var(--c); border-radius: 4px 10px 10px 4px; background: var(--c-bg); font-size: 14px; }
.callout.warn, .callouts .quiet { flex-basis: 100%; }
.callout p, .friction { margin: 4px 0 0; }
.callout .callout-title { display: flex; gap: 8px; margin: 0; color: var(--c-text); font-size: 13px; font-weight: 700; }
.callout .label { margin-top: 10px; }
.tag { background: var(--card); color: var(--c-text, var(--muted)); font-weight: 600; }
.message, .note { white-space: pre-wrap; overflow-wrap: anywhere; }
.friction { display: grid; gap: 6px; padding: 0; list-style: none; }
.friction li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; }
.at { color: var(--ind-text); font-weight: 700; }
.friction .what { flex: 1 1 20rem; overflow-wrap: anywhere; }
.quiet { margin: 0; color: var(--muted); font-size: 14px; }
h3 { display: flex; gap: 8px; margin: 30px 0 14px; }
.n { background: var(--sunken); color: var(--text); }
.film { display: flex; gap: 16px; margin: 0; padding: 4px 4px 14px; list-style: none; overflow-x: auto; overscroll-behavior-x: contain; scroll-snap-type: x mandatory; scrollbar-color: var(--line) transparent; }
.step { position: relative; flex: 0 0 min(320px, 85%); display: flex; flex-direction: column; gap: 10px; padding: 12px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; scroll-snap-align: start; scroll-margin-inline: 4px; }
.step > * { margin: 0; }
/* A link puts its target at scroll-margin-top below the viewport top: the card bottom comes to the viewport bottom, and the friction box stays in view. */
.anchor { position: absolute; inset: auto 0 0; scroll-snap-align: start; scroll-margin: calc(100vh - 20px) 5px 0; scroll-margin-top: calc(100svh - 20px); }
.step:has(> :target) { outline: 2px solid var(--focus); outline-offset: 1px; }
@media (prefers-reduced-motion: no-preference) {
  html, .film { scroll-behavior: smooth; }
  .step:has(> :target) { animation: found .35s ease-out; }
}
@keyframes found { from { outline-color: transparent; } }
.has-friction { border-color: var(--ind); background: var(--ind-bg); }
.number { align-self: flex-start; padding: 2px 12px; background: var(--card); border: 1px solid var(--line); border-radius: 99px; font-size: 12.5px; font-weight: 700; white-space: nowrap; }
.has-friction .number { border-color: var(--ind); color: var(--ind-text); }
.end .number { border-color: var(--text); background: var(--text); color: var(--card); }
.zoom:not(:popover-open) { display: block; position: static; inset: auto; width: auto; height: auto; margin: 0; padding: 0; border: 0; overflow: visible; color: inherit; background: none; }
.zoom button { display: block; width: 100%; padding: 0; border: 0; border-radius: 8px; color: inherit; background: none; font: inherit; cursor: zoom-in; }
.frame { position: relative; display: block; }
.frame::after { content: "Click to enlarge"; position: absolute; right: 8px; bottom: 8px; padding: 2px 8px; border-radius: 6px; background: #000b; color: #fff; font-size: 12px; font-weight: 600; opacity: 0; }
.zoom button:hover .frame::after, .zoom button:focus-visible .frame::after { opacity: 1; }
/* An open screenshot is a full-size overlay over the page; a click anywhere on it closes it. The card keeps its place. */
.shot:has(:popover-open) { aspect-ratio: 16 / 10; border-radius: 8px; background: var(--sunken); }
.zoom:popover-open { inset: 0; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; background: #000d; }
.zoom:popover-open button { display: grid; place-items: center; height: 100%; padding: 3vh 3vw; border-radius: 0; cursor: zoom-out; }
.zoom:popover-open button:focus-visible { outline-offset: -6px; }
html:has(:popover-open) { overflow: hidden; }
/* Hidden controls leave the Tab order, so Tab does not reach the page behind an open screenshot. */
html:has(:popover-open) :is(a, button, .film):not(:popover-open *) { visibility: hidden; }
.zoom:popover-open { visibility: visible; }
:popover-open .frame::after { content: "Click to close"; display: block; opacity: 1; }
.shot img, .no-image { display: block; width: 100%; height: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--sunken); }
:popover-open img { width: auto; max-width: 100%; max-height: 94vh; max-height: 94svh; object-fit: contain; border: 0; }
.no-image { display: grid; place-items: center; aspect-ratio: 16 / 10; padding: 12px; color: var(--faint); font-size: 13px; text-align: center; text-wrap: balance; }
.after-film { margin-top: 10px; }
.flag { align-self: flex-start; margin-top: 4px; padding: 1px 10px; border: 1px solid var(--ind); border-radius: 99px; background: var(--card); color: var(--ind-text); font-size: 12px; font-weight: 700; }
.flag-notes { padding-left: 18px; color: var(--ind-text); font-size: 14px; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 0; list-style: none; font: 12.5px/1.5 var(--mono); }
.actions li { max-width: 100%; padding: 1px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--sunken); overflow-wrap: anywhere; }
.note { line-height: 1.6; }
@media (max-width: 720px) {
  body { padding: 12px 10px 40px; }
  .run, .test { padding: 22px 16px; }
  .counts { grid-template-columns: 1fr 1fr; }
  .count { padding: 8px 12px; }
  .count strong { font-size: 22px; }
  .total { grid-column: 1 / -1; }
  .row { grid-template-columns: auto 1fr; }
  .row .reason, .meta { grid-column: 1 / -1; }
  .facts { grid-template-columns: 1fr; gap: 2px; }
  dd + dt { margin-top: 8px; }
  .frame::after { display: none; }
}
`;
