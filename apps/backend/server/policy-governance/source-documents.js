import crypto from 'node:crypto';

const MAX_SOURCES = 5;
const MAX_RESPONSE_CHARS = 1_000_000;
const MAX_EXCERPT_CHARS = 2_000;
const FETCH_TIMEOUT_MS = 12_000;
const TEXT_CONTENT_TYPES = ['text/html', 'text/plain', 'application/xhtml+xml'];
const REGION_NAMES = [
  '北京市', '天津市', '上海市', '重庆市', '河北省', '山西省', '辽宁省', '吉林省', '黑龙江省',
  '江苏省', '浙江省', '安徽省', '福建省', '江西省', '山东省', '河南省', '湖北省', '湖南省',
  '广东省', '海南省', '四川省', '贵州省', '云南省', '陕西省', '甘肃省', '青海省', '台湾省',
  '内蒙古自治区', '广西壮族自治区', '西藏自治区', '宁夏回族自治区', '新疆维吾尔自治区',
  '香港特别行政区', '澳门特别行政区'
];

export async function fetchOfficialPolicyDocuments(evidence, {
  fetchImpl = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS
} = {}) {
  const items = Array.isArray(evidence) ? evidence.slice(0, MAX_SOURCES) : [];
  return Promise.all(items.map((item) => fetchPolicyDocument(item, fetchImpl, timeoutMs)));
}

export function comparePolicyDocuments(previous, current) {
  const before = fetchedDocuments(previous);
  const after = fetchedDocuments(current);
  if (!before.length || !after.length) {
    return { classification: 'unavailable', changedSignals: [], comparedDocumentCount: 0 };
  }
  const beforeHash = documentSetHash(before);
  const afterHash = documentSetHash(after);
  if (beforeHash === afterHash) {
    return { classification: 'unchanged', changedSignals: [], comparedDocumentCount: after.length };
  }
  const changedSignals = ['dates', 'amounts', 'deadlines', 'scopeTerms']
    .filter((field) => factSet(before, field) !== factSet(after, field));
  return {
    classification: 'substantive_change',
    changedSignals: changedSignals.length ? changedSignals : ['content'],
    comparedDocumentCount: Math.min(before.length, after.length)
  };
}

async function fetchPolicyDocument(item, fetchImpl, timeoutMs) {
  const sourceUrl = String(item?.url || '').trim();
  if (!isOfficialUrl(sourceUrl)) return failedDocument(item, 'rejected', 'POLICY_SOURCE_NOT_OFFICIAL');
  try {
    let requestUrl = sourceUrl;
    let response;
    for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
      response = await fetchImpl(new URL(requestUrl), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
          'User-Agent': 'ZhanglingPolicyEvidence/1.0'
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get('location');
      if (!location) return failedDocument(item, 'failed', 'POLICY_SOURCE_REDIRECT_INVALID');
      const redirectedUrl = new URL(location, requestUrl).toString();
      if (!isOfficialUrl(redirectedUrl)) {
        return failedDocument(item, 'rejected', 'POLICY_SOURCE_REDIRECT_NOT_OFFICIAL');
      }
      requestUrl = redirectedUrl;
      response = undefined;
    }
    if (!response) return failedDocument(item, 'failed', 'POLICY_SOURCE_REDIRECT_LIMIT');
    const finalUrl = response.url || requestUrl;
    if (!isOfficialUrl(finalUrl)) {
      return failedDocument(item, 'rejected', 'POLICY_SOURCE_REDIRECT_NOT_OFFICIAL');
    }
    if (!response.ok) return failedDocument(item, 'failed', `POLICY_SOURCE_HTTP_${response.status}`);
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (contentType && !TEXT_CONTENT_TYPES.some((value) => contentType.includes(value))) {
      return failedDocument(item, 'unsupported', 'POLICY_SOURCE_CONTENT_TYPE_UNSUPPORTED', { finalUrl, contentType });
    }
    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > MAX_RESPONSE_CHARS) {
      return failedDocument(item, 'failed', 'POLICY_SOURCE_TOO_LARGE', { finalUrl, contentType });
    }
    const body = await response.text();
    if (body.length > MAX_RESPONSE_CHARS) {
      return failedDocument(item, 'failed', 'POLICY_SOURCE_TOO_LARGE', { finalUrl, contentType });
    }
    const text = extractPolicyText(body, contentType);
    if (!text) return failedDocument(item, 'failed', 'POLICY_SOURCE_TEXT_EMPTY', { finalUrl, contentType });
    return {
      sourceUrl,
      finalUrl,
      status: 'fetched',
      errorCode: '',
      contentType: contentType || 'text/html',
      contentHash: contentHash(text),
      excerpt: text.slice(0, MAX_EXCERPT_CHARS),
      extractedFacts: extractFacts(text),
      fetchedAt: new Date().toISOString()
    };
  } catch (error) {
    const code = /abort|timeout/i.test(String(error?.name || error?.message || ''))
      ? 'POLICY_SOURCE_TIMEOUT'
      : 'POLICY_SOURCE_FETCH_FAILED';
    return failedDocument(item, 'failed', code);
  }
}

