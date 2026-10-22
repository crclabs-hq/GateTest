'use strict';
/**
 * Reads the shell lines a CI file would execute, per host, from the PARSED
 * YAML — so the tests judge what the host's parser sees, not the template
 * strings the generator joined (a YAML indentation slip once turned every
 * Bitbucket step's script into a sibling key the host would ignore).
 *
 * Shared by tests/ci-templates.test.js (shape, package name) and
 * tests/heavy/ci-templates-execute.test.js (runs each line on a fixture).
 * js-yaml is the parser the repo's other workflow tests already load.
 */

const path = require('node:path');

function loadYaml() {
  const ROOT = path.resolve(__dirname, '..', '..');
  try { return require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { return require('js-yaml'); }
}

/** GitLab top-level keys that are configuration, not jobs. */
const GITLAB_RESERVED = new Set([
  'stages', 'default', 'variables', 'include', 'workflow', 'image', 'services', 'cache', 'before_script', 'after_script',
]);

/** @typedef {{ job: string, line: string, phase: 'script'|'after' }} ScriptLine */

function actionsLines(doc) {
  const out = [];
  for (const [job, def] of Object.entries(doc.jobs || {})) {
    for (const step of def.steps || []) {
      if (typeof step.run === 'string') out.push({ job, line: step.run.trim(), phase: 'script' });
    }
  }
  return out;
}

function gitlabLines(doc) {
  const out = [];
  for (const [job, def] of Object.entries(doc)) {
    if (GITLAB_RESERVED.has(job) || job.startsWith('.')) continue;
    for (const line of [...(def.before_script || []), ...(def.script || [])]) out.push({ job, line, phase: 'script' });
    for (const line of def.after_script || []) out.push({ job, line, phase: 'after' });
  }
  return out;
}

function circleciLines(doc) {
  const out = [];
  for (const [job, def] of Object.entries(doc.jobs || {})) {
    for (const step of def.steps || []) {
      const run = step && typeof step === 'object' ? step.run : null;
      if (typeof run === 'string') out.push({ job, line: run, phase: 'script' });
      else if (run && typeof run.command === 'string') out.push({ job, line: run.command, phase: 'script' });
    }
  }
  return out;
}

/** Every `step:` in a Bitbucket pipelines tree, with the pipeline it sits in. */
function bitbucketSteps(node, where = 'pipelines', out = []) {
  if (Array.isArray(node)) node.forEach((n, i) => bitbucketSteps(n, `${where}[${i}]`, out));
  else if (node && typeof node === 'object') {
    if (node.step && typeof node.step === 'object') out.push({ where, step: node.step });
    else for (const [k, v] of Object.entries(node)) bitbucketSteps(v, `${where}.${k}`, out);
  }
  return out;
}

function bitbucketLines(doc) {
  const out = [];
  for (const { where, step } of bitbucketSteps(doc.pipelines)) {
    const job = `${where} ${step.name}`;
    for (const line of step.script || []) out.push({ job, line, phase: 'script' });
    for (const line of step['after-script'] || []) out.push({ job, line, phase: 'after' });
  }
  return out;
}

const BY_HOST = { github: actionsLines, gluecron: actionsLines, gitlab: gitlabLines, circleci: circleciLines, bitbucket: bitbucketLines };

/**
 * @param {string} hostId
 * @param {string} text  the CI file's content
 * @returns {{ doc: any, lines: ScriptLine[] }}
 */
function scriptLines(hostId, text) {
  const read = BY_HOST[hostId];
  if (!read) throw new Error(`no script-line reader for CI host "${hostId}" — add one beside the template`);
  const doc = loadYaml().load(text);
  return { doc, lines: read(doc) };
}

module.exports = { scriptLines, bitbucketSteps, loadYaml };
