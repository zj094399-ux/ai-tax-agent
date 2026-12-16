import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVICE_BOUNDARY_VERSION = '2026-08-10.p7-03-09.backend-boundary.v2';

export const SERVICE_BOUNDARIES = Object.freeze({
  workflow_service: Object.freeze({
    owns: ['task-os', 'tickets', 'business-cases', 'business-objects'],
    role: 'Tasks, collaboration state, customer progress and human handoff.',
    forbiddenWrites: accountingFactWritePatterns()
  }),
  accounting_service: Object.freeze({
    owns: ['accounting'],
    role: 'Account books, periods, subjects, documents, voucher drafts, formal vouchers, ledger, statements and filing archives.',
    allowedImports: ['execution-control/layer.js', 'accounting/domain-model.js', 'accounting/report-engine.js']
  }),
  execution_service: Object.freeze({
    owns: ['execution-control', 'approvals', 'executions', 'manual-executions'],
    role: 'AIAction, BusinessCommand, ApprovalRequest, ExecutionRecord and manual execution evidence.',
    forbiddenImports: ['accounting/service.js'],
    forbiddenWrites: accountingFactWritePatterns()
  }),
  ai_service: Object.freeze({
    owns: ['ai', 'ai-artifacts', 'agent-orchestration', 'agent-evaluation', 'agents'],
    role: 'Agent runtime, AI artifacts, model gateway routing and AI suggestions.',
    forbiddenImports: ['accounting/service.js'],
    forbiddenWrites: accountingFactWritePatterns()
  }),
  knowledge_service: Object.freeze({
    owns: ['knowledge', 'knowledge-os'],
    role: 'Knowledge drafts, published business knowledge, versioned sources, grounding context and references.',
    forbiddenImports: ['accounting/service.js'],
    forbiddenWrites: accountingFactWritePatterns()
  }),
  audit_service: Object.freeze({
    owns: ['audit'],
    role: 'Audit query and audit projection. Writes go through append-only audit helpers.'
  }),
  integration_service: Object.freeze({
    owns: ['providers', 'integrations', 'attachments', 'entry-gateway', 'wecom', 'feishu', 'dingtalk', 'model-gateway'],
    role: 'External provider adapters, callbacks, model gateway, sandbox integrations and attachment transport.',
    forbiddenWrites: accountingFactWritePatterns()
  })
});

const LEGACY_LOGIC_ALLOWLIST = Object.freeze([
  'index.js',
  'calculations/workflow.js',
  'platform/admin.js',
  'platform/demo-data-reset.js'
]);

const P7_SERVICE_DIRS = Object.freeze([
  'accounting',
  'execution-control',
  'ai-artifacts',
  'agent-orchestration',
  'agent-evaluation',
  'knowledge-os'
]);

const NEW_SERVICE_FORBIDDEN_IMPORTS = Object.freeze([
  'logic.js',
  'index.js',
  'platform/admin.js',
  'platform/demo-data-reset.js'
]);

