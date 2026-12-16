export async function runPostgresChatMessage({
  token,
  input,
  detectIntent,
  consultationService,
  agentService
}) {
  const message = String(input?.message || input?.input || '').trim();
  const businessIntent = detectIntent(message) !== 'consultation';
  const primary = businessIntent ? agentService : consultationService;
  const fallback = businessIntent ? consultationService : agentService;
  try {
    return await primary.run(token, input);
  } catch (error) {
    if (error?.code !== 'AGGREGATE_CHAT_FALLBACK_REQUIRED') throw error;
    return fallback.run(token, input);
  }
}
