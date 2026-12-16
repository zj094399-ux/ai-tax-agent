import { runAgentModelCompletion } from '../model-gateway/index.js';

// 基于检索到的知识片段生成回答(grounded RAG 的 G 环节)。
// 严禁编造:只依据给定知识作答;知识不足则 handoff=true 转人工。
// DeepSeek 不可用 / 解析失败时返回 ok:false,由调用方降级为"检索即答"。
export async function generateGroundedAnswer({
  message,
  matches = [],
  env = process.env,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!Array.isArray(matches) || !matches.length) {
    return { ok: true, answered: false, handoff: true, reason: 'NO_MATCH', answer: '', sources: [] };
  }
  const result = await runAgentModelCompletion({
    env,
    fetchImpl,
    agent: { id: 'rag-customer-service' },
    purpose: 'rag_customer_answer',
    routeTask: '客服',
    logicalModel: 'v3',
    messages: buildGroundedMessages(message, matches),
    responseFormat: 'json_object',
    maxTokens: 600,
    temperature: 0.2
  });
  if (!result.ok) {
    // 模型不可用(未配 key/超时/错误):交由调用方降级,不在这里转人工
    return { ok: false, answered: false, handoff: false, reason: result.reason || result.error || 'MODEL_UNAVAILABLE', answer: '', sources: [], modelResult: result };
  }
  const parsed = parseGroundedJson(result.content);
  if (!parsed.ok) {
    return { ok: false, answered: false, handoff: false, reason: parsed.reason, answer: '', sources: [], modelResult: result };
  }
  const handoff = Boolean(parsed.handoff) || !parsed.answer;
  return {
    ok: true,
    answered: Boolean(parsed.answer) && !parsed.handoff,
    handoff,
    answer: parsed.answer,
    sources: matches.slice(0, 3).map((item) => item.source).filter(Boolean),
    modelResult: result
  };
}

function buildGroundedMessages(message, matches) {
  const knowledge = matches.slice(0, 3).map((item, index) => {
    const scope = item.scope || 'tenant';
    return `【知识${index + 1}｜${scope}｜来源:${item.source || ''}】${item.title || ''}：${item.answer || ''}`;
  }).join('\n');
  return [
    {
      role: 'system',
      content: [
        '你是帐灵的财税客服,只能依据下面提供的知识片段回答客户问题。',
        '严禁编造税率、政策、金额、期限等任何数字或结论;只能复述/归纳知识片段里已有的内容。',
        '如果提供的知识不足以准确回答,不要硬答——把 handoff 设为 true、answer 留空,转人工。',
        '只返回 JSON,无 markdown、无前后缀,格式固定:{"answer":"基于知识的中文回答(不确定就留空字符串)","handoff":true或false}。'
      ].join('\n')
    },
    {
      role: 'user',
      content: `客户问题：${String(message || '').slice(0, 500)}\n\n可用知识：\n${knowledge}`
    }
  ];
}

function parseGroundedJson(content) {
  let parsed;
  try {
    parsed = JSON.parse(String(content || ''));
  } catch {
    return { ok: false, reason: 'RAG_JSON_PARSE_FAILED' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'RAG_JSON_SCHEMA_INVALID' };
  }
  return { ok: true, answer: String(parsed.answer || '').trim(), handoff: Boolean(parsed.handoff) };
}
