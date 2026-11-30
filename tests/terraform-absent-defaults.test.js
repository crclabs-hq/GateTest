const { describe, it } = require('node:test');
const assert = require('node:assert');
const { parseTerraformAst } = require('../src/core/ast-hcl');
const { scanMultiCloud } = require('../src/core/terraform-multicloud-rules');
const { directoryContext } = require('../src/core/terraform-absent-defaults');
const { resolveMajor } = require('../src/core/terraform-provider-version');

const provider = (version) => `terraform {\n required_providers {\n azurerm = {\n source = "hashicorp/azurerm"\n version = "${version}"\n }\n }\n}\n`;
const account = (body) => `resource "azurerm_storage_account" "s" {\n name = "x"\n${body}\n}`;

/** Hits as `id` or `id!` (advisory) for every resource in a directory made of `files`. */
function scan(...files) {
  const asts = files.map((f) => parseTerraformAst(f));
  const ctx = directoryContext(asts);
  return asts.flatMap((a) => a.resources.flatMap((r) => scanMultiCloud(r, a.env, ctx).map((h) => (h.advisory ? `${h.id}!` : h.id))));
}

const SECURE = ' min_tls_version = "TLS1_2"\n allow_nested_items_to_be_public = false\n public_network_access_enabled = false';

describe('terraform insecure provider defaults fire on an absent argument', () => {
  it('azure-storage-public-blob: absent on azurerm 3.x fires; explicit false, a variable, a dynamic block and 4.x stay quiet', () => {
    assert.ok(scan(provider('~> 3.0'), account('')).includes('azure-storage-public-blob'));
    assert.ok(!scan(provider('~> 3.0'), account(SECURE)).includes('azure-storage-public-blob'));
    assert.ok(!scan(provider('~> 3.0'), account(' allow_nested_items_to_be_public = var.pub')).includes('azure-storage-public-blob'));
    assert.ok(!scan(provider('~> 3.0'), account(' dynamic "network_rules" {\n for_each = []\n content {}\n }')).includes('azure-storage-public-blob'));
    assert.ok(!scan(provider('~> 4.0'), account('')).includes('azure-storage-public-blob'));
  });

  it('azure-storage-weak-tls: absent on azurerm 2.x fires; TLS1_2, a variable and 4.x stay quiet; 3.x is advisory', () => {
    assert.ok(scan(provider('~> 2.99'), account('')).includes('azure-storage-weak-tls'));
    assert.ok(!scan(provider('~> 2.99'), account(SECURE)).includes('azure-storage-weak-tls'));
    assert.ok(!scan(provider('~> 2.99'), account(' min_tls_version = var.tls')).includes('azure-storage-weak-tls'));
    assert.ok(!scan(provider('~> 4.0'), account('')).includes('azure-storage-weak-tls'));
    assert.ok(scan(provider('~> 3.0'), account('')).includes('azure-storage-weak-tls!'));
  });

  it('azure-storage-public-network: absent fires; explicit false, a variable, network_rules and a network-rules resource stay quiet', () => {
    assert.ok(scan(provider('~> 4.0'), account('')).includes('azure-storage-public-network'));
    assert.ok(!scan(provider('~> 4.0'), account(SECURE)).includes('azure-storage-public-network'));
    assert.ok(!scan(provider('~> 4.0'), account(' public_network_access_enabled = var.pna')).includes('azure-storage-public-network'));
    assert.ok(!scan(provider('~> 4.0'), account(' network_rules {\n default_action = "Deny"\n }')).includes('azure-storage-public-network'));
    const rules = 'resource "azurerm_storage_account_network_rules" "r" {\n default_action = "Deny"\n}';
    assert.ok(!scan(provider('~> 4.0'), account(''), rules).includes('azure-storage-public-network'));
  });

  it('azure-storage-public-network: rules bound to account a do not silence unbound account b', () => {
    const acct = (n) => `resource "azurerm_storage_account" "${n}" {\n name = "${n}x"\n}\n`;
    const rulesFor = (ref) => `resource "azurerm_storage_account_network_rules" "r" {\n storage_account_id = ${ref}\n default_action = "Deny"\n}`;
    const hits = (ref) => scan(provider('~> 4.0'), acct('a') + acct('b') + rulesFor(ref)).filter((h) => h === 'azure-storage-public-network').length;
    assert.strictEqual(hits('azurerm_storage_account.a.id'), 1); // FIRE: b stays unbound
    assert.strictEqual(hits('azurerm_storage_account.b.id'), 1); // QUIET for b, FIRE for a
    assert.strictEqual(scan(provider('~> 4.0'), acct('b') + rulesFor('azurerm_storage_account.b.id')).length, 0); // QUIET
    assert.deepStrictEqual(scan(provider('~> 4.0'), acct('a') + acct('b') + rulesFor('var.x')), ['azure-storage-public-network!', 'azure-storage-public-network!']); // ADVISORY on both
    assert.deepStrictEqual(scan(provider('~> 4.0'), acct('a') + rulesFor('var.id')), []); // QUIET: single account, module pattern
    assert.ok(scan(provider('~> 4.0'), acct('a') + acct('b') + rulesFor('azurerm_storage_account.a.id')).includes('azure-storage-public-network')); // b normal standing
    assert.ok(!scan(provider('~> 4.0'), acct('a') + acct('b') + rulesFor('azurerm_storage_account.a.id')).includes('azure-storage-public-network!'));
    const legacy = 'resource "azurerm_storage_account_network_rules" "r" {\n storage_account_name = azurerm_storage_account.a.name\n}';
    assert.strictEqual(scan(provider('~> 4.0'), acct('a') + acct('b') + legacy).length, 1);
  });

  it('an unresolvable provider version is advisory, never a verdict', () => {
    const none = scan(account(''));
    assert.ok(none.includes('azure-storage-public-blob!') && none.includes('azure-storage-weak-tls!'));
    assert.ok(!none.includes('azure-storage-public-blob'));
    assert.ok(scan(provider('>= 3.0'), account('')).includes('azure-storage-public-blob!'));
  });

  it('a module call does not make a sibling resource absent-insecure', () => {
    const call = 'module "m" {\n source = "./m"\n allow_nested_items_to_be_public = false\n}';
    assert.deepStrictEqual(scan(provider('~> 4.0'), call, account(SECURE)), []);
  });

  it('no context (a caller without directory scope) never reports an absence', () => {
    const ast = parseTerraformAst(account(''));
    assert.deepStrictEqual(scanMultiCloud(ast.resources[0], ast.env), []);
  });

  it('resolveMajor reads constraint sets', () => {
    assert.strictEqual(resolveMajor(['~> 3.0']), 3);
    assert.strictEqual(resolveMajor(['>= 3.0, < 4.0']), 3);
    assert.strictEqual(resolveMajor(['>= 3.0']), null);
    assert.strictEqual(resolveMajor([]), null);
  });
});

// control-pair: terraform:azure-storage-public-blob
// control-pair: terraform:azure-storage-weak-tls
// control-pair: terraform:azure-storage-public-network
