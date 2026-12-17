const mockGet: any = jest.fn();
const mockPost: any = jest.fn();

jest.mock('../request', () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => mockGet(...args),
    post: (...args: any[]) => mockPost(...args),
  },
}));

import {
  buildPrintClientPrinterOptions,
  DEFAULT_PRINTER_OPTION,
  findOnlinePrinters,
  submitHtmlToPrintClient,
} from '../printClient';

describe('printClient', () => {
  it('打印机下拉使用客户端上报的真实打印机，而不是固定假选项', () => {
    const options = buildPrintClientPrinterOptions([
      { name: 'HP LaserJet', isDefault: true, clientName: '打包电脑' },
      { name: 'Gprinter GP-1324D', clientName: '仓库电脑' },
    ], 2);
    expect(options.map(item => item.value)).toEqual([
      DEFAULT_PRINTER_OPTION,
      'HP LaserJet',
      'Gprinter GP-1324D',
    ]);
    expect(options[1].label).toContain('HP LaserJet（系统默认）（@打包电脑）');
  });

  it('客户端离线时明确提示，不冒充真实打印机', () => {
    const options = buildPrintClientPrinterOptions([], 0);
    expect(options).toHaveLength(2);
    expect(options[1].disabled).toBe(true);
    expect(options[1].label).toContain('未检测到在线打印客户端');
  });

  it('按候选租户查询并返回打印机所属账号', async () => {
    mockGet
      .mockImplementationOnce(async () => ({ data: { code: 0, data: { printers: [], clientCount: 0 } } }))
      .mockImplementationOnce(async () => ({
        data: {
          code: 0,
          data: { printers: [{ name: '拣货打印机', isDefault: true }], clientCount: 1 },
        },
      }));

    const result = await findOnlinePrinters(['主账号', '子账号']);
    expect(result.tenantId).toBe('子账号');
    expect(result.printers[0].name).toBe('拣货打印机');
  });

  it('先把 HTML 上传为打印页，再携带所选打印机发送打印客户端任务', async () => {
    mockPost
      .mockImplementationOnce(async () => ({ data: { code: 0, data: { url: 'https://example.test/api/print/render/1' } } }))
      .mockImplementationOnce(async () => ({ data: { code: 0, data: { taskId: 'task-1', status: 'pending' } } }));

    const result = await submitHtmlToPrintClient({
      html: '<html>拣货单</html>',
      printerName: '拣货打印机',
      tenantId: '主账号',
      copies: 1,
    });

    expect(result.taskId).toBe('task-1');
    expect(mockPost.mock.calls[0][0]).toBe('/print/render');
    expect(mockPost.mock.calls[1][0]).toBe('/print/job');
    expect(mockPost.mock.calls[1][1]).toEqual({
      type: 'url',
      content: 'https://example.test/api/print/render/1',
      printerName: '拣货打印机',
      copies: 1,
      username: '主账号',
    });
  });
});
