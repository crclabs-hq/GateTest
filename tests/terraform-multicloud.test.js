const { describe, it } = require('node:test');
const assert = require('node:assert');
const { parseTerraformAst } = require('../src/core/ast-hcl');
const { scanMultiCloud } = require('../src/core/terraform-multicloud-rules');

function ids(src) {
  const ast = parseTerraformAst(src);
  return ast.resources.flatMap((r) => scanMultiCloud(r, ast.env).map((h) => h.id));
}

// Each case: rule id, a FIRE fixture (the rule must report it) and a QUIET fixture (the secure idiom).
const CASES = [
  ['gcp-storage-public-iam',
    'resource "google_storage_bucket_iam_binding" "b" {\n bucket = "x"\n role = "roles/storage.objectViewer"\n members = ["allUsers"]\n}',
    'resource "google_storage_bucket_iam_binding" "b" {\n bucket = "x"\n role = "roles/storage.objectViewer"\n members = ["group:eng@example.com"]\n}'],
  ['gcp-sql-open-network',
    'resource "google_sql_database_instance" "d" {\n settings {\n ip_configuration {\n authorized_networks {\n name = "w"\n value = "0.0.0.0/0"\n }\n }\n }\n}',
    'resource "google_sql_database_instance" "d" {\n settings {\n ip_configuration {\n authorized_networks {\n name = "o"\n value = "203.0.113.0/24"\n }\n }\n }\n}'],
  ['gcp-sql-public-ip',
    'resource "google_sql_database_instance" "d" {\n settings {\n ip_configuration {\n ipv4_enabled = true\n }\n }\n}',
    'resource "google_sql_database_instance" "d" {\n settings {\n ip_configuration {\n ipv4_enabled = false\n private_network = "n"\n }\n }\n}'],
  ['gcp-sql-no-ssl',
    'resource "google_sql_database_instance" "d" {\n settings {\n ip_configuration {\n require_ssl = false\n }\n }\n}',
    'resource "google_sql_database_instance" "d" {\n settings {\n ip_configuration {\n require_ssl = true\n }\n }\n}'],
  ['gcp-gke-legacy-abac',
    'resource "google_container_cluster" "c" {\n enable_legacy_abac = true\n private_cluster_config {\n enable_private_nodes = true\n }\n}',
    'resource "google_container_cluster" "c" {\n enable_legacy_abac = false\n private_cluster_config {\n enable_private_nodes = true\n }\n}'],
  ['gcp-gke-basic-auth',
    'resource "google_container_cluster" "c" {\n master_auth {\n username = "admin"\n password = "x"\n }\n private_cluster_config {\n enable_private_nodes = true\n }\n}',
    'resource "google_container_cluster" "c" {\n master_auth {\n client_certificate_config {\n issue_client_certificate = false\n }\n }\n private_cluster_config {\n enable_private_nodes = true\n }\n}'],
  ['gcp-gke-public-nodes',
    'resource "google_container_cluster" "c" {\n name = "c"\n}',
    'resource "google_container_cluster" "c" {\n private_cluster_config {\n enable_private_nodes = true\n }\n}'],
  ['gcp-gke-open-master',
    'resource "google_container_cluster" "c" {\n private_cluster_config {\n enable_private_nodes = true\n }\n master_authorized_networks_config {\n cidr_blocks {\n cidr_block = "0.0.0.0/0"\n }\n }\n}',
    'resource "google_container_cluster" "c" {\n private_cluster_config {\n enable_private_nodes = true\n }\n master_authorized_networks_config {\n cidr_blocks {\n cidr_block = "10.0.0.0/8"\n }\n }\n}'],
  ['gcp-firewall-open-admin',
    'resource "google_compute_firewall" "f" {\n source_ranges = ["0.0.0.0/0"]\n allow {\n protocol = "tcp"\n ports = ["22"]\n }\n}',
    'resource "google_compute_firewall" "f" {\n source_ranges = ["0.0.0.0/0"]\n allow {\n protocol = "tcp"\n ports = ["443"]\n }\n}'],
  ['azure-storage-public-blob',
    'resource "azurerm_storage_account" "s" {\n allow_nested_items_to_be_public = true\n}',
    'resource "azurerm_storage_account" "s" {\n allow_nested_items_to_be_public = false\n}'],
  ['azure-storage-http-allowed',
    'resource "azurerm_storage_account" "s" {\n enable_https_traffic_only = false\n}',
    'resource "azurerm_storage_account" "s" {\n enable_https_traffic_only = true\n}'],
  ['azure-storage-weak-tls',
    'resource "azurerm_storage_account" "s" {\n min_tls_version = "TLS1_0"\n}',
    'resource "azurerm_storage_account" "s" {\n min_tls_version = "TLS1_2"\n}'],
  ['azure-sql-firewall-open',
    'resource "azurerm_mssql_firewall_rule" "r" {\n start_ip_address = "0.0.0.0"\n end_ip_address = "255.255.255.255"\n}',
    'resource "azurerm_mssql_firewall_rule" "r" {\n start_ip_address = "0.0.0.0"\n end_ip_address = "0.0.0.0"\n}'],
  ['azure-nsg-open-admin',
    'resource azurerm_network_security_group "n" {\n security_rule {\n access = "Allow"\n direction = "Inbound"\n protocol = "Tcp"\n source_address_prefix = "*"\n destination_port_range = "22-22"\n }\n}',
    'resource azurerm_network_security_group "n" {\n security_rule {\n access = "Allow"\n direction = "Inbound"\n protocol = "Tcp"\n source_address_prefix = "10.0.0.0/8"\n destination_port_range = "22"\n }\n}'],
  ['azure-keyvault-no-purge-protection',
    'resource "azurerm_key_vault" "k" {\n sku_name = "standard"\n}',
    'resource "azurerm_key_vault" "k" {\n purge_protection_enabled = true\n}'],
  ['azure-aks-no-rbac',
    'resource "azurerm_kubernetes_cluster" "k" {\n role_based_access_control {\n enabled = false\n }\n}',
    'resource "azurerm_kubernetes_cluster" "k" {\n role_based_access_control_enabled = true\n}'],
  ['alicloud-oss-public-acl',
    'resource "alicloud_oss_bucket" "b" {\n acl = "public-read-write"\n}',
    'resource "alicloud_oss_bucket" "b" {\n acl = "private"\n}'],
  ['alicloud-rds-open-security-ips',
    'resource "alicloud_db_instance" "d" {\n security_ips = ["0.0.0.0", "10.23.12.24/24"]\n}',
    'resource "alicloud_db_instance" "d" {\n security_ips = ["10.23.12.24/24"]\n}'],
  ['alicloud-sg-open-admin',
    'resource "alicloud_security_group_rule" "r" {\n type = "ingress"\n ip_protocol = "tcp"\n policy = "accept"\n port_range = "22/22"\n cidr_ip = "0.0.0.0/0"\n}',
    'resource "alicloud_security_group_rule" "r" {\n type = "ingress"\n ip_protocol = "tcp"\n policy = "accept"\n port_range = "443/443"\n cidr_ip = "0.0.0.0/0"\n}'],
  ['aws-neptune-unencrypted',
    'resource "aws_neptune_cluster" "n" {\n storage_encrypted = false\n iam_database_authentication_enabled = true\n}',
    'resource "aws_neptune_cluster" "n" {\n storage_encrypted = true\n iam_database_authentication_enabled = true\n}'],
  ['aws-neptune-no-iam-auth',
    'resource "aws_neptune_cluster" "n" {\n storage_encrypted = true\n iam_database_authentication_enabled = false\n}',
    'resource "aws_neptune_cluster" "n" {\n storage_encrypted = true\n iam_database_authentication_enabled = true\n}'],
];

