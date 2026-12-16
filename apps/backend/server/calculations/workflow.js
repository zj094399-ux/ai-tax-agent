import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import { runCalculationEngine } from '../logic.js';
import { canAccessEnterprise, hasPermission } from '../security/access-context.js';

export function executeCalculation(store, context, payload) {
  store.calculationAttempts = Array.isArray(store.calculationAttempts)
    ? store.calculationAttempts
    : [];
  if (!hasPermission(context, PERMISSIONS.CALCULATION_EXECUTE)) {
    throw codedError('PERMISSION_DENIED');
  }
  if (!canAccessEnterprise(store, context, payload.enterpriseId)) {
    throw codedError('CALCULATION_NOT_FOUND');
  }
  const attempt = {
    id: `calculation_attempt_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId: payload.enterpriseId,
    actorUserId: context.actorUserId,
    calculatorSet: [],
    ruleVersion: 'p2-cn-tax-rules-2026.06-demo',
    status: 'failed',
    inputSummary: { queryLength: String(payload.query || '').length },
    outputSummary: null,
    errorCode: null,
    errorMessage: '',
    externalApiCalled: false,
    createdAt: new Date().toISOString()
  };
  store.calculationAttempts.unshift(attempt);
  try {
    if (payload.simulateFailure === true) throw codedError('CALCULATION_SIMULATED_FAILURE');
    const result = runCalculationEngine(String(payload.query || ''), {
      sessionId: payload.sessionId
    });
    attempt.calculatorSet = result.toolCall.output.calculators;
    attempt.ruleVersion = result.toolCall.output.rule_version || attempt.ruleVersion;
    attempt.status = result.toolCall.status === 'success' ? 'succeeded' : 'failed';
    attempt.outputSummary = {
      calculationMode: result.toolCall.output.calculation_mode,
      resultKeys: Object.keys(result.toolCall.output.results || {}),
      riskCount: result.toolCall.output.risks?.length || 0
    };
    if (attempt.status !== 'succeeded') {
      attempt.errorCode = 'CALCULATION_INPUT_INCOMPLETE';
      attempt.errorMessage = '关键参数不足，未生成正式测算结果';
    }
    store.toolCalls.unshift({
      ...result.toolCall,
      organizationId: context.organizationId,
      enterpriseId: payload.enterpriseId
    });
    return { ok: attempt.status === 'succeeded', result, attempt };
  } catch (error) {
    attempt.status = 'rolled_back';
    attempt.errorCode = error.code || 'CALCULATION_FAILED';
    attempt.errorMessage = String(error.message || '计算失败').slice(0, 500);
    return { ok: false, error: attempt.errorCode, attempt };
  }
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
