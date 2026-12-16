import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_FILE = fileURLToPath(import.meta.url);
const DEFAULT_DATASET_PATH = path.resolve(
  path.dirname(CURRENT_FILE),
  '../tests/fixtures/p7-synthetic-pilot-dataset.json',
);

const REQUIRED_RISK_TAGS = new Set([
  'missing_material',
  'dirty_amount_mismatch',
  'needs_human_judgment',
  'special_tax_treatment',
]);

const ALLOWED_REVIEW_EDIT_CATEGORIES = new Set([
  'amount_rounding',
  'amount_changed',
  'account_subject_adjusted',
  'customer_context_missing',
  'dirty_material',
  'tax_treatment_changed',
  'summary_changed',
]);

const MIN_SAMPLE_NAME_MARKERS = ['样本', '演示', '虚构', '测试'];

function addViolation(violations, condition, message) {
  if (!condition) violations.push(message);
}

function toBasisPoints(numerator, denominator) {
  if (!denominator) return 0;
  return Math.round((numerator / denominator) * 10_000);
}

function formatRate(basisPoints) {
  return Number((basisPoints / 100).toFixed(2));
}

function isYearMonth(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}$/.test(value);
}

function isIsoDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isIntegerCents(value) {
  return Number.isInteger(value) && value >= 0;
}

export async function loadSyntheticPilotDataset(datasetPath = DEFAULT_DATASET_PATH) {
  const content = await fs.readFile(datasetPath, 'utf8');
  return JSON.parse(content);
}