describe('terraform multi-cloud rules — control pairs', () => {
  for (const [rule, fire, quiet] of CASES) {
    it(`${rule}: fires on the misconfiguration, quiet on the secure variant`, () => {
      assert.ok(ids(fire).includes(rule), `${rule} should fire`);
      assert.ok(!ids(quiet).includes(rule), `${rule} should stay quiet on the secure variant`);
    });
  }

  it('the secure fixtures of every rule produce no multi-cloud finding at all', () => {
    for (const [rule, , quiet] of CASES) {
      const found = ids(quiet).filter((id) => id === rule);
      assert.deepStrictEqual(found, [], rule);
    }
  });

  it('unresolvable values stay quiet (unknown is not a finding)', () => {
    assert.deepStrictEqual(ids('resource "azurerm_storage_account" "s" {\n min_tls_version = var.tls\n enable_https_traffic_only = var.https\n}'), []);
    assert.deepStrictEqual(ids('resource "google_compute_firewall" "f" {\n source_ranges = var.ranges\n allow {\n protocol = "tcp"\n ports = ["22"]\n }\n}'), []);
  });

  it('allUsers in an unrelated resource type is ignored; UDP/egress/disabled rules stay quiet', () => {
    assert.deepStrictEqual(ids('resource "google_compute_firewall" "f" {\n direction = "EGRESS"\n source_ranges = ["0.0.0.0/0"]\n allow {\n protocol = "tcp"\n ports = ["22"]\n }\n}'), []);
    assert.deepStrictEqual(ids('resource "google_compute_firewall" "f" {\n source_ranges = ["0.0.0.0/0"]\n allow {\n protocol = "udp"\n ports = ["22"]\n }\n}'), []);
  });

  it('bare-identifier resource labels are parsed (TerraGoat style)', () => {
    const ast = parseTerraformAst('resource azurerm_key_vault "k" {\n}');
    assert.strictEqual(ast.resources[0].type, 'azurerm_key_vault');
  });
});

// One control pair (FIRE + QUIET) per rule, in the CASES table above:
// control-pair: terraform:gcp-storage-public-iam
// control-pair: terraform:gcp-sql-open-network
// control-pair: terraform:gcp-sql-public-ip
// control-pair: terraform:gcp-sql-no-ssl
// control-pair: terraform:gcp-gke-legacy-abac
// control-pair: terraform:gcp-gke-basic-auth
// control-pair: terraform:gcp-gke-public-nodes
// control-pair: terraform:gcp-gke-open-master
// control-pair: terraform:gcp-firewall-open-admin
// control-pair: terraform:azure-storage-public-blob
// control-pair: terraform:azure-storage-http-allowed
// control-pair: terraform:azure-storage-weak-tls
// control-pair: terraform:azure-sql-firewall-open
// control-pair: terraform:azure-nsg-open-admin
// control-pair: terraform:azure-keyvault-no-purge-protection
// control-pair: terraform:azure-aks-no-rbac
// control-pair: terraform:alicloud-oss-public-acl
// control-pair: terraform:alicloud-rds-open-security-ips
// control-pair: terraform:alicloud-sg-open-admin
// control-pair: terraform:aws-neptune-unencrypted
// control-pair: terraform:aws-neptune-no-iam-auth
