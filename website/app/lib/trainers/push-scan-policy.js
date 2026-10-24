"use strict";
/**
 * Push-scan policy — the shapes the HOST's pre-receive secret scan refuses
 * that are NOT credentials by this engine's own definition.
 *
 * This is deliberately a second, separately named list, not an extension of
 * src/modules/secrets.js: that table defines what a credential looks like
 * (one definition, precision-tested on the corpus); this file records what a
 * git host's hook rejects, which is a property of the host. Mixing the two
 * would teach the product scanner a false positive to satisfy a remote.
 *
 * Measured 2026-10-24 (Flywheel Trainer — Nightly runs 5 and 6, ids
 * 59e04bb9 and 64de2311): Gluecron's pre-receive scan refused the rolling
 * branch with "possible OpenAI API Key" on a wsj.com story URL whose slug is
 * "sk-hynix-<76 chars>". Gluecron reads `sk-` followed by 32 or more of
 * [A-Za-z0-9_-] as an OpenAI key, hyphens included; this engine's rule
 * (`sk-[A-Za-z0-9]{32,}`) correctly does not match a hyphenated slug.
 *
 * Applied to scraped text AFTER redactSecrets(), so a real credential is
 * still reported as its type; only the host's extra shapes get this mask,
 * and the mask names the host so a reader knows why a URL lost its slug.
 */

const PUSH_SCAN_SHAPES = Object.freeze([
  Object.freeze({
    host: "gluecron",
    label: "OpenAI-key shape (hyphens allowed)",
    regex: /sk-[A-Za-z0-9_-]{32,}/g,
    measured: "2026-10-24 trainer-nightly runs 5 and 6: wsj.com /tech/sk-hynix-… slug refused at push",
  }),
]);

function maskForPush(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text;
  for (const shape of PUSH_SCAN_SHAPES) {
    const flags = shape.regex.flags.includes("g") ? shape.regex.flags : `${shape.regex.flags}g`;
    out = out.replace(new RegExp(shape.regex.source, flags), `[MASKED for ${shape.host} push scan: ${shape.label}]`);
  }
  return out;
}

module.exports = { PUSH_SCAN_SHAPES, maskForPush };