function extractPolicyText(body, contentType) {
  if (contentType.includes('text/plain')) return cleanText(body);
  let html = String(body || '');
  html = html.replace(/<(script|style|noscript|svg|canvas|iframe|form|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const primary = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1]
    || html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]
    || html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1]
    || html;
  return cleanText(primary.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/p\s*>/gi, '\n').replace(/<[^>]+>/g, ' '));
}

function cleanText(value) {
  return stripControlCharacters(decodeEntities(String(value || '')))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stripControlCharacters(value) {
  return [...value].filter((character) => {
    const code = character.codePointAt(0);
    return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
  }).join('');
}

function decodeEntities(value) {
  return value
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

function contentHash(text) {
  const normalized = String(text || '').normalize('NFKC').toLowerCase()
    .replace(/[-−]/g, '负号')
    .replace(/[\s\p{P}]+/gu, '');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function extractFacts(text) {
  const normalized = String(text || '').normalize('NFKC');
  const dates = matches(normalized, /(?:\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/g);
  const amounts = matches(normalized, /\d[\d,.]*\s*(?:亿元|万元|元|%)/g);
  const deadlines = [...normalized.matchAll(/(?:期限|截至|截止|申报)[^。；，,]{0,20}?(\d+\s*(?:个工作日|工作日|日|天))/g)]
    .map((match) => canonicalFact(match[1]));
  const fixedScopes = ['小规模纳税人', '一般纳税人', '个体工商户', '企业所得税纳税人', '增值税纳税人']
    .filter((value) => normalized.includes(value));
  const regions = REGION_NAMES.filter((value) => normalized.includes(value));
  return {
    dates: uniqueSorted(dates),
    amounts: uniqueSorted(amounts),
    deadlines: uniqueSorted(deadlines),
    scopeTerms: [...new Set([...fixedScopes, ...regions])]
  };
}

function matches(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => canonicalFact(match[0]));
}

function canonicalFact(value) {
  return String(value || '').replace(/\s+/g, '');
}

function fetchedDocuments(documents) {
  return (Array.isArray(documents) ? documents : []).filter((item) => item?.status === 'fetched' && item.contentHash);
}

function documentSetHash(documents) {
  return crypto.createHash('sha256').update(JSON.stringify(
    documents.map((item) => item.contentHash).sort()
  )).digest('hex');
}

function factSet(documents, field) {
  return JSON.stringify(uniqueSorted(documents.flatMap((item) => item.extractedFacts?.[field] || [])));
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((left, right) => left.localeCompare(right, 'zh-CN'));
}

function failedDocument(item, status, errorCode, extra = {}) {
  return {
    sourceUrl: String(item?.url || '').trim(),
    finalUrl: extra.finalUrl || '',
    status,
    errorCode,
    contentType: extra.contentType || '',
    contentHash: '',
    excerpt: '',
    extractedFacts: { dates: [], amounts: [], deadlines: [], scopeTerms: [] },
    fetchedAt: new Date().toISOString()
  };
}

function isOfficialUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (host === 'gov.cn' || host.endsWith('.gov.cn'));
  } catch {
    return false;
  }
}
