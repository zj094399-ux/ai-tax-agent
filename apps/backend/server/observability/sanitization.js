const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const OPERATIONAL_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

const RAW_CONTENT_KEYS = new Set([
  'requestbody',
  'responsebody',
  'requestpayload',
  'responsepayload',
  'providerresponse',
  'rawresponse',
  'rawpayload',
  'payload',
  'response',
  'filecontent',
  'filebytes',
  'attachmentcontent',
  'documentcontent'
]);
const CREDENTIAL_KEY_PATTERN = /password|passphrase|secret|token|apikey|credential|cookie|authorization|certificate|privatekey/i;
const PHONE_KEY_PATTERN = /phone|mobile|telephone/i;
const EMAIL_KEY_PATTERN = /email/i;
const TAX_ID_KEY_PATTERN = /taxpayer(?:identifier|id)?|taxid|unifiedsocialcreditcode/i;
const BANK_ACCOUNT_KEY_PATTERN = /bankaccount|accountnumber|bankcard/i;
const IDENTITY_KEY_PATTERN = /identitycard|idcard|identitynumber/i;

export function normalizeCorrelationId(value) {
  const text = String(value ?? '').trim();
  return CORRELATION_ID_PATTERN.test(text) ? text : '';
}

export function normalizeOperationalLabel(value, fallback = '') {
  const text = String(value ?? '').trim();
  return OPERATIONAL_LABEL_PATTERN.test(text) ? text : fallback;
}

export function normalizedTelemetryContext(fields = {}, env = process.env) {
  const actorUserId = normalizeCorrelationId(fields.actorUserId || fields.userId);
  return {
    requestId: normalizeCorrelationId(fields.requestId),
    traceId: normalizeCorrelationId(fields.traceId),
    taskId: normalizeCorrelationId(fields.taskId),
    auditId: normalizeCorrelationId(fields.auditId),
    organizationId: normalizeCorrelationId(fields.organizationId),
    enterpriseId: normalizeCorrelationId(fields.enterpriseId),
    actorUserId,
    responsibleUserId: normalizeCorrelationId(fields.responsibleUserId),
    release: normalizeOperationalLabel(
      fields.release || env.RELEASE_TAG || env.APP_RELEASE || env.GIT_SHA
    ),
    environment: normalizeOperationalLabel(
      fields.environment || env.ZHANGLING_DEPLOYMENT_TARGET || env.NODE_ENV
    )
  };
}

export function sanitizeTelemetryValue(value) {
  const serialized = JSON.stringify(value, (key, item) => {
    const placeholder = placeholderForKey(key);
    if (placeholder) return placeholder;
    return typeof item === 'string' ? sanitizeTelemetryText(item) : item;
  });
  return serialized === undefined ? null : JSON.parse(serialized);
}

export function sanitizeTelemetryText(value) {
  return String(value ?? '')
    .replace(
      /\b(request[_-]?body|response[_-]?body|request[_-]?payload|response[_-]?payload|provider[_-]?response|raw[_-]?response|raw[_-]?payload|payload|response|file[_-]?(?:content|bytes)|attachment[_-]?content|document[_-]?content)\b["']?\s*[:=]\s*[\s\S]*/gi,
      '$1=[redacted-content]'
    )
    .replace(/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/gi, '[redacted-private-key]')
    .replace(
      /\b(password|passphrase|client[_-]?secret|secret|token|api[_-]?key|credential|cookie|authorization|certificate|private[_-]?key)\b["']?\s*[:=]\s*["']?[^"',\s;}\]]+/gi,
      '$1=[redacted]'
    )
    .replace(/Bearer\s+(?!\[redacted\])[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, '[redacted-phone]')
    .replace(
      /(?<![0-9A-Z])(?=[0-9A-Z]{18}(?![0-9A-Z]))(?=[0-9A-Z]*[A-Z])[0-9A-HJ-NPQRTUWXY]{18}(?![0-9A-Z])/gi,
      '[redacted-tax-id]'
    )
    .replace(/(?<!\d)\d{15}(?!\d)/g, '[redacted-tax-id]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[redacted-id]')
    .replace(/(?<!\d)0\d{2,3}[-\s]?\d{7,8}(?!\d)/g, '[redacted-phone]')
    .replace(/(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)/g, '[redacted-bank-account]');
}

function placeholderForKey(key) {
  if (!key) return '';
  const normalizedKey = String(key).replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (RAW_CONTENT_KEYS.has(normalizedKey)) return '[redacted-content]';
  if (CREDENTIAL_KEY_PATTERN.test(normalizedKey)) return '[redacted]';
  if (PHONE_KEY_PATTERN.test(normalizedKey)) return '[redacted-phone]';
  if (EMAIL_KEY_PATTERN.test(normalizedKey)) return '[redacted-email]';
  if (TAX_ID_KEY_PATTERN.test(normalizedKey)) return '[redacted-tax-id]';
  if (BANK_ACCOUNT_KEY_PATTERN.test(normalizedKey)) return '[redacted-bank-account]';
  if (IDENTITY_KEY_PATTERN.test(normalizedKey)) return '[redacted-id]';
  return '';
}
