'use strict';

/**
 * Rules that fire when an argument is ABSENT and the provider's documented
 * default is insecure. Absence is genuine only when the argument is not set at
 * all (a variable, a local or any unresolvable expression counts as set), the
 * resource has no `dynamic` block, and, for the network rule, the directory has
 * no separate resource that could restrict it. Where the default changed across
 * provider versions the `required_providers` constraint decides; a constraint
 * that cannot be resolved yields an advisory, never a verdict.
 *
 * Documented defaults (hashicorp/azurerm `azurerm_storage_account`):
 *   min_tls_version  v2.99.0 "Defaults to TLS1_0"; v3.0.0 "Defaults to TLS1_0";
 *                    v3.117.0 and main "Defaults to TLS1_2"  -> major 3 is advisory
 *   allow_nested_items_to_be_public  v3.117.0 "Defaults to true"; main "Defaults to false";
 *                    v2.99.0 allow_blob_public_access "Defaults to false"
 *   public_network_access_enabled  v3.117.0 "Defaults to true"; main
 *                    public_network_access "Defaults to Enabled"
 * enable_https_traffic_only defaults to true (v2.99.0, v3.0.0, v3.117.0): no absence rule.
 */

const { hasDynamic, hit } = require('./terraform-rule-helpers');
const { resolveMajor } = require('./terraform-provider-version');

const VERDICT = 'verdict';
const ADVISORY = 'advisory';

const ACCOUNT_REF = /\bazurerm_storage_account\.([A-Za-z_][\w-]*)/;
const QUOTED = /^"([^"$%{}]*)"$/;
const rawOf = (node, key) => (node.attrs.has(key) ? node.attrs.get(key).raw : null);

/**
 * How one `azurerm_storage_account_network_rules` resource relates to the account `res`:
 * 'bound' (its `storage_account_id` / legacy `storage_account_name` names that account:
 * `azurerm_storage_account.<name>.id` / `.name`, or the account's literal name), 'other' (it
 * names a different account), or 'unresolved' (a variable, a module output, no reference, or an
 * account whose own name is not a literal). Unresolved is exempt only in a directory with a
 * single storage account (the module pattern); with two or more it reports at advisory.
 */
function rulesBinding(rules, res) {
  const ref = rawOf(rules, 'storage_account_id') ?? rawOf(rules, 'storage_account_name');
  if (ref === null) return { kind: 'unresolved', ref: '(no storage_account_id)' };
  const named = ACCOUNT_REF.exec(ref);
  if (named) return { kind: named[1] === res.name ? 'bound' : 'other' };
  const literal = QUOTED.exec(ref);
  const own = QUOTED.exec(rawOf(res, 'name') || '');
  if (!literal || !own) return { kind: 'unresolved', ref };
  return { kind: literal[1] === own[1] ? 'bound' : 'other' };
}

/** `quiet`, `advisory` (with the unresolved reference) or `normal` for one account. */
function networkCoverage(res, ctx) {
  const bindings = ctx.networkRules.map((r) => rulesBinding(r, res));
  if (bindings.some((x) => x.kind === 'bound')) return { how: 'quiet' };
  const unresolved = bindings.find((x) => x.kind === 'unresolved');
  if (!unresolved) return { how: 'normal' };
  return ctx.storageAccountCount <= 1 ? { how: 'quiet' } : { how: 'advisory', ref: unresolved.ref };
}

const unset = (res, keys) => keys.every((k) => !res.attrs.has(k) && !(res.blocks || []).some((b) => b.kind === k));

/** `verdict`, `advisory` or null (the default is secure) for a provider major (null = unresolved). */
function standingFor(major, { insecure, unsure = [] }) {
  if (major === null) return ADVISORY;
  if (insecure.includes(major)) return VERDICT;
  return unsure.includes(major) ? ADVISORY : null;
}

function absentHit(id, res, how, message, suggestion) {
  const found = hit(id, res.startLine, message, suggestion);
  if (how === ADVISORY) found.advisory = true;
  return found;
}

const NOTE_ADVISORY = ' (advisory: the azurerm version could not be resolved to one where this default is known)';

function storageAbsent(res, ctx) {
  if (!ctx || hasDynamic(res)) return [];
  const major = resolveMajor(ctx.providerConstraints.get('azurerm'));
  const out = [];
  const note = (how) => (how === ADVISORY ? NOTE_ADVISORY : '');

  const tls = unset(res, ['min_tls_version']) && standingFor(major, { insecure: [0, 1, 2], unsure: [3] });
  if (tls) {
    out.push(absentHit('azure-storage-weak-tls', res, tls,
      `Storage account leaves \`min_tls_version\` unset — the provider default is TLS1_0 up to azurerm 2.x${note(tls)}`,
      'Set `min_tls_version = "TLS1_2"`.'));
  }
  const nested = unset(res, ['allow_nested_items_to_be_public', 'allow_blob_public_access'])
    && standingFor(major, { insecure: [3] });
  if (nested) {
    out.push(absentHit('azure-storage-public-blob', res, nested,
      `Storage account leaves \`allow_nested_items_to_be_public\` unset — the azurerm 3.x default is true, so containers can be made anonymously readable${note(nested)}`,
      'Set `allow_nested_items_to_be_public = false`.'));
  }
  const cover = networkCoverage(res, ctx);
  let network = unset(res, ['public_network_access_enabled', 'public_network_access', 'network_rules'])
    && cover.how !== 'quiet' && standingFor(major, { insecure: [3, 4] });
  if (network && cover.how === 'advisory') network = ADVISORY;
  if (network) {
    const unresolved = cover.how === 'advisory'
      ? ` (advisory: a network-rules resource references \`${cover.ref}\`, which cannot be tied to this account)` : '';
    out.push(absentHit('azure-storage-public-network', res, network,
      `Storage account leaves public network access at its default (enabled) with no \`network_rules\` — the endpoint is reachable from the internet${unresolved}${note(network)}`,
      'Set `public_network_access_enabled = false`, or add `network_rules { default_action = "Deny" }`.'));
  }
  return out;
}

/** Per-directory context: provider constraints, network-rules resources, and merged module env. */
function directoryContext(asts) {
  const providerConstraints = new Map();
  const networkRules = [];
  const env = { locals: new Map(), variables: new Map() };
  let storageAccountCount = 0;
  for (const ast of asts) {
    for (const [name, versions] of ast.requiredProviders || []) {
      providerConstraints.set(name, (providerConstraints.get(name) || []).concat(versions));
    }
    if (ast.env) {
      for (const [k, v] of ast.env.variables || []) env.variables.set(k, v);
      for (const [k, v] of ast.env.locals || []) env.locals.set(k, v);
    }
    storageAccountCount += ast.resources.filter((r) => r.type === 'azurerm_storage_account').length;
    networkRules.push(...ast.resources.filter((r) => r.type === 'azurerm_storage_account_network_rules'));
  }
  return { providerConstraints, networkRules, storageAccountCount, env };
}

module.exports = { storageAbsent, directoryContext };
