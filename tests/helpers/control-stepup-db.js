'use strict';
/**
 * An in-memory stand-in for the step-up module's `q(text, params)` door
 * (website/app/lib/control/stepup/db.ts). It understands exactly the
 * statements that directory issues, with a controllable clock (`db.now`, ms),
 * so expiry and lockout windows are testable. NOT a Postgres: the atomic
 * UPDATE ... WHERE ... RETURNING statements are modelled by the same
 * predicate, one row at a time; a real-database check is listed as unverified
 * in the PR.
 *
 *   db.fail = true   every query throws: the "database unreadable" case
 */

function fakeStepupDb() {
  const s = {
    now: Date.parse('2026-11-01T00:00:00Z'), fail: false, queries: [],
    grants: [], totp: new Map(), recovery: [], challenges: [], passkeys: [], attempts: [], lockouts: [],
  };
  const live = (t) => t === null || t === undefined;
  async function q(raw, p = []) {
    const text = raw.replace(/\s+/g, ' ').trim();
    s.queries.push({ text, params: p });
    if (s.fail) throw new Error('db down');
    const m = (re) => re.test(text);
    // grants
    if (m(/^INSERT INTO control_stepup_grants/)) {
      s.grants.push({ id: p[0], session_id: p[1], action: p[2], input_sha256: p[3], expires_at: s.now + Number(p[4]) * 1000, used_at: null, created_at: s.now });
      return [];
    }
    if (m(/^UPDATE control_stepup_grants SET used_at/)) {
      const hit = s.grants.filter((g) => g.session_id === p[0] && g.action === p[1] && g.input_sha256 === p[2] && live(g.used_at) && g.expires_at > s.now);
      hit.forEach((g) => { g.used_at = s.now; });
      return hit.map((g) => ({ id: g.id }));
    }
    if (m(/^SELECT used_at, expires_at <= now\(\) AS expired FROM control_stepup_grants/)) {
      const rows = s.grants.filter((g) => g.session_id === p[0] && g.action === p[1] && g.input_sha256 === p[2]);
      const g = rows[rows.length - 1];
      return g ? [{ used_at: g.used_at, expired: g.expires_at <= s.now }] : [];
    }
    // rate
    if (m(/^SELECT 1 AS locked FROM control_stepup_lockouts/)) {
      return s.lockouts.filter((l) => l.login === p[0] && l.ip_hash === p[1] && l.locked_until > s.now).map(() => ({ locked: 1 }));
    }
    if (m(/^SELECT COUNT\(\*\)::int AS n FROM control_stepup_attempts/)) {
      const from = s.now - Number(p[2]) * 60000;
      return [{ n: s.attempts.filter((a) => a.login === p[0] && a.ip_hash === p[1] && a.failed_at > from).length }];
    }
    if (m(/^INSERT INTO control_stepup_lockouts/)) {
      s.lockouts = s.lockouts.filter((l) => !(l.login === p[0] && l.ip_hash === p[1]));
      s.lockouts.push({ login: p[0], ip_hash: p[1], locked_until: s.now + Number(p[2]) * 3600000 });
      return [];
    }
    if (m(/^INSERT INTO control_stepup_attempts/)) { s.attempts.push({ login: p[0], ip_hash: p[1], failed_at: s.now }); return []; }
    return totpAndPasskey(text, p, m);
  }
  function totpAndPasskey(text, p, m) {
    if (m(/^SELECT confirmed_at FROM control_totp/)) { const r = s.totp.get(p[0]); return r ? [{ confirmed_at: r.confirmed_at }] : []; }
    if (m(/^INSERT INTO control_totp/)) {
      const r = s.totp.get(p[0]);
      if (r && r.confirmed_at) return [];
      s.totp.set(p[0], { login: p[0], secret_ct: p[1], secret_iv: p[2], secret_tag: p[3], key_version: p[4], confirmed_at: null, last_step: 0 });
      return [];
    }
    if (m(/^SELECT secret_ct, secret_iv/)) { const r = s.totp.get(p[0]); return r ? [r] : []; }
    if (m(/^UPDATE control_totp SET last_step/)) {
      const r = s.totp.get(p[0]);
      if (!r || !(r.last_step < p[1])) return [];
      r.last_step = p[1]; r.confirmed_at = r.confirmed_at || s.now;
      return [{ login: r.login }];
    }
    if (m(/^SELECT 1 AS ok FROM control_totp/)) { const r = s.totp.get(p[0]); return r && r.confirmed_at ? [{ ok: 1 }] : []; }
    if (m(/^DELETE FROM control_recovery_codes/)) { s.recovery = s.recovery.filter((r) => r.login !== p[0]); return []; }
    if (m(/^INSERT INTO control_recovery_codes/)) { s.recovery.push({ id: s.recovery.length + 1, login: p[0], code_hash: p[1], used_at: null }); return []; }
    if (m(/^UPDATE control_recovery_codes SET used_at/)) {
      const hit = s.recovery.filter((r) => r.login === p[0] && r.code_hash === p[1] && live(r.used_at));
      hit.forEach((r) => { r.used_at = s.now; });
      return hit.map((r) => ({ id: r.id }));
    }
    return passkeys(text, p, m);
  }
  function passkeys(text, p, m) {
    if (m(/^INSERT INTO control_stepup_challenges/)) { s.challenges.push({ challenge: p[0], login: p[1], kind: p[2], expires_at: s.now + Number(p[3]) * 1000, used_at: null }); return []; }
    if (m(/^UPDATE control_stepup_challenges SET used_at/)) {
      const hit = s.challenges.filter((c) => c.challenge === p[0] && c.login === p[1] && c.kind === p[2] && live(c.used_at) && c.expires_at > s.now);
      hit.forEach((c) => { c.used_at = s.now; });
      return hit.map((c) => ({ challenge: c.challenge }));
    }
    if (m(/^SELECT credential_id, transports FROM control_passkeys/)) return s.passkeys.filter((k) => k.login === p[0]);
    if (m(/^SELECT public_key, counter, transports FROM control_passkeys/)) return s.passkeys.filter((k) => k.credential_id === p[0] && k.login === p[1]);
    if (m(/^INSERT INTO control_passkeys/)) { s.passkeys.push({ credential_id: p[0], login: p[1], public_key: p[2], counter: p[3], transports: p[4] }); return []; }
    if (m(/^UPDATE control_passkeys SET counter/)) {
      const k = s.passkeys.find((x) => x.credential_id === p[0]);
      if (!k || !(k.counter < p[1] || (k.counter === 0 && p[1] === 0))) return [];
      k.counter = p[1];
      return [{ credential_id: k.credential_id }];
    }
    throw new Error('fakeStepupDb: unexpected statement: ' + text);
  }
  s.module = { q };
  return s;
}

module.exports = { fakeStepupDb };
