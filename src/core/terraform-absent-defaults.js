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
 * True when one `azurerm_storage_account_network_rules` resource covers the account `res`.
 * It covers it only when `storage_account_id` (or the legacy `storage_account_name`) names that
 * account: `azurerm_storage_account.<name>.id` / `.name`, or the account's literal name. A
 * reference that cannot be resolved statically (a variable, a local, a module output, a missing
 * argument, or an account whose own name is not a literal) conservatively covers the account:
 * silence is the old behaviour, kept only for that one resource.
 */
function rulesCover(rules, res) {
  const ref = rawOf(rules, 'storage_account_id') ?? rawOf(rules, 'storage_account_name');
  if (ref === null) return true;
  const named = ACCOUNT_REF.exec(ref);
  if (named) return named[1] === res.name;
  const literal = QUOTED.exec(ref);
  const own = QUOTED.exec(rawOf(res, 'name') || '');
  return literal && own ? literal[1] === own[1] : true;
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
  const network = unset(res, ['public_network_access_enabled', 'public_network_access', 'network_rules'])
    && !ctx.networkRules.some((r) => rulesCover(r, res)) && standingFor(major, { insecure: [3, 4] });
  if (network) {
    out.push(absentHit('azure-storage-public-network', res, network,
      `Storage account leaves public network access at its default (enabled) with no \`network_rules\` — the endpoint is reachable from the internet${note(network)}`,
      'Set `public_network_access_enabled = false`, or add `network_rules { default_action = "Deny" }`.'));
  }
  return out;
}

/** Per-directory context: provider constraints and every network-rules resource. */
function directoryContext(asts) {
  const providerConstraints = new Map();
  const networkRules = [];
  for (const ast of asts) {
    for (const [name, versions] of ast.requiredProviders || []) {
      providerConstraints.set(name, (providerConstraints.get(name) || []).concat(versions));
    }
    networkRules.push(...ast.resources.filter((r) => r.type === 'azurerm_storage_account_network_rules'));
  }
  return { providerConstraints, networkRules };
}

module.exports = { storageAbsent, directoryContext };
