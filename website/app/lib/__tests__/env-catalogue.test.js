import { describe, expect, test } from "bun:test";
import envCatalogue from "../env-catalogue.js";

const { REQUIRED, IMPORTANT, OPTIONAL } = envCatalogue;

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

describe("env-catalogue", () => {
  describe("REQUIRED", () => {
    test("defines the core deployment variables with non-empty explanations", () => {
      expect(Array.isArray(REQUIRED)).toBe(true);
      expect(REQUIRED.length).toBeGreaterThan(0);

      for (const entry of REQUIRED) {
        expect(typeof entry.name).toBe("string");
        expect(entry.name).toMatch(ENV_NAME_RE);
        expect(typeof entry.why).toBe("string");
        expect(entry.why.trim().length).toBeGreaterThan(0);
      }

      const names = REQUIRED.map((entry) => entry.name);
      expect(names).toEqual([
        "ANTHROPIC_API_KEY",
        "DATABASE_URL",
        "SESSION_SECRET",
        "STRIPE_SECRET_KEY",
        "NEXT_PUBLIC_BASE_URL",
      ]);
    });

    test("excludes publishable Stripe key and GitHub App credentials from required readiness", () => {
      const names = new Set(REQUIRED.map((entry) => entry.name));
      expect(names.has("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY")).toBe(false);
      expect(names.has("GATETEST_APP_ID")).toBe(false);
      expect(names.has("GATETEST_PRIVATE_KEY")).toBe(false);
    });
  });

  describe("IMPORTANT", () => {
    test("defines degraded-feature variables with valid names, reasons, and function groups", () => {
      expect(Array.isArray(IMPORTANT)).toBe(true);
      expect(IMPORTANT.length).toBeGreaterThan(0);

      for (const entry of IMPORTANT) {
        expect(typeof entry.name).toBe("string");
        expect(entry.name).toMatch(ENV_NAME_RE);
        expect(typeof entry.why).toBe("string");
        expect(entry.why.trim().length).toBeGreaterThan(0);
        expect(typeof entry.function).toBe("string");
        expect(entry.function.trim().length).toBeGreaterThan(0);
      }
    });

    test("includes preferred Merjax, GitHub App, and secrets master key entries", () => {
      const byName = new Map(IMPORTANT.map((entry) => [entry.name, entry]));

      for (const name of [
        "MERJAX_EMITTER_SECRET",
        "MERJAX_BASE_URL",
        "MERJAX_API_TOKEN",
        "MERJAX_OAUTH_CLIENT_ID",
        "GATETEST_APP_ID",
        "GATETEST_PRIVATE_KEY",
        "GATETEST_SECRETS_MASTER_KEY",
      ]) {
        expect(byName.has(name)).toBe(true);
      }

      expect(byName.get("GATETEST_APP_ID").function).toBe("GitHub App");
      expect(byName.get("GATETEST_PRIVATE_KEY").function).toBe("GitHub App");
      expect(byName.get("GATETEST_SECRETS_MASTER_KEY").function).toBe("secrets store");
    });

    test("keeps paired OAuth and Tallrig worker variables under matching function groups", () => {
      const byName = new Map(IMPORTANT.map((entry) => [entry.name, entry]));

      expect(byName.get("GITHUB_CLIENT_ID").function).toBe(
        byName.get("GITHUB_CLIENT_SECRET").function
      );
      expect(byName.get("GOOGLE_CLIENT_ID").function).toBe(
        byName.get("GOOGLE_CLIENT_SECRET").function
      );
      expect(byName.get("TALLRIG_BASE_URL").function).toBe(
        byName.get("TALLRIG_API_TOKEN").function
      );
      expect(byName.get("TALLRIG_BASE_URL").function).toBe(
        byName.get("TALLRIG_DISPATCH_SECRET").function
      );
    });
  });

  describe("OPTIONAL", () => {
    test("preserves string-array shape with valid uppercase env names", () => {
      expect(Array.isArray(OPTIONAL)).toBe(true);
      expect(OPTIONAL.length).toBeGreaterThan(0);

      for (const name of OPTIONAL) {
        expect(typeof name).toBe("string");
        expect(name).toMatch(ENV_NAME_RE);
      }
    });

    test("includes documented operational switches and proxy settings", () => {
      const optionalSet = new Set(OPTIONAL);
      for (const name of [
        "GATETEST_SALES_PAUSED",
        "GATETEST_AI_MODE",
        "GATETEST_SECRETS_MASTER_KEY_NEXT",
        "GATETEST_TRUSTED_PROXY_HOPS",
        "GATETEST_TRUSTED_PROXY_CIDRS",
      ]) {
        expect(optionalSet.has(name)).toBe(true);
      }
    });
  });

  describe("tier uniqueness and disjointness", () => {
    test("contains no duplicate variable names within or across tiers", () => {
      const requiredNames = REQUIRED.map((entry) => entry.name);
      const importantNames = IMPORTANT.map((entry) => entry.name);
      const optionalNames = OPTIONAL;

      expect(new Set(requiredNames).size).toBe(requiredNames.length);
      expect(new Set(importantNames).size).toBe(importantNames.length);
      expect(new Set(optionalNames).size).toBe(optionalNames.length);

      const allNames = [...requiredNames, ...importantNames, ...optionalNames];
      expect(new Set(allNames).size).toBe(allNames.length);
    });
  });
});
