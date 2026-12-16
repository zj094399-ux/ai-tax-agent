import crypto from 'node:crypto';
import { executeProviderOperation } from './external-provider-runtime.js';
import { validateClamAvScanEvidence } from './clamav-scan-evidence.js';
import { getClamAvEndpointIdentity } from './clamav-scanner-adapter.js';

const ALLOWED_VERDICTS = new Set(['clean', 'malicious']);
const SAFE_PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CLAMAV_EVIDENCE_PATTERN =
  /^clamav-probe-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function getAttachmentSecurityScannerStatus(
  env = process.env,
  adapters = {},
  { validationEvidence = null } = {}
) {
  const enabled = String(env.ATTACHMENT_SECURITY_SCAN_ENABLED || '').trim().toLowerCase() === 'true';
  const provider = String(env.ATTACHMENT_SECURITY_SCAN_PROVIDER || 'disabled').trim().toLowerCase();
  const adapter = adapters[provider];
  const providerValid = provider !== 'disabled' && SAFE_PROVIDER_PATTERN.test(provider);
  const configured = enabled && providerValid && typeof adapter?.scan === 'function';
  const validationRequired = isProductionAttachmentScan(env);
  const productionValidated = hasValidationEvidence(env, validationEvidence);
  const ready = configured && (!validationRequired || productionValidated);

  return {
    capability: 'attachment_security_scan',
    provider: providerValid ? provider : 'disabled',
    enabled,
    configured,
    productionReady: ready && productionValidated,
    ready,
    reason: !enabled
      ? 'ATTACHMENT_SECURITY_SCAN_DISABLED'
      : !providerValid
        ? 'ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID'
        : typeof adapter?.scan !== 'function'
          ? 'ATTACHMENT_SECURITY_SCAN_ADAPTER_NOT_CONFIGURED'
          : validationRequired && !productionValidated
            ? 'ATTACHMENT_SECURITY_SCAN_VALIDATION_REQUIRED'
            : 'ATTACHMENT_SECURITY_SCAN_READY'
  };
}

export function createAttachmentSecurityScanner({
  env = process.env,
  adapters = {},
  validationEvidence = null
} = {}) {
  const status = getAttachmentSecurityScannerStatus(env, adapters, { validationEvidence });
  const adapter = adapters[status.provider];

  return {
    status: () => status,
    async scan(input = {}) {
      if (!status.ready || typeof adapter?.scan !== 'function') {
        throw codedError(status.reason === 'ATTACHMENT_SECURITY_SCAN_VALIDATION_REQUIRED'
          ? 'ATTACHMENT_SECURITY_SCAN_VALIDATION_REQUIRED'
          : 'ATTACHMENT_SECURITY_SCAN_NOT_CONFIGURED');
      }
      const buffer = Buffer.isBuffer(input.buffer) ? input.buffer : null;
      const contentSha256 = String(input.contentSha256 || '').trim().toLowerCase();
      const mimeType = String(input.mimeType || '').trim().toLowerCase();
      if (!buffer?.length
        || !/^[a-f0-9]{64}$/.test(contentSha256)
        || !['application/pdf', 'image/png', 'image/jpeg'].includes(mimeType)) {
        throw codedError('ATTACHMENT_SECURITY_SCAN_INPUT_INVALID');
      }

      const result = await executeProviderOperation({
        errorNamespace: 'ATTACHMENT_SECURITY_SCAN_PROVIDER',
        provider: status.provider,
        operation: 'scan',
        timeoutMs: env.ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS || 10000,
        maxRetries: env.ATTACHMENT_SECURITY_SCAN_MAX_RETRIES || 0,
        invoke: ({ signal, attempt }) => adapter.scan({
          buffer,
          contentSha256,
          mimeType,
          signal,
          attempt
        }),
        validateResult: (value) => validScanResult(value, buffer.length)
      });
      if (!result.ok) throw codedError(result.errorCode);
      if (result.result.verdict === 'malicious') {
        throw codedError('ATTACHMENT_SECURITY_SCAN_MALICIOUS');
      }
      return safeScanEvidence({
        provider: status.provider,
        result: result.result,
        contentSha256,
        attemptCount: result.attemptCount
      });
    }
  };
}

