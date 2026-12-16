import { collectPolicyCandidate, ensureTasks } from '../policy-governance/service.js';
import { buildTrustedAccessContext, hasPermission, PERMISSIONS } from '../security/access-context.js';

export async function runPostgresPolicyMaintenance(repository, options = {}) {
  const overview = await repository.loadControlPlane();
  const actor = (overview.users || []).find((user) => (
    user.status === 'active'
    && Array.isArray(user.roles)
    && user.roles.includes('system_admin')
  ));
  if (!actor) return { ok: false, reason: 'PLATFORM_POLICY_OPERATOR_NOT_FOUND' };

  const store = await repository.loadControlPlane(actor.organizationId);
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.knowledgeBase = Array.isArray(store.settings.knowledgeBase) ? store.settings.knowledgeBase : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  const before = structuredClone(store);
  const context = buildTrustedAccessContext(store, actor);
  if (!context) {
    return { ok: false, reason: 'PLATFORM_POLICY_OPERATOR_NOT_AUTHORIZED' };
  }
  context.permissions = [...new Set([...(context.permissions || []), PERMISSIONS.KNOWLEDGE_EDIT])];
  if (!hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT)) return { ok: false, reason: 'PLATFORM_POLICY_OPERATOR_NOT_AUTHORIZED' };

  const tasks = ensureTasks(store, actor.organizationId, options.date || new Date());
  const pending = tasks.filter((task) => task.status === 'pending_collection');
  const env = options.env || process.env;
  const sourceFetchEnabled = String(env.POLICY_SOURCE_FETCH_ENABLED || 'true').toLowerCase() !== 'false';
  let collected = 0;
  for (const task of pending) {
    await collectPolicyCandidate(store, context, {
      taskId: task.id,
      version: task.version
    }, {
      env,
      fetchImpl: options.fetchImpl || globalThis.fetch,
      sourceFetchImpl: sourceFetchEnabled
        ? options.sourceFetchImpl || options.fetchImpl || globalThis.fetch
        : undefined
    });
    collected += 1;
  }

  if (collected || JSON.stringify(before.settings) !== JSON.stringify(store.settings)) {
    store.settings.knowledgeBase = store.knowledgeBase;
    store.settingsOwnerOrganizationId = actor.organizationId;
    store.settingsUpdatedBy = actor.id;
    await repository.persistControlPlane(before, store);
  }
  return {
    ok: true,
    organizationId: actor.organizationId,
    collected,
    published: 0
  };
}
