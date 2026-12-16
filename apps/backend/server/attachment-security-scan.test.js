import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { saveChatAttachment } from './attachments/chat-attachment-service.js';
import {
  createAttachmentSecurityScanner,
  getAttachmentSecurityScannerStatus
} from './providers/attachment-security-scanner.js';

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const CONTENT_SHA256 = crypto.createHash('sha256').update(PNG_BYTES).digest('hex');

test('external attachment storage scans every byte before persistence and records bounded evidence', async () => {
  const order = [];
  let scannerInput = null;
  const securityScanner = createAttachmentSecurityScanner({
    env: scannerEnvironment(),
    adapters: {
      fixture_scanner: {
        async scan(input) {
          order.push('scan');
          scannerInput = input;
          return {
            verdict: 'clean',
            scannedBytes: input.buffer.length,
            engineVersion: 'fixture-1.0',
            signatureVersion: 'signatures-20260729',
            ruleVersion: 'attachment-v1'
          };
        }
      }
    }
  });
  const storageProvider = externalStorageProvider({
    async put(input) {
      order.push('put');
      return { storageKey: input.storageKey, etag: 'fixture-etag' };
    }
  });

  const attachment = await saveChatAttachment(scope(), attachmentPayload(), {
    storageProvider,
    securityScanner,
    environment: scannerEnvironment()
  });

  assert.deepEqual(order, ['scan', 'put']);
  assert.equal(scannerInput.contentSha256, CONTENT_SHA256);
  assert.equal(scannerInput.mimeType, 'image/png');
  assert.equal(scannerInput.buffer.equals(PNG_BYTES), true);
  assert.equal('name' in scannerInput, false);
  assert.equal(attachment.securityScan.verdict, 'clean');
  assert.equal(attachment.securityScan.contentSha256, CONTENT_SHA256);
  assert.equal(attachment.securityScan.scannedBytes, PNG_BYTES.length);
  assert.equal(attachment.securityScan.engineVersion, 'fixture-1.0');
});

test('malicious attachment is rejected before object storage is called', async () => {
  let storageCalls = 0;
  const securityScanner = createAttachmentSecurityScanner({
    env: scannerEnvironment(),
    adapters: {
      fixture_scanner: {
        async scan({ buffer }) {
          return {
            verdict: 'malicious',
            scannedBytes: buffer.length,
            engineVersion: 'fixture-1.0',
            signatureVersion: 'signatures-20260729'
          };
        }
      }
    }
  });

  await assert.rejects(
    saveChatAttachment(scope(), attachmentPayload(), {
      storageProvider: externalStorageProvider({
        async put() {
          storageCalls += 1;
          return {};
        }
      }),
      securityScanner,
      environment: scannerEnvironment()
    }),
    { code: 'ATTACHMENT_SECURITY_SCAN_MALICIOUS' }
  );
  assert.equal(storageCalls, 0);
});

test('security scanner timeout fails closed before persistence', async () => {
  let storageCalls = 0;
  const securityScanner = createAttachmentSecurityScanner({
    env: scannerEnvironment({ ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS: '10' }),
    adapters: {
      fixture_scanner: {
        scan({ signal }) {
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => {
              const error = new Error('scanner timeout contained confidential provider details');
              error.name = 'AbortError';
              reject(error);
            }, { once: true });
          });
        }
      }
    }
  });

  await assert.rejects(
    saveChatAttachment(scope(), attachmentPayload(), {
      storageProvider: externalStorageProvider({
        async put() {
          storageCalls += 1;
          return {};
        }
      }),
      securityScanner,
      environment: scannerEnvironment()
    }),
    { code: 'ATTACHMENT_SECURITY_SCAN_PROVIDER_TIMEOUT' }
  );
  assert.equal(storageCalls, 0);
});

test('attachment persistence independently rejects forged scanner evidence', async () => {
  for (const evidence of [
    {
      provider: 'fixture_scanner',
      verdict: 'malicious',
      contentSha256: CONTENT_SHA256,
      scannedBytes: PNG_BYTES.length,
      engineVersion: 'fixture-1.0',
      signatureVersion: 'signatures-20260729',
      scannedAt: new Date().toISOString()
    },
    {
      provider: 'fixture_scanner',
      verdict: 'clean',
      contentSha256: '0'.repeat(64),
      scannedBytes: PNG_BYTES.length,
      engineVersion: 'fixture-1.0',
      signatureVersion: 'signatures-20260729',
      scannedAt: new Date().toISOString()
    }
  ]) {
    let storageCalls = 0;
    await assert.rejects(
      saveChatAttachment(scope(), attachmentPayload(), {
        storageProvider: externalStorageProvider({
          async put() {
            storageCalls += 1;
            return {};
          }
        }),
        securityScanner: {
          async scan() {
            return evidence;
          }
        },
        environment: scannerEnvironment()
      }),
      { code: 'ATTACHMENT_SECURITY_SCAN_EVIDENCE_INVALID' }
    );
    assert.equal(storageCalls, 0);
  }
});

test('external storage with no configured scanner fails closed and never persists bytes', async () => {
  let storageCalls = 0;
  await assert.rejects(
    saveChatAttachment(scope(), attachmentPayload(), {
      storageProvider: externalStorageProvider({
        async put() {
          storageCalls += 1;
          return {};
        }
      }),
      environment: {
        ATTACHMENT_SECURITY_SCAN_ENABLED: 'false',
        ATTACHMENT_SECURITY_SCAN_PROVIDER: 'disabled'
      }
    }),
    { code: 'ATTACHMENT_SECURITY_SCAN_NOT_CONFIGURED' }
  );
  assert.equal(storageCalls, 0);
});

test('production scanner remains unavailable without independent evidence', () => {
  const secret = 'fictional-scanner-provider-secret';
  const pending = getAttachmentSecurityScannerStatus(scannerEnvironment({
    NODE_ENV: 'production',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'false',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID: secret
  }), {
    fixture_scanner: { async scan() {} }
  });

  assert.equal(pending.configured, true);
  assert.equal(pending.ready, false);
  assert.equal(pending.reason, 'ATTACHMENT_SECURITY_SCAN_VALIDATION_REQUIRED');
  assert.equal(JSON.stringify(pending).includes(secret), false);
});

function scope() {
  return {
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a'
  };
}

function attachmentPayload() {
  return {
    name: '客户敏感资料.png',
    mimeType: 'image/png',
    contentBase64: PNG_BYTES.toString('base64')
  };
}

function scannerEnvironment(overrides = {}) {
  return {
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'fixture_scanner',
    ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS: '100',
    ATTACHMENT_SECURITY_SCAN_MAX_RETRIES: '0',
    ...overrides
  };
}

function externalStorageProvider(overrides = {}) {
  return {
    status: () => ({
      provider: 'cos',
      productionReady: false
    }),
    async put(input) {
      return { storageKey: input.storageKey };
    },
    async delete() {},
    ...overrides
  };
}
