#!/usr/bin/env node
'use strict';
/**
 * GT-S.31: PHP/WordPress torture run. Runs the PHP modules over each named
 * checkout plus a generated ~1 MB PHP 8.4 fixture and records exit code,
 * wall-clock and whether the engine crashed (signal, timeout, exit above 1, or
 * an uncaught-exception trace on stderr). A missing target is NOT CHECKED.
 *
 * Usage: node scripts/php-torture.js --targets woocommerce=<dir>,classic-editor=<dir> [--out artifacts/php-torture-YYYY-MM-DD.json]
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.resolve(__dirname, '..', 'bin', 'gatetest.js');
// Only modules that run on a checkout. wpPhpVersionEol and wpMalwarePatterns need a
// live WordPress URL and report NOT CHECKED here, so they are not part of this run.
const MODULES = 'php';
const CRASH = /Unhandled|uncaught|TypeError|RangeError|Maximum call stack|heap out of memory|ERR_/i;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

function php84Fixture(dir, bytes) {
  const unit = `<?php
declare(strict_types=1);
namespace Torture\\N%1$d;
enum Status: string { case On = 'on'; case Off = 'off'; public function label(): string { return ucfirst($this->value); } }
final readonly class Point%1$d { public function __construct(public int $x, public int $y) {} }
class Hooked%1$d { public string $name { get => strtoupper($this->name); set(string $v) { $this->name = trim($v); } }
  public private(set) int $count = 0; }
function f%1$d(int|string $a, ?array $b = null): never { throw new \\RuntimeException((string) $a . json_encode($b ?? [])); }
$fn%1$d = fn(int ...$n) => array_sum($n) <=> 0;
echo match(true) { $fn%1$d(1) > 0 => 'p', default => 'n' };
`;
  fs.mkdirSync(dir, { recursive: true });
  let total = 0;
  for (let i = 0; total < bytes; i += 1) {
    const body = unit.replace(/%1\$d/g, String(i));
    fs.writeFileSync(path.join(dir, `unit-${i % 200}-${Math.floor(i / 200)}.php`), body);
    total += body.length;
  }
  return total;
}

function runOne(name, project) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, '--module', MODULES, '--project', project, '--no-artifacts'], {
    encoding: 'utf8', timeout: 280000, maxBuffer: 1 << 28, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  });
  const crashed = Boolean(r.signal) || r.status === null || r.status > 1 || CRASH.test(r.stderr || '');
  return { name, project: name === 'php84-1mb-fixture' ? '<generated>' : project, ms: Date.now() - t0, exit: r.status, signal: r.signal, crashed,
    stderrHead: crashed ? (r.stderr || '').slice(0, 400) : '' };
}

function main() {
  const out = arg('--out') || path.join('artifacts', `php-torture-${new Date().toISOString().slice(0, 10)}.json`);
  const doc = { generatedAt: new Date().toISOString(), node: process.version, command: `node bin/gatetest.js --module ${MODULES} --project <target> --no-artifacts`, runs: [] };
  const targets = (arg('--targets') || '').split(',').filter(Boolean).map((s) => s.split('='));
  for (const [name, dir] of targets) {
    if (!dir || !fs.existsSync(dir)) doc.runs.push({ name, status: 'NOT CHECKED', reason: `target not fetched: ${dir}` });
    else doc.runs.push(runOne(name, dir));
  }
  const fx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php84-')), 'fixture');
  try {
    doc.fixtureBytes = php84Fixture(fx, 1024 * 1024);
    doc.runs.push(runOne('php84-1mb-fixture', fx));
  } finally {
    fs.rmSync(path.dirname(fx), { recursive: true, force: true });
  }
  const ran = doc.runs.filter((r) => !r.status);
  doc.crashes = ran.filter((r) => r.crashed).length;
  doc.status = ran.length === 0 || doc.runs.some((r) => r.status === 'NOT CHECKED') ? 'NOT CHECKED' : (doc.crashes === 0 ? 'PASSED' : 'FAILED');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
}

main();
