'use strict';

/**
 * GateTest Ops app — support tickets and CSAT, from the support store
 * (lib/support-store.js, built on feat/support-agent-store). Until that
 * module is deployed the answer says so: empty tickets, null stats, and a
 * notChecked line — never zeros that look like "no tickets".
 */

const { reasonOf } = require('./util');

const NOT_DEPLOYED = ['support-store not deployed'];

/** @param {{ loadStore: () => (object|null) }} deps  loadStore returns the module or null when absent */
async function buildSupport({ loadStore }) {
  let mod = null;
  try { mod = loadStore(); } catch { mod = null; }
  const store = mod && (mod.supportStore || mod);
  if (!store || typeof store.listForAdmin !== 'function') return { tickets: [], stats: null, notChecked: NOT_DEPLOYED };
  try {
    const listed = await store.listForAdmin({ limit: 100 });
    const tickets = (listed.tickets || []).map((t) => ({ id: t.id, email: t.email, summary: t.summary, status: t.status, createdAt: t.createdAt }));
    const days = (listed.stats && listed.stats.byDay) || [];
    return {
      tickets,
      stats: {
        csatUp: days.reduce((n, d) => n + (Number(d.csatUp) || 0), 0),
        csatDown: days.reduce((n, d) => n + (Number(d.csatDown) || 0), 0),
        openTickets: tickets.filter((t) => t.status === 'open').length,
      },
    };
  } catch (err) {
    return { tickets: [], stats: null, notChecked: [`support-store: ${reasonOf(err)}`] };
  }
}

module.exports = { buildSupport };
