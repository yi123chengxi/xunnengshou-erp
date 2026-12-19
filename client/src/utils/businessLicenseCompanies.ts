/**
 * 营业执照公司名称候选项读取工具。
 *
 * 营业执照记录含图片，数据量较大时 localStorage 可能只保留旧副本甚至被配额淘汰，
 * 真源在本机 IndexedDB 主存与服务端。开票记录的选择框必须从新鲜副本提取公司名，
 * 不能只读 localStorage 同步缓存。
 */

export type FreshDatasetReader = (key: string) => Promise<string | null>;

export const parseDatasetArray = (raw: any): any[] => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/** 从营业执照数据集原始 JSON / 数组中提取去重、去空白的公司名称（保持列表原有顺序） */
export const extractBusinessLicenseCompanyNames = (raw: any): string[] => {
  const seen = new Set<string>();
  const names: string[] = [];
  parseDatasetArray(raw).forEach((item: any) => {
    const name = String(item?.companyName || '').trim();
    if (!name || seen.has(name)) return;
    seen.add(name);
    names.push(name);
  });
  return names;
};

/** 从新鲜数据源（本机 IndexedDB / 服务端同步落地后的数据集）读取营业执照公司名 */
export async function loadFreshBusinessLicenseCompanyNames(
  owner: string,
  reader: FreshDatasetReader,
): Promise<string[] | null> {
  const root = String(owner || '').trim();
  if (!root) return [];
  try {
    const raw = await reader(`business_license_${root}`);
    return extractBusinessLicenseCompanyNames(raw);
  } catch {
    // null 表示读取异常，调用方应保留本地已显示的候选项；[] 才表示营业执照确实为空
    return null;
  }
}
