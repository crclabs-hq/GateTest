/**
 * RETIRED 2026-11-16 (DESIGN.md): the admin is dark only. There is no theme
 * choice, no stored preference and no pre-paint script any more; the toggle
 * component and the script that lived here are deleted, and nothing in
 * website/app reads this key.
 *
 * This file survives for one reason: website/e2e/helpers/onboarding.ts, which
 * is outside the admin changeover's file list, still imports the old storage
 * key to seed it. The next change to that helper removes the import and
 * deletes this file; tests/admin-hue-ratchet.test.js fails once nothing
 * imports it, so it cannot linger.
 */

export const ADMIN_THEME_STORAGE_KEY = "gatetest-admin-theme";