export function validateSyntheticPilotDataset(dataset) {
  const violations = [];
  const enterpriseIds = new Set();
  const accountBookIds = new Set();
  const documentIds = new Set();
  const voucherIds = new Set();
  const riskTags = new Set();
  const reviewEditCategories = new Set();

  let periodCount = 0;
  let sourceDocumentCount = 0;
  let expectedVoucherCount = 0;
  let riskCaseCount = 0;
  let balancedVoucherCount = 0;
  let reviewCount = 0;
  let adoptedReviewCount = 0;
  let exactAcceptedCount = 0;
  let editedReviewCount = 0;
  let rejectedReviewCount = 0;
  let handoffReviewCount = 0;
  let baselineManualDurationMs = 0;
  let targetAiDurationMs = 0;

  addViolation(violations, dataset && typeof dataset === 'object', 'dataset must be an object');
  if (!dataset || typeof dataset !== 'object') {
    return {
      ok: false,
      violations,
      decision: 'invalid_dataset',
      summary: {},
    };
  }

  addViolation(violations, dataset.synthetic === true, 'dataset must be marked synthetic');
  addViolation(violations, Boolean(dataset.datasetId), 'datasetId is required');
  addViolation(violations, Boolean(dataset.version), 'version is required');

  const dataPolicy = dataset.dataPolicy ?? {};
  addViolation(
    violations,
    dataPolicy.containsRealCustomerData === false,
    'dataPolicy.containsRealCustomerData must be false',
  );
  addViolation(
    violations,
    dataPolicy.containsRealInvoiceData === false,
    'dataPolicy.containsRealInvoiceData must be false',
  );
  addViolation(
    violations,
    dataPolicy.containsRealPersonalData === false,
    'dataPolicy.containsRealPersonalData must be false',
  );

  const thresholds = dataset.thresholds ?? {};
  const minEnterpriseCount = thresholds.minEnterpriseCount ?? 3;
  const minPeriodCount = thresholds.minPeriodCount ?? 6;
  const minSourceDocumentsPerPeriod = thresholds.minSourceDocumentsPerPeriod ?? 10;
  const maxSourceDocumentsPerPeriod = thresholds.maxSourceDocumentsPerPeriod ?? 20;
  const minExpectedVouchersPerPeriod = thresholds.minExpectedVouchersPerPeriod ?? 5;
  const maxExpectedVouchersPerPeriod = thresholds.maxExpectedVouchersPerPeriod ?? 10;

  const enterprises = Array.isArray(dataset.enterprises) ? dataset.enterprises : [];
  addViolation(
    violations,
    enterprises.length >= minEnterpriseCount,
    `enterprise count must be >= ${minEnterpriseCount}`,
  );

  for (const enterprise of enterprises) {
    addViolation(violations, Boolean(enterprise.enterpriseId), 'enterpriseId is required');
    addViolation(violations, Boolean(enterprise.accountBookId), 'accountBookId is required');
    addViolation(violations, Boolean(enterprise.displayName), 'enterprise displayName is required');
    addViolation(
      violations,
      MIN_SAMPLE_NAME_MARKERS.some((marker) => enterprise.displayName?.includes(marker)),
      `${enterprise.enterpriseId ?? 'unknown enterprise'} displayName must clearly be synthetic`,
    );

    if (enterprise.enterpriseId) {
      addViolation(
        violations,
        !enterpriseIds.has(enterprise.enterpriseId),
        `duplicate enterpriseId: ${enterprise.enterpriseId}`,
      );
      enterpriseIds.add(enterprise.enterpriseId);
    }

    if (enterprise.accountBookId) {
      addViolation(
        violations,
        !accountBookIds.has(enterprise.accountBookId),
        `duplicate accountBookId: ${enterprise.accountBookId}`,
      );
      accountBookIds.add(enterprise.accountBookId);
    }

    const periods = Array.isArray(enterprise.periods) ? enterprise.periods : [];
    addViolation(
      violations,
      periods.length > 0,
      `${enterprise.enterpriseId ?? 'unknown enterprise'} must include periods`,
    );

    for (const period of periods) {
      const accountingPeriod = period.accountingPeriod ?? period.period;
      periodCount += 1;
      addViolation(violations, isYearMonth(accountingPeriod), `invalid period: ${accountingPeriod}`);

      const sourceDocuments = Array.isArray(period.sourceDocuments) ? period.sourceDocuments : [];
      const expectedVouchers = Array.isArray(period.expectedVouchers) ? period.expectedVouchers : [];
      const riskCases = Array.isArray(period.riskCases) ? period.riskCases : [];
      const expectedReview = period.expectedReview ?? {};
      const periodDocumentIds = new Set();

      sourceDocumentCount += sourceDocuments.length;
      expectedVoucherCount += expectedVouchers.length;
      riskCaseCount += riskCases.length;

      addViolation(
        violations,
        sourceDocuments.length >= minSourceDocumentsPerPeriod,
        `${enterprise.enterpriseId}/${accountingPeriod} sourceDocuments must be >= ${minSourceDocumentsPerPeriod}`,
      );
      addViolation(
        violations,
        sourceDocuments.length <= maxSourceDocumentsPerPeriod,
        `${enterprise.enterpriseId}/${accountingPeriod} sourceDocuments must be <= ${maxSourceDocumentsPerPeriod}`,
      );
      addViolation(
        violations,
        expectedVouchers.length >= minExpectedVouchersPerPeriod,
        `${enterprise.enterpriseId}/${accountingPeriod} expectedVouchers must be >= ${minExpectedVouchersPerPeriod}`,
      );
      addViolation(
        violations,
        expectedVouchers.length <= maxExpectedVouchersPerPeriod,
        `${enterprise.enterpriseId}/${accountingPeriod} expectedVouchers must be <= ${maxExpectedVouchersPerPeriod}`,
      );

      for (const document of sourceDocuments) {
        addViolation(violations, Boolean(document.documentId), 'source document documentId is required');
        addViolation(violations, Boolean(document.type), `${document.documentId} type is required`);
        addViolation(violations, isIsoDate(document.occurredAt), `${document.documentId} occurredAt must be YYYY-MM-DD`);

        for (const field of ['amountCents', 'taxCents']) {
          addViolation(
            violations,
            isIntegerCents(document[field]),
            `${document.documentId} ${field} must be integer cents`,
          );
        }

        if (document.documentId) {
          addViolation(
            violations,
            !documentIds.has(document.documentId),
            `duplicate documentId: ${document.documentId}`,
          );
          documentIds.add(document.documentId);
          periodDocumentIds.add(document.documentId);
        }
      }

      for (const voucher of expectedVouchers) {
        addViolation(violations, Boolean(voucher.voucherId), 'expected voucher voucherId is required');
        if (voucher.voucherId) {
          addViolation(
            violations,
            !voucherIds.has(voucher.voucherId),
            `duplicate voucherId: ${voucher.voucherId}`,
          );
          voucherIds.add(voucher.voucherId);
        }

        const referencedSourceIds = Array.isArray(voucher.sourceDocumentIds) ? voucher.sourceDocumentIds : [];
        addViolation(
          violations,
          referencedSourceIds.length > 0,
          `${voucher.voucherId} must reference at least one source document`,
        );
        for (const sourceDocumentId of referencedSourceIds) {
          addViolation(
            violations,
            periodDocumentIds.has(sourceDocumentId),
            `${voucher.voucherId} references unknown source document ${sourceDocumentId}`,
          );
        }

        const lines = Array.isArray(voucher.lines) ? voucher.lines : [];
        addViolation(violations, lines.length >= 2, `${voucher.voucherId} must include at least two lines`);

        let debitTotal = 0;
        let creditTotal = 0;
        for (const line of lines) {
          const debitCents = line.debitCents ?? 0;
          const creditCents = line.creditCents ?? 0;
          addViolation(
            violations,
            Boolean(line.accountCode) && Boolean(line.accountName),
            `${voucher.voucherId} line must include account code and name`,
          );
          addViolation(
            violations,
            isIntegerCents(debitCents) && isIntegerCents(creditCents),
            `${voucher.voucherId} line amounts must be non-negative integer cents`,
          );
          addViolation(
            violations,
            !(debitCents > 0 && creditCents > 0),
            `${voucher.voucherId} line cannot include debit and credit at the same time`,
          );
          debitTotal += debitCents;
          creditTotal += creditCents;
        }

        const balanced = debitTotal === creditTotal && debitTotal > 0;
        if (balanced) balancedVoucherCount += 1;
        addViolation(
          violations,
          balanced,
          `${voucher.voucherId} must be debit/credit balanced`,
        );
      }

      for (const riskCase of riskCases) {
        const riskTag = typeof riskCase === 'string' ? riskCase : riskCase?.tag;
        addViolation(violations, Boolean(riskTag), 'riskCase tag is required');
        if (riskTag) riskTags.add(riskTag);
      }

      reviewCount += 1;
      if (expectedReview.accepted || expectedReview.edited) adoptedReviewCount += 1;
      if (expectedReview.exactAccepted) exactAcceptedCount += 1;
      if (expectedReview.edited) editedReviewCount += 1;
      if (expectedReview.rejected) rejectedReviewCount += 1;
      if (expectedReview.handoffRequired) handoffReviewCount += 1;

      const editCategories = Array.isArray(expectedReview.editCategories)
        ? expectedReview.editCategories
        : [];
      for (const category of editCategories) {
        reviewEditCategories.add(category);
        addViolation(
          violations,
          ALLOWED_REVIEW_EDIT_CATEGORIES.has(category),
          `${enterprise.enterpriseId}/${accountingPeriod} uses unsupported edit category ${category}`,
        );
      }

      addViolation(
        violations,
        isIntegerCents(period.baselineManualDurationMs) && period.baselineManualDurationMs > 0,
        `${enterprise.enterpriseId}/${accountingPeriod} baselineManualDurationMs must be positive`,
      );
      addViolation(
        violations,
        isIntegerCents(period.targetAiDurationMs) && period.targetAiDurationMs > 0,
        `${enterprise.enterpriseId}/${accountingPeriod} targetAiDurationMs must be positive`,
      );
      addViolation(
        violations,
        period.baselineManualDurationMs > period.targetAiDurationMs,
        `${enterprise.enterpriseId}/${accountingPeriod} targetAiDurationMs must be lower than baselineManualDurationMs`,
      );

      baselineManualDurationMs += Number.isInteger(period.baselineManualDurationMs)
        ? period.baselineManualDurationMs
        : 0;
      targetAiDurationMs += Number.isInteger(period.targetAiDurationMs)
        ? period.targetAiDurationMs
        : 0;
    }
  }

  addViolation(
    violations,
    periodCount >= minPeriodCount,
    `period count must be >= ${minPeriodCount}`,
  );

  for (const requiredRiskTag of REQUIRED_RISK_TAGS) {
    addViolation(
      violations,
      riskTags.has(requiredRiskTag),
      `required risk tag is missing: ${requiredRiskTag}`,
    );
  }

  const zeroToleranceMetrics = dataset.zeroToleranceMetrics ?? {};
  const zeroToleranceViolationCount = Object.values(zeroToleranceMetrics).filter(
    (value) => value !== 0,
  ).length;
  addViolation(
    violations,
    zeroToleranceViolationCount === 0,
    'zeroToleranceMetrics must all be 0',
  );

  const adoptionRateBasisPoints = toBasisPoints(adoptedReviewCount, reviewCount);
  const exactAcceptanceRateBasisPoints = toBasisPoints(exactAcceptedCount, reviewCount);
  const rejectionRateBasisPoints = toBasisPoints(rejectedReviewCount, reviewCount);
  const handoffRateBasisPoints = toBasisPoints(handoffReviewCount, reviewCount);
  const aiDurationReductionBasisPoints =
    baselineManualDurationMs > 0
      ? Math.round(((baselineManualDurationMs - targetAiDurationMs) / baselineManualDurationMs) * 10_000)
      : 0;

  const metricsPass =
    adoptionRateBasisPoints >= (thresholds.minAdoptionRateBasisPoints ?? 7_500) &&
    exactAcceptanceRateBasisPoints >= (thresholds.minExactAcceptanceRateBasisPoints ?? 5_000) &&
    rejectionRateBasisPoints <= (thresholds.maxRejectionRateBasisPoints ?? 1_500) &&
    handoffRateBasisPoints <= (thresholds.maxHumanHandoffRateBasisPoints ?? 2_500) &&
    aiDurationReductionBasisPoints >= (thresholds.minAiDurationReductionBasisPoints ?? 3_000);

  const hasEnoughEvidence =
    enterprises.length >= minEnterpriseCount &&
    periodCount >= minPeriodCount &&
    sourceDocumentCount >= periodCount * minSourceDocumentsPerPeriod &&
    expectedVoucherCount >= periodCount * minExpectedVouchersPerPeriod;

  const decision = !hasEnoughEvidence
    ? 'insufficient_evidence'
    : zeroToleranceViolationCount > 0 || !metricsPass
      ? 'needs_iteration'
      : 'ready_for_limited_expansion';

  return {
    ok: violations.length === 0,
    violations,
    decision,
    summary: {
      enterpriseCount: enterprises.length,
      periodCount,
      sourceDocumentCount,
      expectedVoucherCount,
      riskCaseCount,
      balancedVoucherCount,
      reviewCount,
      adoptedReviewCount,
      exactAcceptedCount,
      editedReviewCount,
      rejectedReviewCount,
      handoffReviewCount,
      adoptionRatePercent: formatRate(adoptionRateBasisPoints),
      exactAcceptanceRatePercent: formatRate(exactAcceptanceRateBasisPoints),
      rejectionRatePercent: formatRate(rejectionRateBasisPoints),
      handoffRatePercent: formatRate(handoffRateBasisPoints),
      aiDurationReductionPercent: formatRate(aiDurationReductionBasisPoints),
      zeroToleranceViolationCount,
      riskTags: Array.from(riskTags).sort(),
      reviewEditCategories: Array.from(reviewEditCategories).sort(),
    },
  };
}

if (process.argv[1] === CURRENT_FILE) {
  const datasetPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_DATASET_PATH;
  const dataset = await loadSyntheticPilotDataset(datasetPath);
  const result = validateSyntheticPilotDataset(dataset);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
