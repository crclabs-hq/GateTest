'use strict';
/**
 * Destination formatters for a coalesced digest (GT-C.27). Each returns the request to send:
 * { url, payload, headers }. Slack reuses slack-notifier's Block Kit. Linear and Jira create ONE
 * issue per digest, never one per finding. Tokens come from the destination's `secret`, go only
 * into a header, and are never echoed.
 */

const { buildCoalescedDigestBlocks } = require('./slack-notifier');

function summary(digest) {
  const c = digest.counts;
  return `GateTest digest: ${c.highSignal} high-signal event(s)`;
}

function lines(digest) {
  const out = digest.events.map((e) =>
    `- ${e.label}: ${e.repo}${e.rule ? ` (${e.rule}${e.file ? ` in ${e.file}` : ''})` : ''}${e.count > 1 ? ` x${e.count}` : ''}`);
  out.push(`${digest.counts.lowSignal} lower-signal event(s) not listed; ${digest.counts.total} total.`);
  return out;
}

function formatSlack(dest, digest) {
  return { url: dest.url, headers: {}, payload: { text: summary(digest), blocks: buildCoalescedDigestBlocks(digest) } };
}

function formatTeams(dest, digest) {
  const body = [
    { type: 'TextBlock', size: 'Medium', weight: 'Bolder', text: 'GateTest digest', wrap: true },
    { type: 'TextBlock', text: summary(digest), wrap: true },
    ...digest.events.slice(0, 20).map((e) => ({
      type: 'TextBlock', wrap: true,
      text: `**${e.label}** — ${e.repo}${e.rule ? ` (${e.rule})` : ''}${e.count > 1 ? ` x${e.count}` : ''}`,
    })),
    { type: 'TextBlock', isSubtle: true, wrap: true, text: `${digest.counts.lowSignal} lower-signal event(s) not listed.` },
  ];
  return {
    url: dest.url, headers: {},
    payload: {
      type: 'message',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null,
        content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body } }],
    },
  };
}

function formatLinear(dest, digest) {
  return {
    url: dest.url || 'https://api.linear.app/graphql',
    headers: dest.secret ? { Authorization: String(dest.secret) } : {},
    payload: {
      query: 'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success } }',
      variables: { input: { teamId: dest.teamId, title: summary(digest), description: lines(digest).join('\n') } },
    },
  };
}

function formatJira(dest, digest) {
  const content = lines(digest).map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] }));
  const base = String(dest.url || '').replace(/\/+$/, '');
  return {
    url: `${base}/rest/api/3/issue`,
    headers: dest.secret ? { Authorization: `Basic ${dest.secret}` } : {},
    payload: { fields: { project: { key: dest.projectKey }, issuetype: { name: dest.issueType || 'Task' },
      summary: summary(digest), description: { type: 'doc', version: 1, content } } },
  };
}

const FORMATTERS = { slack: formatSlack, teams: formatTeams, linear: formatLinear, jira: formatJira };

/** @returns {{url, payload, headers}|null} null for an unknown kind: not delivered, not faked. */
function formatDigest(dest, digest) {
  const f = dest && FORMATTERS[dest.kind];
  return f ? f(dest, digest) : null;
}

module.exports = { formatDigest, formatSlack, formatTeams, formatLinear, formatJira, FORMATTERS };
