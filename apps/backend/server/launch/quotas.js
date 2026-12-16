export const LAUNCH_QUOTA_CODES = Object.freeze({
  organization: 'LAUNCH_ORGANIZATION_LIMIT_REACHED',
  customer_account: 'LAUNCH_CUSTOMER_LIMIT_REACHED',
  finance_user: 'LAUNCH_FINANCE_USER_LIMIT_REACHED'
});

const LAUNCH_QUOTA_MESSAGES = Object.freeze({
  LAUNCH_ORGANIZATION_LIMIT_REACHED: '首发最多开放 5 家机构，请先停用闲置机构或完成扩容验收。',
  LAUNCH_CUSTOMER_LIMIT_REACHED: '每家机构首发最多开放 100 个企业客户账号。',
  LAUNCH_FINANCE_USER_LIMIT_REACHED: '每家机构首发最多开放 5 名财税人员，机构管理员也占一个名额。'
});

export function launchQuotaMessage(code) {
  return LAUNCH_QUOTA_MESSAGES[code] || '';
}

export function assertQuotaAvailable({ resource, current, requested = 1, limit } = {}) {
  const code = LAUNCH_QUOTA_CODES[resource];
  if (!code) throw coded('LAUNCH_QUOTA_RESOURCE_INVALID', 400);
  const values = [current, requested, limit].map(Number);
  if (!values.every(Number.isInteger)
    || values[0] < 0
    || values[1] < 1
    || values[2] < 1) {
    throw coded('LAUNCH_QUOTA_INPUT_INVALID', 400);
  }
  if (values[0] + values[1] <= values[2]) return;
  const error = coded(code, 409);
  error.quota = Object.freeze({
    resource,
    current: values[0],
    requested: values[1],
    limit: values[2]
  });
  throw error;
}

function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
