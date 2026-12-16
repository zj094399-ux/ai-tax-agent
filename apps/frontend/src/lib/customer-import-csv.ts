export type CustomerImportRow = {
  company: string;
  contactName: string;
  username: string;
  initialPassword: string;
};

export type CustomerImportCredential = {
  company: string;
  contactName: string;
  username: string;
  initialPassword: string;
};

const headers = ['企业名称', '联系人', '登录账号', '初始密码'] as const;

export function parseCustomerImportCsv(content: string): CustomerImportRow[] {
  const records = parseCsvRecords(String(content || '').replace(/^\uFEFF/, ''));
  if (!records.length) throw new Error('文件中没有可导入的数据');
  const header = records[0].map((value) => value.trim());
  const missing = headers.filter((label) => !header.includes(label));
  if (missing.length) throw new Error(`缺少表头：${missing.join('、')}`);
  const positions = Object.fromEntries(headers.map((label) => [label, header.indexOf(label)]));
  return records
    .slice(1)
    .filter((record) => record.some((value) => value.trim()))
    .map((record) => ({
      company: cell(record, positions['企业名称']),
      contactName: cell(record, positions['联系人']),
      username: cell(record, positions['登录账号']),
      initialPassword: cell(record, positions['初始密码'])
    }));
}

export function buildCustomerImportTemplate(): string {
  return csvFile([
    [...headers],
    ['杭州示例企业有限公司', '张经理', 'customer_example', '']
  ]);
}

export function buildCustomerCredentialCsv(rows: CustomerImportCredential[]): string {
  return csvFile([
    [...headers],
    ...rows.map((row) => [
      row.company,
      row.contactName,
      row.username,
      row.initialPassword
    ])
  ]);
}

function parseCsvRecords(content: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (quoted) {
      if (character === '"' && content[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        value += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
    } else if (character === ',') {
      record.push(value);
      value = '';
    } else if (character === '\n') {
      record.push(value.replace(/\r$/, ''));
      records.push(record);
      record = [];
      value = '';
    } else {
      value += character;
    }
  }
  if (quoted) throw new Error('CSV 文件存在未闭合的引号');
  if (value || record.length) {
    record.push(value.replace(/\r$/, ''));
    records.push(record);
  }
  return records;
}

function cell(record: string[], index: number): string {
  return String(record[index] || '').trim();
}

function csvFile(records: string[][]): string {
  const lines = records.map((record) => record.map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function csvCell(value: string): string {
  const protectedValue = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${protectedValue.replaceAll('"', '""')}"`;
}
