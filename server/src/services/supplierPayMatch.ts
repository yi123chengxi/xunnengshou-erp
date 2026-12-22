/**
 * 采购商供应商行 → supplierPaySummary 统计行的统一匹配。
 *
 * 顺序与 Web PurchaserSupplierList.resolvePayStats 保持一致：
 * 供应商编码 > 主体身份 > 目录ID > 平台账号 > 公司编号 > 名称兜底。
 *
 * 仅有供应商编码、没有平台账号/公司编号的供应商，服务端统计行与目录行可能
 * 使用了不同的展示名（简称/全称/改名）；缺少主体身份一层时手机端会匹配失败并下发 0。
 */
export function matchSupplierPayStats(entry: any, payRows: any[], identity: string): any | null {
  const strs = (v: any): string[] => (
    Array.isArray(v) ? v.map((x: any) => String(x || '').trim()).filter(Boolean) : []
  );
  const id = String(entry?.id || '').trim();
  const code = String(entry?.supplierCode || '').trim();
  const uname = String(entry?.supplierUsername || '').trim();
  const no = String(entry?.supplierNo || '').trim();
  const name = String(entry?.supplierName || '').trim();
  // 分层匹配：必须先全局找完“编码”再找“身份”，不能在同一条 find 里用 OR，
  // 否则数组中靠前的历史别名行会抢在后面的同编码当前行之前命中。
  return (code ? payRows.find((row: any) =>
    String(row?.supplierCode || '').trim() === code || strs(row?.supplierCodes).includes(code)
  ) : undefined)
    || (identity ? payRows.find((row: any) => String(row?.identity || '') === identity) : undefined)
    || (id ? payRows.find((row: any) =>
      String(row?.supplierId || '').trim() === id || strs(row?.supplierIds).includes(id)
    ) : undefined)
    || (uname ? payRows.find((row: any) =>
      String(row?.supplierUsername || '').trim() === uname || strs(row?.supplierUsernames).includes(uname)
    ) : undefined)
    || (no ? payRows.find((row: any) =>
      String(row?.supplierNo || '').trim() === no || strs(row?.supplierNos).includes(no)
    ) : undefined)
    || (name ? payRows.find((row: any) =>
      String(row?.supplierName || '').trim() === name || strs(row?.supplierNames).includes(name)
    ) : undefined)
    || null;
}
