import fs from 'node:fs/promises';
import path from 'node:path';
import { openFoundationDatabase } from './db/connection.js';
import { checkPostgresHealth, createPostgresPool } from './db/postgres.js';
import { createEncryptedPostgresBackup } from './db/postgres-backup.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresIdentityRepository } from './repositories/postgres-identity-repository.js';
import { PostgresOrgOperationsRepository } from './repositories/postgres-org-operations-repository.js';
import { PostgresTicketRepository } from './repositories/postgres-ticket-repository.js';
import { PostgresConversationRepository } from './repositories/postgres-conversation-repository.js';
import { PostgresBusinessCaseRepository } from './repositories/postgres-business-case-repository.js';
import { PostgresAttachmentRepository } from './repositories/postgres-attachment-repository.js';
import { PostgresApprovalRepository } from './repositories/postgres-approval-repository.js';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import { PostgresAiArtifactRepository } from './repositories/postgres-ai-artifact-repository.js';
import { PostgresKnowledgeGovernanceRepository } from './repositories/postgres-knowledge-governance-repository.js';
import { PostgresAccountingRepository } from './repositories/postgres-accounting-repository.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';
import { PostgresBootstrapRepository } from './repositories/postgres-bootstrap-repository.js';
import { PostgresImWebhookReplayRepository } from './repositories/postgres-im-webhook-replay-repository.js';
import { PostgresLifecycleRepository } from './repositories/postgres-lifecycle-repository.js';
import { PostgresOperationalAlertRepository } from './repositories/postgres-operational-alert-repository.js';
import { PostgresWecomRepository } from './repositories/postgres-wecom-repository.js';
import { createPostgresAttachmentObjectStore } from './providers/postgres-attachment-object-store.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

export function createStoreStorage({ dataDir }) {
  const driver = String(process.env.STORAGE_DRIVER || 'sqlite').toLowerCase();
  if (driver === 'postgres' || driver === 'postgresql') return createPostgresStorage();
  if (driver !== 'sqlite') throwCodedError('UNSUPPORTED_STORAGE_DRIVER');

  const databaseFile = process.env.SQLITE_DATABASE_PATH
    ? path.resolve(process.env.SQLITE_DATABASE_PATH)
    : path.join(dataDir, 'ai-tax-employee.sqlite');
  const backupDir = path.join(path.dirname(databaseFile), 'backups');
  let database = null;
  let repository = null;

  async function open() {
    if (database) return;
    await fs.mkdir(path.dirname(databaseFile), { recursive: true });
    database = openFoundationDatabase(databaseFile);
    repository = new StructuredStoreRepository(database);
  }

  return {
    driver: 'sqlite-structured',
    databaseFile,
    async read() {
      await open();
      return repository.loadStore();
    },
    async write(store, options = {}) {
      await open();
      if (options.replace === true && typeof repository.replaceStore === 'function') {
        repository.replaceStore(store, options);
      } else {
        repository.saveStore(store, options);
      }
      await backupDatabase(database, databaseFile, backupDir);
    },
    async backup(destinationFile) {
      await open();
      const target = path.resolve(destinationFile);
      await fs.mkdir(path.dirname(target), { recursive: true });
      database.exec(`VACUUM INTO '${escapeSqlitePath(target)}'`);
      return target;
    },
    close() {
      database?.close();
      database = null;
      repository = null;
    },
    async health() {
      await open();
      return {
        ok: true,
        driver: 'sqlite',
        database: databaseFile
      };
    }
  };
}

