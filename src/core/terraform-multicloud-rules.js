'use strict';

/**
 * Multi-cloud Terraform rules (GCP, Azure, Alicloud, AWS Neptune). One entry
 * point for the `terraform` module: `scanMultiCloud(res, env, ctx)` returns the hits
 * for one parsed resource; `ctx` (from `directoryContext`) enables the rules that fire on an
 * absent argument, which need the directory's provider constraints. Structured attribute checks over the HCL AST, no
 * text matching. Severity is `warning`; standing comes from the generator.
 */

const gcp = require('./terraform-rules-gcp');
const azure = require('./terraform-rules-azure');
const alicloudNeptune = require('./terraform-rules-alicloud-neptune');

const TABLE = Object.assign(Object.create(null), gcp.RULES, azure.RULES, alicloudNeptune.RULES);

/** Hits (`{id, line, message, suggestion}`) for one `resource` node; [] for other types. */
function scanMultiCloud(res, env, ctx) {
  const rule = TABLE[res.type];
  const effectiveEnv = (ctx && ctx.env) || env;
  return rule ? rule(res, effectiveEnv, ctx) : [];
}

module.exports = { scanMultiCloud, MULTICLOUD_RESOURCE_TYPES: Object.keys(TABLE) };
