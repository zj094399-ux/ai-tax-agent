import { createHash, randomUUID as createRandomUUID } from 'node:crypto';
import { readFile as readFileFromDisk } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { runGovernedWebSearch } from '../server/integrations/search-service.js';
import {
  sanitizeSearchIntegrationError
} from '../server/integrations/search-governance.js';
import { probeModelGateway } from '../server/model-gateway/index.js';
import { createTencentCloudOcrAdapter } from '../server/providers/tencent-cloud-ocr-adapter.js';

const LIVE_ACK = 'ALLOW_REAL_T78_VALIDATION';
const PUBLIC_POLICY_QUERIES = Object.freeze([
  'site:chinatax.gov.cn 小微企业 增值税 优惠政策',
  'site:gov.cn 小微企业 税费 优惠政策',
  'site:mof.gov.cn 小微企业 增值税 政策'
]);
const MIME_TYPES = Object.freeze({
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.pdf': 'application/pdf',
  '.png': 'image/png'
});

export function parseT78ValidationArgs(argv = []) {
  let ocrFile = '';
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index] || '').trim();
    if (token === '--ocr-file') {
      ocrFile = String(argv[index + 1] || '').trim();
      index += 1;
      continue;
    }
    throw validationError('T78_LIVE_VALIDATION_INVALID_ARGUMENT');
  }
  if (!ocrFile || !MIME_TYPES[extname(ocrFile).toLowerCase()]) {
    throw validationError('T78_LIVE_VALIDATION_INVALID_ARGUMENT');
  }
  return { ocrFile };
}

export async function runT78LiveValidation({
  env = process.env,
  argv,
  ocrFile,
  readFile = readFileFromDisk,
  modelProbe = probeModelGateway,
  searchRunner = runGovernedWebSearch,
  ocrFactory = createTencentCloudOcrAdapter,
  now = () => new Date(),
  randomUUID = createRandomUUID
} = {}) {
  if (String(env[LIVE_ACK] || '').trim().toLowerCase() !== 'true') {
    throw validationError('T78_LIVE_VALIDATION_NOT_ALLOWED');
  }
  const fixturePath = resolve(
    String(ocrFile || parseT78ValidationArgs(argv || []).ocrFile)
  );
  const mimeType = MIME_TYPES[extname(fixturePath).toLowerCase()];
  if (!mimeType) throw validationError('T78_LIVE_VALIDATION_INVALID_ARGUMENT');
  const fixture = await readFile(fixturePath);
  if (!Buffer.isBuffer(fixture) || fixture.byteLength === 0) {
    throw validationError('T78_LIVE_VALIDATION_OCR_FIXTURE_INVALID');
  }

  const startedAt = now().toISOString();
  const modelStartedAt = Date.now();
  const model = await captureProviderFailure(
    () => modelProbe({ env }),
    (error) => ({
      ok: false,
      provider: 'deepseek',
      model: env.DEEPSEEK_MODEL,
      error: safeErrorCode(error?.code, 'MODEL_PROVIDER_UNAVAILABLE')
    })
  );
  const searchStartedAt = Date.now();
  const search = await probeTrustedPolicySearch(searchRunner, env);
  const ocrStartedAt = Date.now();
  const ocr = await captureProviderFailure(
    () => ocrFactory({ env }).recognize({
      mimeType,
      contentBase64: fixture.toString('base64')
    }),
    (error) => ({
      ok: false,
      status: 'provider_error',
      provider: 'tencent_cloud_ocr',
      errorCode: safeErrorCode(error?.code, 'OCR_PROVIDER_UNAVAILABLE')
    })
  );

  const providers = {
    deepseek: sanitizeModelResult(model, Date.now() - modelStartedAt),
    search: sanitizeSearchResult(search, Date.now() - searchStartedAt),
    ocr: sanitizeOcrResult(ocr, Date.now() - ocrStartedAt, fixture)
  };
  const ok = Object.values(providers).every((item) => item.ok);
  return {
    ok,
    evidenceId: `t78-live-${randomUUID()}`,
    startedAt,
    finishedAt: now().toISOString(),
    providers
  };
}

export function createT78FailureDiagnostic(result) {
  const providers = result?.providers && typeof result.providers === 'object'
    ? result.providers
    : {};
  return {
    ok: false,
    evidenceId: safeText(result?.evidenceId, 80) || null,
    providers: Object.fromEntries(
      ['deepseek', 'search', 'ocr'].map((name) => {
        const value = providers[name] || {};
        return [name, {
          ok: Boolean(value.ok),
          provider: safeText(
            typeof value.provider === 'object' ? value.provider?.type : value.provider,
            80
          ) || null,
          error: value.ok ? null : safeErrorCode(
            value.error,
            `${name.toUpperCase()}_PROVIDER_FAILED`
          )
        }];
      })
    )
  };
}