const WORKFLOW_DIRS = Object.freeze(['task-os']);
const AI_DIRS = Object.freeze(['ai', 'ai-artifacts', 'agent-orchestration', 'agent-evaluation', 'agents']);
const KNOWLEDGE_DIRS = Object.freeze(['knowledge', 'knowledge-os']);

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export async function checkServiceBoundaries(projectRoot = root) {
  const serverRoot = path.join(projectRoot, 'server');
  const sourceFiles = (await listJavaScriptFiles(serverRoot))
    .filter((file) => !file.endsWith('.test.js'));
  const sources = await readSources(sourceFiles);
  const violations = [];

  await assertOwnedDirectoriesExist(serverRoot, violations);
  assertP7ServicesDoNotImportLegacy(serverRoot, sources, violations);
  assertLegacyLogicImportsAreContained(serverRoot, sources, violations);
  assertForbiddenImports(serverRoot, sources, violations);
  assertNoAccountingFactWritesOutsideAccounting(serverRoot, sources, violations);

  return {
    ok: violations.length === 0,
    version: SERVICE_BOUNDARY_VERSION,
    boundaries: SERVICE_BOUNDARIES,
    violations,
    checkedFiles: sources.size
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await checkServiceBoundaries();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

async function assertOwnedDirectoriesExist(serverRoot, violations) {
  const directories = new Set();
  for (const boundary of Object.values(SERVICE_BOUNDARIES)) {
    for (const directory of boundary.owns) directories.add(directory);
  }
  for (const directory of directories) {
    if (!await pathExists(path.join(serverRoot, directory))) {
      violations.push(`missing service boundary directory: ${directory}`);
    }
  }
}

function assertP7ServicesDoNotImportLegacy(serverRoot, sources, violations) {
  for (const [file, source] of sources) {
    const relativePath = relative(serverRoot, file);
    if (!isInAnyDirectory(relativePath, P7_SERVICE_DIRS)) continue;
    for (const forbidden of NEW_SERVICE_FORBIDDEN_IMPORTS) {
      if (importsTarget(source, forbidden)) {
        violations.push(`${relativePath}: P7 service imports legacy boundary ${forbidden}`);
      }
    }
  }
}

function assertLegacyLogicImportsAreContained(serverRoot, sources, violations) {
  for (const [file, source] of sources) {
    const relativePath = relative(serverRoot, file);
    if (!importsTarget(source, 'logic.js')) continue;
    if (LEGACY_LOGIC_ALLOWLIST.includes(relativePath)) continue;
    violations.push(`${relativePath}: production source imports legacy logic.js outside allowlist`);
  }
}

function assertForbiddenImports(serverRoot, sources, violations) {
  for (const [file, source] of sources) {
    const relativePath = relative(serverRoot, file);
    const boundary = boundaryForPath(relativePath);
    if (!boundary?.forbiddenImports) continue;
    for (const forbidden of boundary.forbiddenImports) {
      if (importsTarget(source, forbidden)) {
        violations.push(`${relativePath}: ${boundary.name} cannot import ${forbidden}`);
      }
    }
  }
}

function assertNoAccountingFactWritesOutsideAccounting(serverRoot, sources, violations) {
  const protectedDirs = [...WORKFLOW_DIRS, ...AI_DIRS, ...KNOWLEDGE_DIRS];
  const patterns = accountingFactWritePatterns();
  for (const [file, source] of sources) {
    const relativePath = relative(serverRoot, file);
    if (!isInAnyDirectory(relativePath, protectedDirs)) continue;
    for (const pattern of patterns) {
      if (pattern.test(source)) {
        violations.push(`${relativePath}: non-accounting boundary writes Accounting OS facts (${pattern})`);
      }
    }
  }
}

function boundaryForPath(relativePath) {
  for (const [name, boundary] of Object.entries(SERVICE_BOUNDARIES)) {
    if (isInAnyDirectory(relativePath, boundary.owns)) return { name, ...boundary };
  }
  return null;
}

function importsTarget(source, target) {
  const normalizedTarget = target.replace(/\.js$/, '');
  const importRegex = /(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(importRegex)) {
    const specifier = match[1].replace(/^\.\.?\//, '').replace(/\.js$/, '');
    if (specifier.endsWith(normalizedTarget)) return true;
  }
  return false;
}

function accountingFactWritePatterns() {
  return [
    /store\.accountingVoucherEntries\s*\.\s*(?:push|unshift|splice)\s*\(/,
    /store\.accountingLedgerEntries\s*\.\s*(?:push|unshift|splice)\s*\(/,
    /store\.accountingFinancialStatements\s*\.\s*(?:push|unshift|splice)\s*\(/,
    /store\.accountingTrialBalances\s*\.\s*(?:push|unshift|splice)\s*\(/,
    /store\.accountingFilingReceipts\s*\.\s*(?:push|unshift|splice)\s*\(/
  ];
}

function isInAnyDirectory(relativePath, directories) {
  return directories.some((directory) => relativePath === `${directory}.js` || relativePath.startsWith(`${directory}/`));
}

async function listJavaScriptFiles(directory) {
  const result = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await listJavaScriptFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.js')) result.push(fullPath);
  }
  return result;
}

async function readSources(files) {
  return new Map(await Promise.all(files.map(async (file) => [file, await fs.readFile(file, 'utf8')])));
}

function relative(serverRoot, file) {
  return path.relative(serverRoot, file).split(path.sep).join('/');
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
