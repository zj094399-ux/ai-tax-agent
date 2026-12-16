const EICAR_MARKER = 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE';
const PDF_ACTIVE_CONTENT_PATTERNS = Object.freeze([
  /\/JavaScript\b/i,
  /\/JS\b/i,
  /\/Launch\b/i,
  /\/OpenAction\b/i,
  /\/EmbeddedFile\b/i,
  /\/RichMedia\b/i
]);

export function createRestrictedAttachmentScannerAdapter() {
  return Object.freeze({
    async scan({ buffer, mimeType }) {
      if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw codedError('ATTACHMENT_SECURITY_SCAN_INPUT_INVALID');
      }
      const text = buffer.toString('latin1');
      const unsafe = text.includes(EICAR_MARKER)
        || (mimeType === 'application/pdf'
          && PDF_ACTIVE_CONTENT_PATTERNS.some((pattern) => pattern.test(text)));
      return {
        verdict: unsafe ? 'malicious' : 'clean',
        scannedBytes: buffer.length,
        engineVersion: 'zhangling-restricted-inspection-1',
        signatureVersion: '2026-08-09',
        ruleVersion: 'restricted-file-v1'
      };
    }
  });
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
