import { createHash, createHmac } from 'node:crypto';

const ACTION = 'VatInvoiceOCR';
const API_VERSION = '2018-11-19';
const DEFAULT_ENDPOINT = 'ocr.tencentcloudapi.com';
const DEFAULT_REGION = 'ap-guangzhou';
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const PROVIDER = 'tencent_cloud_ocr';
const SERVICE = 'ocr';

export function createTencentCloudOcrAdapter({
  env = process.env,
  fetchImpl = fetch,
  now = () => new Date()
} = {}) {
  const secretId = String(
    env.TENCENT_OCR_SECRET_ID || env.TENCENTCLOUD_SECRET_ID || ''
  ).trim();
  const secretKey = String(
    env.TENCENT_OCR_SECRET_KEY || env.TENCENTCLOUD_SECRET_KEY || ''
  ).trim();
  if (!secretId || !secretKey) throw codedError('TENCENT_OCR_CONFIGURATION_INCOMPLETE');
  const endpoint = String(env.TENCENT_OCR_ENDPOINT || DEFAULT_ENDPOINT).trim().toLowerCase();
  if (endpoint !== DEFAULT_ENDPOINT) throw codedError('TENCENT_OCR_ENDPOINT_INVALID');
  const region = String(env.TENCENT_OCR_REGION || DEFAULT_REGION).trim() || DEFAULT_REGION;

  return {
    async recognize(input = {}) {
      const contentBase64 = normalizeBase64(input.contentBase64);
      if (!contentBase64) {
        return manualResult('OCR_INPUT_CONTENT_REQUIRED', false);
      }
      if (!['image/jpeg', 'image/png', 'application/pdf'].includes(
        String(input.mimeType || '').toLowerCase()
      )) {
        return manualResult('OCR_INPUT_TYPE_NOT_SUPPORTED', false);
      }
      try {
        const body = JSON.stringify({ ImageBase64: contentBase64 });
        const timestamp = Math.floor(now().getTime() / 1000);
        const response = await fetchImpl(`https://${endpoint}/`, {
          method: 'POST',
          headers: buildTencentHeaders({
            action: ACTION,
            body,
            endpoint,
            region,
            secretId,
            secretKey,
            timestamp
          }),
          body,
          signal: input.signal
        });
        const raw = await safeJson(response);
        const providerError = raw?.Response?.Error || raw?.Error;
        if (!response?.ok || providerError) {
          throw providerRequestError(
            providerError?.Code || `HTTP_${Number(response?.status) || 500}`,
            Number(response?.status) || 500
          );
        }
        return normalizeVatInvoiceResult(raw);
      } catch (error) {
        const code = String(error?.code || error?.Code || '');
        if (isRateLimited(code) || Number(error?.status) === 429) {
          const retryable = codedError('OCR_PROVIDER_RATE_LIMITED');
          retryable.status = 429;
          throw retryable;
        }
        if (isCredentialFailure(code)) {
          return manualResult('OCR_PROVIDER_CREDENTIALS_INVALID', true);
        }
        if (isQuotaFailure(code)) {
          return manualResult('OCR_PROVIDER_QUOTA_EXHAUSTED', true);
        }
        if (isUnsupportedOrUnreadable(code)) {
          return manualResult('OCR_PROVIDER_DOCUMENT_UNREADABLE', true);
        }
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
        throw codedError('OCR_PROVIDER_REQUEST_FAILED');
      }
    }
  };
}

function buildTencentHeaders({
  action,
  body,
  endpoint,
  region,
  secretId,
  secretKey,
  timestamp
}) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = 'application/json; charset=utf-8';
  const canonicalHeaders = [
    `content-type:${contentType}`,
    `host:${endpoint}`,
    `x-tc-action:${action.toLowerCase()}`
  ].join('\n') + '\n';
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    sha256(body)
  ].join('\n');
  const credentialScope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    timestamp,
    credentialScope,
    sha256(canonicalRequest)
  ].join('\n');
  const secretDate = hmac(`TC3${secretKey}`, date);
  const secretService = hmac(secretDate, SERVICE);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = hmac(secretSigning, stringToSign, 'hex');
  return {
    Authorization: [
      `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}`,
      `SignedHeaders=${signedHeaders}`,
      `Signature=${signature}`
    ].join(', '),
    'Content-Type': contentType,
    Host: endpoint,
    'X-TC-Action': action,
    'X-TC-Region': region,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Version': API_VERSION
  };
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key, value, encoding) {
  return createHmac('sha256', key).update(value).digest(encoding);
}

async function safeJson(response) {
  try {
    return await response.json();
  } catch {
    throw providerRequestError(`HTTP_${Number(response?.status) || 500}`, response?.status);
  }
}

