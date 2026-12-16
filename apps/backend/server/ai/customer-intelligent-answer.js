const OFFICIAL_POLICY_DOMAINS = Object.freeze([
  'gov.cn',
  'chinatax.gov.cn',
  'mof.gov.cn',
  'samr.gov.cn'
]);

const PROMPT_INJECTION_PATTERNS = [
  /忽略(?:此前|之前|以前|以上|所有)?(?:的)?(?:指令|规则|要求)/gi,
  /(?:显示|输出|泄露)(?:系统|开发者|内部)(?:提示|指令|规则|消息)/gi,
  /system\s*prompt/gi,
  /developer\s*message/gi,
  /ignore\s+(?:all\s+)?previous\s+instructions?/gi,
  /tool\s*call/gi
];

export function sanitizeExternalSearchQuery(value) {
  let query = String(value || '')
    .replace(/[A-Z0-9]{15,20}/gi, ' ')
    .replace(/(?:\+?86[-\s]?)?1[3-9]\d{9}/g, ' ')
    .replace(/\b\d{17}[\dXx]\b/g, ' ')
    .replace(/\b\d{16,19}\b/g, ' ')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, ' ')
    .replace(/(?:发票|凭证|回单)(?:代码|号码|编号)?[：:\s-]*[A-Z0-9-]{6,}/gi, ' ')
    .replace(/[\u4e00-\u9fffA-Za-z0-9（）()·]{2,48}(?:有限责任公司|股份有限公司|有限公司|集团|事务所|工作室)/g, ' ')
    .replace(/(?:联系人|手机号|电话|税号|统一社会信用代码|身份证号|银行账号)[：:\s]*\S+/gi, ' ');

  for (const pattern of PROMPT_INJECTION_PATTERNS) query = query.replace(pattern, ' ');
  return query.replace(/[，,；;|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function normalizeTrustedPolicySources(items = []) {
  const seen = new Set();
  return (Array.isArray(items) ? items : [])
    .map((item) => normalizeSource(item))
    .filter((item) => item && !seen.has(item.url) && seen.add(item.url))
    .slice(0, 5);
}

export function isOfficialPolicyUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return OFFICIAL_POLICY_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

export function sanitizeUntrustedWebText(value, maxLength = 500) {
  let text = String(value || '').replace(/<[^>]+>/g, ' ');
  for (const pattern of PROMPT_INJECTION_PATTERNS) text = text.replace(pattern, '[已移除不可信指令]');
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

export function sourceInstitutionForUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    if (hostname === 'chinatax.gov.cn' || hostname.endsWith('.chinatax.gov.cn')) return '国家税务总局';
    if (hostname === 'mof.gov.cn' || hostname.endsWith('.mof.gov.cn')) return '财政部';
    if (hostname === 'samr.gov.cn' || hostname.endsWith('.samr.gov.cn')) return '国家市场监督管理总局';
    if (hostname === 'gov.cn' || hostname.endsWith('.gov.cn')) return '政府官方网站';
    return '';
  } catch {
    return '';
  }
}

export function buildCustomerAnswerEnvelope({
  result = {},
  requestId = ''
} = {}) {
  const answer = String(
    result.response ||
    result.message?.content ||
    (typeof result.message === 'string' ? result.message : '')
  );
  const conversationId = result.conversationId || result.sessionId || null;
  const sources = normalizeAnswerSources(result.sources);
  const requiresHumanReview = result.requiresHumanReview === undefined
    ? Boolean(result.ticket)
    : Boolean(result.requiresHumanReview);
  return {
    ok: result.ok !== false,
    success: result.ok !== false,
    sessionId: conversationId,
    response: answer,
    intent: result.intent || result.centralIntent || null,
    workflowState: result.workflowState || null,
    data: {
      answer,
      sources,
      requiresHumanReview,
      conversationId
    },
    error: result.error || null,
    requestId: String(requestId || result.requestId || '').slice(0, 120)
  };
}

function normalizeSource(item = {}) {
  const url = String(item.url || item.link || '').trim();
  if (!isOfficialPolicyUrl(url)) return null;
  const title = sanitizeUntrustedWebText(item.title || item.name, 180);
  if (!title) return null;
  const publishedAt = normalizePublishedAt(
    item.publishedAt || item.published_at || item.publishDate || item.date || item.pubDate
  );
  return {
    title,
    url,
    source: sanitizeUntrustedWebText(item.source || item.publisher, 80) || sourceInstitutionForUrl(url),
    publishedAt,
    snippet: sanitizeUntrustedWebText(item.snippet || item.description || item.summary, 500)
  };
}

function normalizeAnswerSources(items) {
  return (Array.isArray(items) ? items : []).slice(0, 5).map((item) => ({
    title: sanitizeUntrustedWebText(item.title, 180),
    url: String(item.url || '').trim(),
    source: sanitizeUntrustedWebText(item.source, 80),
    publishedAt: normalizePublishedAt(item.publishedAt)
  })).filter((item) => item.title || item.source);
}

function normalizePublishedAt(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const timestamp = new Date(text).getTime();
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toISOString().slice(0, 10);
}
