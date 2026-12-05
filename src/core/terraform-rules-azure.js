'use strict';

/** Azure Terraform rules: storage exposure and TLS, SQL firewall, NSG admin ports, Key Vault, AKS RBAC. */

const { storageAbsent } = require('./terraform-absent-defaults');
const { attr, blocksOf, firstBlock, toList, exposedAdminPort, hit } = require('./terraform-rule-helpers');

const WEAK_TLS = new Set(['TLS1_0', 'TLS1_1']);
const ANY_SOURCE = new Set(['*', '0.0.0.0/0', 'internet', 'any']);
const FIREWALL_TYPES = ['azurerm_sql_firewall_rule', 'azurerm_mssql_firewall_rule', 'azurerm_mariadb_firewall_rule',
  'azurerm_mysql_firewall_rule', 'azurerm_postgresql_firewall_rule'];

function storageAccount(res, env, ctx) {
  const out = storageAbsent(res, ctx);
  for (const key of ['allow_blob_public_access', 'allow_nested_items_to_be_public']) {
    const a = attr(res, key, env);
    if (a.value === true) {
      out.push(hit('azure-storage-public-blob', a.line, `Storage account sets \`${key} = true\` — containers can be made anonymously readable`,
        `Set \`${key} = false\`.`));
    }
  }
  for (const key of ['enable_https_traffic_only', 'https_traffic_only_enabled']) {
    const a = attr(res, key, env);
    if (a.value === false) {
      out.push(hit('azure-storage-http-allowed', a.line, `Storage account sets \`${key} = false\` — plain HTTP requests are accepted`,
        `Set \`${key} = true\`.`));
    }
  }
  const tls = attr(res, 'min_tls_version', env);
  if (typeof tls.value === 'string' && WEAK_TLS.has(tls.value.toUpperCase())) {
    out.push(hit('azure-storage-weak-tls', tls.line, `Storage account allows \`${tls.value}\` — below TLS 1.2`,
      'Set `min_tls_version = "TLS1_2"`.'));
  }
  return out;
}

function storageContainer(res, env) {
  const access = attr(res, 'container_access_type', env);
  if (access.value !== 'blob' && access.value !== 'container') return [];
  return [hit('azure-storage-public-blob', access.line, `Storage container \`container_access_type = "${access.value}"\` — contents are anonymously readable`,
    'Use `container_access_type = "private"`.')];
}

function sqlFirewall(res, env) {
  const start = attr(res, 'start_ip_address', env).value;
  const end = attr(res, 'end_ip_address', env);
  if (start !== '0.0.0.0' || end.value !== '255.255.255.255') return [];
  return [hit('azure-sql-firewall-open', end.line, 'Database firewall rule spans 0.0.0.0–255.255.255.255 — every address on the internet may connect',
    'Limit the rule to specific client IPs; use 0.0.0.0–0.0.0.0 only to allow Azure services.')];
}

/** Inbound Allow rule from any source whose destination ports reach SSH or RDP. */
function nsgRuleExposes(rule, env) {
  const get = (k) => attr(rule, k, env).value;
  if (String(get('access')).toLowerCase() !== 'allow' || String(get('direction')).toLowerCase() !== 'inbound') return null;
  const proto = String(get('protocol')).toLowerCase();
  if (proto !== '*' && proto !== 'tcp') return null;
  const sources = toList(get('source_address_prefix')).concat(toList(get('source_address_prefixes')));
  if (!sources.some((s) => ANY_SOURCE.has(s.toLowerCase()))) return null;
  return exposedAdminPort(get('destination_port_range')) || exposedAdminPort(get('destination_port_ranges'));
}

function nsg(res, env) {
  const nodes = res.type === 'azurerm_network_security_rule' ? [res] : blocksOf(res, 'security_rule');
  const out = [];
  for (const node of nodes) {
    const exposed = nsgRuleExposes(node, env);
    if (exposed) {
      out.push(hit('azure-nsg-open-admin', node.startLine, `NSG rule allows inbound ${exposed.label} (port ${exposed.port}) from any source`,
        'Restrict source_address_prefix to a bastion / VPN range or use Azure Bastion.'));
    }
  }
  return out;
}

function keyVault(res, env) {
  const purge = attr(res, 'purge_protection_enabled', env);
  if (purge.value === true || (purge.found && purge.value === undefined)) return [];
  return [hit('azure-keyvault-no-purge-protection', purge.found ? purge.line : res.startLine,
    'Key Vault has no purge protection — a deleted vault or secret can be permanently purged',
    'Set `purge_protection_enabled = true`.')];
}

function aks(res, env) {
  const flat = attr(res, 'role_based_access_control_enabled', env);
  const block = firstBlock(res, 'role_based_access_control');
  const nested = block && attr(block, 'enabled', env);
  const off = flat.value === false ? flat : (nested && nested.value === false ? nested : null);
  if (!off) return [];
  return [hit('azure-aks-no-rbac', off.line, 'AKS cluster has Kubernetes RBAC disabled — every authenticated identity gets cluster-wide access',
    'Set `role_based_access_control_enabled = true`.')];
}

const RULES = {
  azurerm_storage_account: storageAccount,
  azurerm_storage_container: storageContainer,
  azurerm_network_security_group: nsg,
  azurerm_network_security_rule: nsg,
  azurerm_key_vault: keyVault,
  azurerm_kubernetes_cluster: aks,
};
for (const type of FIREWALL_TYPES) RULES[type] = sqlFirewall;

module.exports = { RULES };
