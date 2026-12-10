import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "events";
import https from "https";
import { TIERS } from "../app/lib/checkout-tiers";

const state = {
  paused: false,
  limit: { allowed: true } as Record<string, unknown>,
};
const guard = mock(async (_req: unknown) => state.limit);
const trackFunnel = mock(async (..._args: unknown[]) => {});

// Stripe is faked at the https layer so no request leaves the machine.
type Sent = { options: Record<string, any>; body: string };
let sent: Sent[] = [];
let stripeReply = "";
let stripeError: Error | null = null;
let httpsSpy: { mockRestore: () => void };
let errorSpy: { mockRestore: () => void };

function fakeRequest(options: any, onResponse: any): any {
  const record: Sent = { options, body: "" };
  sent.push(record);
  const req = Object.assign(new EventEmitter(), {
    setTimeout() {},
    destroy() {},
    write(chunk: string) {
      record.body += chunk;
    },
    end() {
      queueMicrotask(() => {
        if (stripeError) {
          req.emit("error", stripeError);
          return;
        }
        const res = new EventEmitter();
        onResponse(res);
        res.emit("data", Buffer.from(stripeReply));
        res.emit("end");
      });
    },
  });
  return req;
}

// mock.module is process-wide, so keep the real exports and put them back.
const mockedPaths = ["../app/lib/sales-pause", "../app/lib/db-rate-limit", "../app/lib/adoption-track"];
const originals = new Map<string, Record<string, unknown>>();
const originalKey = process.env.STRIPE_SECRET_KEY;

let route: any;
let routeWithoutKey: any;

beforeAll(async () => {
  for (const path of mockedPaths) {
    originals.set(path, { ...(await import(path)) });
  }
  mock.module("../app/lib/sales-pause", () => ({
    salesPaused: () => state.paused,
    salesPausedBody: () => ({ error: "Sales are paused", code: "sales_paused" }),
  }));
  mock.module("../app/lib/db-rate-limit", () => ({
    dbLimiter: () => ({ guard }),
  }));
  mock.module("../app/lib/adoption-track", () => ({ trackFunnel }));

  // The route reads the key at load time; query suffixes give separate instances.
  process.env.STRIPE_SECRET_KEY = "sk_test_unit";
  const keyed = "../app/api/checkout/route?keyed";
  route = await import(keyed);
  delete process.env.STRIPE_SECRET_KEY;
  const keyless = "../app/api/checkout/route?keyless";
  routeWithoutKey = await import(keyless);
});