function createPostgresStorage() {
  let pool = null;
  let identityRepository = null;
  let orgOperationsRepository = null;
  let ticketRepository = null;
  let conversationRepository = null;
  let businessCaseRepository = null;
  let attachmentRepository = null;
  let approvalRepository = null;
  let taskOsRepository = null;
  let aiArtifactRepository = null;
  let knowledgeGovernanceRepository = null;
  let accountingRepository = null;
  let platformRepository = null;
  let bootstrapRepository = null;
  let imWebhookReplayRepository = null;
  let lifecycleRepository = null;
  let operationalAlertRepository = null;
  let attachmentObjectStore = null;
  let wecomRepository = null;

  async function open() {
    if (pool) return pool;
    pool = await createPostgresPool();
    await applyPostgresMigrations(pool);
    identityRepository = new PostgresIdentityRepository(pool);
    orgOperationsRepository = new PostgresOrgOperationsRepository(pool);
    ticketRepository = new PostgresTicketRepository(pool);
    conversationRepository = new PostgresConversationRepository(pool);
    businessCaseRepository = new PostgresBusinessCaseRepository(pool);
    attachmentRepository = new PostgresAttachmentRepository(pool);
    approvalRepository = new PostgresApprovalRepository(pool);
    taskOsRepository = new PostgresTaskOsRepository(pool);
    aiArtifactRepository = new PostgresAiArtifactRepository(pool);
    knowledgeGovernanceRepository = new PostgresKnowledgeGovernanceRepository(pool);
    accountingRepository = new PostgresAccountingRepository(pool);
    platformRepository = new PostgresPlatformRepository(pool);
    bootstrapRepository = new PostgresBootstrapRepository(pool);
    imWebhookReplayRepository = new PostgresImWebhookReplayRepository(pool);
    lifecycleRepository = new PostgresLifecycleRepository(pool);
    operationalAlertRepository = new PostgresOperationalAlertRepository(pool);
    attachmentObjectStore = createPostgresAttachmentObjectStore({ pool });
    wecomRepository = new PostgresWecomRepository(pool);
    return pool;
  }

  return {
    driver: 'postgres',
    async identity() {
      await open();
      return identityRepository;
    },
    async imWebhookReplay() {
      await open();
      return imWebhookReplayRepository;
    },
    async accountManagement() {
      await open();
      return identityRepository;
    },
    async lifecycle() {
      await open();
      return lifecycleRepository;
    },
    async operationalAlerts() {
      await open();
      return operationalAlertRepository;
    },
    async wecom() { await open(); return wecomRepository; },
    async orgOperations() {
      await open();
      return orgOperationsRepository;
    },
    async tickets() {
      await open();
      return ticketRepository;
    },
    async conversations() {
      await open();
      return conversationRepository;
    },
    async businessCases() {
      await open();
      return businessCaseRepository;
    },
    async attachments() {
      await open();
      return attachmentRepository;
    },
    async attachmentObjectStore() {
      await open();
      return attachmentObjectStore;
    },
    async approvals() {
      await open();
      return approvalRepository;
    },
    async taskOs() {
      await open();
      return taskOsRepository;
    },
    async aiArtifacts() {
      await open();
      return aiArtifactRepository;
    },
    async knowledgeGovernance() {
      await open();
      return knowledgeGovernanceRepository;
    },
    async accounting() {
      await open();
      return accountingRepository;
    },
    async platform() { await open(); return platformRepository; },
    async bootstrap() { await open(); return bootstrapRepository; },
    async backup(options = {}) {
      return createEncryptedPostgresBackup({
        pool: await open(),
        environment: process.env,
        reason: options.reason || 'application'
      });
    },
    async health() {
      return checkPostgresHealth(await open());
    },
    async close() {
      if (pool) await pool.end();
      pool = null;
      identityRepository = null;
      orgOperationsRepository = null;
      ticketRepository = null;
      conversationRepository = null;
      businessCaseRepository = null;
      attachmentRepository = null;
      approvalRepository = null;
      taskOsRepository = null;
      aiArtifactRepository = null;
      knowledgeGovernanceRepository = null;
      accountingRepository = null;
      platformRepository = null;
      bootstrapRepository = null;
      lifecycleRepository = null;
      operationalAlertRepository = null;
      attachmentObjectStore = null;
      wecomRepository = null;
    }
  };
}

async function backupDatabase(database, databaseFile, backupDir) {
  await fs.mkdir(backupDir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const backupFile = path.join(backupDir, `${path.basename(databaseFile)}-${day}.sqlite`);
  try {
    await fs.access(backupFile);
  } catch {
    database.exec(`VACUUM INTO '${escapeSqlitePath(backupFile)}'`);
  }
}

function escapeSqlitePath(filePath) {
  return filePath.replaceAll("'", "''");
}

function throwCodedError(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}
