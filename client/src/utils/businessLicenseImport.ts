export type BusinessLicenseImportField =
  | 'companyName'
  | 'taxpayerCode'
  | 'legalPerson'
  | 'registeredAddress'
  | 'companyType'
  | 'vatRate'
  | 'accountingCompany'
  | 'remark';

export interface BusinessLicenseIdentityLike {
  key?: string;
  companyName?: string;
  taxpayerCode?: string;
}

const HEADER_FIELD: Record<string, BusinessLicenseImportField> = {
  公司名称: 'companyName',
  企业名称: 'companyName',
  纳税人识别码: 'taxpayerCode',
  纳税人识别号: 'taxpayerCode',
  统一社会信用代码: 'taxpayerCode',
  法人代表: 'legalPerson',
  法定代表人: 'legalPerson',
  注册地址: 'registeredAddress',
  企业注册地址: 'registeredAddress',
  住所: 'registeredAddress',
  企业住所: 'registeredAddress',
  公司类型: 'companyType',
  纳税人类型: 'companyType',
  增值税税率: 'vatRate',
  税率: 'vatRate',
  代账公司: 'accountingCompany',
  备注: 'remark',
};

// 这些字段来自其他业务表或公式计算，导入时跳过，保存后再按现有逻辑自动派生。
export const BUSINESS_LICENSE_DERIVED_HEADERS = new Set([
  '开店数量',
  '店铺销售额',
  '近12个月销售额',
  '进项票',
  '销项票',
  '进项差额',
  '图片',
  '创建时间',
]);

export function businessLicenseImportField(header: string): BusinessLicenseImportField | null {
  const h = String(header || '').trim().replace(/\s+/g, '').replace(/[＊*]/g, '');
  if (!h || BUSINESS_LICENSE_DERIVED_HEADERS.has(h)) return null;
  return HEADER_FIELD[h] || null;
}

export function normalizeBusinessLicenseCompany(value: unknown): string {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '');
}

export function normalizeBusinessLicenseTaxpayer(value: unknown): string {
  return String(value || '').trim().replace(/\s+/g, '').toUpperCase();
}

export function findBusinessLicenseDuplicate<T extends BusinessLicenseIdentityLike>(
  records: T[],
  candidate: BusinessLicenseIdentityLike,
  excludeKey = '',
): { field: 'companyName' | 'taxpayerCode'; existing: T } | null {
  const company = normalizeBusinessLicenseCompany(candidate.companyName);
  const taxpayer = normalizeBusinessLicenseTaxpayer(candidate.taxpayerCode);
  for (const record of records || []) {
    if (!record || (excludeKey && String(record.key || '') === excludeKey)) continue;
    if (company && normalizeBusinessLicenseCompany(record.companyName) === company) {
      return { field: 'companyName', existing: record };
    }
    if (taxpayer && normalizeBusinessLicenseTaxpayer(record.taxpayerCode) === taxpayer) {
      return { field: 'taxpayerCode', existing: record };
    }
  }
  return null;
}

export function isFormulaWorksheetCell(cell: any): boolean {
  if (!cell || typeof cell !== 'object') return false;
  if (typeof cell.f === 'string' && cell.f.trim()) return true;
  return /^\s*=/.test(String(cell.v ?? ''));
}

