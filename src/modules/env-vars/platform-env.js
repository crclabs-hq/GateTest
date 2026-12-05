'use strict';
/**
 * Variables a platform documents as set BY THE PLATFORM itself, one exact name
 * each. A prefix would also match the keys the customer sets (`RENDER_API_KEY`,
 * `FLY_API_TOKEN`, `RAILWAY_TOKEN`, `CF_PAGES_API_TOKEN`, `GITHUB_CLIENT_SECRET`,
 * `GITHUB_APP_PRIVATE_KEY`, `RUNNER_SSH_KEY`, `NPM_CONFIG_AUTHTOKEN`,
 * `npm_config_authtoken`, `npm_config__auth`), which stay reads that must be
 * declared. A name not on the platform's own list is left out: a false alarm
 * beats a false quiet.
 *   Vercel     https://vercel.com/docs/projects/environment-variables/system-environment-variables
 *   Render     https://render.com/docs/environment-variables
 *   Fly.io     https://fly.io/docs/machines/runtime-environment/
 *   Railway    https://docs.railway.com/reference/variables
 *   CF Pages   https://developers.cloudflare.com/pages/configuration/build-configuration/
 *   GitHub     https://docs.github.com/en/actions/reference/workflows-and-actions/variables
 *              (default environment variables; `GITHUB_TOKEN` is a secret the
 *              workflow passes explicitly and is NOT one of them)
 *   npm        lifecycle scripts get lowercase `npm_package_*` / `npm_lifecycle_*`
 *              plus documented non-secret `npm_config_*` runtime settings by exact
 *              name (never a blanket `npm_config_*` prefix, so `npm_config_authtoken`
 *              and `npm_config__auth` still require declaration)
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

// Exact documented non-secret npm runtime config variables that npm injects
// into scripts. Never a blanket `npm_config_*` prefix: credentials and custom
// keys (`npm_config_authtoken`, `npm_config__auth`, `npm_config_otp`, etc.)
// stay reads that must be declared.
const NPM_CONFIG_RUNTIME_ENV = [
  'npm_config_user_agent', 'npm_config_registry', 'npm_config_loglevel',
  'npm_config_cache', 'npm_config_offline', 'npm_config_prefix',
  'npm_config_local_prefix', 'npm_config_global', 'npm_config_global_prefix',
  'npm_config_production', 'npm_config_yes', 'npm_config_color',
  'npm_config_audit', 'npm_config_fund', 'npm_config_update_notifier',
  'npm_config_cwd', 'npm_config_tmp', 'npm_config_shell',
  'npm_config_arch', 'npm_config_platform', 'npm_config_libc',
  'npm_config_target', 'npm_config_runtime', 'npm_config_build_from_source',
  'npm_config_disturl', 'npm_config_devdir', 'npm_config_python',
  'npm_config_node_gyp', 'npm_config_proxy', 'npm_config_https_proxy',
  'npm_config_noproxy', 'npm_config_cafile', 'npm_config_strict_ssl',
  'npm_config_userconfig', 'npm_config_globalconfig', 'npm_config_init_module',
  'npm_config_workspaces', 'npm_config_workspace', 'npm_config_ignore_scripts',
  'npm_config_legacy_peer_deps', 'npm_config_force', 'npm_config_dry_run',
  'npm_config_json', 'npm_config_silent', 'npm_config_verbose',
  'npm_config_progress', 'npm_config_unicode', 'npm_config_prefer_offline',
  'npm_config_prefer_online', 'npm_config_omit', 'npm_config_include',
  'npm_config_tag', 'npm_config_access', 'npm_config_provenance',
  'npm_config_save_exact', 'npm_config_fetch_retries', 'npm_config_fetch_timeout',
];

// Env-key shape: UPPER_SNAKE (at least 2 chars) or lowercase npm `npm_config_*`.
const ENV_KEY_RE = /^(?:[A-Z][A-Z0-9_]+|npm_config_[a-zA-Z0-9_]+)$/;

const PLATFORM_ENV_NAMES = Object.freeze([
  ...VERCEL_SYSTEM_ENV,
  // "Automatically expose System Environment Variables": the same names, NEXT_PUBLIC_-prefixed.
  ...VERCEL_SYSTEM_ENV.map((n) => `NEXT_PUBLIC_${n}`),
  'RENDER', 'RENDER_EXTERNAL_URL', 'RENDER_EXTERNAL_HOSTNAME', 'RENDER_GIT_COMMIT',
  'RENDER_GIT_BRANCH', 'RENDER_GIT_REPO_SLUG', 'RENDER_SERVICE_ID', 'RENDER_SERVICE_NAME',
  'RENDER_SERVICE_TYPE', 'RENDER_INSTANCE_ID', 'RENDER_DISCOVERY_SERVICE', 'IS_PULL_REQUEST',
  'FLY_APP_NAME', 'FLY_REGION', 'FLY_ALLOC_ID', 'FLY_MACHINE_ID', 'FLY_PUBLIC_IP',
  'FLY_IMAGE_REF', 'FLY_PRIVATE_IP', 'FLY_PROCESS_GROUP', 'FLY_VM_MEMORY_MB',
  'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_PUBLIC_DOMAIN',
  'RAILWAY_PRIVATE_DOMAIN', 'RAILWAY_STATIC_URL', 'RAILWAY_PROJECT_ID', 'RAILWAY_PROJECT_NAME',
  'RAILWAY_SERVICE_ID', 'RAILWAY_SERVICE_NAME', 'RAILWAY_REPLICA_ID', 'RAILWAY_DEPLOYMENT_ID',
  'RAILWAY_GIT_COMMIT_SHA', 'RAILWAY_GIT_BRANCH',
  'CF_PAGES', 'CF_PAGES_URL', 'CF_PAGES_BRANCH', 'CF_PAGES_COMMIT_SHA',
  ...GITHUB_ACTIONS_ENV,
  ...RUNNER_ENV,
  ...NPM_CONFIG_RUNTIME_ENV,
]);

const PLATFORM_ENV = new Set(PLATFORM_ENV_NAMES);
// Lowercase npm lifecycle metadata set by npm itself (`npm_package_*`, `npm_lifecycle_*`).
const NPM_LIFECYCLE_RE = /^npm_(?:package|lifecycle)_[a-z0-9_]+$/;

function isPlatformEnvName(key) {
  return PLATFORM_ENV.has(key) || NPM_LIFECYCLE_RE.test(key);
}

module.exports = { PLATFORM_ENV_NAMES, isPlatformEnvName, ENV_KEY_RE };
