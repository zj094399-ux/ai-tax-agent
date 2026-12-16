import crypto from 'node:crypto';
import fs from 'node:fs';

const [outputPath, summaryPath, objectCredentialPath, alertCredentialPath] =
  process.argv.slice(2);

if (!outputPath || !summaryPath || !objectCredentialPath || !alertCredentialPath) {
  throw new Error(
    'Usage: create-t77-runtime-attestation.mjs '
      + '<output> <summary> <object-credential> <alert-credential>'
  );
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const fileHash = (filePath) => sha256(fs.readFileSync(filePath));
const configHash = (value) => sha256(Buffer.from(JSON.stringify(value)));
const requiredEnv = (name) => {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`T77_RUNTIME_ATTESTATION_ENV_MISSING:${name}`);
  return value;
};

const binding = {
  releaseNonce: requiredEnv('T77_RELEASE_NONCE'),
  commitSha: requiredEnv('T77_COMMIT_SHA'),
  workflowRunId: requiredEnv('T77_WORKFLOW_RUN_ID'),
  workflowRunAttempt: Number(requiredEnv('T77_WORKFLOW_RUN_ATTEMPT')),
  environment: requiredEnv('T77_RELEASE_ENVIRONMENT'),
  targetHostSha256: requiredEnv('T77_EXPECTED_TARGET_HOST_SHA256')
};

if (!Number.isSafeInteger(binding.workflowRunAttempt) || binding.workflowRunAttempt < 1) {
  throw new Error('T77_RUNTIME_ATTESTATION_RUN_ATTEMPT_INVALID');
}

const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
if (summary.releaseNonce !== binding.releaseNonce
  || summary.commitSha !== binding.commitSha
  || summary.workflowRunId !== binding.workflowRunId
  || summary.workflowRunAttempt !== binding.workflowRunAttempt
  || summary.environment !== binding.environment
  || summary.targetHostSha256 !== binding.targetHostSha256
  || summary.phase !== 'deploy-input') {
  throw new Error('T77_RUNTIME_ATTESTATION_SUMMARY_BINDING_INVALID');
}

const attestation = {
  schemaVersion: 1,
  ...binding,
  evidencePhase: 'deploy-input',
  evidenceSummaryRef: 'file:t77-deploy-input-validation.json',
  evidenceSummarySha256: fileHash(summaryPath),
  issuedAt: new Date().toISOString(),
  capabilities: {
    objectStorage: {
      provider: 'tencent_cos',
      evidenceId: summary.evidence.objectStorage.record.probeId,
      credentialRef: requiredEnv('OBJECT_STORAGE_CREDENTIAL_REF'),
      credentialSha256: fileHash(objectCredentialPath),
      configSha256: configHash({
        provider: requiredEnv('ATTACHMENT_STORAGE_PROVIDER'),
        endpoint: requiredEnv('OBJECT_STORAGE_ENDPOINT'),
        bucket: requiredEnv('OBJECT_STORAGE_BUCKET'),
        region: requiredEnv('OBJECT_STORAGE_REGION'),
        credentialRef: requiredEnv('OBJECT_STORAGE_CREDENTIAL_REF')
      })
    },
    alerting: {
      provider: 'https_webhook',
      evidenceId: summary.evidence.alerting.record.receiverReceiptId,
      credentialRef: requiredEnv('ALERT_WEBHOOK_URL_REF'),
      credentialSha256: fileHash(alertCredentialPath),
      configSha256: configHash({
        provider: requiredEnv('ALERT_PROVIDER'),
        credentialRef: requiredEnv('ALERT_WEBHOOK_URL_REF'),
        approvedHostnames: requiredEnv('ALERT_WEBHOOK_APPROVED_HOSTNAMES')
      })
    },
    centralLogging: {
      provider: 'tencent_cls_loglistener',
      evidenceId: summary.evidence.centralLogging.record.queryProbeId,
      configSha256: configHash({
        provider: requiredEnv('CENTRAL_LOGGING_PROVIDER'),
        dockerLoggingDriver: requiredEnv('DOCKER_LOGGING_DRIVER'),
        region: requiredEnv('CLS_REGION'),
        logsetId: requiredEnv('CLS_LOGSET_ID'),
        topicId: requiredEnv('CLS_TOPIC_ID'),
        machineGroupId: requiredEnv('CLS_MACHINE_GROUP_ID'),
        collectionConfigId: requiredEnv('CLS_COLLECTION_CONFIG_ID'),
        retentionDays: requiredEnv('LOG_RETENTION_DAYS')
      })
    }
  }
};

fs.writeFileSync(outputPath, `${JSON.stringify(attestation, null, 2)}\n`, {
  mode: 0o600,
  flag: 'wx'
});
