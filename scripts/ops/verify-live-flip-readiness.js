#!/usr/bin/env node
'use strict';

/**
 * Incorporation-Day Live-Flip Preflight Verifier (strictly read-only).
 * Never modifies live Stripe, live DNS, GATETEST_SALES_PAUSED, or legal pages (Boss Rules 1-3).
 * Exit codes: 0 = ALL PASSED, 1 = any BLOCKED, 2 = none BLOCKED & any NOT CHECKED (or usage error).
 */

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_STRIPE_API_BASE = 'https://api.stripe.com';
const EXPECTED_WEBHOOK_URL = 'https://gatetest.io/api/stripe-webhook';
const REQUIRED_WEBHOOK_EVENTS = Object.freeze(['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted']);
const DEFAULT_TAX_CODE = 'txcd_10103001';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// Entity/suffix patterns aligned with tests/legal-entity-unregistered.test.js.
const BRAND_SRC = String.raw`\b(?:[Gg][Aa][Tt][Ee][Tt][Ee][Ss][Tt]|[Tt][Aa][Ll][Ll][Rr][Ii][Gg])`;
const SUFFIX_SRC = String.raw`(?:LLC\b|L\.L\.C\.?|Ltd\b\.?|LTD\b|Limited\b|LIMITED\b|Inc\b\.?|INC\b|Incorporated\b|Pty\b|PTY\b|GmbH\b|Corp\b\.?|Corporation\b|PBC\b|LLP\b|PLC\b)`;
const INCORPORATED_SUFFIX_RE = new RegExp(`(?:,|\\s)${SUFFIX_SRC}`);
const INVENTED_LABS_RE = new RegExp(`${BRAND_SRC}\\s+Labs\\b`, 'g');
const UNREGISTERED_MARKER_RE = /\b(?:no company is registered yet|doesn't exist yet|not yet incorporated|unregistered entity|placeholder\s+(?:company|entity|nzbn)|\[NZBN\]|NZBN[:\s]+(?:TBD|pending|TODO|X{6,}|0{13}|1234567890123))\b/i;
const NZBN_VALUE_RE = /\bNZBN\b\s*(?:=|:|-|–|—)?\s*['"]?(\d{13})['"]?/i;
const LEGAL_TEXT_EXT = new Set(['.js', '.jsx', '.cjs', '.mjs', '.ts', '.tsx', '.md', '.mdx', '.json', '.txt']);
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'out', 'dist']);

const LIVE_PRICE_ID_RE = /^price_[A-Za-z0-9]{8,}$/;
const FAKE_PRICE_TOKEN_RE = /(?:test|placeholder|todo|xxx|fake|dummy|example|changeme|tbd|00000000)/i;
const PROPRIETARY_LICENSE_RE = /^(?:UNLICENSED|SEE\s+LICENSE\s+IN\s+[^\s]+(?:\s+[^\s]+)*)$/i;
const PERMISSIVE_LICENSE_TEXT_RE = /\b(?:MIT License|Apache License|GNU GENERAL PUBLIC LICENSE|Permission is hereby granted,\s*free of charge)\b/i;
const COMPILED_ARTIFACT_RE = /\.(?:[cm]?js|wasm|node)$/i;
const SECRET_TOKEN_RE = /\b(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{4,}\b/g;

const makeCheck = (id, name, status, summary, reasons = [], details = {}) => ({ id, name, status, summary, reasons, details });
const exitCodeForStatus = (s) => (s === STATUS.PASSED ? 0 : (s === STATUS.BLOCKED ? 1 : 2));
const isValidNzbn = (d) => /^\d{13}$/.test(d) && d !== '1234567890123' && !/^(\d)\1{12}$/.test(d);

function readUtf8Safe(filePath) {
  try { return { ok: true, text: fs.readFileSync(filePath, 'utf8') }; }
  catch (err) { return { ok: false, error: err && err.message ? err.message : String(err) }; }
}

function redactSecrets(text, extraSecrets = []) {
  let out = String(text == null ? '' : text).replace(SECRET_TOKEN_RE, '[REDACTED_KEY]');
  for (const s of extraSecrets) {
    if (typeof s === 'string' && s.length >= 6) out = out.split(s).join('[REDACTED_KEY]');
  }
  return out;
}

function overallStatus(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return STATUS.NOT_CHECKED;
  if (checks.some((c) => c.status === STATUS.BLOCKED)) return STATUS.BLOCKED;
  return checks.some((c) => c.status === STATUS.NOT_CHECKED) ? STATUS.NOT_CHECKED : STATUS.PASSED;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (LEGAL_TEXT_EXT.has(path.extname(ent.name)) && !/\.test\.[jt]sx?$/.test(ent.name)) out.push(full);
  }
  return out;
}

