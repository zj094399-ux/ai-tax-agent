export function isPolicyCollectionSchedulerEnabled(env = process.env) {
  return String(env.POLICY_COLLECTION_SCHEDULER_ENABLED || '').toLowerCase() === 'true';
}
