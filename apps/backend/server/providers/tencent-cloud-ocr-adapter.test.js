import test from 'node:test';
import assert from 'node:assert/strict';
import { createTencentCloudOcrAdapter } from './tencent-cloud-ocr-adapter.js';

const env = {
  TENCENT_OCR_SECRET_ID: 'test-secret-id',
  TENCENT_OCR_SECRET_KEY: 'test-secret-key',
  TENCENT_OCR_REGION: 'ap-guangzhou'
};

test('Tencent OCR adapter sends invoice bytes server-side and returns a reviewable draft', async () => {
  let requestUrl;
  let requestOptions;
  const adapter = createTencentCloudOcrAdapter({
    env,
    now: () => new Date('2026-07-30T08:00:00.000Z'),
    async fetchImpl(url, options) {
      requestUrl = String(url);
      requestOptions = options;
      return {
        ok: true,
        async json() {
          return {
            Response: {
            VatInvoiceInfos: [
              { Name: '发票号码', Value: '044031900111' },
              { Name: '开票日期', Value: '2026年07月30日' },
              { Name: '购买方名称', Value: '杭州虚构科技有限公司' },
              { Name: '销售方名称', Value: '杭州示例服务有限公司' },
              { Name: '合计金额', Value: '100.00' },
              { Name: '合计税额', Value: '6.00' },
              { Name: '价税合计(小写)', Value: '106.00' }
            ],
            Items: [{
              Name: '信息技术服务',
              AmountWithoutTax: '100.00',
              TaxAmount: '6.00',
              TaxRate: '6%'
            }],
            RequestId: 'tencent-request-id'
            }
          };
        }
      };
    }
  });

  const result = await adapter.recognize({
    documentId: 'document_1',
    mimeType: 'image/jpeg',
    contentBase64: Buffer.from('fictional-invoice-image').toString('base64')
  });

  assert.equal(requestUrl, 'https://ocr.tencentcloudapi.com/');
  assert.equal(requestOptions.method, 'POST');
  assert.match(requestOptions.headers.Authorization, /^TC3-HMAC-SHA256 Credential=test-secret-id\//);
  assert.equal(requestOptions.headers['X-TC-Action'], 'VatInvoiceOCR');
  assert.equal(requestOptions.headers['X-TC-Region'], 'ap-guangzhou');
  assert.equal(requestOptions.headers['X-TC-Version'], '2018-11-19');
  assert.match(JSON.parse(requestOptions.body).ImageBase64, /^[A-Za-z0-9+/=]+$/);
  assert.equal(requestOptions.headers.Authorization.includes(env.TENCENT_OCR_SECRET_KEY), false);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.provider, 'tencent_cloud_ocr');
  assert.equal(result.externalApiCalled, true);
  assert.equal(result.extractedFields.invoiceNumber, '044031900111');
  assert.equal(result.extractedFields.amountCents, 10000);
  assert.equal(result.extractedFields.taxAmountCents, 600);
  assert.equal(result.extractedFields.totalAmountCents, 10600);
  assert.equal(result.lineItems.length, 1);
  assert.equal(result.providerRequestId, 'tencent-request-id');
});

test('Tencent OCR adapter fails closed when content or credentials are unavailable', async () => {
  const adapter = createTencentCloudOcrAdapter({
    env,
    async fetchImpl() {
      throw new Error('must not be called');
    }
  });
  assert.deepEqual(await adapter.recognize({
    documentId: 'document_missing',
    mimeType: 'image/jpeg'
  }), {
    ok: false,
    status: 'needs_manual_review',
    provider: 'tencent_cloud_ocr',
    externalApiCalled: false,
    errorCode: 'OCR_INPUT_CONTENT_REQUIRED'
  });

  assert.throws(() => createTencentCloudOcrAdapter({
    env: { TENCENT_OCR_SECRET_ID: 'only-id' }
  }), /TENCENT_OCR_CONFIGURATION_INCOMPLETE/);
});

test('Tencent OCR adapter classifies invalid credentials and exhausted quota without leaking secrets', async () => {
  for (const [code, expected] of [
    ['AuthFailure.SignatureFailure', 'OCR_PROVIDER_CREDENTIALS_INVALID'],
    ['FailedOperation.ArrearsError', 'OCR_PROVIDER_QUOTA_EXHAUSTED']
  ]) {
    const adapter = createTencentCloudOcrAdapter({
      env,
      async fetchImpl() {
        return {
          ok: false,
          status: 400,
          async json() {
            return {
              Response: {
                Error: {
                  Code: code,
                  Message: `provider failed with ${env.TENCENT_OCR_SECRET_KEY}`
                }
              }
            };
          }
        };
      }
    });
    const result = await adapter.recognize({
      mimeType: 'image/jpeg',
      contentBase64: Buffer.from('fictional-invoice-image').toString('base64')
    });
    assert.equal(result.errorCode, expected);
    assert.equal(result.status, 'needs_manual_review');
    assert.equal(JSON.stringify(result).includes(env.TENCENT_OCR_SECRET_KEY), false);
  }
});
