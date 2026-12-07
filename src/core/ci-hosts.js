/**
 * CI hosts and their liveness — the one definition of where a repository's CI
 * configuration lives and whether that host is live (GT recall #17804).
 *
 * A repo that moved its CI (Tallrig: GitHub Actions -> Gluecron) keeps the old
 * workflow files in the tree. Scanning them as live CI reports faults in code
 * that never runs, and reading only `.github/workflows` hides the CI that does.
 *
 * Liveness is EXPLICIT, never guessed: `.gatetest.json` `ci.host` names the
 * live host(s) (a string or an array). Absent, every discovered location is
 * live (today's behaviour). Present, a location whose host is not listed is
 * RETIRED: reported once, never scanned. An unknown host name is a config
 * error and is returned in `unknownHosts` so the caller can say so.
 */
'use strict';

const fs = require('fs');
const path = require('path');

// host id -> a directory of *.yml, or file names at the root
const CI_LOCATIONS = [
  { host: 'github', dir: ['.github', 'workflows'] },
  { host: 'merjax', dir: ['.merjax', 'workflows'] },
  { host: 'gluecron', dir: ['.gluecron', 'workflows'] }, // retired-ok: compatibility host id
  { host: 'woodpecker', dir: ['.woodpecker'] },
  { host: 'circleci', dir: ['.circleci'] },
  { host: 'buildkite', dir: ['.buildkite'] },
  { host: 'gitlab', files: ['.gitlab-ci.yml'] },
  { host: 'azure', files: ['azure-pipelines.yml', 'azure-pipelines.yaml'] },
  { host: 'bitbucket', files: ['bitbucket-pipelines.yml'] },
];
const KNOWN_HOSTS = new Set(CI_LOCATIONS.map((l) => l.host));

/** Normalise `ci.host` to a Set of host ids, or null when unset. */
function declaredLiveHosts(value) {
  if (value === undefined || value === null || value === '') return { live: null, unknownHosts: [] };
  const list = (Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string' && v.trim());
  const live = new Set(list.map((v) => v.trim().toLowerCase()));
  return { live, unknownHosts: [...live].filter((h) => !KNOWN_HOSTS.has(h)) };
}

function filesOf(projectRoot, loc) {
  if (loc.files) return loc.files.map((n) => path.join(projectRoot, n)).filter((f) => fs.existsSync(f));
  const abs = path.join(projectRoot, ...loc.dir);
  if (!fs.existsSync(abs)) return [];
  try {
    return fs.readdirSync(abs).filter((n) => /\.ya?ml$/i.test(n)).sort().map((n) => path.join(abs, n));
  } catch {
    return [];
  }
}

/**
 * @returns {{ live: string[], retired: {host:string, files:string[]}[], unknownHosts: string[] }}
 */
function discoverCi(projectRoot, ciHostConfig) {
  const { live: liveSet, unknownHosts } = declaredLiveHosts(ciHostConfig);
  // Every declared name unknown: nothing could be judged live, so declare nothing.
  const effective = liveSet && [...liveSet].some((h) => KNOWN_HOSTS.has(h)) ? liveSet : null;
  const live = [];
  const retired = [];
  for (const loc of CI_LOCATIONS) {
    const files = filesOf(projectRoot, loc);
    if (files.length === 0) continue;
    if (!effective || effective.has(loc.host)) live.push(...files);
    else retired.push({ host: loc.host, files });
  }
  return { live, retired, unknownHosts };
}

/**
 * Is this process running inside a CI system? The one definition: `CI` set to
 * anything but false/0, or a host's own marker (Jenkins, TeamCity and Azure
 * set no `CI`). Used to make usage errors fatal where nobody reads stderr.
 */
const CI_ENV_MARKERS = ['GITHUB_ACTIONS', 'GITLAB_CI', 'JENKINS_URL', 'BUILDKITE', 'CIRCLECI', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'WOODPECKER_CI'];
function isCiEnvironment(env = process.env) {
  if (!env) return false;
  const ci = env.CI;
  if (ci && String(ci).toLowerCase() !== 'false' && String(ci) !== '0') return true;
  return CI_ENV_MARKERS.some((k) => env[k] && String(env[k]).toLowerCase() !== 'false' && String(env[k]) !== '0');
}

module.exports = { CI_LOCATIONS, KNOWN_HOSTS, CI_ENV_MARKERS, discoverCi, declaredLiveHosts, isCiEnvironment };
