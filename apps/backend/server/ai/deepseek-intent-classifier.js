import { runAgentModelCompletion } from '../model-gateway/index.js';

export const CENTRAL_INTENTS = Object.freeze(['consult', 'invoice', 'bookkeeping', 'filing', 'other']);

export async function classifyCentralIntent({
  message,
  context = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  fallbackIntent = 'consult'
} = {}) {
  const keywordIntent = normalizeKeywordIntent(fallbackIntent);
  const result = await runAgentModelCompletion({
    env,
    fetchImpl,
    agent: { id: 'central-intent-classifier' },
    context,
    purpose: 'central_intent_classification',
    routeTask: '聊天',
    logicalModel: 'v3',
    messages: buildIntentMessages(message, context),
    responseFormat: 'json_object',
    maxTokens: 300,
    temperature: 0
  });

  if (!result.ok) {
    return fallbackClassification(keywordIntent, result.reason || result.error || 'MODEL_UNAVAILABLE', result);
  }

  const parsed = safeParseIntentJson(result.content);
  if (!parsed.ok) {
    return fallbackClassification(keywordIntent, parsed.reason, result);
  }

  return {
    ok: true,
    source: 'deepseek',
    intent: parsed.intent,
    entities: parsed.entities,
    fallbackReason: '',
    modelResult: result
  };
}

export function normalizeKeywordIntent(intent) {
  if (intent === 'invoice') return 'invoice';
  if (intent === 'bookkeeping') return 'bookkeeping';
  if (intent === 'tax' || intent === 'tax_filing' || intent === 'filing') return 'filing';
  if (intent === 'consultation' || intent === 'consult') return 'consult';
  return 'other';
}

function buildIntentMessages(message, context) {
  return [
    {
      role: 'system',
      content: [
        '你是帐灵中枢的意图识别器，只做分类和实体抽取。',
        '不要回答财税政策，不要给办理建议，不要输出结论。',
        '只能返回 JSON，不要有 markdown、解释、前缀或后缀。',
        'JSON 格式固定为：{"intent":"consult|invoice|bookkeeping|filing|other","entities":{"company":"","taxId":"","amount":"","period":"","subject":""}}。',
        '缺失的实体字段填空字符串。'
      ].join('\n')
    },
    {
      role: 'user',
      content: JSON.stringify({
        message: String(message || '').slice(0, 1000)
      })
    }
  ];
}

function safeParseIntentJson(content) {
  let parsed;
  try {
    parsed = JSON.parse(String(content || ''));
  } catch {
    return { ok: false, reason: 'INTENT_JSON_PARSE_FAILED' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'INTENT_JSON_SCHEMA_INVALID' };
  }
  const rawIntent = String(parsed.intent || '').trim();
  const intent = CENTRAL_INTENTS.includes(rawIntent) ? rawIntent : 'other';
  return {
    ok: true,
    intent,
    entities: sanitizeEntities(parsed.entities)
  };
}

function sanitizeEntities(entities) {
  const input = entities && typeof entities === 'object' && !Array.isArray(entities) ? entities : {};
  return {
    company: bounded(input.company),
    taxId: bounded(input.taxId),
    amount: bounded(input.amount),
    period: bounded(input.period),
    subject: bounded(input.subject)
  };
}

function bounded(value) {
  return String(value || '').trim().slice(0, 120);
}

function fallbackClassification(intent, reason, modelResult) {
  return {
    ok: true,
    source: 'keyword_fallback',
    intent,
    entities: {},
    fallbackReason: reason,
    modelResult
  };
}