async function captureProviderFailure(operation, fallback) {
  try {
    return await operation();
  } catch (error) {
    return fallback(error);
  }
}

async function probeTrustedPolicySearch(searchRunner, env) {
  let lastResult = null;
  for (const query of PUBLIC_POLICY_QUERIES) {
    const result = await captureProviderFailure(
      () => searchRunner(query, {
        env,
        settings: {},
        allowUnverified: true
      }),
      (error) => ({
        ok: false,
        provider: { type: 'bocha', name: '博查搜索' },
        items: [],
        error: safeErrorCode(error?.code, 'SEARCH_PROVIDER_UNAVAILABLE')
      })
    );
    lastResult = result;
    if (Array.isArray(result?.items) && result.items.length > 0) return result;
  }
  return lastResult || {
    ok: false,
    provider: { type: 'bocha', name: '博查搜索' },
    items: [],
    error: 'SEARCH_PROVIDER_NO_OFFICIAL_RESULTS'
  };
}

function sanitizeModelResult(result, measuredLatencyMs) {
  return {
    ok: Boolean(result?.ok),
    provider: safeText(result?.provider, 40),
    model: safeText(result?.model, 80),
    latencyMs: finiteLatency(result?.latencyMs, measuredLatencyMs),
    error: result?.ok ? null : safeErrorCode(result?.error, 'MODEL_PROVIDER_FAILED'),
    usage: sanitizeUsage(result?.usage)
  };
}

function sanitizeSearchResult(result, latencyMs) {
  const sources = (Array.isArray(result?.items) ? result.items : [])
    .slice(0, 5)
    .map((item) => ({
      title: safeText(item?.title, 160),
      host: safeHost(item?.url),
      publishedAt: safeText(item?.publishedAt, 40) || null
    }))
    .filter((item) => item.title && item.host);
  const error = sanitizeSearchIntegrationError(result?.error);
  return {
    ok: sources.length > 0,
    provider: safeText(result?.provider, 80),
    latencyMs: finiteLatency(latencyMs, 0),
    sourceCount: sources.length,
    sources,
    error: sources.length > 0 ? null : (error.code || 'SEARCH_PROVIDER_NO_OFFICIAL_RESULTS')
  };
}

function sanitizeOcrResult(result, latencyMs, fixture) {
  const status = safeText(result?.status, 40);
  return {
    ok: Boolean(result?.ok && status === 'needs_review'),
    provider: safeText(result?.provider, 80),
    latencyMs: finiteLatency(latencyMs, 0),
    status,
    reviewRequired: status === 'needs_review' || status === 'needs_manual_review',
    fieldCount: Object.keys(result?.extractedFields || {}).length,
    providerRequestId: safeText(result?.providerRequestId, 160),
    fixtureSha256: createHash('sha256').update(fixture).digest('hex'),
    error: result?.ok ? null : safeErrorCode(result?.errorCode, 'OCR_PROVIDER_FAILED')
  };
}

function sanitizeUsage(value) {
  if (!value || typeof value !== 'object') return null;
  const prompt = nonNegativeInteger(value.prompt_tokens ?? value.promptTokens);
  const completion = nonNegativeInteger(value.completion_tokens ?? value.completionTokens);
  const total = nonNegativeInteger(value.total_tokens ?? value.totalTokens);
  if (prompt === null || completion === null || total === null) return null;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total };
}

function safeHost(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' ? url.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

function safeErrorCode(value, fallback) {
  const code = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return code.slice(0, 80) || fallback;
}

function safeText(value, maxLength) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function finiteLatency(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : Math.max(0, fallback);
}

function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
}

function validationError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function isCliEntryPoint(metaUrl, entryArg) {
  if (!entryArg) return false;
  return metaUrl === pathToFileURL(entryArg).href;
}

if (isCliEntryPoint(import.meta.url, process.argv[1])) {
  try {
    const result = await runT78LiveValidation({ argv: process.argv.slice(2) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) {
      process.stderr.write(`${JSON.stringify(createT78FailureDiagnostic(result))}\n`);
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      error: safeErrorCode(error?.code, 'T78_LIVE_VALIDATION_FAILED')
    })}\n`);
    process.exitCode = 1;
  }
}
