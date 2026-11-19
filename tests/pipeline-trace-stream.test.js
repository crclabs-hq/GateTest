"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const ROUTE = path.join(ROOT, "website/app/api/admin/pipeline-trace/stream/route.ts");
const FEED = path.join(ROOT, "website/app/admin/pipeline-trace/LiveScanFeed.tsx");
const PAGE = path.join(ROOT, "website/app/admin/pipeline-trace/page.tsx");

// ── Stream route ──────────────────────────────────────────────────────────────

test("stream route: file exists", () => {
  assert.ok(fs.existsSync(ROUTE), `expected route at ${ROUTE}`);
});

test("stream route: exports GET handler", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /export\s+async\s+function\s+GET\s*\(/);
});

test("stream route: admin-only — the shared gate answers 401 before any stream opens", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /export async function GET\(req: NextRequest\) \{\s*const refused = await requireAdminRouteAsync\(req\);\s*if \(refused\) return refused;/);
});

test("stream route: imports requireAdminRouteAsync from admin-guard", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /import \{ requireAdminRouteAsync \} from "@\/app\/lib\/admin-guard"/);
});

test("stream route: uses ReadableStream", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /new\s+ReadableStream\s*\(/);
});

test("stream route: Content-Type is text/event-stream", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /text\/event-stream/);
});

test("stream route: sends scan events via SSE", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  // sse() helper is called with "scan" as event name
  assert.match(src, /sse\s*\(\s*["']scan["']/);
  // The sse helper serialises using the event variable in the SSE format
  assert.match(src, /event:\s*\$\{event\}/);
});

test("stream route: has heartbeat comment to keep proxies alive", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /ping/);
  assert.match(src, /heartbeatId/);
});

test("stream route: closes after timeout for Vercel budget", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /closeTimeoutId/);
  assert.match(src, /55[_,]?000/);
  assert.match(src, /ctrl\.close\(\)/);
});

test("stream route: cancel() clears all intervals and timeouts", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /cancel\s*\(\s*\)/);
  assert.match(src, /cleanup\s*\(\s*\)/);
  assert.match(src, /clearInterval/);
  assert.match(src, /clearTimeout/);
});

test("stream route: guards against enqueue-after-close with closed flag", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /\bclosed\b/);
});

test("stream route: handles missing scans table gracefully (no throw)", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /does not exist/);
});

test("stream route: polls for new scans since last seen timestamp", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /since/);
  assert.match(src, /created_at\s*>\s*\$\{since/);
});

test("stream route: disables response buffering via X-Accel-Buffering header", () => {
  const src = fs.readFileSync(ROUTE, "utf8");
  assert.match(src, /X-Accel-Buffering/);
  assert.match(src, /no/);
});

// ── LiveScanFeed component ────────────────────────────────────────────────────

test("LiveScanFeed: file exists", () => {
  assert.ok(fs.existsSync(FEED), `expected component at ${FEED}`);
});

test("LiveScanFeed: starts with \"use client\"", () => {
  const src = fs.readFileSync(FEED, "utf8");
  // split on \r?\n — git checks out CRLF on Windows and a trailing \r broke the $ anchor
  const firstLine = src.split(/\r?\n/).find((l) => l.trim().length > 0);
  assert.match(String(firstLine), /^"use client";?$/);
});

test("LiveScanFeed: opens EventSource to the stream route", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /new\s+EventSource\s*\(/);
  assert.match(src, /\/api\/admin\/pipeline-trace\/stream/);
});

test("LiveScanFeed: sends cookies with withCredentials", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /withCredentials\s*:\s*true/);
});

test("LiveScanFeed: cleans up EventSource on unmount", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /es\.close\(\)/);
  assert.match(src, /return\s*\(\s*\)\s*=>\s*\{/);
});

test("LiveScanFeed: listens for named scan events", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /addEventListener\s*\(\s*["']scan["']/);
});

test("LiveScanFeed: listens for named close event to handle graceful stream end", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /addEventListener\s*\(\s*["']close["']/);
});

test("LiveScanFeed: caps event buffer at 50 to avoid unbounded memory growth", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /slice\s*\(\s*-\s*50\s*\)/);
});

test("LiveScanFeed: has aria-live for screen-reader accessibility", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /aria-live/);
  assert.match(src, /role=["']log["']/);
});

test("LiveScanFeed: the connection state is a mark plus a word for all four states, in one polite live region", () => {
  const src = fs.readFileSync(FEED, "utf8");
  // shape: connecting is the ring, live the orb, a reconnect the warning, a stopped feed the finding
  assert.match(src, /connecting: "notrun"/);
  assert.match(src, /live: "pass"/);
  assert.match(src, /reconnecting: "medium"/);
  assert.match(src, /disconnected: "failed"/);
  // word: the state's own words sit beside the mark (StatusLabel), never colour alone
  assert.match(src, /<StatusLabel kind=\{feed\}>\{statusLabel\}<\/StatusLabel>/);
  // a live region for screen readers that announces a change of state, not every event
  assert.match(src, /<span role="status" aria-live="polite" aria-atomic="true">\s*<StatusLabel/);
  assert.match(src, /<span className="gt-feed-count">\{events\.length\} events<\/span>/);
  // DESIGN.md section 6: nothing pulses; the orb carries "live", the old pulse is gone
  assert.doesNotMatch(src, /animate-pulse|animate-spin|animation:/);
});

test("LiveScanFeed: every scan status is a mark and its own word (completed passed, failed a finding, moving a ring)", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /completed: "pass"/);
  assert.match(src, /failed: "failed"/);
  assert.match(src, /running: "low"/);
  assert.match(src, /pending: "low"/);
  assert.match(src, /<StatusLabel kind=\{STATUS_MARK\[ev\.status\] \?\? "low"\}>\{ev\.status\}<\/StatusLabel>/);
});

test("LiveScanFeed: the log is the sunk glass well in Geist Mono, and follows new events inside itself, not the page", () => {
  const src = fs.readFileSync(FEED, "utf8");
  const css = fs.readFileSync(path.join(ROOT, "website/app/admin/pipeline-trace/pipeline-trace.css"), "utf8");
  assert.match(src, /className="gt-feed-log"/);
  assert.match(css, /\.gt-feed-log \{[^}]*background: var\(--gt-admin-field\)[^}]*font: 400 12\.5px\/20px var\(--gt-admin-mono\)/);
  assert.match(src, /el\.scrollTop = el\.scrollHeight/);
  // the old call scrolled the whole page on every event, smoothly
  assert.doesNotMatch(src, /scrollIntoView/);
  assert.doesNotMatch(src, /\bbg-gray-\d+|text-gray-\d+|text-purple-\d+|text-red-\d+|text-yellow-\d+/);
});

test("LiveScanFeed: the log is a keyboard-reachable named log region", () => {
  const src = fs.readFileSync(FEED, "utf8");
  assert.match(src, /role="log"[\s\S]{0,80}aria-live="polite"[\s\S]{0,120}tabIndex=\{0\}/);
  assert.match(src, /aria-label="Live scan execution events"/);
});

// ── Integration: page wires in LiveScanFeed ───────────────────────────────────

test("pipeline-trace page: imports LiveScanFeed component", () => {
  const src = fs.readFileSync(PAGE, "utf8");
  assert.match(src, /import[^;]+LiveScanFeed[^;]+LiveScanFeed/);
});

test("pipeline-trace page: renders <LiveScanFeed /> in the JSX", () => {
  const src = fs.readFileSync(PAGE, "utf8");
  assert.match(src, /<LiveScanFeed\s*\/>/);
});
