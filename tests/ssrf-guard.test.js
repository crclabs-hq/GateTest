'use strict';

/**
 * SSRF guard — src/core/ssrf-guard.js
 *
 * Covers the hardening added 2026-07-20 to /api/web/scan and /api/wp/scan:
 * previously each had its own hostname-string blocklist with no DNS
 * resolution and no redirect re-validation (a domain the attacker controls
 * can resolve to a private/metadata address — classic DNS-rebinding SSRF).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { resolveAndValidateUrl, isPrivateOrReservedIp } = require('../src/core/ssrf-guard.js');

// ---------------------------------------------------------------------------
// isPrivateOrReservedIp
// ---------------------------------------------------------------------------

describe('isPrivateOrReservedIp', () => {
  test('flags loopback', () => {
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::1'), true);
  });

  test('flags RFC1918 private ranges', () => {
    assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
    assert.equal(isPrivateOrReservedIp('172.16.0.1'), true);
    assert.equal(isPrivateOrReservedIp('172.31.255.255'), true);
    assert.equal(isPrivateOrReservedIp('192.168.1.1'), true);
  });

  test('does NOT flag 172.x outside the 16-31 private range', () => {
    assert.equal(isPrivateOrReservedIp('172.15.0.1'), false);
    assert.equal(isPrivateOrReservedIp('172.32.0.1'), false);
  });

  test('flags link-local including the cloud metadata IP', () => {
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('169.254.1.1'), true);
  });

  test('flags 0.x', () => {
    assert.equal(isPrivateOrReservedIp('0.0.0.0'), true);
  });

  test('does not flag a real public IP', () => {
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
    assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
  });

  test('flags IPv6 link-local and unique-local ranges', () => {
    assert.equal(isPrivateOrReservedIp('fe80::1'), true);
    assert.equal(isPrivateOrReservedIp('fc00::1'), true);
    assert.equal(isPrivateOrReservedIp('fd12:3456::1'), true);
  });

  test('flags IPv4-mapped IPv6 addresses pointing at private/metadata IPs', () => {
    assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:169.254.169.254'), true);
  });

  test('does not flag a real public IPv6 address', () => {
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  });

  // A resolver can answer in any spelling of an address. A prefix test on the text saw
  // only some: `::ffff:7f00:1` (hex-mapped loopback) and `0:0:0:0:0:0:0:1` slipped through.
  test('flags every spelling of loopback, unspecified and IPv4-mapped private IPv6', () => {
    for (const ip of [
      '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '::', '0::0',
      '::ffff:7f00:1', '::ffff:127.0.0.1', '::FFFF:7F00:0001', '::ffff:a9fe:a9fe', '::ffff:0a00:0001',
      '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2002:a9fe:a9fe::',
    ]) assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be refused`);
  });

  test('flags site-local, multicast, discard and zone-id forms', () => {
    for (const ip of ['fec0::1', 'ff02::1', 'ff05::2', '100::1', '2001:db8::1', 'fe80::1%eth0', 'FE80::ABCD']) {
      assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be refused`);
    }
  });

  test('control: public IPv6 and public IPv4-mapped / translated addresses stay allowed', () => {
    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808', '2002:808:808::']) {
      assert.equal(isPrivateOrReservedIp(ip), false, `${ip} must be allowed`);
    }
  });

  test('flags SIIT ::ffff:0:0/96 and local-use NAT64 64:ff9b:1::/48 as reserved', () => {
    for (const ip of ['::ffff:0:7f00:1', '::ffff:0:a9fe:a9fe', '::ffff:0:808:808', '64:ff9b:1::1', '64:ff9b:1:ffff::7f00:1']) {
      assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be refused`);
    }
  });

  // The IPv4 path used to fail OPEN: anything that was not on the private list was "public".
  test('IPv4 is parsed strictly: anything but four decimal octets 0-255 is refused', () => {
    for (const ip of ['garbage', '1.2.3', '999.1.1.1', '1.2.3.4.5', '256.1.1.1', '1.2.3.-4', '1.2.3.4 ', '010.0.0.1', '0x7f.0.0.1', '1.2.3.04', '8.8.8', '..', 'localhost']) {
      assert.equal(isPrivateOrReservedIp(ip), true, `${JSON.stringify(ip)} must be refused`);
    }
  });

  test('control: ordinary public IPv4 stays public', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1', '203.0.113.9']) {
      assert.equal(isPrivateOrReservedIp(ip), false, `${ip} must be allowed`);
    }
  });

  test('treats text that is not an address as private (fail closed)', () => {
    for (const ip of ['nonsense:::', '::g', '1:2:3:4:5:6:7:8:9', ':::', '12345::1']) {
      assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must fail closed`);
    }
  });

  test('treats empty/non-string input as private (fail closed)', () => {
    assert.equal(isPrivateOrReservedIp(''), true);
    assert.equal(isPrivateOrReservedIp(null), true);
    assert.equal(isPrivateOrReservedIp(undefined), true);
  });
});

// ---------------------------------------------------------------------------
// resolveAndValidateUrl
// ---------------------------------------------------------------------------

function fakeDns(addresses) {
  return { lookup: async () => addresses };
}

function throwingDns(err) {
  return { lookup: async () => { throw err || new Error('ENOTFOUND'); } };
}

describe('resolveAndValidateUrl', () => {
  test('rejects empty input', async () => {
    const r = await resolveAndValidateUrl('');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'empty');
  });

  test('rejects invalid URL syntax', async () => {
    const r = await resolveAndValidateUrl('http://[not-a-valid-host');
    assert.equal(r.ok, false);
  });

  test('rejects a non-http(s)-scheme input (mangled by the bare-host https:// coercion, rejected via hostname shape rather than the protocol check — same end result)', async () => {
    const r = await resolveAndValidateUrl('ftp://example.com');
    assert.equal(r.ok, false);
  });

  test('rejects file:// URLs', async () => {
    const r = await resolveAndValidateUrl('file:///etc/passwd');
    assert.equal(r.ok, false);
  });

  test('rejects localhost by hostname shape before ever touching DNS', async () => {
    const r = await resolveAndValidateUrl('http://localhost:3000', {
      _dnsAdapter: throwingDns(new Error('should not be called')),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'domain-localhost');
  });

  test('coerces a bare host (no scheme) to https', async () => {
    const r = await resolveAndValidateUrl('example.com', {
      _dnsAdapter: fakeDns([{ address: '93.184.216.34', family: 4 }]),
    });
    assert.equal(r.ok, true);
    assert.equal(r.url.protocol, 'https:');
  });

  test('accepts a hostname that resolves only to public addresses', async () => {
    const r = await resolveAndValidateUrl('https://example.com', {
      _dnsAdapter: fakeDns([{ address: '93.184.216.34', family: 4 }]),
    });
    assert.equal(r.ok, true);
    assert.equal(r.url.hostname, 'example.com');
  });

  test('DNS-rebinding: rejects a public-looking hostname that resolves to a private IP', async () => {
    const r = await resolveAndValidateUrl('https://evil.example.com', {
      _dnsAdapter: fakeDns([{ address: '127.0.0.1', family: 4 }]),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'resolves-to-private-address');
  });

  test('DNS-rebinding: rejects a hostname that resolves to the cloud metadata IP', async () => {
    const r = await resolveAndValidateUrl('https://evil.example.com', {
      _dnsAdapter: fakeDns([{ address: '169.254.169.254', family: 4 }]),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'resolves-to-private-address');
  });

  test('hands back the addresses it checked, so a caller that can pin the connection to them may', async () => {
    const r = await resolveAndValidateUrl('https://multi.example.com', {
      _dnsAdapter: fakeDns([{ address: '93.184.216.34', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }]),
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.addresses, ['93.184.216.34', '2606:4700:4700::1111']);
  });

  test('DNS-rebinding: rejects a name that answers with a hex-mapped loopback', async () => {
    const r = await resolveAndValidateUrl('https://evil.example.com', {
      _dnsAdapter: fakeDns([{ address: '::ffff:7f00:1', family: 6 }]),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'resolves-to-private-address');
  });

  test('rejects when ANY resolved address is private, even if others are public', async () => {
    const r = await resolveAndValidateUrl('https://multi.example.com', {
      _dnsAdapter: fakeDns([
        { address: '8.8.8.8', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'resolves-to-private-address');
  });

  test('rejects when DNS resolution fails', async () => {
    const r = await resolveAndValidateUrl('https://nonexistent.invalid-tld-xyz', {
      _dnsAdapter: throwingDns(),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'dns-resolution-failed');
  });

  test('rejects when DNS resolves to zero addresses', async () => {
    const r = await resolveAndValidateUrl('https://example.com', {
      _dnsAdapter: fakeDns([]),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'dns-resolution-empty');
  });

  test('rejects reserved TLDs (.test, .example, .invalid)', async () => {
    const r = await resolveAndValidateUrl('https://foo.test', {
      _dnsAdapter: fakeDns([{ address: '8.8.8.8', family: 4 }]),
    });
    assert.equal(r.ok, false);
  });
});
