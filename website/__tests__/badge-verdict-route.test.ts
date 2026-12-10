import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

// mock.module is process-wide in bun, so keep copies of the real modules and
// put them back once this file is done.
const realDb = { ...require("@/app/lib/db") };
const realSvg = { ...require("@/app/lib/badge-svg") };
const realSiteUrl = { ...require("@/app/lib/site-url") };
const realVerdict = { ...require("@/app/lib/badge-verdict.js") };

interface Verdict {
  state: string;
  text: string;
  bg: string;
  reason: string;
  scannedAt?: string | null;
  score?: number;
  modules?: number;
  failedModules?: number;
  issues?: number;
}

interface Segment {
  text: string;
  bg: string;
}

const fakeSql = { fake: "sql" };
const notPublic: Verdict = {
  state: "not_public",
  text: "not public",
  bg: "#999999",
  reason: "no public verdict",
};

const getDb = mock((): unknown => fakeSql);
const loadBadgeVerdict = mock(
  async (_sql: unknown, _owner: string, _repo: string): Promise<Verdict> => notPublic
);
const renderBadge = mock((_segments: Segment[], _title: string) => "<svg>badge</svg>");

mock.module("@/app/lib/db", () => ({ ...realDb, getDb }));
mock.module("@/app/lib/badge-svg", () => ({ ...realSvg, renderBadge }));
mock.module("@/app/lib/site-url", () => ({ ...realSiteUrl, siteUrl: () => "https://example.test" }));
mock.module("@/app/lib/badge-verdict.js", () => ({
  ...realVerdict,
  loadBadgeVerdict,
  notPublicVerdict: () => notPublic,
  BADGE_STALE_DAYS: 30,
  LABEL_BG: "#111111",
}));

const { GET, dynamic } = await import("../app/api/badge/verdict/[owner]/[repo]/route");

afterAll(() => {
  mock.module("@/app/lib/db", () => realDb);
  mock.module("@/app/lib/badge-svg", () => realSvg);
  mock.module("@/app/lib/site-url", () => realSiteUrl);
  mock.module("@/app/lib/badge-verdict.js", () => realVerdict);
});

const CACHE = "public, max-age=60, s-maxage=60";

const passed: Verdict = {
  state: "passed",
  text: "passed",
  bg: "#00aa00",
  reason: "all modules passed",
  scannedAt: "2026-01-02T03:04:05.000Z",
  score: 97,
  modules: 12,
  failedModules: 0,
  issues: 0,
};

function call(owner: string, repo: string) {
  const req = new Request("https://example.test/api/badge/verdict");
  return GET(req as never, { params: Promise.resolve({ owner, repo }) });
}

beforeEach(() => {
  getDb.mockReset();
  getDb.mockImplementation(() => fakeSql);
  loadBadgeVerdict.mockReset();
  loadBadgeVerdict.mockImplementation(async () => passed);
  renderBadge.mockClear();
});

describe("GET /api/badge/verdict/{owner}/{repo} (JSON)", () => {
  test("is rendered dynamically", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("returns the full public verdict with a short cache", async () => {
    const res = await call("acme", "widgets");

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(CACHE);
    expect(await res.json()).toEqual({
      state: "passed",
      label: "passed",
      reason: "all modules passed",
      staleAfterDays: 30,
      repo: "acme/widgets",
      scannedAt: "2026-01-02T03:04:05.000Z",
      score: 97,
      modules: 12,
      failedModules: 0,
      issues: 0,
    });
    expect(loadBadgeVerdict).toHaveBeenCalledWith(fakeSql, "acme", "widgets");
    expect(renderBadge).not.toHaveBeenCalled();
  });

  test("keeps a score of zero", async () => {
    loadBadgeVerdict.mockImplementation(async () => ({
      ...passed,
      state: "blocked",
      text: "blocked",
      score: 0,
      failedModules: 12,
      issues: 40,
    }));

    const body = await (await call("acme", "widgets")).json();

    expect(body.state).toBe("blocked");
    expect(body.score).toBe(0);
    expect(body.failedModules).toBe(12);
    expect(body.issues).toBe(40);
  });

  test("omits score fields and nulls scannedAt when not_checked has neither", async () => {
    loadBadgeVerdict.mockImplementation(async () => ({
      state: "not_checked",
      text: "not checked",
      bg: "#777777",
      reason: "verdict is stale",
    }));

    const body = await (await call("acme", "widgets")).json();

    expect(body).toEqual({
      state: "not_checked",
      label: "not checked",
      reason: "verdict is stale",
      staleAfterDays: 30,
      repo: "acme/widgets",
      scannedAt: null,
    });
  });

  test("never leaks repo details for not_public, even if the verdict carries them", async () => {
    loadBadgeVerdict.mockImplementation(async () => ({
      ...passed,
      state: "not_public",
      text: "not public",
      reason: "no public verdict",
    }));

    const body = await (await call("acme", "secret")).json();

    expect(body).toEqual({
      state: "not_public",
      label: "not public",
      reason: "no public verdict",
      staleAfterDays: 30,
    });
  });

  test("URL-decodes owner and repo", async () => {
    const body = await (await call("ac%6De", "my%2Erepo")).json();

    expect(loadBadgeVerdict).toHaveBeenCalledWith(fakeSql, "acme", "my.repo");
    expect(body.repo).toBe("acme/my.repo");
  });

  test("answers not_public when the verdict lookup rejects", async () => {
    loadBadgeVerdict.mockImplementation(async () => {
      throw new Error("query failed");
    });

    const res = await call("acme", "widgets");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.state).toBe("not_public");
    expect(body.repo).toBeUndefined();
    expect(body.score).toBeUndefined();
  });

  test("answers not_public when there is no database", async () => {
    getDb.mockImplementation(() => {
      throw new Error("DATABASE_URL missing");
    });

    const body = await (await call("acme", "widgets")).json();

    expect(body.state).toBe("not_public");
    expect(loadBadgeVerdict).not.toHaveBeenCalled();
  });
});

describe("GET /api/badge/verdict/{owner}/{repo}.svg", () => {
  test("returns an SVG built from the same verdict", async () => {
    const res = await call("acme", "widgets.svg");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(res.headers.get("Cache-Control")).toBe(CACHE);
    expect(await res.text()).toBe("<svg>badge</svg>");
    expect(loadBadgeVerdict).toHaveBeenCalledWith(fakeSql, "acme", "widgets");
    expect(renderBadge).toHaveBeenCalledWith(
      [
        { text: "GateTest", bg: "#111111" },
        { text: "passed", bg: "#00aa00" },
      ],
      "GateTest: passed (all modules passed) — https://example.test"
    );
  });

  test("matches the .svg suffix case-insensitively", async () => {
    const res = await call("acme", "widgets.SVG");

    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(loadBadgeVerdict).toHaveBeenCalledWith(fakeSql, "acme", "widgets");
  });

  test("still serves a not_public badge when the lookup fails", async () => {
    loadBadgeVerdict.mockImplementation(async () => {
      throw new Error("query failed");
    });

    const res = await call("acme", "widgets.svg");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(renderBadge).toHaveBeenCalledWith(
      [
        { text: "GateTest", bg: "#111111" },
        { text: "not public", bg: "#999999" },
      ],
      "GateTest: not public (no public verdict) — https://example.test"
    );
  });
});
