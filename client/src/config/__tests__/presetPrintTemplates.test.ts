import { seedPresetPrintTemplates } from '../presetPrintTemplates';
import { registerSetItemHook } from '../../utils/storageQuota';
import { printTemplateListKey } from '../../utils/printTemplateStorage';

describe('presetPrintTemplates', () => {
  it('内置模板种子只写本地缓存，不触发数据集上传钩子', () => {
    localStorage.clear();
    const hook = jest.fn();
    registerSetItemHook(hook);

    seedPresetPrintTemplates('tag', 'tenantA');

    expect(localStorage.getItem(printTemplateListKey('tag', 'tenantA'))).toContain('90*50中国双星-彩色');
    expect(hook.mock.calls.length).toBe(0);
  });
});
