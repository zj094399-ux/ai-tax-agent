import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const validatorUrl = new URL('../scripts/validate-production-deferred-capabilities.mjs', import.meta.url);
const backendRoot = new URL('../', import.meta.url);
const repositoryRoot = new URL('../../../../', import.meta.url);

test('deferred production validation proves seven non-activated capabilities and manual handoffs without outbound calls', async () => {
  const { validateProductionDeferredCapabilities } = await import(validatorUrl);
  let fetchCalls = 0;
  const result = await validateProductionDeferredCapabilities(deferredEnvironment(), {
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('network must not be called');
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.policy, 'deferred');
  assert.equal(result.outboundCallCount, 0);
  assert.equal(fetchCalls, 0);
  assert.equal(result.syntheticDataOnly, true);
  assert.deepEqual(result.capabilities.map((item) => item.capability), [
    'model',
    'search',
    'ocr',
    'object_storage',
    'alerting',
    'central_logging',
    'enterprise_messaging'
  ]);
  assert.deepEqual(
    Object.fromEntries(result.capabilities.map((item) => [item.capability, item.provider])),
    {
      model: 'disabled',
      search: 'disabled',
      ocr: 'disabled',
      object_storage: 'local_filesystem',
      alerting: 'disabled',
      central_logging: 'disabled',
      enterprise_messaging: 'disabled'
    }
  );
  assert.equal(result.capabilities.every((item) => item.productionValidated === false), true);
  assert.equal(result.capabilities.every((item) => item.activationAllowed === false), true);
  assert.equal(result.capabilities.every((item) => item.state === 'disabled'), true);
  assert.deepEqual(
    Object.fromEntries(result.handoffs.map((item) => [item.capability, item.reasonCode])),
    {
      model: 'MODEL_GATEWAY_NOT_CONFIGURED',
      search: 'SEARCH_EXECUTION_DISABLED',
      ocr: 'OCR_PROVIDER_NOT_CONFIGURED',
      alerting: 'ALERT_PROVIDER_NOT_CONFIGURED'
    }
  );
  assert.equal(result.handoffs.every((item) => item.finalStatus === 'pending_manual'), true);
  assert.equal(result.handoffs.every((item) => item.manualActionRequired === true), true);
  assert.equal(JSON.stringify(result).includes('synthetic-validation-request'), false);
});

test('deferred production validation rejects configured provider values without echoing them', async () => {
  const { validateProductionDeferredCapabilities } = await import(validatorUrl);
  const secret = 'fictional-production-provider-secret';
  await assert.rejects(
    validateProductionDeferredCapabilities({
      ...deferredEnvironment(),
      DEEPSEEK_API_KEY: secret
    }),
    (error) => error.message === 'DEFERRED_PROVIDER_CONFIGURATION_PRESENT'
      && !error.message.includes(secret)
  );
});

test('deferred production validation rejects an activated provider policy', async () => {
  const { validateProductionDeferredCapabilities } = await import(validatorUrl);
  await assert.rejects(
    validateProductionDeferredCapabilities({
      ...deferredEnvironment(),
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL: 'https://monitor.example/synthetic'
    }),
    { message: 'DEFERRED_PROVIDER_CONFIGURATION_PRESENT' }
  );
});

test('production deferred-capability workflow uses deployed immutable runtime in a networkless container', async () => {
  const [workflow, wrapper, packageJson] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-deferred-capability-validation.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('scripts/production-deferred-capability-validation.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/package.json', repositoryRoot), 'utf8')
  ]);

  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /release_tag:/);
  assert.match(workflow, /runs-on: \[self-hosted, linux, zhangling-ai\]/);
  assert.match(workflow, /environment:\s*\n\s+name: production/);
  assert.match(workflow, /release-manifest\.env/);
  assert.match(workflow, /production-deferred-capability-validation\.sh/);
  assert.match(workflow, /production-deferred-capabilities-latest\.json/);
  const jobEnvironment = workflow.slice(workflow.indexOf('    env:'), workflow.indexOf('    steps:'));
  assert.doesNotMatch(jobEnvironment, /runner\.temp/);
  assert.doesNotMatch(workflow, /printenv|set -x|docker inspect/);

  assert.match(wrapper, /DEPLOYED_MANIFEST/);
  assert.match(wrapper, /RUNTIME_ENV_FILE/);
  assert.match(wrapper, /DEFERRED_DEPLOYED_RELEASE_MISMATCH/);
  assert.match(wrapper, /--network none/);
  assert.match(wrapper, /--read-only/);
  assert.match(wrapper, /--cap-drop ALL/);
  assert.match(wrapper, /no-new-privileges:true/);
  assert.match(wrapper, /--env-file "\$RUNTIME_ENV_FILE"/);
  assert.match(wrapper, /validate-production-deferred-capabilities\.mjs/);
  assert.match(wrapper, /production-deferred-capabilities-latest\.json/);
  assert.match(wrapper, /trap cleanup EXIT/);
  assert.doesNotMatch(wrapper, /POSTGRES_|DATABASE_URL|--network zhangling-production|--publish/);

  assert.equal(
    JSON.parse(packageJson).scripts['test:production-deferred-capabilities'],
    'bash apps/backend/scripts/production-deferred-capability-validation-smoke-test.sh'
  );
});

