export interface DuplicateBillParty {
  code?: unknown;
  username?: unknown;
  no?: unknown;
  name?: unknown;
}

const textOf = (value: unknown): string => String(value ?? '').trim();
const codeOf = (value: unknown): string => textOf(value).toUpperCase();

const sameParty = (
  row: { code?: unknown; username?: unknown; no?: unknown; name?: unknown },
  target: DuplicateBillParty,
): boolean => {
  const targetCode = codeOf(target.code);
  const rowCode = codeOf(row.code);
  if (targetCode && rowCode) return targetCode === rowCode;

  const targetUsername = textOf(target.username);
  const rowUsername = textOf(row.username);
  if (targetUsername && rowUsername) return targetUsername === rowUsername;

  const targetNo = codeOf(target.no);
  const rowNo = codeOf(row.no);
  if (targetNo && rowNo) return targetNo === rowNo;

  const targetName = textOf(target.name);
  return !!targetName && textOf(row.name) === targetName;
};

/**
 * 查找同一客户/供应商下已存在的相同出库单号账单。
 * 身份凭证优先级：编码 > 平台账号 > 公司编号 > 名称；避免客户/供应商改名或同名时误判。
 */
export const findDuplicateOutboundBills = <T extends Record<string, any>>(
  rows: T[],
  outboundNo: string,
  side: 'customer' | 'supplier',
  target: DuplicateBillParty,
): T[] => {
  const no = textOf(outboundNo);
  if (!no || !Array.isArray(rows)) return [];
  return rows.filter((row) => {
    if (!row || textOf(row.outboundNo) !== no) return false;
    const party = side === 'customer'
      ? {
          code: row.customerCode || row.id,
          username: row.customerUsername,
          no: row.customerNo,
          name: row.customerName,
        }
      : {
          code: row.supplierCode,
          username: row.supplierUsername,
          no: row.supplierNo,
          name: row.supplier,
        };
    return sameParty(party, target);
  });
};
