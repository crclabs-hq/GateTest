'use strict';
/**
 * Variables a platform documents as set BY THE PLATFORM itself, one exact name
 * each. A prefix would also match the keys the customer sets (`RENDER_API_KEY`,
 * `FLY_API_TOKEN`, `RAILWAY_TOKEN`, `CF_PAGES_API_TOKEN`, `GITHUB_CLIENT_SECRET`,
 * `GITHUB_APP_PRIVATE_KEY`, `RUNNER_SSH_KEY`, `NPM_CONFIG_AUTHTOKEN`), which stay
 * reads that must be declared. A name not on the platform's own list is left
 * out: a false alarm beats a false quiet.
 *   Vercel     https://vercel.com/docs/projects/environment-variables/system-environment-variables
 *   Render     https://render.com/docs/environment-variables
 *   Fly.io     https://fly.io/docs/machines/runtime-environment/
 *   Railway    https://docs.railway.com/reference/variables
 *   CF Pages   https://developers.cloudflare.com/pages/configuration/build-configuration/
 *   GitHub     https://docs.github.com/en/actions/reference/workflows-and-actions/variables
 *              (default environment variables; `GITHUB_TOKEN` is a secret the
 *              workflow passes explicitly and is NOT one of them)
 *   npm        lifecycle scripts get lowercase `npm_config_*`, `npm_package_*`
 *              and `npm_lifecycle_*` names
 */
const VERCEL_SYSTEM_ENV = [
  'VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV', 'VERCEL_URL', 'VERCEL_BRANCH_URL',
  'VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_REGION', 'VERCEL_DEPLOYMENT_ID',
  'VERCEL_GIT_PROVIDER', 'VERCEL_GIT_REPO_SLUG', 'VERCEL_GIT_REPO_OWNER',
  'VERCEL_GIT_REPO_ID', 'VERCEL_GIT_COMMIT_REF', 'VERCEL_GIT_COMMIT_SHA',
  'VERCEL_GIT_COMMIT_MESSAGE', 'VERCEL_GIT_COMMIT_AUTHOR_LOGIN',
  'VERCEL_GIT_COMMIT_AUTHOR_NAME', 'VERCEL_GIT_PREVIOUS_SHA', 'VERCEL_GIT_PULL_REQUEST_ID',
];

const GITHUB_ACTIONS_ENV = [
  'GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_REPOSITORY_ID', 'GITHUB_REPOSITORY_OWNER',
  'GITHUB_REPOSITORY_OWNER_ID', 'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_REF_NAME', 'GITHUB_REF_TYPE',
  'GITHUB_REF_PROTECTED', 'GITHUB_HEAD_REF', 'GITHUB_BASE_REF', 'GITHUB_RUN_ID',
  'GITHUB_RUN_NUMBER', 'GITHUB_RUN_ATTEMPT', 'GITHUB_WORKSPACE', 'GITHUB_EVENT_NAME',
  'GITHUB_EVENT_PATH', 'GITHUB_ACTOR', 'GITHUB_ACTOR_ID', 'GITHUB_TRIGGERING_ACTOR',
  'GITHUB_SERVER_URL', 'GITHUB_API_URL', 'GITHUB_GRAPHQL_URL', 'GITHUB_JOB', 'GITHUB_OUTPUT',
  'GITHUB_ENV', 'GITHUB_STEP_SUMMARY', 'GITHUB_PATH', 'GITHUB_STATE', 'GITHUB_WORKFLOW',
  'GITHUB_WORKFLOW_REF', 'GITHUB_WORKFLOW_SHA', 'GITHUB_ACTION', 'GITHUB_ACTION_PATH',
  'GITHUB_ACTION_REPOSITORY', 'GITHUB_RETENTION_DAYS',
];

const RUNNER_ENV = [
  'RUNNER_OS', 'RUNNER_ARCH', 'RUNNER_NAME', 'RUNNER_TEMP', 'RUNNER_TOOL_CACHE',
  'RUNNER_DEBUG', 'RUNNER_ENVIRONMENT',
];

const PLATFORM_ENV_NAMES = Object.freeze([
  ...VERCEL_SYSTEM_ENV,
  // "Automatically expose System Environment Variables": the same names, NEXT_PUBLIC_-prefixed.
  ...VERCEL_SYSTEM_ENV.map((n) => `NEXT_PUBLIC_${n}`),
  'RENDER', 'RENDER_EXTERNAL_URL', 'RENDER_EXTERNAL_HOSTNAME', 'RENDER_GIT_COMMIT',
  'RENDER_GIT_BRANCH', 'RENDER_GIT_REPO_SLUG', 'RENDER_SERVICE_ID', 'RENDER_SERVICE_NAME',
  'RENDER_SERVICE_TYPE', 'RENDER_INSTANCE_ID', 'RENDER_DISCOVERY_SERVICE', 'IS_PULL_REQUEST',
  'FLY_APP_NAME', 'FLY_REGION', 'FLY_ALLOC_ID', 'FLY_MACHINE_ID', 'FLY_PUBLIC_IP',
  'FLY_IMAGE_REF', 'FLY_PRIVATE_IP', 'FLY_PROCESS_GROUP', 'FLY_VM_MEMORY_MB', 'PRIMARY_REGION',
  'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_PUBLIC_DOMAIN',
  'RAILWAY_PRIVATE_DOMAIN', 'RAILWAY_STATIC_URL', 'RAILWAY_PROJECT_ID', 'RAILWAY_PROJECT_NAME',
  'RAILWAY_SERVICE_ID', 'RAILWAY_SERVICE_NAME', 'RAILWAY_REPLICA_ID', 'RAILWAY_DEPLOYMENT_ID',
  'RAILWAY_GIT_COMMIT_SHA', 'RAILWAY_GIT_BRANCH',
  'CF_PAGES', 'CF_PAGES_URL', 'CF_PAGES_BRANCH', 'CF_PAGES_COMMIT_SHA',
  ...GITHUB_ACTIONS_ENV,
  ...RUNNER_ENV,
]);

const PLATFORM_ENV = new Set(PLATFORM_ENV_NAMES);
// Lowercase npm lifecycle names (never matched by the upper-case key shape, kept
// so a future lower-case reader is judged by the same exact rule).
const NPM_LIFECYCLE_RE = /^npm_(?:config|package|lifecycle)_[a-z0-9_]+$/;

function isPlatformEnvName(key) {
  return PLATFORM_ENV.has(key) || NPM_LIFECYCLE_RE.test(key);
}

module.exports = { PLATFORM_ENV_NAMES, isPlatformEnvName };
