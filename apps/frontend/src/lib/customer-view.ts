import type { BackendChatMessage } from './agency-api';

const internalRecordIdPattern = /\b(?:ticket|tax_task|business_case|business_object|attachment|voucher_draft|approval_request)_[a-z0-9-]+\b/gi;

export function isCustomerAuthoredMessage(message: BackendChatMessage): boolean {
  return message.role === 'user';
}

export function customerVisibleMessage(message: BackendChatMessage): string {
  if (isCustomerAuthoredMessage(message)) return message.content;
  const parsed = parseStructuredAgentMessage(message.content);
  if (!parsed) return sanitizeCustomerText(message.content);
  delete parsed['企业信息'];
  delete parsed['任务编号'];

  const lines = [textValue(parsed['任务类型']) || '服务事项'];
  const materials = textList(parsed['所需资料']);
  if (materials.length) {
    lines.push('', '请准备以下资料：', ...materials.map((item, index) => `${index + 1}. ${item}`));
  }
  const suggestion = textValue(parsed['处理建议']);
  if (suggestion) lines.push('', `办理提示：${suggestion}`);
  const risks = textList(parsed['风险提示']);
  if (risks.length) lines.push('', ...risks.map((item) => `注意：${customerRiskText(item)}`));
  const nextAction = textValue(parsed['下一步操作']);
  if (nextAction) lines.push('', `下一步：${customerNextAction(nextAction)}`);
  return sanitizeCustomerText(lines.join('\n'));
}

function sanitizeCustomerText(value: string): string {
  return value
    .replace(internalRecordIdPattern, '')
    .replace(/[ \t]+([，。；：])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function parseStructuredAgentMessage(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    return textValue(record['任务类型']) ? { ...record } : null;
  } catch {
    return null;
  }
}

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(textValue).filter(Boolean) : [];
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function customerNextAction(value: string): string {
  if (value === '提交审批') return '资料提交后由财税人员审核并继续办理';
  return value;
}

function customerRiskText(value: string): string {
  if (value === '正式财税操作必须经过财税运营中心审核。') return '正式办理结果需要财税人员审核确认。';
  return value;
}