test('deferred-capability evidence upload and smoke stay exact and secret-free', async () => {
  const [uploader, smoke] = await Promise.all([
    fs.readFile(new URL('scripts/upload-release-evidence.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/production-deferred-capability-validation-smoke-test.sh', backendRoot), 'utf8')
  ]);

  assert.match(uploader, /production-deferred-capabilities-latest\.json/);
  assert.match(smoke, /PRODUCTION_DEFERRED_CAPABILITY_VALIDATION_OK/);
  assert.match(smoke, /DEFERRED_DEPLOYED_RELEASE_MISMATCH/);
  assert.match(smoke, /DEFERRED_EVIDENCE_SCHEMA_INVALID/);
  assert.match(smoke, /PRODUCTION_DEFERRED_CAPABILITY_VALIDATION_SMOKE_OK/);
  assert.match(smoke, /--network none/);
});

function deferredEnvironment() {
  return {
    NODE_ENV: 'production',
    EXTERNAL_CAPABILITY_POLICY: 'deferred',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    MODEL_PROVIDER_PRODUCTION_VALIDATED: 'false',
    DEEPSEEK_API_KEY: '',
    SEARCH_EXECUTION_ENABLED: 'false',
    BOCHA_SEARCH_API_KEY: '',
    SEARCH_API_KEY: '',
    SEARCH_API_URL: '',
    SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'false',
    SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    OCR_PROVIDER: 'disabled',
    OCR_ENDPOINT: '',
    OCR_API_KEY: '',
    OCR_PROVIDER_PRODUCTION_VALIDATED: 'false',
    OCR_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    OBJECT_STORAGE_ENDPOINT: '',
    OBJECT_STORAGE_BUCKET: '',
    OBJECT_STORAGE_REGION: '',
    OBJECT_STORAGE_CREDENTIAL_REF: '',
    OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'false',
    OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    ALERT_PROVIDER: 'disabled',
    ALERT_WEBHOOK_URL: '',
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'false',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    CENTRAL_LOGGING_PROVIDER: 'disabled',
    CENTRAL_LOGGING_ENDPOINT: '',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'false',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    DOCKER_LOGGING_DRIVER: 'local',
    WECOM_CALLBACK_TOKEN: '',
    WECOM_CALLBACK_ENCODING_AES_KEY: '',
    WECOM_CORP_TENANT_MAP: '',
    WECOM_GROUP_COMPANY_MAP: '',
    FEISHU_VERIFICATION_TOKEN: '',
    FEISHU_ENCRYPT_KEY: '',
    DINGTALK_CALLBACK_SECRET: '',
    ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED: 'false',
    ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID: ''
  };
}
