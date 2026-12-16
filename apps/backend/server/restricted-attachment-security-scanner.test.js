import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  createAttachmentSecurityScanner,
  getAttachmentSecurityScannerStatus
} from './providers/attachment-security-scanner.js';
import { createRestrictedAttachmentScannerAdapter } from './providers/restricted-attachment-scanner-adapter.js';

const env = {
  NODE_ENV: 'production',
  ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
  ATTACHMENT_SECURITY_SCAN_PROVIDER: 'restricted_file',
  ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'true',
  ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID: 'restricted-file-v1'
};

test('restricted file scanner is an explicit production-ready zero-cost profile', async () => {
  const adapter = createRestrictedAttachmentScannerAdapter();
  const status = getAttachmentSecurityScannerStatus(env, { restricted_file: adapter });
  assert.equal(status.ready, true);
  assert.equal(status.productionReady, true);
  assert.equal(status.reason, 'ATTACHMENT_SECURITY_SCAN_READY');

  const scanner = createAttachmentSecurityScanner({
    env,
    adapters: { restricted_file: adapter }
  });
  const buffer = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
  const evidence = await scanner.scan({
    buffer,
    contentSha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    mimeType: 'application/pdf'
  });
  assert.equal(evidence.provider, 'restricted_file');
  assert.equal(evidence.verdict, 'clean');
  assert.equal(evidence.ruleVersion, 'restricted-file-v1');
});

test('restricted file scanner blocks malware marker and active PDF actions', async () => {
  const adapter = createRestrictedAttachmentScannerAdapter();
  const cases = [
    Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'),
    Buffer.from('%PDF-1.4\n/OpenAction 2 0 R\n/JavaScript (unsafe)\n%%EOF'),
    Buffer.from('%PDF-1.4\n/EmbeddedFile 2 0 R\n%%EOF')
  ];
  for (const buffer of cases) {
    const result = await adapter.scan({
      buffer,
      contentSha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      mimeType: 'application/pdf'
    });
    assert.equal(result.verdict, 'malicious');
  }
});
