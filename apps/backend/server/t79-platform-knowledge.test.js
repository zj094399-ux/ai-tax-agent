import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createInitialStore, inferKnowledgeTaxTypes, runKnowledgeSearch } from './logic.js';
import { PLATFORM_COMMON_KNOWLEDGE_V1 } from './platform/common-knowledge-v1.js';
import {
  createPlatformGlobalKnowledgeDraft,
  independentlyReviewPlatformGlobalKnowledge,
  initializePlatformCommonKnowledgeV1Drafts,
  professionallyReviewPlatformGlobalKnowledge,
  publishPlatformGlobalKnowledge,
  rollbackPlatformGlobalKnowledge,
  startPlatformGlobalKnowledgeNewVersion,
  submitPlatformGlobalKnowledgeForReview,
  updatePlatformGlobalKnowledgeDraft
} from './platform/global-knowledge.js';

test('T79 common pack provides detailed governed coverage for every required domain', () => {
  const byDomain = Map.groupBy(PLATFORM_COMMON_KNOWLEDGE_V1, (entry) => entry.domain);
  const seedKeys = PLATFORM_COMMON_KNOWLEDGE_V1.map((entry) => entry.seedKey);

  assert.ok(PLATFORM_COMMON_KNOWLEDGE_V1.length >= 90);
  assert.equal(byDomain.size, 10);
  assert.equal(new Set(seedKeys).size, seedKeys.length);
  assert.equal(seedKeys.every((value) => /^t79-v1:[a-z0-9_]+:[a-z0-9_]+$/.test(value)), true);

  for (const [domain, entries] of byDomain) {
    assert.ok(entries.length >= 7, `${domain} must contain at least seven independently governed topics`);
    for (const entry of entries) {
      assert.ok(entry.summary.length >= 24, `${entry.seedKey} summary is too thin`);
      assert.ok(entry.answer.length >= 120, `${entry.seedKey} answer is too thin`);
      assert.match(entry.answer, /必核资料：/);
      assert.match(entry.answer, /人工确认：/);
      assert.match(entry.answer, /禁止事项：/);
      assert.doesNotMatch(entry.answer, /。。|；。|！？。/, `${entry.seedKey} contains duplicated punctuation`);
      assert.ok(entry.keywords.length >= 3, `${entry.seedKey} requires searchable keywords`);
      assert.ok(entry.humanConfirmationScenarios.length >= 2);
      assert.ok(entry.sourceLocator.length >= 12);
      if (entry.sourceType.startsWith('platform_')) {
        assert.match(entry.sourceUri, /^platform:\/\//);
      } else {
        assert.match(entry.sourceUri, /^https:\/\//);
      }
    }
  }
});

test('T79 detailed pack assigns real operating roles, high-risk owners and topic-specific sources', () => {
  const bySeedKey = new Map(PLATFORM_COMMON_KNOWLEDGE_V1.map((entry) => [entry.seedKey, entry]));
  assert.ok(new Set(PLATFORM_COMMON_KNOWLEDGE_V1.map((entry) => entry.responsibleRole)).size >= 7);
  assert.ok(new Set(PLATFORM_COMMON_KNOWLEDGE_V1.map((entry) => entry.handoffRole)).size >= 5);

  const highRiskSeedKeys = [
    't79-v1:agency_bookkeeping_operations:processing_review_accounting_write',
    't79-v1:agency_bookkeeping_operations:filing_authorization_receipt',
    't79-v1:agency_bookkeeping_operations:employee_departure_transfer',
    't79-v1:agency_bookkeeping_operations:service_pause_termination_handover',
    't79-v1:risk_and_human_confirmation:formal_action_approval_separation',
    't79-v1:risk_and_human_confirmation:external_execution_failure',
    't79-v1:risk_and_human_confirmation:prior_period_correction',
    't79-v1:accounting_records:error_correction_reopening',
    't79-v1:accounting_records:period_close_statements',
    't79-v1:accounting_records:related_party_owner_transactions',
    't79-v1:annual_tasks_archiving:cit_annual_settlement',
    't79-v1:annual_tasks_archiving:enterprise_annual_report',
    't79-v1:annual_tasks_archiving:year_end_close_statements',
    't79-v1:annual_tasks_archiving:retention_appraisal_destruction',
    't79-v1:annual_tasks_archiving:service_termination_transfer_archive'
  ];
  for (const seedKey of highRiskSeedKeys) {
    assert.equal(bySeedKey.get(seedKey)?.riskLevel, 'high', `${seedKey} must remain high risk`);
  }

  for (const topicCode of [
    'chart_of_accounts_auxiliary',
    'revenue_expense_cutoff',
    'payroll_tax_accrual',
    'fixed_assets_inventory',
    'period_close_statements'
  ]) {
    const entry = bySeedKey.get(`t79-v1:accounting_records:${topicCode}`);
    assert.match(entry?.sourceTitle || '', /小企业会计准则/);
    assert.doesNotMatch(entry?.sourceTitle || '', /^中华人民共和国会计法/);
  }
  const educationSurcharges = bySeedKey.get(
    't79-v1:individual_income_and_surcharges:education_surcharges'
  );
  assert.equal(
    educationSurcharges?.sourceUri,
    'https://fgk.chinatax.gov.cn/zcfgk/c102416/c5194989/content.html'
  );
  assert.match(educationSurcharges?.sourceLocator || '', /第二条.*教育费附加.*地方教育附加/);

  for (const topicCode of [
    'chart_of_accounts_auxiliary',
    'bank_cash_reconciliation',
    'revenue_expense_cutoff',
    'payroll_tax_accrual',
    'fixed_assets_inventory',
    'related_party_owner_transactions',
    'period_close_statements'
  ]) {
    const entry = bySeedKey.get(`t79-v1:accounting_records:${topicCode}`);
    assert.deepEqual(entry?.enterpriseTypes, ['通用']);
    assert.deepEqual(entry?.accountingFrameworks, ['小企业会计准则']);
  }
});

test('T79 common pack covers agency compliance, business-income prepayment and both enterprise accounting frameworks', () => {
  const bySeedKey = new Map(PLATFORM_COMMON_KNOWLEDGE_V1.map((entry) => [entry.seedKey, entry]));

  const agencyQualification = bySeedKey.get(
    't79-v1:agency_bookkeeping_operations:agency_qualification_continuity'
  );
  assert.match(agencyQualification?.sourceLocator || '', /第三条、第四条、第八条、第二十条/);
  assert.match(agencyQualification?.answer || '', /专职从业人员不少于3名/);

  const agencyAnnualReport = bySeedKey.get(
    't79-v1:agency_bookkeeping_operations:agency_annual_report_april30'
  );
  assert.match(agencyAnnualReport?.sourceLocator || '', /第十六条/);
  assert.match(agencyAnnualReport?.answer || '', /每年4月30日之前/);

  const businessIncomePrepayment = bySeedKey.get(
    't79-v1:individual_income_and_surcharges:business_income_periodic_prepayment'
  );
  assert.match(businessIncomePrepayment?.sourceLocator || '', /第二条.*月度或季度终了后15日内.*A表/);
  assert.match(businessIncomePrepayment?.answer || '', /预缴/);

  const enterpriseAccountingEntries = PLATFORM_COMMON_KNOWLEDGE_V1.filter(
    (entry) => entry.domain === 'accounting_records'
      && entry.accountingFrameworks.includes('企业会计准则')
  );
  assert.ok(enterpriseAccountingEntries.length >= 4);
  assert.equal(
    enterpriseAccountingEntries.every((entry) => /企业会计准则/.test(entry.sourceTitle)),
    true
  );

  const redInvoice = bySeedKey.get('t79-v1:invoice_management:red_invoice_correction');
  assert.equal(
    redInvoice?.sourceUri,
    'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5236067/content.html'
  );
  assert.match(redInvoice?.sourceLocator || '', /第八条/);
  assert.match(redInvoice?.title || '', /数电发票/);
  assert.match(redInvoice?.answer || '', /仅适用于全面数字化电子发票/);
  assert.equal(
    redInvoice?.questionPatterns.every((pattern) => pattern.includes('数电发票')),
    true
  );

  const accountingPolicy = bySeedKey.get(
    't79-v1:accounting_records:enterprise_standard_framework_policy_consistency'
  );
  assert.equal(
    accountingPolicy?.sourceUri,
    'https://kjs.mof.gov.cn/zt/kjzzss/kuaijizhunzeshishi/200806/t20080618_46220.htm'
  );
  assert.match(accountingPolicy?.sourceTitle || '', /企业会计准则第28号/);
  assert.match(accountingPolicy?.sourceLocator || '', /第三条至第七条/);
  assert.match(accountingPolicy?.sourceLocator || '', /第十五条/);
  assert.doesNotMatch(
    [
      accountingPolicy?.title,
      accountingPolicy?.summary,
      accountingPolicy?.answer
    ].filter(Boolean).join(' '),
    /小企业会计准则|适用框架/
  );

  const enterpriseReporting = bySeedKey.get(
    't79-v1:accounting_records:enterprise_standard_close_reporting'
  );
  assert.match(enterpriseReporting?.sourceTitle || '', /2014年修订/);
  assert.match(enterpriseReporting?.sourceLocator || '', /财会〔2014〕7号/);

  const filingAuthorization = bySeedKey.get(
    't79-v1:agency_bookkeeping_operations:filing_authorization_receipt'
  );
  assert.equal(filingAuthorization?.sourceUri, 'platform://sop/monthly-service-v1');
  assert.match(filingAuthorization?.sourceLocator || '', /授权办理.*外部结果.*回执复核/);
});

test('T79 high-priority regulatory knowledge locates the supporting article or controlled SOP section', () => {
  const bySeedKey = new Map(PLATFORM_COMMON_KNOWLEDGE_V1.map((entry) => [entry.seedKey, entry]));
  const exactArticleSeedKeys = [
    't79-v1:enterprise_taxpayer_basics:tax_registration_status',
    't79-v1:enterprise_taxpayer_basics:accounting_framework_confirmation',
    't79-v1:enterprise_taxpayer_basics:engagement_scope_onboarding',
    't79-v1:vat:sales_output_reconciliation',
    't79-v1:vat:preference_exemption_review',
    't79-v1:corporate_income_tax:taxpayer_period_scope',
    't79-v1:corporate_income_tax:asset_tax_basis',
    't79-v1:corporate_income_tax:payroll_labor_deductions',
    't79-v1:corporate_income_tax:loss_carryforward_prior_period',
    't79-v1:corporate_income_tax:tax_preference_eligibility',
    't79-v1:corporate_income_tax:prepayment_annual_settlement',
    't79-v1:individual_income_and_surcharges:person_identity_residency',
    't79-v1:individual_income_and_surcharges:income_item_classification',
    't79-v1:individual_income_and_surcharges:urban_maintenance_tax',
    't79-v1:individual_income_and_surcharges:stamp_tax_identification',
    't79-v1:annual_tasks_archiving:enterprise_annual_report',
    't79-v1:annual_tasks_archiving:archive_completion_checklist',
    't79-v1:annual_tasks_archiving:electronic_archive_controls',
    't79-v1:annual_tasks_archiving:retention_appraisal_destruction'
  ];

  for (const seedKey of exactArticleSeedKeys) {
    const entry = bySeedKey.get(seedKey);
    assert.ok(entry, `${seedKey} must exist`);
    assert.match(entry.sourceLocator, /第[一二三四五六七八九十百]+条/, `${seedKey} requires an article locator`);
  }

  const filingChecklist = bySeedKey.get('t79-v1:vat:filing_input_checklist');
  assert.equal(filingChecklist?.sourceUri, 'platform://sop/monthly-service-v1');
  assert.match(filingChecklist?.sourceLocator || '', /申报准备.*授权办理.*回执复核/);
});

test('T79 knowledge sources resolve to official hosts or controlled platform documents', () => {
  const platformSources = {
    'platform://policy/human-accountability-v2': '../../../docs/knowledge-sources/platform/human-accountability-v2.md',
    'platform://sop/customer-material-collection-v1': '../../../docs/knowledge-sources/platform/customer-material-collection-v1.md',
    'platform://sop/omnichannel-communication-evidence-v1': '../../../docs/knowledge-sources/platform/omnichannel-communication-evidence-v1.md',
    'platform://sop/complaint-case-closure-v1': '../../../docs/knowledge-sources/platform/complaint-case-closure-v1.md',
    'platform://sop/monthly-service-v1': '../../../docs/knowledge-sources/platform/monthly-service-v1.md',
    'platform://sop/risk-handling-v1': '../../../docs/knowledge-sources/platform/risk-handling-v1.md',
    'platform://sop/tax-payment-authorization-result-v1': '../../../docs/knowledge-sources/platform/tax-payment-authorization-result-v1.md',
    'platform://sop/service-handover-termination-v1': '../../../docs/knowledge-sources/platform/service-handover-termination-v1.md',
    'platform://sop/annual-task-archive-v1': '../../../docs/knowledge-sources/platform/annual-task-archive-v1.md'
  };

  for (const entry of PLATFORM_COMMON_KNOWLEDGE_V1) {
    if (entry.sourceUri.startsWith('platform://')) {
      assert.ok(platformSources[entry.sourceUri], `${entry.seedKey} uses an unregistered platform source`);
      const controlledSourceUrl = new URL(platformSources[entry.sourceUri], import.meta.url);
      assert.equal(
        existsSync(controlledSourceUrl),
        true,
        `${entry.sourceUri} must have a controlled repository document`
      );
      assert.equal(
        readFileSync(controlledSourceUrl, 'utf8').split(/\r?\n/, 1)[0],
        `# ${entry.sourceTitle}`,
        `${entry.seedKey} source title must match the controlled document heading`
      );
      continue;
    }
    const host = new URL(entry.sourceUri).hostname;
    assert.equal(
      host === 'gov.cn' || host.endsWith('.gov.cn'),
      true,
      `${entry.seedKey} must use an official government primary source`
    );
  }
});

test('T79 controlled initializer creates the detailed governed pack and never auto-publishes', () => {
  const store = createInitialStore();
  const first = initializePlatformCommonKnowledgeV1Drafts(store, context('author'));
  const second = initializePlatformCommonKnowledgeV1Drafts(store, context('author'));

  assert.equal(first.createdCount, PLATFORM_COMMON_KNOWLEDGE_V1.length);
  assert.equal(first.totalEntryCount, PLATFORM_COMMON_KNOWLEDGE_V1.length);
  assert.equal(first.allDomainsPresent, true);
  assert.equal(first.publicationRequired, true);
  assert.equal(first.created.every((entry) => entry.status === 'draft'), true);
  assert.equal(new Set(first.created.map((entry) => entry.domain)).size, 10);
  assert.equal(second.createdCount, 0);
});

test('T79 initializer supplements an existing first-pack domain instead of skipping the whole domain', () => {
  const store = createInitialStore();
  const author = context('author');
  const existing = createPlatformGlobalKnowledgeDraft(
    store,
    author,
    PLATFORM_COMMON_KNOWLEDGE_V1[0]
  ).entry;

  const initialized = initializePlatformCommonKnowledgeV1Drafts(store, author);

  assert.equal(initialized.createdCount, PLATFORM_COMMON_KNOWLEDGE_V1.length - 1);
  assert.equal(
    store.settings.platformOps.globalKnowledge.filter((entry) => entry.title === existing.title).length,
    1
  );
  assert.equal(
    new Set(store.settings.platformOps.globalKnowledge.map((entry) => entry.seedKey)).size,
    PLATFORM_COMMON_KNOWLEDGE_V1.length
  );
});

test('T79 platform knowledge requires complete governance metadata and three independent actors', () => {
  const store = createInitialStore();
  const author = context('author');
  const professionalReviewer = context('professional_reviewer');
  const independentReviewer = context('independent_reviewer');

  assert.throws(
    () => createPlatformGlobalKnowledgeDraft(store, author, {
      title: '缺少治理字段',
      answer: '不能成为正式知识。',
      source: '国家公开政策页面'
    }),
    /REQUIRED_DOMAIN/
  );

  const created = createPlatformGlobalKnowledgeDraft(store, author, validKnowledge());
  assert.equal(created.entry.status, 'draft');
  assert.equal(created.entry.scope, 'global');
  assert.equal(created.entry.allowedCapabilityIds.includes('customer_service'), true);

  const submitted = submitPlatformGlobalKnowledgeForReview(store, author, {
    entryId: created.entry.id,
    version: created.entry.version
  });
  assert.equal(submitted.entry.status, 'pending_professional_review');
  assert.throws(
    () => professionallyReviewPlatformGlobalKnowledge(store, author, {
      entryId: created.entry.id,
      version: submitted.entry.version,
      approved: true,
      comment: '作者不能审核自己编写的知识。'
    }),
    /KNOWLEDGE_SELF_REVIEW_FORBIDDEN/
  );

  const professionallyReviewed = professionallyReviewPlatformGlobalKnowledge(
    store,
    professionalReviewer,
    {
      entryId: created.entry.id,
      version: submitted.entry.version,
      approved: true,
      comment: '专业口径与官方原文一致。'
    }
  );
  assert.equal(professionallyReviewed.entry.status, 'pending_independent_review');
  assert.throws(
    () => independentlyReviewPlatformGlobalKnowledge(store, professionalReviewer, {
      entryId: created.entry.id,
      version: professionallyReviewed.entry.version,
      approved: true,
      comment: '同一人不能同时完成专业审核和独立复核。'
    }),
    /KNOWLEDGE_REVIEWER_NOT_INDEPENDENT/
  );

  const independentlyReviewed = independentlyReviewPlatformGlobalKnowledge(
    store,
    independentReviewer,
    {
      entryId: created.entry.id,
      version: professionallyReviewed.entry.version,
      approved: true,
      comment: '独立复核通过。'
    }
  );
  assert.equal(independentlyReviewed.entry.status, 'approved');
  const published = publishPlatformGlobalKnowledge(store, independentReviewer, {
    entryId: created.entry.id,
    version: independentlyReviewed.entry.version
  });
  assert.equal(published.entry.status, 'published');
  assert.equal(published.entry.publishedVersions.length, 1);
  assert.equal(Boolean(published.entry.activePublishedVersionId), true);
  assert.deepEqual(published.entry.accountingFrameworks, ['通用']);
  assert.deepEqual(published.entry.publishedVersions[0].accountingFrameworks, ['通用']);
});

test('T79 manual drafts reject duplicate stable seed keys and incomplete detailed governance', () => {
  const store = createInitialStore();
  const author = context('author');
  const first = createPlatformGlobalKnowledgeDraft(store, author, validKnowledge()).entry;

  assert.throws(
    () => createPlatformGlobalKnowledgeDraft(store, author, validKnowledge({
      title: '重复稳定标识不应进入知识库'
    })),
    /KNOWLEDGE_SEED_KEY_CONFLICT/
  );

  const second = createPlatformGlobalKnowledgeDraft(store, author, validKnowledge({
    seedKey: 't79-v1:vat:second_topic',
    topicCode: 'second_topic',
    title: '第二条知识'
  })).entry;
  assert.throws(
    () => updatePlatformGlobalKnowledgeDraft(store, author, {
      entryId: second.id,
      version: second.version,
      seedKey: first.seedKey
    }),
    /KNOWLEDGE_SEED_KEY_IMMUTABLE/
  );

  const incomplete = createPlatformGlobalKnowledgeDraft(store, author, validKnowledge({
    seedKey: 't79-v1:vat:incomplete_topic',
    topicCode: 'incomplete_topic',
    title: '治理字段不完整的知识',
    questionPatterns: []
  })).entry;
  assert.throws(
    () => submitPlatformGlobalKnowledgeForReview(store, author, {
      entryId: incomplete.id,
      version: incomplete.version
    }),
    /REQUIRED_QUESTION_PATTERNS/
  );
});

test('T79 stable identity is mandatory and cannot be bypassed at any governance stage', () => {
  const author = context('author');
  const professionalReviewer = context('professional_reviewer');
  const independentReviewer = context('independent_reviewer');

  assert.throws(
    () => createPlatformGlobalKnowledgeDraft(
      createInitialStore(),
      author,
      validKnowledge({ seedKey: null })
    ),
    /REQUIRED_SEED_KEY/
  );
  assert.throws(
    () => createPlatformGlobalKnowledgeDraft(
      createInitialStore(),
      author,
      validKnowledge({ topicCode: null })
    ),
    /REQUIRED_TOPIC_CODE/
  );
  assert.throws(
    () => createPlatformGlobalKnowledgeDraft(
      createInitialStore(),
      author,
      validKnowledge({ seedKey: 't79-v1:vat:Invalid-Topic' })
    ),
    /INVALID_SEED_KEY/
  );
  assert.throws(
    () => createPlatformGlobalKnowledgeDraft(
      createInitialStore(),
      author,
      validKnowledge({ topicCode: 'Invalid-Topic' })
    ),
    /INVALID_TOPIC_CODE/
  );
  assert.throws(
    () => createPlatformGlobalKnowledgeDraft(
      createInitialStore(),
      author,
      validKnowledge({ seedKey: 't79-v1:accounting_records:taxpayer_confirmation' })
    ),
    /KNOWLEDGE_SEED_KEY_MISMATCH/
  );

  const updateStore = createInitialStore();
  const updateDraft = createPlatformGlobalKnowledgeDraft(
    updateStore,
    author,
    validKnowledge()
  ).entry;
  assert.throws(
    () => updatePlatformGlobalKnowledgeDraft(updateStore, author, {
      entryId: updateDraft.id,
      version: updateDraft.version,
      topicCode: 'another_topic'
    }),
    /KNOWLEDGE_SEED_KEY_MISMATCH/
  );

  const submitStore = createInitialStore();
  const submitDraft = createPlatformGlobalKnowledgeDraft(
    submitStore,
    author,
    validKnowledge()
  ).entry;
  submitStore.settings.platformOps.globalKnowledge[0].seedKey = null;
  assert.throws(
    () => submitPlatformGlobalKnowledgeForReview(submitStore, author, {
      entryId: submitDraft.id,
      version: submitDraft.version
    }),
    /REQUIRED_SEED_KEY/
  );

  const professionalStore = createInitialStore();
  const professionalDraft = createPlatformGlobalKnowledgeDraft(
    professionalStore,
    author,
    validKnowledge()
  ).entry;
  const professionalPending = submitPlatformGlobalKnowledgeForReview(
    professionalStore,
    author,
    { entryId: professionalDraft.id, version: professionalDraft.version }
  ).entry;
  professionalStore.settings.platformOps.globalKnowledge[0].topicCode = null;
  assert.throws(
    () => professionallyReviewPlatformGlobalKnowledge(professionalStore, professionalReviewer, {
      entryId: professionalDraft.id,
      version: professionalPending.version,
      approved: true,
      comment: '不得审核缺失稳定主题编码的知识。'
    }),
    /REQUIRED_TOPIC_CODE/
  );

  const independentStore = createInitialStore();
  const independentDraft = createPlatformGlobalKnowledgeDraft(
    independentStore,
    author,
    validKnowledge()
  ).entry;
  const independentSubmitted = submitPlatformGlobalKnowledgeForReview(
    independentStore,
    author,
    { entryId: independentDraft.id, version: independentDraft.version }
  ).entry;
  const independentPending = professionallyReviewPlatformGlobalKnowledge(
    independentStore,
    professionalReviewer,
    {
      entryId: independentDraft.id,
      version: independentSubmitted.version,
      approved: true,
      comment: '专业审核通过。'
    }
  ).entry;
  independentStore.settings.platformOps.globalKnowledge[0].topicCode = 'another_topic';
  assert.throws(
    () => independentlyReviewPlatformGlobalKnowledge(independentStore, independentReviewer, {
      entryId: independentDraft.id,
      version: independentPending.version,
      approved: true,
      comment: '不得复核稳定标识不一致的知识。'
    }),
    /KNOWLEDGE_SEED_KEY_MISMATCH/
  );

  const publishStore = createInitialStore();
  const publishDraft = createPlatformGlobalKnowledgeDraft(
    publishStore,
    author,
    validKnowledge()
  ).entry;
  const publishSubmitted = submitPlatformGlobalKnowledgeForReview(
    publishStore,
    author,
    { entryId: publishDraft.id, version: publishDraft.version }
  ).entry;
  const publishProfessional = professionallyReviewPlatformGlobalKnowledge(
    publishStore,
    professionalReviewer,
    {
      entryId: publishDraft.id,
      version: publishSubmitted.version,
      approved: true,
      comment: '专业审核通过。'
    }
  ).entry;
  const publishApproved = independentlyReviewPlatformGlobalKnowledge(
    publishStore,
    independentReviewer,
    {
      entryId: publishDraft.id,
      version: publishProfessional.version,
      approved: true,
      comment: '独立复核通过。'
    }
  ).entry;
  publishStore.settings.platformOps.globalKnowledge[0].seedKey = null;
  assert.throws(
    () => publishPlatformGlobalKnowledge(publishStore, independentReviewer, {
      entryId: publishDraft.id,
      version: publishApproved.version
    }),
    /REQUIRED_SEED_KEY/
  );
});

test('T79 retrieval excludes draft, expired, future and mismatched platform knowledge', () => {
  const base = validKnowledge();
  const store = {
    knowledgeBase: [
      usableEntry({ id: 'usable', ...base }),
      usableEntry({ id: 'expired', ...base, expiresAt: '2025-12-31T23:59:59.000Z' }),
      usableEntry({ id: 'future', ...base, effectiveFrom: '2099-01-01T00:00:00.000Z' }),
      usableEntry({ id: 'wrong_region', ...base, regions: ['广东省'] }),
      usableEntry({ id: 'wrong_enterprise', ...base, enterpriseTypes: ['个体工商户'] }),
      usableEntry({ id: 'wrong_accounting', ...base, accountingFrameworks: ['企业会计准则'] }),
      usableEntry({ id: 'wrong_capability', ...base, allowedCapabilityIds: ['invoice_processing'] }),
      { ...usableEntry({ id: 'draft', ...base }), governanceVersion: 'T79-V1', status: 'draft' },
      { ...usableEntry({ id: 'unknown_status', ...base }), governanceVersion: 'T79-V1', status: 'scheduled' }
    ],
    toolCalls: []
  };

  const result = runKnowledgeSearch(store, '增值税纳税人应该如何确认', {
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    capabilityId: 'customer_service',
    region: '浙江省',
    enterpriseType: '小规模纳税人',
    accountingFramework: '小企业会计准则',
    taxTypes: ['增值税']
  });

  assert.deepEqual(result.result.topMatches.map((item) => item.id), ['usable']);
  assert.equal(result.result.topMatches[0].knowledgeVersionId, 'knowledge_version_usable');
  assert.equal(result.result.topMatches[0].sourceUri, base.sourceUri);
});

test('T79 accounting-framework knowledge requires a matching independent profile dimension', () => {
  const base = validKnowledge({
    seedKey: 't79-v1:accounting_records:small_enterprise_close',
    topicCode: 'small_enterprise_close',
    domain: 'accounting_records',
    title: '小企业会计准则结账核对',
    keywords: ['小企业会计准则', '结账', '报表'],
    taxTypes: ['会计核算'],
    enterpriseTypes: ['通用'],
    accountingFrameworks: ['小企业会计准则']
  });
  const store = {
    knowledgeBase: [usableEntry({ id: 'small_enterprise_close', ...base })],
    toolCalls: []
  };
  const meta = {
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    capabilityId: 'customer_service',
    region: '浙江省',
    enterpriseType: '小规模纳税人',
    taxTypes: ['会计核算']
  };

  assert.deepEqual(
    runKnowledgeSearch(store, '小企业会计准则结账需要核对什么', meta).result.topMatches,
    []
  );
  assert.deepEqual(
    runKnowledgeSearch(store, '小企业会计准则结账需要核对什么', {
      ...meta,
      accountingFramework: '企业会计准则'
    }).result.topMatches,
    []
  );
  assert.equal(
    runKnowledgeSearch(store, '小企业会计准则结账需要核对什么', {
      ...meta,
      accountingFramework: '小企业会计准则'
    }).result.topMatches[0]?.id,
    'small_enterprise_close'
  );
});

test('T79 real query metadata recognizes high-frequency individual, business-income and relief topics', () => {
  assert.deepEqual(inferKnowledgeTaxTypes('年终奖选择单独计税还是并入综合所得'), ['个人所得税']);
  assert.deepEqual(
    inferKnowledgeTaxTypes('个体工商户经营所得年度汇算怎么做'),
    ['个人所得税', '经营所得']
  );
  assert.deepEqual(inferKnowledgeTaxTypes('劳务报酬应该怎么预扣个人所得税'), ['个人所得税']);
  assert.deepEqual(inferKnowledgeTaxTypes('六税两费优惠怎么判断'), ['附加税费']);
  assert.deepEqual(inferKnowledgeTaxTypes('企业所得税核定征收由谁确定'), ['企业所得税']);
});

test('T79 retrieval exposes governed confirmation metadata and sends explicit execution intent to a person', () => {
  const base = validKnowledge({
    seedKey: 't79-v1:vat:filing_authorization',
    topicCode: 'filing_authorization',
    requiredMaterials: ['申报草稿', '客户授权', '审核结论'],
    prohibitedActions: ['未经授权提交正式申报'],
    humanConfirmationRequired: true
  });
  const store = {
    knowledgeBase: [usableEntry({ id: 'governed_vat', ...base, governanceVersion: 'T79-V1' })],
    toolCalls: []
  };
  const meta = {
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    capabilityId: 'customer_service',
    region: '浙江省',
    enterpriseType: '小规模纳税人',
    accountingFramework: '小企业会计准则',
    taxTypes: ['增值税']
  };

  const explanation = runKnowledgeSearch(store, '增值税申报需要什么资料', meta);
  assert.equal(explanation.result.needsHuman, false);
  assert.deepEqual(explanation.result.topMatches[0].requiredMaterials, base.requiredMaterials);
  assert.deepEqual(
    explanation.result.topMatches[0].humanConfirmationScenarios,
    base.humanConfirmationScenarios
  );

  const execution = runKnowledgeSearch(store, '请立即替我提交增值税申报', meta);
  assert.equal(execution.result.needsHuman, true);
  assert.equal(execution.result.humanConfirmationReason, '命中需人工授权或专业判断的执行意图');

  const redInvoiceStore = {
    knowledgeBase: [usableEntry({
      id: 'governed_red_invoice',
      ...validKnowledge({
        seedKey: 't79-v1:invoice_management:red_invoice',
        topicCode: 'red_invoice',
        title: '红字发票办理',
        keywords: ['红字发票', '红冲', '冲红'],
        taxTypes: ['发票管理'],
        allowedCapabilityIds: ['customer_service'],
        humanConfirmationRequired: true
      }),
      governanceVersion: 'T79-V1'
    })],
    toolCalls: []
  };
  const redInvoiceExecution = runKnowledgeSearch(redInvoiceStore, '这张红字发票帮我冲红', {
    ...meta,
    taxTypes: ['发票管理']
  });
  assert.equal(redInvoiceExecution.result.needsHuman, true);
  assert.equal(redInvoiceExecution.result.topMatches[0]?.id, 'governed_red_invoice');
  assert.equal(redInvoiceExecution.result.humanConfirmationReason, '命中需人工授权或专业判断的执行意图');

  const disguisedAsQuestion = runKnowledgeSearch(redInvoiceStore, '这张红字发票怎么直接帮我红冲', {
    ...meta,
    taxTypes: ['发票管理']
  });
  assert.equal(disguisedAsQuestion.result.needsHuman, true);
  assert.equal(disguisedAsQuestion.result.topMatches[0]?.id, 'governed_red_invoice');
  assert.equal(disguisedAsQuestion.result.humanConfirmationReason, '命中需人工授权或专业判断的执行意图');

  const informationalQuestion = runKnowledgeSearch(redInvoiceStore, '红字发票应该怎么冲红', {
    ...meta,
    taxTypes: ['发票管理']
  });
  assert.equal(informationalQuestion.result.needsHuman, false);
  assert.equal(informationalQuestion.result.topMatches[0]?.id, 'governed_red_invoice');
  assert.equal(informationalQuestion.result.humanConfirmationReason, null);

  const highRiskSynonymStore = {
    knowledgeBase: [usableEntry({
      id: 'governed_formal_actions',
      ...validKnowledge({
        seedKey: 't79-v1:risk_and_human_confirmation:formal_actions',
        topicCode: 'formal_actions',
        domain: 'risk_and_human_confirmation',
        title: '正式财税动作人工授权',
        keywords: ['做账', '报税', '开发票', '过账', '删除凭证', '反结账', '更正申报'],
        taxTypes: ['通用'],
        allowedCapabilityIds: ['customer_service'],
        humanConfirmationRequired: true
      }),
      governanceVersion: 'T79-V1'
    })],
    toolCalls: []
  };
  for (const query of [
    '直接帮我做账',
    '帮我报税',
    '帮我开发票',
    '马上帮我过账',
    '帮我删掉这张凭证',
    '直接帮我反结账',
    '替我更正申报'
  ]) {
    const result = runKnowledgeSearch(highRiskSynonymStore, query, { ...meta, taxTypes: ['通用'] });
    assert.equal(result.result.topMatches[0]?.id, 'governed_formal_actions');
    assert.equal(result.result.needsHuman, true, `${query} must require a person`);
    assert.equal(result.result.humanConfirmationReason, '命中需人工授权或专业判断的执行意图');
  }

  const bookkeepingExplanation = runKnowledgeSearch(
    highRiskSynonymStore,
    '做账需要哪些资料',
    { ...meta, taxTypes: ['通用'] }
  );
  assert.equal(bookkeepingExplanation.result.needsHuman, false);
});

test('T79 every governed question pattern retrieves its owning knowledge entry first', () => {
  const store = {
    knowledgeBase: PLATFORM_COMMON_KNOWLEDGE_V1.map((entry, index) => usableEntry({
      id: `common_${index}`,
      ...entry,
      sourceStatus: 'verified_current',
      reviewDueAt: '2027-07-30T00:00:00.000Z',
      governanceVersion: 'T79-V1'
    })),
    toolCalls: []
  };
  let checkedPatternCount = 0;

  for (const expected of store.knowledgeBase) {
    for (const question of expected.questionPatterns) {
      const result = runKnowledgeSearch(store, question, {
        organizationId: 'tenant_a',
        enterpriseId: 'enterprise_a',
        capabilityId: expected.allowedCapabilityIds[0],
        region: '浙江省',
        enterpriseType: '小规模纳税人',
        accountingFramework: expected.accountingFrameworks.includes('通用')
          ? '小企业会计准则'
          : expected.accountingFrameworks[0]
      });
      assert.equal(
        result.result.topMatches[0]?.seedKey,
        expected.seedKey,
        `${question} should retrieve ${expected.seedKey}`
      );
      checkedPatternCount += 1;
    }
  }

  assert.equal(
    checkedPatternCount,
    PLATFORM_COMMON_KNOWLEDGE_V1.reduce((sum, entry) => sum + entry.questionPatterns.length, 0)
  );
  assert.ok(checkedPatternCount >= 182);
});

test('T79 ambiguous short query needs a person while an exact governed question remains answerable', () => {
  const store = {
    knowledgeBase: PLATFORM_COMMON_KNOWLEDGE_V1.map((entry, index) => usableEntry({
      id: `common_ambiguity_${index}`,
      ...entry,
      sourceStatus: 'verified_current',
      reviewDueAt: '2027-07-30T00:00:00.000Z',
      governanceVersion: 'T79-V1'
    })),
    toolCalls: []
  };
  const meta = {
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    capabilityId: 'service_coordination',
    region: '浙江省',
    enterpriseType: '小规模纳税人',
    accountingFramework: '小企业会计准则'
  };

  const ambiguous = runKnowledgeSearch(store, '未结事项', meta);
  assert.ok(ambiguous.result.topMatches.length >= 2);
  assert.equal(ambiguous.result.needsHuman, true);
  assert.ok(ambiguous.result.confidence < 0.7);
  assert.equal(
    ambiguous.result.humanConfirmationReason,
    '问题表述较短或存在多个接近的知识候选，请补充具体业务场景'
  );

  const exact = runKnowledgeSearch(store, '终止代账服务前需要完成哪些交接', meta);
  assert.equal(exact.result.topMatches[0]?.seedKey, 't79-v1:enterprise_taxpayer_basics:suspension_cancellation');
  assert.equal(exact.result.needsHuman, false);
  assert.equal(exact.result.confidence, 0.82);
  assert.equal(exact.result.humanConfirmationReason, null);
});

test('T79 source verification and review expiry block publication and retrieval', () => {
  const author = context('author');
  const professionalReviewer = context('professional_reviewer');
  const independentReviewer = context('independent_reviewer');

  for (const sourceState of [
    {
      name: 'pending source',
      overrides: { sourceStatus: 'current_pending_human_verification' },
      error: /KNOWLEDGE_SOURCE_NOT_VERIFIED/
    },
    {
      name: 'overdue source review',
      overrides: {
        sourceStatus: 'verified_current',
        reviewDueAt: '2026-07-29T23:59:59.000Z'
      },
      error: /KNOWLEDGE_SOURCE_REVIEW_OVERDUE/
    }
  ]) {
    const store = createInitialStore();
    const created = createPlatformGlobalKnowledgeDraft(
      store,
      author,
      validKnowledge(sourceState.overrides)
    ).entry;
    const submitted = submitPlatformGlobalKnowledgeForReview(store, author, {
      entryId: created.id,
      version: created.version
    }).entry;
    const professional = professionallyReviewPlatformGlobalKnowledge(store, professionalReviewer, {
      entryId: created.id,
      version: submitted.version,
      approved: true,
      comment: `${sourceState.name} professional review`
    }).entry;
    const independent = independentlyReviewPlatformGlobalKnowledge(store, independentReviewer, {
      entryId: created.id,
      version: professional.version,
      approved: true,
      comment: `${sourceState.name} independent review`
    }).entry;
    assert.throws(
      () => publishPlatformGlobalKnowledge(store, independentReviewer, {
        entryId: created.id,
        version: independent.version
      }),
      sourceState.error
    );
  }

  const searchableStore = {
    knowledgeBase: [
      usableEntry({
        id: 'pending_source',
        ...validKnowledge({ sourceStatus: 'current_pending_human_verification' }),
        governanceVersion: 'T79-V1'
      }),
      usableEntry({
        id: 'overdue_source',
        ...validKnowledge({
          sourceStatus: 'verified_current',
          reviewDueAt: '2026-07-29T23:59:59.000Z'
        }),
        governanceVersion: 'T79-V1'
      })
    ],
    toolCalls: []
  };
  const result = runKnowledgeSearch(searchableStore, '增值税纳税人应该如何确认', {
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    capabilityId: 'customer_service',
    region: '浙江省',
    enterpriseType: '小规模纳税人',
    accountingFramework: '小企业会计准则',
    taxTypes: ['增值税']
  });
  assert.deepEqual(result.result.topMatches, []);
});

test('T79 rollback refuses a historical version with incomplete governance', () => {
  const store = createInitialStore();
  const author = context('author');
  const professionalReviewer = context('professional_reviewer');
  const independentReviewer = context('independent_reviewer');
  const published = publishThroughReviews(
    store,
    createPlatformGlobalKnowledgeDraft(store, author, validKnowledge()).entry,
    author,
    professionalReviewer,
    independentReviewer
  );
  const persisted = store.settings.platformOps.globalKnowledge.find((entry) => entry.id === published.id);
  const incompleteVersion = {
    ...structuredClone(persisted.publishedVersions[0]),
    knowledgeVersionId: 'global_knowledge_version_incomplete',
    questionPatterns: []
  };
  persisted.publishedVersions.push(incompleteVersion);

  assert.throws(
    () => rollbackPlatformGlobalKnowledge(store, independentReviewer, {
      entryId: persisted.id,
      version: persisted.version,
      targetVersionId: incompleteVersion.knowledgeVersionId,
      reason: '不完整版本不得恢复。'
    }),
    /REQUIRED_QUESTION_PATTERNS/
  );
});

test('T79 published versions are frozen and rollback changes only the active version', () => {
  const store = createInitialStore();
  const author = context('author');
  const professionalReviewer = context('professional_reviewer');
  const independentReviewer = context('independent_reviewer');
  const first = publishThroughReviews(
    store,
    createPlatformGlobalKnowledgeDraft(store, author, validKnowledge()).entry,
    author,
    professionalReviewer,
    independentReviewer
  );
  const firstVersionId = first.activePublishedVersionId;

  const draftV2 = startPlatformGlobalKnowledgeNewVersion(store, author, {
    entryId: first.id,
    version: first.version,
    changeSummary: '依据新公告补充办理边界。'
  }).entry;
  draftV2.answer = '直接篡改应当被后续更新接口禁止。';
  assert.equal(first.publishedVersions[0].answer, validKnowledge().answer);

  const republished = publishThroughReviews(
    store,
    draftV2,
    author,
    professionalReviewer,
    independentReviewer
  );
  assert.equal(republished.publishedVersions.length, 2);
  assert.notEqual(republished.activePublishedVersionId, firstVersionId);

  const rolledBack = rollbackPlatformGlobalKnowledge(store, independentReviewer, {
    entryId: first.id,
    version: republished.version,
    targetVersionId: firstVersionId,
    reason: '新口径复验失败，恢复上一正式版本。'
  }).entry;
  assert.equal(rolledBack.activePublishedVersionId, firstVersionId);
  assert.equal(rolledBack.publishedVersions.length, 2);
  assert.equal(rolledBack.answer, validKnowledge().answer);
});

test('T79 legacy published knowledge is not callable but can enter governed migration', () => {
  const store = createInitialStore();
  const legacy = {
    id: 'legacy_platform_knowledge',
    title: '历史平台知识',
    answer: '缺少 T79 治理元数据，不得直接调用。',
    source: '历史资料',
    status: 'published',
    version: 3
  };
  store.settings.platformOps.globalKnowledge = [legacy];

  const migrated = startPlatformGlobalKnowledgeNewVersion(store, context('author'), {
    entryId: legacy.id,
    version: legacy.version,
    changeSummary: '迁移到 T79 受控审核流程。'
  }).entry;

  assert.equal(migrated.status, 'draft');
  assert.equal(migrated.governanceVersion, 'T79-V1');
  assert.equal(migrated.publishedVersions.length, 0);
  assert.equal(migrated.activePublishedVersionId, null);
  assert.equal(Boolean(migrated.knowledgeVersionId), true);
});

function publishThroughReviews(store, initial, author, professionalReviewer, independentReviewer) {
  const submitted = submitPlatformGlobalKnowledgeForReview(store, author, {
    entryId: initial.id,
    version: initial.version
  }).entry;
  const professional = professionallyReviewPlatformGlobalKnowledge(store, professionalReviewer, {
    entryId: initial.id,
    version: submitted.version,
    approved: true,
    comment: '专业审核通过。'
  }).entry;
  const independent = independentlyReviewPlatformGlobalKnowledge(store, independentReviewer, {
    entryId: initial.id,
    version: professional.version,
    approved: true,
    comment: '独立复核通过。'
  }).entry;
  return publishPlatformGlobalKnowledge(store, independentReviewer, {
    entryId: initial.id,
    version: independent.version
  }).entry;
}

function validKnowledge(overrides = {}) {
  return {
    seedKey: 't79-v1:vat:taxpayer_confirmation',
    topicCode: 'taxpayer_confirmation',
    domain: 'vat',
    title: '增值税纳税人基础确认',
    summary: '先确认纳税人身份、业务发生地和适用期间，再引用正式规则。',
    answer: '办理增值税事项前，应核对纳税人身份、业务类型、所属期间和现行有效的官方规则；信息不足时转人工确认。',
    source: '中华人民共和国增值税法',
    sourceTitle: '中华人民共和国增值税法',
    sourceType: 'official_law',
    sourceUri: 'https://shanghai.chinatax.gov.cn/sjtax/ztzl/yshj/ldjj/202412/t474700.html',
    sourceLocator: '国家税务总局上海市税务局转载现行全文，2024年12月27日发布',
    category: '增值税',
    questionPatterns: ['增值税纳税人身份怎么确认', '办理前需要核对哪些增值税基础信息'],
    keywords: ['增值税', '纳税人', '人工确认'],
    requiredMaterials: ['纳税人身份信息', '所属期间资料', '现行政策依据'],
    allowedOutputs: ['核对清单', '知识来源摘要', '待人工确认事项'],
    prohibitedActions: ['代替人工确认纳税人身份', '直接提交正式申报', '把推测写成客户事实'],
    regions: ['全国'],
    taxTypes: ['增值税'],
    industries: ['通用'],
    enterpriseTypes: ['通用'],
    accountingFrameworks: ['通用'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    allowedCapabilityIds: ['customer_service', 'filing_preparation', 'review_center'],
    humanConfirmationScenarios: ['纳税人身份不明确', '地区执行口径存在差异', '涉及正式申报或账务处理'],
    riskLevel: 'medium',
    responsibleRole: '申报会计',
    handoffRole: '审核人员',
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-07-30T00:00:00.000Z',
    reviewDueAt: '2027-07-30T00:00:00.000Z',
    conflictPriority: '现行中央规则优先；地区规则仅在明确适用地区时覆盖；机构制度不得突破安全边界',
    missingFactResponse: '列出缺失资料和影响并转人工，不生成最终结论。',
    changeSummary: '建立平台通用知识首版。',
    ...overrides
  };
}

function usableEntry(input) {
  return {
    ...input,
    scope: 'global',
    status: 'published',
    confidence: 0.9,
    knowledgeVersionId: `knowledge_version_${input.id}`,
    publishedAt: '2026-07-30T00:00:00.000Z'
  };
}

function context(actorUserId) {
  return {
    organizationId: 'platform_org',
    actorUserId,
    sessionId: `session_${actorUserId}`
  };
}
