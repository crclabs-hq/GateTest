'use strict';

/**
 * OCI file roles: the one definition of "which file is a Dockerfile, which is its ignore file" and
 * "is this image a production image". Used by `oci-hardening-attestor.js` and `k8s-iac-prover.js`.
 *
 * Docker honours `<Dockerfile>.dockerignore` beside a Dockerfile (BuildKit), so `Dockerfile.dockerignore`
 * is an ignore file, never a Dockerfile. A role is decided from the file's own evidence only: its path
 * segments, its final stage's name, or the compose service that builds it. The repository's name is never read.
 */

const path = require('node:path');

const IGNORE_SUFFIX_RE = /\.dockerignore$/i;
const DOCKERFILE_RE = /^(?:dockerfile(?:\.[^/]+)?|[^/]+\.dockerfile)$/i;
const COMPOSE_RE = /^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i;
// Tokens that name a development or test image. Matched as whole tokens, never as substrings.
const NON_PROD_TOKENS = new Set(['dev', 'development', 'devcontainer', 'test', 'tests', 'testing', 'e2e', 'xdebug', 'playwright', 'cypress']);

const isIgnoreFileName = (name) => name.toLowerCase() === '.dockerignore' || IGNORE_SUFFIX_RE.test(name);
// `Dockerfile`, `Dockerfile.<x>` and `<x>.Dockerfile` are Dockerfiles; `<anything>.dockerignore` is not.
const isDockerfileName = (name) => DOCKERFILE_RE.test(name) && !IGNORE_SUFFIX_RE.test(name);
const isComposeName = (name) => COMPOSE_RE.test(name);

/** @returns {'dockerfile'|'compose'|'dockerignore'|null} */
function classifyOciFileName(name) {
  if (isIgnoreFileName(name)) return 'dockerignore';
  if (isDockerfileName(name)) return 'dockerfile';
  return isComposeName(name) ? 'compose' : null;
}

/** The ignore file BuildKit reads for Dockerfile `name`: `<name>.dockerignore` first, else the context's `.dockerignore`. */
const perDockerfileIgnoreName = (dockerfileName) => `${dockerfileName}.dockerignore`;

const tokens = (text) => String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const hasNonProdToken = (text) => tokens(text).some((t) => NON_PROD_TOKENS.has(t));

/**
 * Why this Dockerfile is not a production image, or null when it is (or when nothing proves otherwise).
 * @param {string} relPath posix path of the Dockerfile
 * @param {string|null} finalStageAlias `AS <name>` of the final stage
 * @param {Set<string>} [composeTestOnly] Dockerfile paths only built by test/e2e compose services
 */
function nonProductionReason(relPath, finalStageAlias, composeTestOnly) {
  const segs = String(relPath || '').split('/');
  const base = segs.pop() || '';
  if (segs.some((s) => s.toLowerCase() === '.devcontainer')) return 'under .devcontainer/';
  const segHit = segs.find((s) => hasNonProdToken(s));
  if (segHit) return `directory "${segHit}" names a dev/test image`;
  const baseHit = tokens(base.replace(/^dockerfile/i, '').replace(/dockerfile$/i, '')).find((t) => NON_PROD_TOKENS.has(t));
  if (baseHit) return `file name carries the "${baseHit}" role`;
  if (finalStageAlias && hasNonProdToken(finalStageAlias)) return `final stage "${finalStageAlias}" is a dev/test stage`;
  if (composeTestOnly && composeTestOnly.has(relPath)) return 'built only by test/e2e compose services';
  return null;
}

/**
 * Which Dockerfiles does a compose file build, and for which services? A line scan (no YAML dependency):
 * `services:` children at the first indent, `build: <dir>` or `build:` + `dockerfile: <file>` + optional `context:`.
 * @returns {{ service: string, dockerfile: string }[]} Dockerfile paths relative to the repo root
 */
function composeBuilds(content, composeRel) {
  const baseDir = path.posix.dirname(composeRel);
  const out = [];
  let inServices = false; let svcIndent = -1; let svc = null; let buildIndent = -1;
  let ctx = '.'; let df = null; let buildShort = null;
  const flush = () => {
    if (svc && (df || buildShort !== null)) {
      const dir = path.posix.normalize(path.posix.join(baseDir, buildShort !== null ? buildShort : ctx));
      out.push({ service: svc, dockerfile: path.posix.normalize(path.posix.join(df ? path.posix.join(baseDir, ctx) : dir, df || 'Dockerfile')) });
    }
    ctx = '.'; df = null; buildShort = null; buildIndent = -1;
  };
  for (const raw of String(content || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const text = line.trim();
    if (indent === 0) { flush(); svc = null; inServices = /^services:\s*$/.test(text); continue; }
    if (!inServices) continue;
    if (svcIndent < 0) svcIndent = indent;
    if (indent === svcIndent && /^[\w.-]+:\s*$/.test(text)) { flush(); svc = text.slice(0, -1); continue; }
    const kv = /^([\w-]+):\s*(.*)$/.exec(text);
    if (!kv || !svc) continue;
    if (kv[1] === 'build' && kv[2]) { buildShort = kv[2].replace(/^["']|["']$/g, ''); continue; }
    if (kv[1] === 'build') { buildIndent = indent; continue; }
    if (buildIndent >= 0 && indent > buildIndent) {
      if (kv[1] === 'context') ctx = kv[2].replace(/^["']|["']$/g, '');
      if (kv[1] === 'dockerfile') df = kv[2].replace(/^["']|["']$/g, '');
    }
  }
  flush();
  return out;
}

/**
 * Dockerfiles that are built ONLY by test/e2e compose services (a compose file or service whose name carries a
 * test token). A Dockerfile that any other service also builds is a production candidate and is not in the set.
 * @param {{ path: string, content: string }[]} composeFiles
 */
function testOnlyDockerfiles(composeFiles) {
  const verdict = new Map();
  for (const cf of composeFiles) {
    const fileIsTest = hasNonProdToken(path.posix.basename(cf.path).replace(/^(?:docker-)?compose/i, '')) || hasNonProdToken(path.posix.dirname(cf.path));
    for (const b of composeBuilds(cf.content, cf.path)) {
      const isTest = fileIsTest || hasNonProdToken(b.service);
      verdict.set(b.dockerfile, (verdict.get(b.dockerfile) !== false) && isTest);
    }
  }
  return new Set([...verdict].filter(([, v]) => v === true).map(([k]) => k));
}

module.exports = {
  isIgnoreFileName, isDockerfileName, isComposeName, classifyOciFileName, perDockerfileIgnoreName,
  nonProductionReason, composeBuilds, testOnlyDockerfiles,
};
