'use strict';

/**
 * A Neon-shaped tagged-template `sql` over in-memory tables, answering exactly
 * the statements the Mission Control S0 stores issue (matched by table and verb,
 * values positional as the stores pass them). No Postgres engine exists in the
 * test environment, so the percentile arithmetic here is a hand-checked
 * reference of percentile_cont (linear interpolation), not the SQL engine.
 */

const { loadTsRoute } = require('./helpers/load-ts-route');

const STORES = 'app/lib/control/stores/';
const contract = () => loadTsRoute(`${STORES}migrate-contract.ts`);
const loadStore = (name) => loadTsRoute(`${STORES}${name}.ts`, { './migrate-contract': contract() });

const okMigrated = async () => ({ state: 'ok', applied: [] });
const notCheckedMigrated = async () => ({ state: 'not_checked', reason: 'no runner', applied: [] });

function percentileCont(values, p) {
  const v = [...values].sort((a, b) => a - b);
  const rank = p * (v.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return v[lo] + (v[hi] - v[lo]) * (rank - lo);
}

function makeDb({ down = false } = {}) {
  const t = { heartbeats: new Map(), runs: [], findings: new Map(), stats: [], selfScan: [] };
  let runSeq = 0;
  const sql = async (strings, ...a) => {
    if (down) throw new Error('connection refused');
    const q = strings.join('?').replace(/\s+/g, ' ');
    if (/INSERT INTO control_heartbeats/.test(q)) {
      t.heartbeats.set(a[0], { source: a[0], beat_at: a[1], state: a[2], detail: JSON.parse(a[3]) });
      return [];
    }
    if (/FROM control_heartbeats/.test(q)) return [...t.heartbeats.values()];
    if (/INSERT INTO estate_scan_runs/.test(q)) {
      const id = ++runSeq;
      t.runs.push({ id, source: a[0], platform: a[1], repo: a[2], state: a[4], complete: a[5] });
      return [{ id }];
    }
    if (/INSERT INTO estate_findings/.test(q)) {
      const [platform, repo, sha, first, last, runId, fps, rids, files, lines, sevs] = a;
      fps.forEach((fp, i) => {
        const ex = t.findings.get(fp);
        if (ex) {
          Object.assign(ex, { last_seen: last, sha, line: lines[i], severity: sevs[i], last_run_id: runId });
          if (ex.state === 'fixed' || ex.state === 'not_reproduced') ex.state = 'open';
        } else {
          t.findings.set(fp, { fingerprint: fp, platform, repo, sha, rule_id: rids[i], file: files[i], line: lines[i],
            severity: sevs[i], state: 'open', first_seen: first, last_seen: last, issue_url: null, dispute_reason: null, last_run_id: runId });
        }
      });
      return [];
    }
    if (/UPDATE estate_findings/.test(q)) {
      const [platform, repo, fps] = a;
      const hit = [];
      for (const f of t.findings.values()) {
        if (f.platform === platform && f.repo === repo && f.state === 'open' && !fps.includes(f.fingerprint)) {
          f.state = 'not_reproduced';
          hit.push({ fingerprint: f.fingerprint });
        }
      }
      return hit;
    }
    if (/FROM estate_findings/.test(q)) {
      const [p, , r, , s, , limit, offset] = a;
      return [...t.findings.values()]
        .filter((f) => (p === null || f.platform === p) && (r === null || f.repo === r) && (s === null || f.state === s))
        .sort((x, y) => (y.last_seen > x.last_seen ? 1 : y.last_seen < x.last_seen ? -1 : x.fingerprint.localeCompare(y.fingerprint)))
        .slice(offset, offset + limit);
    }
    if (/INSERT INTO module_stats/.test(q)) {
      const [scanId, ts, names, durs, finds, errs] = a;
      names.forEach((m, i) => {
        if (!t.stats.some((s) => s.scan_id === scanId && s.module === m)) {
          t.stats.push({ scan_id: scanId, module: m, duration_ms: durs[i], findings: finds[i], errors: errs[i], created_at: ts });
        }
      });
      return [];
    }
    if (/FROM module_stats/.test(q)) {
      const [since, limit, offset] = a;
      const by = new Map();
      for (const s of t.stats.filter((x) => x.created_at >= since)) {
        by.set(s.module, [...(by.get(s.module) || []), s]);
      }
      return [...by.entries()].sort(([x], [y]) => x.localeCompare(y)).slice(offset, offset + limit).map(([module, rows]) => ({
        module, samples: rows.length,
        p50_ms: percentileCont(rows.map((r) => r.duration_ms), 0.5),
        p99_ms: percentileCont(rows.map((r) => r.duration_ms), 0.99),
        findings: rows.reduce((n, r) => n + r.findings, 0), errors: rows.reduce((n, r) => n + r.errors, 0),
      }));
    }
    if (/INSERT INTO self_scan_runs/.test(q)) {
      t.selfScan.push({ gate_status: a[0], error_count: a[1], warning_count: a[2], modules_passed_count: a[3],
        modules_total_count: a[4], scanned_at: a[5], commit_sha: a[6], received_at: a[7] });
      return [];
    }
    if (/FROM self_scan_runs/.test(q)) return [...t.selfScan].reverse().slice(0, a[0]);
    throw new Error(`fakedb: unhandled statement: ${q.slice(0, 80)}`);
  };
  return { sql, t };
}

module.exports = { makeDb, loadStore, okMigrated, notCheckedMigrated, percentileCont };
