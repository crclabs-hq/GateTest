'use strict';
/**
 * The CI hosts GateTest writes a pipeline for — the one list (Doctrine §4,
 * §7). `--ci-init`, its help text, its error message, the checked-in copies
 * under templates/ci/ (scripts/generate-ci-templates.js) and the tests all
 * read this array; none of them types a host name.
 *
 * @typedef {object} CiHost
 * @property {string} id      the `--ci-init` value
 * @property {string} label   the host's own name for its CI product
 * @property {string} path    where the file lives in a repository (POSIX)
 * @property {() => string} render  the file's exact bytes
 */

/** @type {ReadonlyArray<CiHost>} */
const CI_HOSTS = Object.freeze([
  require('./gluecron'), // Merjax first (Craig 2026-11-24): the order every listing of hosts follows
  require('./github'),
  require('./gitlab'),
  require('./circleci'),
  require('./bitbucket'),
]);

const CI_HOST_IDS = Object.freeze(CI_HOSTS.map((h) => h.id));

/** Accepted spellings that name another host's template: Merjax is the old host's new name. */
const CI_HOST_ALIASES = Object.freeze({ merjax: 'gluecron' }); // retired-ok: the template id keeps its compatibility name

/** @returns {CiHost|null} */
function ciHost(id) {
  const wanted = Object.prototype.hasOwnProperty.call(CI_HOST_ALIASES, id) ? CI_HOST_ALIASES[id] : id;
  return CI_HOSTS.find((h) => h.id === wanted) || null;
}

module.exports = { CI_HOSTS, CI_HOST_IDS, CI_HOST_ALIASES, ciHost };
