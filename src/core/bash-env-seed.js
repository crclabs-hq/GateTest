'use strict';

/**
 * An optional seed of a local env file from its checked-in template:
 * `cp .env.example .env || true`. The template is absent in some checkouts by
 * design (trpc main.yml:154 runs the `cp` over a 19-directory matrix of which
 * only one carries a `.env.example`), so a missing source is the answer, not a
 * failure. Judged on BASENAMES — the source must BE a template name and the
 * destination `.env` / `.env.local` — so `not.env.example`, `.env.production`
 * and a build artefact copied into place all keep blocking.
 */
const ENV_TEMPLATE_BASENAMES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const ENV_SEED_TARGETS = new Set(['.env', '.env.local']);
function isOptionalEnvSeed(command) {
  // `${{ matrix.dir }}` holds spaces and would split a path into words.
  const cmd = String(command).replace(/\$\{\{[^}]*\}\}/g, 'X');
  const at = cmd.search(/\|\|\s*true\b/);
  if (at < 0) return false;
  const words = cmd.slice(0, at).trim().split(/\s+/);
  if (words[0] !== 'cp') return false;
  const args = words.slice(1).filter((w) => !w.startsWith('-'));
  if (args.length !== 2) return false;
  const base = (p) => p.replace(/^["']|["']$/g, '').split('/').pop();
  return ENV_TEMPLATE_BASENAMES.has(base(args[0])) && ENV_SEED_TARGETS.has(base(args[1]));
}

module.exports = { isOptionalEnvSeed };