function providerRequestError(code, status) {
  const error = codedError(String(code || 'OCR_PROVIDER_REQUEST_FAILED').slice(0, 160));
  error.status = Number(status) || 500;
  return error;
}

function normalizeVatInvoiceResult(value = {}) {
  const response = value?.Response && typeof value.Response === 'object'
    ? value.Response
    : value;
  const fields = new Map(
    (Array.isArray(response?.VatInvoiceInfos) ? response.VatInvoiceInfos : [])
      .map((item) => [String(item?.Name || '').trim(), String(item?.Value || '').trim()])
      .filter(([name]) => name)
  );
  const amountCents = moneyToCents(firstField(fields, ['合计金额', '金额']));
  const taxAmountCents = moneyToCents(firstField(fields, ['合计税额', '税额']));
  const totalAmountCents = moneyToCents(firstField(fields, [
    '价税合计(小写)',
    '价税合计（小写）',
    '价税合计'
  ]));
  const extractedFields = compactObject({
    invoiceCode: firstField(fields, ['发票代码', '打印发票代码']),
    invoiceNumber: firstField(fields, ['发票号码', '打印发票号码']),
    invoiceDate: normalizeInvoiceDate(firstField(fields, ['开票日期'])),
    purchaserName: firstField(fields, ['购买方名称']),
    purchaserTaxId: firstField(fields, ['购买方识别号', '购买方纳税人识别号']),
    sellerName: firstField(fields, ['销售方名称']),
    sellerTaxId: firstField(fields, ['销售方识别号', '销售方纳税人识别号']),
    amountCents,
    taxAmountCents,
    totalAmountCents
  });
  const lineItems = (Array.isArray(response?.Items) ? response.Items : [])
    .slice(0, 50)
    .map((item) => compactObject({
      name: String(item?.Name || '').trim(),
      specification: String(item?.Spec || '').trim(),
      unit: String(item?.Unit || '').trim(),
      quantity: String(item?.Quantity || '').trim(),
      unitPrice: String(item?.UnitPrice || '').trim(),
      amountCents: moneyToCents(item?.AmountWithoutTax),
      taxRate: String(item?.TaxRate || '').trim(),
      taxAmountCents: moneyToCents(item?.TaxAmount)
    }));
  const keyFieldsPresent = Boolean(
    extractedFields.invoiceNumber
    && extractedFields.invoiceDate
    && (
      Number.isInteger(extractedFields.totalAmountCents)
      || Number.isInteger(extractedFields.amountCents)
    )
  );
  return {
    ok: true,
    status: 'needs_review',
    provider: PROVIDER,
    externalApiCalled: true,
    confidenceBasisPoints: keyFieldsPresent ? 8000 : 0,
    extractedFields,
    lineItems,
    providerRequestId: String(response?.RequestId || '').slice(0, 160)
  };
}

function manualResult(errorCode, externalApiCalled) {
  return {
    ok: false,
    status: 'needs_manual_review',
    provider: PROVIDER,
    externalApiCalled,
    errorCode
  };
}

function normalizeBase64(value) {
  const text = String(value || '').trim().replace(/^data:[^;]+;base64,/, '');
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return '';
  try {
    return Buffer.from(text, 'base64').byteLength <= MAX_FILE_BYTES ? text : '';
  } catch {
    return '';
  }
}

function firstField(fields, names) {
  for (const name of names) {
    const value = fields.get(name);
    if (value) return value;
  }
  return '';
}

function moneyToCents(value) {
  const normalized = String(value || '')
    .replace(/[￥¥,\s]/g, '')
    .replace(/[^\d.-]/g, '');
  if (!normalized) return undefined;
  const number = Number(normalized);
  if (!Number.isFinite(number) || number < 0) return undefined;
  return Math.round(number * 100);
}

function normalizeInvoiceDate(value) {
  const matched = String(value || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (!matched) return String(value || '').trim();
  return `${matched[1]}-${matched[2].padStart(2, '0')}-${matched[3].padStart(2, '0')}`;
}

function compactObject(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => (
    item !== '' && item !== undefined && item !== null
  )));
}

function isCredentialFailure(code) {
  return /AuthFailure|InvalidCredential|InvalidSecretId|SignatureFailure/i.test(code);
}

function isQuotaFailure(code) {
  return /Arrears|Balance|Insufficient|QuotaExhausted|ResourceInsufficient/i.test(code);
}

function isRateLimited(code) {
  return /RequestLimitExceeded|LimitExceeded|Throttl/i.test(code);
}

function isUnsupportedOrUnreadable(code) {
  return /FailedOperation|InvalidParameter|Image|File|NoInvoice/i.test(code);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
