import request from './request';
import { getSessionOwner } from './dataOwner';

/** 从服务端原子预留业务单据序号；失败时必须阻止保存，不能退回浏览器本地猜号。 */
export async function reserveDocumentSequences(
  namespace: string,
  count = 1,
  minLast = 0,
): Promise<number[]> {
  const owner = getSessionOwner();
  if (!owner) throw new Error('未识别当前账号');
  const response = await request.post('/bizdata/sequences/reserve', {
    owner,
    namespace,
    count,
    minLast,
  }, { timeout: 20000 });
  const values = response.data?.data?.values;
  if (response.data?.code !== 200 || !Array.isArray(values) || values.length === 0) {
    throw new Error(response.data?.message || '单据编号分配失败');
  }
  return values.map((value: any) => Number(value) || 0);
}

/** 顺序单号取历史最大值，作为服务端序号的防回退下限。 */
export function maxDocumentTail(numbers: any[], prefix: string): number {
  let max = 0;
  (Array.isArray(numbers) ? numbers : []).forEach(value => {
    const text = String(value || '');
    if (!text.startsWith(prefix)) return;
    const tail = text.slice(prefix.length);
    if (/^\d+$/.test(tail)) max = Math.max(max, Number(tail) || 0);
  });
  return max;
}