afterAll(() => {
  for (const [path, exports] of originals) {
    mock.module(path, () => exports);
  }
  if (originalKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = originalKey;
});

beforeEach(() => {
  state.paused = false;
  state.limit = { allowed: true };
  sent = [];
  stripeError = null;
  stripeReply = JSON.stringify({ id: "cs_test_1", url: "https://checkout.stripe.com/c/cs_test_1" });
  guard.mockClear();
  trackFunnel.mockClear();
  httpsSpy = spyOn(https, "request").mockImplementation(fakeRequest as any);
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  httpsSpy.mockRestore();
  errorSpy.mockRestore();
});

function request(body: unknown): any {
  return new Request("http://localhost/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const post = (body: unknown) => route.POST(request(body));
const sentParams = () => new URLSearchParams(sent[0].body);

function findTier(predicate: (key: string, tier: any) => boolean): [string, any] {
  const found = Object.entries(TIERS).find(([key, tier]) => predicate(key, tier));
  if (!found) throw new Error("expected tier is missing from TIERS");
  return found;
}

const repoTier = () => findTier((key, t) => !t.recurring && t.target !== "url" && key !== "mcp");
const subscriptionTier = () => findTier((key, t) => Boolean(t.recurring) && key !== "mcp");
const repoUrl = "https://github.com/octocat/hello-world";

describe("POST /api/checkout guards", () => {
  test("returns 503 while sales are paused, before rate limiting or Stripe", async () => {
    state.paused = true;
    const res = await post({ tier: repoTier()[0], repoUrl });

    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await res.json()).code).toBe("sales_paused");
    expect(guard).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  test("returns 503 when Stripe is not configured", async () => {
    const res = await routeWithoutKey.POST(request({ tier: repoTier()[0], repoUrl }));

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("checkout_failed");
    expect(sent).toHaveLength(0);
  });

  test("rejects a body that is not JSON", async () => {
    const res = await post("{not json");

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_request");
    expect(sent).toHaveLength(0);
  });

  test("passes through the rate limiter's refusal", async () => {
    state.limit = { allowed: false, status: 429, body: { error: "slow down" }, headers: { "Retry-After": "60" } };
    const res = await post({ tier: repoTier()[0], repoUrl });

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ error: "slow down" });
    expect(sent).toHaveLength(0);
  });

  test("rejects an unknown tier", async () => {
    const res = await post({ tier: "no-such-tier", repoUrl });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toStartWith("Invalid tier");
    expect(sent).toHaveLength(0);
  });

  test.each([
    undefined,
    "not a url",
    "https://example.com/github.com/octocat/hello-world",
  ])("rejects repository URL %p", async (bad) => {
    const res = await post({ tier: repoTier()[0], repoUrl: bad });

    expect(res.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test.each(["", "localhost", "http://"])("rejects website URL %p for URL tiers", async (bad) => {
    const res = await post({ tier: "web_scan", url: bad });

    expect(res.status).toBe(400);
    expect(sent).toHaveLength(0);
  });
});

describe("POST /api/checkout Stripe session", () => {
  test("creates a one-time payment at the catalog price", async () => {
    const [id, tier] = repoTier();
    const res = await post({ tier: id, repoUrl });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      checkoutUrl: "https://checkout.stripe.com/c/cs_test_1",
      sessionId: "cs_test_1",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].options.hostname).toBe("api.stripe.com");
    expect(sent[0].options.path).toBe("/v1/checkout/sessions");
    expect(sent[0].options.method).toBe("POST");
    expect(sent[0].options.headers.Authorization).toBe("Bearer sk_test_unit");
    expect(sent[0].options.headers["Content-Length"]).toBe(String(Buffer.byteLength(sent[0].body)));

    const params = sentParams();
    expect(params.get("mode")).toBe("payment");
    expect(params.get("line_items[0][price_data][unit_amount]")).toBe(String(tier.priceInCents));
    expect(params.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(params.get("line_items[0][price_data][product_data][name]")).toBe(`GateTest ${tier.name}`);
    expect(params.get("payment_intent_data[metadata][repo_url]")).toBe(repoUrl);
    expect(params.get("payment_intent_data[metadata][tier]")).toBe(id);
    expect(params.has("payment_intent_data[capture_method]")).toBe(false);
  });

  test("creates a monthly subscription without payment_intent_data", async () => {
    const [id, tier] = subscriptionTier();
    const res = await post({ tier: id, repoUrl });

    expect(res.status).toBe(200);
    const params = sentParams();
    expect(params.get("mode")).toBe("subscription");
    expect(params.get("line_items[0][price_data][recurring][interval]")).toBe("month");
    expect(params.get("line_items[0][price_data][unit_amount]")).toBe(String(tier.priceInCents));
    expect(params.get("subscription_data[metadata][tier]")).toBe(id);
    expect([...params.keys()].some((k) => k.startsWith("payment_intent_data"))).toBe(false);
    expect(params.get("success_url")).toContain("kind=subscription");
  });

  test("does not require a target for the MCP tier", async () => {
    const res = await post({ tier: "mcp" });

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test.each([
    ["web_scan", "/web"],
    ["wp_health", "/wp"],
  ])("normalises the website URL and returns %s buyers to %s", async (id, returnPath) => {
    const res = await post({ tier: id, url: "  example.com/  " });

    expect(res.status).toBe(200);
    const params = sentParams();
    expect(params.get("metadata[target_url]")).toBe("https://example.com");
    expect(params.get("success_url")).toContain(
      `${returnPath}?session_id={CHECKOUT_SESSION_ID}&url=${encodeURIComponent("https://example.com")}`
    );
    expect(params.get("cancel_url")).toEndWith(returnPath);
  });

  test("books the funnel step once with the session id", async () => {
    await post({ tier: repoTier()[0], repoUrl });

    expect(trackFunnel).toHaveBeenCalledTimes(1);
    expect(trackFunnel.mock.calls[0][1]).toBe("checkout");
    expect(trackFunnel.mock.calls[0][2]).toEqual({ kind: "checkout", id: "cs_test_1" });
  });

  test("hides the provider's error message from the browser", async () => {
    stripeReply = JSON.stringify({
      error: { type: "invalid_request_error", code: "bad_key", message: "internal-provider-detail" },
    });
    const res = await post({ tier: repoTier()[0], repoUrl });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe("checkout_failed");
    expect(JSON.stringify(body)).not.toContain("internal-provider-detail");
    expect(trackFunnel).not.toHaveBeenCalled();
  });

  test.each([
    ["a non-JSON reply", "<html>bad gateway</html>", null],
    ["a network error", "", new Error("ECONNRESET internal")],
  ])("returns a generic 500 on %s", async (_label, reply, error) => {
    stripeReply = reply as string;
    stripeError = error as Error | null;
    const res = await post({ tier: repoTier()[0], repoUrl });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Checkout failed. Please try again or contact support." });
    expect(trackFunnel).not.toHaveBeenCalled();
  });
});

describe("GET /api/checkout", () => {
  test("lists every catalog tier with matching prices", async () => {
    const body = await (await route.GET()).json();

    expect(body.tiers.map((t: any) => t.id)).toEqual(Object.keys(TIERS));
    for (const listed of body.tiers) {
      const tier = TIERS[listed.id];
      expect(listed.priceInCents).toBe(tier.priceInCents);
      expect(listed.name).toBe(tier.name);
      expect(listed.price).toContain("$");
    }
    expect(body.paymentModel).toBe("per-scan-upfront");
  });

  test.each([true, false])("reports salesPaused=%p", async (paused) => {
    state.paused = paused;
    const body = await (await route.GET()).json();

    expect(body.salesPaused).toBe(paused);
  });
});
