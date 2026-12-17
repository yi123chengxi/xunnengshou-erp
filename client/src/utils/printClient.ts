/**
 * 网页端 → 讯能手打印客户端 的统一调用封装。
 *
 * 浏览器不能直接枚举 Windows 打印机，真实打印机列表由打印客户端上报到服务器；
 * 网页选择后先生成短时打印页，再提交打印任务，由对应电脑上的客户端静默打印。
 */
import request from './request';

export interface PrintClientPrinter {
  name: string;
  isDefault?: boolean;
  clientName?: string;
}

export interface OnlinePrinterResult {
  printers: PrintClientPrinter[];
  clientCount: number;
  tenantId: string;
}

export interface PrintClientSelectOption {
  label: string;
  value: string;
  disabled?: boolean;
}

export const DEFAULT_PRINTER_OPTION = '默认打印机';

export function buildPrintClientPrinterOptions(
  printers: PrintClientPrinter[],
  clientCount: number,
  loading = false,
): PrintClientSelectOption[] {
  const options: PrintClientSelectOption[] = [
    { label: '默认打印机（打印客户端系统默认）', value: DEFAULT_PRINTER_OPTION },
  ];
  const seen = new Set<string>([DEFAULT_PRINTER_OPTION]);
  for (const printer of printers || []) {
    const name = String(printer?.name || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const suffix = `${printer.isDefault ? '（系统默认）' : ''}${printer.clientName ? `（@${printer.clientName}）` : ''}`;
    options.push({ label: `${name}${suffix}`, value: name });
  }
  if (!loading && clientCount <= 0) {
    options.push({
      label: '未检测到在线打印客户端，请先在接打印机的电脑启动并登录打印客户端',
      value: '__print_client_offline__',
      disabled: true,
    });
  }
  return options;
}

/** 按主账号、当前账号依次查询打印客户端上报的真实打印机。 */
export async function findOnlinePrinters(candidates: string[]): Promise<OnlinePrinterResult> {
  const unique = Array.from(new Set((candidates || []).map(v => String(v || '').trim()).filter(Boolean)));
  for (const tenantId of unique) {
    try {
      const response = await request.get('/print/printers-public', {
        params: { owner: tenantId },
        timeout: 15000,
      });
      if (response?.data?.code !== 0) continue;
      const data = response?.data?.data || {};
      const printers = Array.isArray(data.printers) ? data.printers : [];
      const clientCount = Number(data.clientCount) || 0;
      if (clientCount > 0 || printers.length > 0) {
        return {
          printers,
          clientCount: clientCount || 1,
          tenantId,
        };
      }
    } catch {
      // 查询失败继续尝试下一个合法租户标识；全部失败由调用方提示客户端离线。
    }
  }
  return { printers: [], clientCount: 0, tenantId: unique[0] || '' };
}

export async function submitHtmlToPrintClient(params: {
  html: string;
  printerName: string;
  tenantId: string;
  copies?: number;
}): Promise<{ taskId: string; status: string }> {
  const html = String(params.html || '');
  if (!html.trim()) throw new Error('打印内容为空');
  const renderRes = await request.post('/print/render', { html });
  const printUrl = String(renderRes?.data?.data?.url || '');
  if (!printUrl) throw new Error('打印内容生成失败');

  const printerName = params.printerName === DEFAULT_PRINTER_OPTION ? '' : String(params.printerName || '');
  const jobRes = await request.post('/print/job', {
    type: 'url',
    content: printUrl,
    printerName,
    copies: Math.max(1, Number(params.copies) || 1),
    username: params.tenantId,
  });
  if (jobRes?.data?.code !== 0) {
    throw new Error(jobRes?.data?.message || '打印任务提交失败');
  }
  return {
    taskId: String(jobRes?.data?.data?.taskId || ''),
    status: String(jobRes?.data?.data?.status || 'pending'),
  };
}
