import { expect, test } from "@playwright/test";
const h = require("../../scripts/e2e/stripe-sandbox-helpers.js"); // eslint-disable-line @typescript-eslint/no-require-imports
test.use({ video: "on", trace: "on" }); for (const s of h.selectedSkus()) test(h.titleFor(s), ({ page, baseURL }, info) => h.runSkuTest(s, { page, baseURL }, info, expect));
