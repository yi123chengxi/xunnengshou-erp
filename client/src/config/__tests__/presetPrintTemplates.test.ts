import { seedPresetPrintTemplates } from '../presetPrintTemplates';
import { registerSetItemHook } from '../../utils/storageQuota';

describe('presetPrintTemplates', () => {
  it('内置模板种子只写本地缓存，不触发数据集上传钩子', () => {
    localStorage.clear();
    const hook = jest.fn();
    registerSetItemHook(hook);

    seedPresetPrintTemplates('tag');

    expect(localStorage.getItem('print_template_list_tag')).toContain('90*50中国双星-彩色');
    expect(hook.mock.calls.length).toBe(0);
  });
});
