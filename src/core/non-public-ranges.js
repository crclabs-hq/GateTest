'use strict';
/**
 * The ONE list of address ranges a scanned host must never be able to name:
 * every special-use / non-public range (IANA special-purpose registries). The
 * kernel egress wall is generated from it (scripts/ops/gen-scan-egress.js writes
 * the nftables sets and the unit's IPAddressDeny= lines between markers; the
 * tests run the generator in --check mode), and tests/scan-worker-isolation.test.js
 * holds src/core/ssrf-guard.js to it. Add a range here and run
 * `node scripts/ops/gen-scan-egress.js --write`.
 */

const NON_PUBLIC_V4 = Object.freeze([
  ['0.0.0.0/8', '"this network"'],
  ['10.0.0.0/8', 'RFC 1918'],
  ['100.64.0.0/10', 'CGNAT (RFC 6598)'],
  ['127.0.0.0/8', 'loopback'],
  ['169.254.0.0/16', 'link-local, cloud metadata (169.254.169.254)'],
  ['172.16.0.0/12', 'RFC 1918'],
  ['192.0.0.0/24', 'IETF protocol assignments'],
  ['192.0.2.0/24', 'TEST-NET-1'],
  ['192.31.196.0/24', 'AS112-v4 (RFC 7535)'],
  ['192.52.193.0/24', 'AMT (RFC 7450)'],
  ['192.88.99.0/24', '6to4 relay anycast (deprecated)'],
  ['192.168.0.0/16', 'RFC 1918'],
  ['192.175.48.0/24', 'direct delegation AS112 (RFC 7534)'],
  ['198.18.0.0/15', 'benchmarking'],
  ['198.51.100.0/24', 'TEST-NET-2'],
  ['203.0.113.0/24', 'TEST-NET-3'],
  ['224.0.0.0/4', 'multicast'],
  ['240.0.0.0/4', 'reserved, incl. 255.255.255.255'],
]);

const NON_PUBLIC_V6 = Object.freeze([
  ['::/128', 'unspecified'],
  ['::1/128', 'loopback'],
  ['::ffff:0:0/96', 'IPv4-mapped'],
  ['64:ff9b::/96', 'NAT64 (embeds an IPv4 address)'],
  ['64:ff9b:1::/48', 'local-use NAT64 (RFC 8215)'],
  ['100::/64', 'discard-only'],
  ['2001::/32', 'Teredo (embeds IPv4)'],
  ['2001:20::/28', 'ORCHIDv2'],
  ['2001:db8::/32', 'documentation'],
  ['2002::/16', '6to4 (embeds IPv4)'],
  ['fc00::/7', 'unique local, incl. fd00:ec2::254 metadata'],
  ['fe80::/10', 'link-local'],
  ['fec0::/10', 'site-local (deprecated)'],
  ['ff00::/8', 'multicast'],
]);

module.exports = { NON_PUBLIC_V4, NON_PUBLIC_V6 };
