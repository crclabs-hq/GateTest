"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const POLL_ROUTE_PATH = path.join(ROOT, "website/app/api/admin/hn-launch/poll/route.ts");
const DRAFT_ROUTE_PATH = path.join(ROOT, "website/app/api/admin/hn-launch/draft/route.ts");
const PAGE_PATH = path.join(ROOT, "website/app/admin/hn-launch/page.tsx");
// The page was split (presentation restyle): state and handlers live in the hook, the seen set and the poll interval in the model.
const HOOK_PATH = path.join(ROOT, "website/app/admin/hn-launch/useHnLaunch.ts");
const MODEL_PATH = path.join(ROOT, "website/app/admin/hn-launch/hn-model.ts");

// We can't import the .ts routes from node:test, so we assert the file
// shape — auth check present, no auto-post, correct imports, banner-
// enforced via the drafter.

// Both routes used to pass ANY request carrying a cookie named
// `gatetest_admin` (presence only; the real admin cookie is gt_admin). They
// now go through the one admin gate, same-origin because they spend paid
// API budget — tests/admin-route-guard.test.js covers the gate itself.
test("poll route: enforces the shared admin gate, same-origin", () => {
  const src = fs.readFileSync(POLL_ROUTE_PATH, "utf8");
  assert.match(src, /import \{ requireAdminRouteAsync \} from "@\/app\/lib\/admin-guard"/);
  assert.match(src, /const refused = await requireAdminRouteAsync\(req, \{ mutating: true \}\);\s*if \(refused\) return refused;/);
  assert.doesNotMatch(src, /cookies\.get\("gatetest_admin"\)/);
});

test("poll route: reads storyId + bounds per-poll Claude budget", () => {
  const src = fs.readFileSync(POLL_ROUTE_PATH, "utf8");
  assert.match(src, /HARD_LIMIT\s*=\s*10/);
  assert.match(src, /DEFAULT_LIMIT\s*=\s*5/);
  assert.match(src, /resolveStoryId/);
});

test("poll route: skips operator's own comments (no self-replies)", () => {
  const src = fs.readFileSync(POLL_ROUTE_PATH, "utf8");
  assert.match(src, /HN_AUTHOR\s*=\s*"McCracken49"/);
  assert.match(src, /c\.author !== HN_AUTHOR/);
});

test("poll route: uses the drafter library (banner-enforced)", () => {
  const src = fs.readFileSync(POLL_ROUTE_PATH, "utf8");
  assert.match(src, /hn-reply-assistant\/drafter\.js/);
  assert.match(src, /draftReply/);
});

test("poll route: emits HN reply + item URLs per draft", () => {
  const src = fs.readFileSync(POLL_ROUTE_PATH, "utf8");
  assert.match(src, /hnReplyUrl/);
  assert.match(src, /hnItemUrl/);
  assert.match(src, /news\.ycombinator\.com\/reply\?id=/);
});

test("poll route: does NOT contain any post-to-HN logic", () => {
  const src = fs.readFileSync(POLL_ROUTE_PATH, "utf8");
  assert.doesNotMatch(src, /POST[^\n]{0,80}news\.ycombinator\.com/);
  assert.doesNotMatch(src, /news\.ycombinator\.com[^\n"]{0,120}method:\s*"POST"/i);
});

test("draft route: enforces the shared admin gate + uses drafter library", () => {
  const src = fs.readFileSync(DRAFT_ROUTE_PATH, "utf8");
  assert.match(src, /const refused = await requireAdminRouteAsync\(req, \{ mutating: true \}\);\s*if \(refused\) return refused;/);
  assert.doesNotMatch(src, /cookies\.get\("gatetest_admin"\)/);
  assert.match(src, /draftReply/);
});

test("draft route: accepts operator hint", () => {
  const src = fs.readFileSync(DRAFT_ROUTE_PATH, "utf8");
  assert.match(src, /OPERATOR HINT/);
});

test("dashboard page: client-side seen-IDs persistence (localStorage)", () => {
  const model = fs.readFileSync(MODEL_PATH, "utf8");
  const hook = fs.readFileSync(HOOK_PATH, "utf8");
  assert.match(model, /localStorage/);
  assert.match(model, /const SEEN_KEY = "gatetest:hn-launch:seenIds"/);
  assert.match(model, /export function persistSeen/);
  assert.match(model, /export function loadSeen/);
  // The hook is what the page runs: it loads the seen set on mount and persists it on Mark replied and Reset.
  assert.match(hook, /setSeen\(loadSeen\(\)\)/);
  assert.equal((hook.match(/persistSeen\(/g) || []).length, 2);
});

test("dashboard page: explicitly tells the operator nothing auto-posts", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /never.*auto-posted/i);
});

test("dashboard page: surfaces over-cap warning when too many comments arrive", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /overPerPollCap/);
});

test("dashboard page: uses \"use client\" directive", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /^"use client"/);
});

test("dashboard page: auto-poll interval is 60 seconds", () => {
  const model = fs.readFileSync(MODEL_PATH, "utf8");
  const hook = fs.readFileSync(HOOK_PATH, "utf8");
  assert.match(model, /POLL_INTERVAL_MS\s*=\s*60_000|POLL_INTERVAL_MS\s*=\s*60000/);
  assert.match(hook, /setInterval\(poll, POLL_INTERVAL_MS\)/, "the loop actually uses it");
});

test("dashboard page: copy + open-HN buttons present", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /handleCopy/);
  assert.match(src, /Open HN reply form/);
});

test("poller: a poll that throws after the story changed drops its error; one for the current story still sets it (control pair)", () => {
  const hook = fs.readFileSync(HOOK_PATH, "utf8");
  const pollFn = hook.slice(hook.indexOf("const poll = useCallback"), hook.indexOf("// Auto-poll loop"));
  const catchAt = pollFn.indexOf("} catch (err) {");
  assert.ok(catchAt > 0, "the poll has a catch block");
  const catchBody = pollFn.slice(catchAt, pollFn.indexOf("} finally"));
  const guard = catchBody.indexOf("storyRef.current !== storyId");
  const set = catchBody.indexOf("setError(err instanceof Error");
  assert.ok(guard >= 0, "the catch drops a stale story's error");
  assert.ok(set > guard, "the staleness check comes before setError");
  assert.match(catchBody.slice(guard, set), /return;/, "a stale throw returns without setting an error");
  // The control: the current story's failure still reaches setError, and the success path keeps its own guard.
  assert.match(catchBody, /setError\(err instanceof Error \? err\.message : String\(err\)\)/);
  assert.match(pollFn.slice(0, catchAt), /storyRef\.current !== storyId\) return;/);
});