function checkLegalEntity(root) {
  const legalDir = path.join(root, 'website', 'app', 'legal');
  const empty = { legalEntity: null, postalAddressSet: false, nzbn: null, filesScanned: 0, filesNeedingUpdate: [] };
  const factsRead = readUtf8Safe(path.join(legalDir, '_facts.js'));
  if (!factsRead.ok) return makeCheck('legal-entity', 'Legal Entity & NZBN Readiness', STATUS.NOT_CHECKED, `Could not read website/app/legal/_facts.js: ${factsRead.error}`, [factsRead.error], empty);

  const factsSrc = factsRead.text;
  const reasons = [];
  const filesNeedingUpdate = new Set();
  const rel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const flag = (file, msg) => { reasons.push(msg); filesNeedingUpdate.add(file); };

  const entityM = /\bconst\s+LEGAL_ENTITY\s*=\s*(['"])([^'"]*)\1/.exec(factsSrc);
  const legalEntity = entityM ? entityM[2].trim() : null;
  if (!legalEntity || !INCORPORATED_SUFFIX_RE.test(legalEntity)) flag('website/app/legal/_facts.js', `website/app/legal/_facts.js: LEGAL_ENTITY is "${legalEntity || '(unset)'}" (unregistered trading name — incorporated company suffix required)`);

  const postalM = /\bconst\s+POSTAL_ADDRESS\s*=\s*(null|(['"])([^'"]*)\2)/.exec(factsSrc);
  const postalVal = postalM && postalM[1] !== 'null' ? (postalM[3] || '').trim() : '';
  const postalAddressSet = postalVal.length > 0 && !/\b(?:TBD|TODO|placeholder)\b/i.test(postalVal);
  if (!postalAddressSet) flag('website/app/legal/_facts.js', 'website/app/legal/_facts.js: POSTAL_ADDRESS is null or placeholder (registered office address required)');

  const nzbnConstM = /\bconst\s+NZBN\s*=\s*(null|(['"])([^'"]*)\2)/.exec(factsSrc);
  const nzbnInlineM = NZBN_VALUE_RE.exec(factsSrc);
  const rawNzbn = nzbnConstM && nzbnConstM[1] !== 'null' ? (nzbnConstM[3] || '').trim() : (nzbnInlineM ? nzbnInlineM[1] : '');
  const nzbn = isValidNzbn(rawNzbn) ? rawNzbn : null;
  if (!nzbn) flag('website/app/legal/_facts.js', 'website/app/legal/_facts.js: no valid 13-digit NZBN declared');

  const files = walkFiles(legalDir);
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const relFile = rel(file);
    const invented = content.match(INVENTED_LABS_RE) || [];
    if (invented.length > 0) flag(relFile, `${relFile}: invented entity marker detected (${invented[0]})`);
    const marker = UNREGISTERED_MARKER_RE.exec(content);
    if (marker) flag(relFile, `${relFile}: unregistered/placeholder marker detected ("${marker[0]}")`);
  }

  const coreDocs = ['website/app/legal/terms/terms-content.ts', 'website/app/legal/privacy/privacy-content.ts', 'website/app/legal/dpa/dpa-content.ts'];
  const docsMissingNzbn = coreDocs.filter((docRel) => {
    const r = readUtf8Safe(path.join(root, docRel));
    return r.ok && !(/\bF\.NZBN\b/.test(r.text) || NZBN_VALUE_RE.test(r.text));
  });
  for (const d of docsMissingNzbn) filesNeedingUpdate.add(d);
  if (docsMissingNzbn.length > 0) reasons.push(`Legal pages do not render NZBN yet: ${docsMissingNzbn.join(', ')}`);

  const status = reasons.length === 0 ? STATUS.PASSED : STATUS.BLOCKED;
  const summary = status === STATUS.PASSED
    ? `Incorporated entity "${legalEntity}" with NZBN ${nzbn} verified across ${files.length} legal files.`
    : `Pre-incorporation blockers (${reasons.length}) across ${filesNeedingUpdate.size} legal file(s).`;
  return makeCheck('legal-entity', 'Legal Entity & NZBN Readiness', status, summary, reasons, {
    legalEntity, postalAddressSet, nzbn, filesScanned: files.length, filesNeedingUpdate: [...filesNeedingUpdate].sort(),
  });
}

function extractBalancedObjects(src) {
  let clean = ''; const objects = []; let quote = null; let depth = 0; let buf = '';
  for (let i = 0; i < src.length;) {
    const ch = src[i]; const next = src[i + 1];
    if (quote) {
      const piece = ch === '\\' && i + 1 < src.length ? ch + next : ch;
      clean += piece; if (depth > 0) buf += piece;
      if (piece.length === 1 && ch === quote) quote = null;
      i += piece.length; continue;
    }
    if (ch === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 2; continue; }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    clean += ch;
    if (ch === '{') { if (depth === 0) buf = ''; depth += 1; buf += ch; }
    else if (ch === '}' && depth > 0) { buf += ch; depth -= 1; if (depth === 0) objects.push(buf); }
    else if (depth > 0) buf += ch;
    i += 1;
  }
  return { clean, objects };
}

function parseCatalogSkus(catalogSrc, noSlopUsd) {
  const { clean, objects } = extractBalancedObjects(catalogSrc);
  const taxM = /\bSTRIPE_TAX_CODE\s*=\s*(['"])([^'"]+)\1/.exec(clean);
  const taxCode = taxM ? taxM[2] : DEFAULT_TAX_CODE;
  const skus = [];
  for (const block of objects) {
    const idM = /\bid\s*:\s*(['"])([^'"]+)\1/.exec(block);
    const saleM = /\bsale\s*:\s*(['"])(checkout|waitlist|contact)\1/.exec(block);
    if (!idM || !saleM) continue;
    const nameM = /\bname\s*:\s*(['"])([^'"]+)\1/.exec(block);
    const numPriceM = /\bpriceCents\s*:\s*(\d+)\b/.exec(block);
    const noSlopM = /\bpriceCents\s*:\s*noSlopProduct\.NO_SLOP_GATE_USD_PER_MONTH\s*\*\s*100\b/.exec(block);
    const priceCents = numPriceM ? Number(numPriceM[1]) : (noSlopM && Number.isFinite(noSlopUsd) ? noSlopUsd * 100 : null);
    const intervalM = /\binterval\s*:\s*(null|(['"])(month|year)\2)/.exec(block);
    const lookupM = /\bstripeLookupKey\s*:\s*(['"])([^'"]+)\1/.exec(block);
    const idsM = /\bstripePriceIds\s*:\s*\{([^}]*)\}/.exec(block);
    const liveM = idsM ? /\blive\s*:\s*(['"])([^'"]*)\1/.exec(idsM[1]) : null;
    const testM = idsM ? /\btest\s*:\s*(['"])([^'"]*)\1/.exec(idsM[1]) : null;
    skus.push({
      id: idM[2], name: nameM ? nameM[2] : idM[2], sale: saleM[2], priceCents,
      interval: intervalM && intervalM[1] !== 'null' ? intervalM[3] : null,
      stripeLookupKey: lookupM ? lookupM[2] : null,
      livePriceId: liveM ? liveM[2].trim() : null, testPriceId: testM ? testM[2].trim() : null,
    });
  }
  return { taxCode, skus };
}

function checkCatalogLivePrices(root) {
  const empty = { taxCode: DEFAULT_TAX_CODE, checkoutSkuCount: 0, livePriceCount: 0, missingLivePriceSkus: [], invalidLivePriceSkus: [], checkoutSkus: [] };
  const catalogRead = readUtf8Safe(path.join(root, 'website', 'app', 'lib', 'product-catalog.ts'));
  if (!catalogRead.ok) return makeCheck('catalog-live-prices', 'Live Stripe Price IDs in Catalog', STATUS.NOT_CHECKED, `Could not read product-catalog.ts: ${catalogRead.error}`, [catalogRead.error], empty);
  const noSlopRead = readUtf8Safe(path.join(root, 'website', 'app', 'lib', 'no-slop-gate-product.js'));
  const noSlopM = noSlopRead.ok ? /\bNO_SLOP_GATE_USD_PER_MONTH\s*=\s*(\d+)\b/.exec(noSlopRead.text) : null;
  const { taxCode, skus } = parseCatalogSkus(catalogRead.text, noSlopM ? Number(noSlopM[1]) : null);
  const checkoutSkus = skus.filter((s) => s.sale === 'checkout');
  if (checkoutSkus.length === 0) return makeCheck('catalog-live-prices', 'Live Stripe Price IDs in Catalog', STATUS.NOT_CHECKED, 'Parsed 0 sale === "checkout" SKUs from product-catalog.ts.', ['No checkout SKUs parsed — refusing to claim PASSED'], { ...empty, taxCode });
  const missingLivePriceSkus = []; const invalidLivePriceSkus = []; const reasons = []; let livePriceCount = 0;
  for (const s of checkoutSkus) {
    if (!s.livePriceId) { missingLivePriceSkus.push(s.id); reasons.push(`SKU "${s.id}" (${s.name}): missing stripePriceIds.live`); }
    else if (!LIVE_PRICE_ID_RE.test(s.livePriceId) || FAKE_PRICE_TOKEN_RE.test(s.livePriceId)) { invalidLivePriceSkus.push(s.id); reasons.push(`SKU "${s.id}": invalid or placeholder stripePriceIds.live ("${s.livePriceId}")`); }
    else if (s.testPriceId && s.livePriceId === s.testPriceId) { invalidLivePriceSkus.push(s.id); reasons.push(`SKU "${s.id}": stripePriceIds.live duplicates stripePriceIds.test`); }
    else if (!Number.isInteger(s.priceCents) || s.priceCents <= 0) { invalidLivePriceSkus.push(s.id); reasons.push(`SKU "${s.id}": priceCents could not be resolved`); }
    else livePriceCount += 1;
  }
  const status = reasons.length === 0 ? STATUS.PASSED : STATUS.BLOCKED;
  const summary = status === STATUS.PASSED
    ? `All ${checkoutSkus.length} checkout SKUs carry real stripePriceIds.live values.`
    : `${missingLivePriceSkus.length} missing and ${invalidLivePriceSkus.length} invalid live price ID(s) across ${checkoutSkus.length} checkout SKUs.`;
  return makeCheck('catalog-live-prices', 'Live Stripe Price IDs in Catalog', status, summary, reasons, { taxCode, checkoutSkuCount: checkoutSkus.length, livePriceCount, missingLivePriceSkus, invalidLivePriceSkus, checkoutSkus });
}

function defaultHttpGet(rawUrl, { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(rawUrl); } catch (err) { reject(new Error(`Invalid URL: ${err.message}`)); return; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') { reject(new Error(`Unsupported protocol: ${parsed.protocol}`)); return; }
    const req = (parsed.protocol === 'https:' ? https : http).request(parsed, { method: 'GET', headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) { req.destroy(new Error(`Response exceeded ${MAX_RESPONSE_BYTES} bytes`)); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`GET timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
  });
}

async function checkStripeLiveApi({ liveStripe, env, catalogResult, httpGet = defaultHttpGet, timeoutMs = DEFAULT_TIMEOUT_MS, stripeApiBase }) {
  const id = 'stripe-live-api';
  const name = 'Live Stripe Account, Prices & Webhook';
  if (!liveStripe) return makeCheck(id, name, STATUS.NOT_CHECKED, 'Skipped by default: pass --live-stripe with a live STRIPE_SECRET_KEY (sk_live_/rk_live_) for read-only verification.', ['--live-stripe not enabled (no network calls made)'], { enabled: false });
  const key = String((env && env.STRIPE_SECRET_KEY) || '').trim();
  const redact = (msg) => redactSecrets(msg, key ? [key] : []);
  if (!key) return makeCheck(id, name, STATUS.NOT_CHECKED, 'STRIPE_SECRET_KEY is not set — cannot query live Stripe API.', ['STRIPE_SECRET_KEY env var is empty'], { enabled: true, keyKind: 'unset' });
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return makeCheck(id, name, STATUS.BLOCKED, 'STRIPE_SECRET_KEY is a test-mode key; a live sk_live_ or rk_live_ key is required.', ['Refusing test-mode Stripe key'], { enabled: true, keyKind: 'test' });
  if (!key.startsWith('sk_live_') && !key.startsWith('rk_live_')) return makeCheck(id, name, STATUS.BLOCKED, 'STRIPE_SECRET_KEY must start with sk_live_ or rk_live_.', ['Unrecognized Stripe key prefix'], { enabled: true, keyKind: 'invalid' });
  const keyKind = key.startsWith('sk_live_') ? 'sk_live' : 'rk_live';
  const apiBase = String(stripeApiBase || DEFAULT_STRIPE_API_BASE).replace(/\/+$/, '');
  const blockers = []; const notChecked = [];
  const authHeaders = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  const recordErr = (res, prefix = '') => (res.network ? notChecked : blockers).push(`${prefix}${res.error}`);

  async function stripeGetJson(apiPath) {
    try {
      const res = await httpGet(`${apiBase}${apiPath}`, { headers: authHeaders, timeoutMs });
      let data;
      try { data = JSON.parse(res.body); } catch (err) { return { ok: false, network: false, error: redact(`Invalid JSON from ${apiPath}: ${err.message}`) }; }
      if (res.status < 200 || res.status >= 300) {
        const msg = data && data.error && data.error.message ? data.error.message : `HTTP ${res.status}`;
        return { ok: false, network: false, error: redact(`${apiPath} returned HTTP ${res.status}: ${msg}`) };
      }
      return { ok: true, data };
    } catch (err) { return { ok: false, network: true, error: redact(`Network error calling ${apiPath}: ${err.message}`) }; }
  }

  let account = null;
  const acctRes = await stripeGetJson('/v1/account');
  if (!acctRes.ok) recordErr(acctRes);
  else {
    const a = acctRes.data || {};
    const businessUrl = a.business_profile && typeof a.business_profile.url === 'string' ? a.business_profile.url.trim() : '';
    const tosUrl = (a.business_profile && a.business_profile.terms_of_service_url) || (a.settings && a.settings.checkout && a.settings.checkout.terms_of_service_url) || null;
    account = { id: typeof a.id === 'string' ? a.id : null, chargesEnabled: a.charges_enabled === true, businessUrl: businessUrl || null, termsOfServiceUrl: tosUrl };
    if (a.charges_enabled !== true) blockers.push('Stripe live account charges_enabled is not true');
    if (!businessUrl || !/^https:\/\/(?:www\.)?gatetest\.io(?:\/|$)/i.test(businessUrl)) blockers.push(`Stripe account business_profile.url must be https://gatetest.io (got "${businessUrl || 'unset'}")`);
    if (tosUrl && !/^https:\/\/(?:www\.)?gatetest\.io\/legal\/terms/i.test(String(tosUrl))) blockers.push(`Stripe Terms of Service URL must point to https://gatetest.io/legal/terms (got "${tosUrl}")`);
  }

  const catalogDetails = (catalogResult && catalogResult.details) || {};
  const expectedTaxCode = catalogDetails.taxCode || DEFAULT_TAX_CODE;
  const checkoutSkus = Array.isArray(catalogDetails.checkoutSkus) ? catalogDetails.checkoutSkus : [];
  const verifiedPrices = [];
  if (checkoutSkus.length === 0) notChecked.push('No checkout SKUs available from catalog to verify against Stripe');
  for (const sku of checkoutSkus) {
    if (!sku.livePriceId || !LIVE_PRICE_ID_RE.test(sku.livePriceId)) { blockers.push(`SKU "${sku.id}": no valid stripePriceIds.live to verify on Stripe`); continue; }
    const pRes = await stripeGetJson(`/v1/prices/${encodeURIComponent(sku.livePriceId)}?expand[]=product`);
    if (!pRes.ok) { recordErr(pRes, `SKU "${sku.id}" (${sku.livePriceId}): `); continue; }
    const price = pRes.data || {};
    let productTaxCode = price.product && typeof price.product === 'object' ? price.product.tax_code : null;
    if (!productTaxCode && typeof price.product === 'string' && price.product) {
      const prodRes = await stripeGetJson(`/v1/products/${encodeURIComponent(price.product)}`);
      if (!prodRes.ok) recordErr(prodRes, `SKU "${sku.id}" product lookup failed: `);
      else productTaxCode = prodRes.data ? prodRes.data.tax_code : null;
    }
    const issues = [];
    if (price.active !== true) issues.push('active !== true');
    if (price.livemode === false) issues.push('livemode === false');
    if (price.unit_amount !== sku.priceCents) issues.push(`unit_amount=${price.unit_amount} (expected ${sku.priceCents})`);
    if (String(price.currency || '').toLowerCase() !== 'usd') issues.push(`currency="${price.currency}" (expected "usd")`);
    if (price.tax_behavior !== 'exclusive') issues.push(`tax_behavior="${price.tax_behavior}" (expected "exclusive")`);
    if (productTaxCode !== expectedTaxCode) issues.push(`product.tax_code="${productTaxCode}" (expected "${expectedTaxCode}")`);
    if (sku.interval && (!price.recurring || price.recurring.interval !== sku.interval)) issues.push(`recurring.interval="${price.recurring ? price.recurring.interval : 'none'}" (expected "${sku.interval}")`);
    if (!sku.interval && price.recurring) issues.push(`expected one-time price, got recurring "${price.recurring.interval}"`);
    if (issues.length > 0) blockers.push(`SKU "${sku.id}" (${sku.livePriceId}): ${issues.join('; ')}`);
    else verifiedPrices.push(sku.id);
  }

  let webhook = null;
  const whRes = await stripeGetJson('/v1/webhook_endpoints?limit=100');
  if (!whRes.ok) recordErr(whRes);
  else {
    const endpoints = Array.isArray(whRes.data && whRes.data.data) ? whRes.data.data : [];
    const match = endpoints.find((ep) => ep && ep.url === EXPECTED_WEBHOOK_URL && ep.status === 'enabled' && ep.livemode !== false);
    if (!match) blockers.push(`No enabled live webhook endpoint found for ${EXPECTED_WEBHOOK_URL}`);
    else {
      const events = new Set(Array.isArray(match.enabled_events) ? match.enabled_events : []);
      const missingEvents = events.has('*') ? [] : REQUIRED_WEBHOOK_EVENTS.filter((ev) => !events.has(ev));
      webhook = { id: match.id || null, url: match.url, status: match.status, missingEvents };
      if (missingEvents.length > 0) blockers.push(`Live webhook ${EXPECTED_WEBHOOK_URL} is missing events: ${missingEvents.join(', ')}`);
    }
  }

  const status = blockers.length > 0 ? STATUS.BLOCKED : (notChecked.length > 0 ? STATUS.NOT_CHECKED : STATUS.PASSED);
  const reasons = [...blockers, ...notChecked];
  const summary = status === STATUS.PASSED
    ? `Live Stripe account charges_enabled=true, ${verifiedPrices.length} checkout price(s) verified, and webhook enabled.`
    : `Live Stripe verification ${status}: ${reasons.length} issue(s).`;
  return makeCheck(id, name, status, summary, reasons, {
    enabled: true, keyKind, account, verifiedPriceCount: verifiedPrices.length, expectedPriceCount: checkoutSkus.length, webhook,
  });
}

function hasCompiledFile(dir) {
  if (!fs.existsSync(dir)) return false;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory() ? hasCompiledFile(full) : COMPILED_ARTIFACT_RE.test(ent.name)) return true;
  }
  return false;
}

function checkCompiledDist(root) {
  const pkgRead = readUtf8Safe(path.join(root, 'package.json'));
  if (!pkgRead.ok) return makeCheck('compiled-dist', 'Compiled Distribution & Proprietary Packaging', STATUS.NOT_CHECKED, `package.json unreadable: ${pkgRead.error}`, [pkgRead.error], {});
  let pkg;
  try { pkg = JSON.parse(pkgRead.text); } catch (err) {
    return makeCheck('compiled-dist', 'Compiled Distribution & Proprietary Packaging', STATUS.NOT_CHECKED, `package.json could not be parsed: ${err.message}`, [err.message], {});
  }
  const reasons = [];
  const rawLicense = typeof pkg.license === 'string' ? pkg.license.trim() : '';
  const proprietaryManifestLicense = Boolean(rawLicense) && !rawLicense.includes('..') && PROPRIETARY_LICENSE_RE.test(rawLicense);
  if (!proprietaryManifestLicense) reasons.push(`package.json license must be UNLICENSED or SEE LICENSE IN LICENSE (got "${rawLicense || 'unset'}")`);
  const licRead = readUtf8Safe(path.join(root, 'LICENSE'));
  const proprietaryLicenseFile = licRead.ok && /\bproprietary\b/i.test(licRead.text) && /\ball rights reserved\b/i.test(licRead.text) && !PERMISSIVE_LICENSE_TEXT_RE.test(licRead.text);
  if (!licRead.ok) reasons.push('LICENSE file is missing');
  else if (!proprietaryLicenseFile) reasons.push('LICENSE must declare proprietary All rights reserved terms with zero permissive/copyleft text');
  const npmReleaseScript = ['scripts/release/npm-release.js', 'scripts/ops/npm-release.js'].find((r) => fs.existsSync(path.join(root, r))) || null;
  if (!npmReleaseScript) reasons.push('npm-release.js is missing (expected scripts/release/npm-release.js)');
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const hasBuildDistScript = typeof scripts['build:dist'] === 'string' && scripts['build:dist'].trim().length > 0;
  if (!hasBuildDistScript) reasons.push('package.json is missing scripts["build:dist"] for compiled distribution');
  const filesField = Array.isArray(pkg.files) ? pkg.files.map((f) => String(f).replace(/^\.\//, '').replace(/\/+$/, '')) : [];
  const shipsRawSrc = filesField.includes('src');
  const shipsDist = filesField.includes('dist');
  if (shipsRawSrc) reasons.push('package.json files still includes raw "src/" instead of compiled "dist/"');
  if (!shipsDist) reasons.push('package.json files does not include "dist/" compiled output');
  const distCompiledPresent = hasCompiledFile(path.join(root, 'dist'));
  if (!distCompiledPresent) reasons.push('dist/ has no compiled distribution artifacts yet');
  const status = reasons.length === 0 ? STATUS.PASSED : STATUS.BLOCKED;
  const summary = status === STATUS.PASSED
    ? `Proprietary license (${rawLicense}), npm-release.js, build:dist, and compiled dist/ verified.`
    : `Compiled distribution readiness blocked (${reasons.length} issue(s)); proprietary manifest=${proprietaryManifestLicense}, LICENSE=${proprietaryLicenseFile}.`;
  return makeCheck('compiled-dist', 'Compiled Distribution & Proprietary Packaging', status, summary, reasons, {
    packageLicense: rawLicense || null, proprietaryManifestLicense, proprietaryLicenseFile, npmReleaseScript, hasBuildDistScript, shipsRawSrc, shipsDist, distCompiledPresent,
  });
}

async function checkProdStatus({ prodUrl, httpGet = defaultHttpGet, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const id = 'prod-status';
  const name = 'Production /api/status & GATETEST_SALES_PAUSED Readiness';
  if (!prodUrl) return makeCheck(id, name, STATUS.NOT_CHECKED, 'Skipped by default: pass --prod-url https://gatetest.io to probe production /api/status and /legal/terms.', ['--prod-url not provided (no network calls made)'], { enabled: false });
  let normalizedBase;
  try {
    const parsed = new URL(prodUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`unsupported protocol ${parsed.protocol}`);
    normalizedBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch (err) { return makeCheck(id, name, STATUS.BLOCKED, `Invalid --prod-url value: ${err.message}`, [err.message], { enabled: true, prodUrl }); }

  const blockers = [];
  const notChecked = [];
  let apiStatus = null;
  let legalTerms = null;
  try {
    const res = await httpGet(`${normalizedBase}/api/status`, { headers: { Accept: 'application/json' }, timeoutMs });
    let body = null;
    try { body = JSON.parse(res.body); } catch (err) { blockers.push(`/api/status returned non-JSON body (HTTP ${res.status}): ${err.message}`); }
    const salesPaused = body && typeof body.salesPaused === 'boolean' ? body.salesPaused : (body && typeof body.sales_paused === 'boolean' ? body.sales_paused : null);
    const stripeMode = body && body.stripe && typeof body.stripe.mode === 'string' ? body.stripe.mode : null;
    apiStatus = {
      httpStatus: res.status, alive: body ? (body.alive ?? body.ok ?? null) : null, ready: body ? (body.ready ?? null) : null,
      healthy: body ? (body.healthy ?? null) : null, version: body && typeof body.version === 'string' ? body.version : null,
      commit: body && typeof body.commit === 'string' ? body.commit : null, stripeMode, salesPaused,
    };
    if (res.status !== 200) blockers.push(`/api/status returned HTTP ${res.status} (expected 200)`);
    if (body) {
      if (body.alive === false || body.ok === false) blockers.push('/api/status reports alive=false');
      if (body.ready !== true) blockers.push(`/api/status reports ready=${String(body.ready)} (expected true)`);
      if (body.healthy === false) blockers.push(`/api/status reports healthy=false${Array.isArray(body.healthReasons) && body.healthReasons.length ? `: ${body.healthReasons.join('; ')}` : ''}`);
      if (stripeMode && stripeMode !== 'live') blockers.push(`/api/status reports Stripe mode "${stripeMode}" (expected "live")`);
      if (salesPaused === true) blockers.push('/api/status reports GATETEST_SALES_PAUSED is active (sales paused)');
    }
  } catch (err) { notChecked.push(`Could not reach ${normalizedBase}/api/status: ${err.message}`); }

  try {
    const res = await httpGet(`${normalizedBase}/legal/terms`, { headers: { Accept: 'text/html' }, timeoutMs });
    legalTerms = { httpStatus: res.status, bytes: Buffer.byteLength(res.body || '', 'utf8') };
    if (res.status !== 200) blockers.push(`/legal/terms returned HTTP ${res.status} (expected 200)`);
    if (!res.body || !res.body.trim()) blockers.push('/legal/terms returned an empty body');
  } catch (err) { notChecked.push(`Could not reach ${normalizedBase}/legal/terms: ${err.message}`); }

  const status = blockers.length > 0 ? STATUS.BLOCKED : (notChecked.length > 0 ? STATUS.NOT_CHECKED : STATUS.PASSED);
  const reasons = [...blockers, ...notChecked];
  const summary = status === STATUS.PASSED
    ? `Production ${normalizedBase} /api/status (HTTP 200, ready=true) and /legal/terms (HTTP 200) verified.`
    : `Production probe ${status}: ${reasons.length} issue(s).`;
  return makeCheck(id, name, status, summary, reasons, { enabled: true, prodUrl: normalizedBase, apiStatus, legalTerms });
}

async function runPreflight(options = {}) {
  const root = path.resolve(options.root || DEFAULT_ROOT);
  const env = options.env || process.env;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const httpGet = options.httpGet || defaultHttpGet;
  const legal = checkLegalEntity(root);
  const catalog = checkCatalogLivePrices(root);
  const stripe = await checkStripeLiveApi({ liveStripe: Boolean(options.liveStripe), env, catalogResult: catalog, httpGet, timeoutMs, stripeApiBase: options.stripeApiBase || DEFAULT_STRIPE_API_BASE });
  const dist = checkCompiledDist(root);
  const prod = await checkProdStatus({ prodUrl: options.prodUrl || null, httpGet, timeoutMs });
  const checks = [legal, catalog, stripe, dist, prod];
  const verdict = overallStatus(checks);
  return {
    schemaVersion: 1, checkedAt: new Date().toISOString(), readOnly: true, verdict, exitCode: exitCodeForStatus(verdict),
    counts: { passed: checks.filter((c) => c.status === STATUS.PASSED).length, blocked: checks.filter((c) => c.status === STATUS.BLOCKED).length, notChecked: checks.filter((c) => c.status === STATUS.NOT_CHECKED).length },
    checks,
  };
}

function parseArgs(argv) {
  const opts = { json: false, liveStripe: false, prodUrl: null, root: DEFAULT_ROOT, timeoutMs: DEFAULT_TIMEOUT_MS, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--live-stripe') opts.liveStripe = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--prod-url' && argv[i + 1]) opts.prodUrl = argv[++i];
    else if (a.startsWith('--prod-url=')) opts.prodUrl = a.slice(11);
    else if (a === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (a.startsWith('--root=')) opts.root = path.resolve(a.slice(7));
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) opts.timeoutMs = Number(a.slice(13));
    else throw new Error(`Unknown or incomplete argument: ${a}`);
  }
  return opts;
}

function formatTextReport(report) {
  const lines = [`GateTest Live-Flip Readiness Preflight — ${report.verdict} (passed=${report.counts.passed}, blocked=${report.counts.blocked}, notChecked=${report.counts.notChecked})`];
  for (const c of report.checks) {
    lines.push(`[${c.status}] ${c.id}: ${c.summary}`);
    for (const r of c.reasons || []) lines.push(`  - ${r}`);
  }
  return `${lines.join('\n')}\n`;
}

async function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`verify-live-flip-readiness: ${err.message}\nusage: node scripts/ops/verify-live-flip-readiness.js [--json] [--live-stripe] [--prod-url <url>] [--root <dir>]\n`);
    return 2;
  }
  if (opts.help) { process.stdout.write('usage: node scripts/ops/verify-live-flip-readiness.js [--json] [--live-stripe] [--prod-url <url>] [--root <dir>] [--timeout-ms <ms>]\n'); return 0; }
  const report = await runPreflight(opts);
  const envKey = process.env.STRIPE_SECRET_KEY ? [process.env.STRIPE_SECRET_KEY] : [];
  process.stdout.write(redactSecrets(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatTextReport(report), envKey));
  return report.exitCode;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => { process.stderr.write(`verify-live-flip-readiness fatal: ${redactSecrets(err && err.message ? err.message : String(err))}\n`); process.exitCode = 2; },
  );
}

module.exports = {
  STATUS, EXPECTED_WEBHOOK_URL, REQUIRED_WEBHOOK_EVENTS, redactSecrets, overallStatus, exitCodeForStatus,
  parseCatalogSkus, checkLegalEntity, checkCatalogLivePrices, checkStripeLiveApi, checkCompiledDist, checkProdStatus,
  runPreflight, parseArgs, formatTextReport, main,
};
