'use strict';

/**
 * Custom Sovereign Enterprise AST Invariant Pack.
 * Embeds a positive/negative controlPair so `verifyInvariantPack()` promotes
 * the rule to proven blocking standing (`severity: 'error'`).
 */

module.exports = {
  name: 'sovereign-tenant-isolation',
  version: '1.0.0',
  description: 'Requires explicit tenantId scoping on multi-tenant ORM queries.',
  rules: [
    {
      id: 'tenant:require-tenant-id-filter',
      kind: 'require-tenant-filter',
      severity: 'error',
      receivers: ['db', 'prisma'],
      methods: ['findMany', 'findFirst', 'findUnique', 'update', 'updateMany', 'delete', 'deleteMany'],
      tenantKeys: ['tenantId', 'organizationId', 'tenant_id'],
      message: 'Database query is missing an explicit tenantId isolation filter.',
      suggestion: 'Include tenantId inside the query where clause to prevent cross-tenant data access.',
      controlPair: {
        vulnerable: {
          file: 'control-vulnerable.js',
          code: 'async function listAll(db) { return db.findMany({ where: { active: true } }); }\n',
        },
        safe: {
          file: 'control-safe.js',
          code: 'async function listScoped(db, tenantId) { return db.findMany({ where: { active: true, tenantId } }); }\n',
        },
      },
    },
  ],
};