export function isAttachmentSecurityScanRequired({
  env = process.env,
  storageProvider = null,
  securityScanner = null
} = {}) {
  if (securityScanner) return true;
  const provider = String(storageProvider?.status?.().provider
    || env.ATTACHMENT_STORAGE_PROVIDER
    || 'local_filesystem').trim().toLowerCase();
  return String(env.ATTACHMENT_SECURITY_SCAN_REQUIRED || '').trim().toLowerCase() === 'true'
    || String(env.REAL_ATTACHMENT_UPLOAD_ENABLED || '').trim().toLowerCase() === 'true'
    || isProductionAttachmentScan(env)
    || !['', 'local_filesystem'].includes(provider);
}

function validScanResult(value, expectedBytes) {
  return value
    && typeof value === 'object'
    && ALLOWED_VERDICTS.has(value.verdict)
    && Number.isSafeInteger(value.scannedBytes)
    && value.scannedBytes === expectedBytes
    && safeVersion(value.engineVersion)
    && safeVersion(value.signatureVersion);
}

function safeScanEvidence({ provider, result, contentSha256, attemptCount }) {
  return {
    provider,
    verdict: 'clean',
    contentSha256,
    scannedBytes: result.scannedBytes,
    engineVersion: safeVersion(result.engineVersion),
    signatureVersion: safeVersion(result.signatureVersion),
    ruleVersion: safeVersion(result.ruleVersion) || null,
    attemptCount: Number(attemptCount || 1),
    scannedAt: new Date().toISOString()
  };
}

function safeVersion(value) {
  const normalized = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_.:/-]/g, '_')
    .slice(0, 80);
  return normalized || '';
}

function isProductionAttachmentScan(env) {
  return String(env.NODE_ENV || '').trim().toLowerCase() === 'production'
    || String(env.APP_ENV || '').trim().toLowerCase() === 'production'
    || ['production', 'hongkong-gray', 'hk-gray'].includes(
      String(env.ZHANGLING_DEPLOYMENT_TARGET || '').trim().toLowerCase()
    );
}

function hasValidationEvidence(env, validationEvidence) {
  const evidenceId = String(
    env.ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID || ''
  ).trim();
  const provider = String(env.ATTACHMENT_SECURITY_SCAN_PROVIDER || '').trim().toLowerCase();
  const validated = String(env.ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED || '')
    .trim().toLowerCase() === 'true';
  if (validated && provider === 'restricted_file' && evidenceId === 'restricted-file-v1') {
    return true;
  }
  if (!validated
    || provider !== 'clamav'
    || !CLAMAV_EVIDENCE_PATTERN.test(evidenceId)
    || !validationEvidence) {
    return false;
  }
  try {
    const evidence = typeof validationEvidence === 'string'
      ? JSON.parse(validationEvidence)
      : validationEvidence;
    const result = validateClamAvScanEvidence(evidence, {
      expectedReleaseSha: String(env.T77_COMMIT_SHA || '').trim(),
      expectedWorkflowRunId: String(env.T77_WORKFLOW_RUN_ID || '').trim(),
      expectedWorkflowRunAttempt: env.T77_WORKFLOW_RUN_ATTEMPT,
      expectedEnvironment: String(env.T77_RELEASE_ENVIRONMENT || '').trim(),
      expectedTargetHostSha256: String(env.T77_EXPECTED_TARGET_HOST_SHA256 || '').trim(),
      expectedClamdHostSha256: crypto.createHash('sha256')
        .update(getClamAvEndpointIdentity(env))
        .digest('hex'),
      allowHistoricalReleaseEvidence: true
    });
    return result.evidenceId === evidenceId;
  } catch {
    return false;
  }
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
