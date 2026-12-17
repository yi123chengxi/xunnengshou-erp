import {
  isPrintTemplateKeyForOwner,
  legacyPrintTemplateDataKey,
  legacyPrintTemplateLastKey,
  legacyPrintTemplateListKey,
  migrateLegacyPrintTemplateKeys,
  printTemplateDataKey,
  printTemplateLastKey,
  printTemplateListKey,
} from '../printTemplateStorage';
import { seedPresetPrintTemplates } from '../../config/presetPrintTemplates';

describe('printTemplateStorage 租户隔离', () => {
  beforeEach(() => localStorage.clear());

  it('不同租户生成不同的模板键，用户名特殊字符也不会破坏归属后缀', () => {
    const a = printTemplateDataKey('picking', 'default', 'yichengxi@qq.com');
    const b = printTemplateDataKey('picking', 'default', 'other@qq.com');
    expect(a).not.toBe(b);
    expect(a).toBe('print_template_picking_yichengxi%40qq.com');
    expect(printTemplateListKey('tag', 'tenant_a')).toBe('print_template_list_tag_tenant%5Fa');
    expect(printTemplateLastKey('tag', 'tenant_a')).toBe('print_template_last_tag_tenant%5Fa');
    expect(isPrintTemplateKeyForOwner(a, 'yichengxi@qq.com')).toBe(true);
    expect(isPrintTemplateKeyForOwner(a, 'other@qq.com')).toBe(false);
  });

  it('一个租户保存模板不会改变另一个租户的本机模板', () => {
    seedPresetPrintTemplates('tag', 'tenantA');
    const aList = localStorage.getItem(printTemplateListKey('tag', 'tenantA'));
    expect(aList).toContain('90*50中国双星-彩色');
    expect(localStorage.getItem(printTemplateListKey('tag', 'tenantB'))).toBeNull();

    const bList = [{ id: 'custom-b', name: '租户B自己的模板' }];
    localStorage.setItem(printTemplateListKey('tag', 'tenantB'), JSON.stringify(bList));
    expect(localStorage.getItem(printTemplateListKey('tag', 'tenantA'))).toBe(aList);
  });

  it('旧版全局本机模板会迁移到各租户自己的键，且不覆盖已保存的新数据', () => {
    localStorage.setItem(legacyPrintTemplateListKey('picking'), JSON.stringify([
      { id: 'default', name: '旧拣货单' },
      { id: 'custom1', name: '旧自定义' },
    ]));
    localStorage.setItem(legacyPrintTemplateDataKey('picking', 'default'), '{"v":1}');
    localStorage.setItem(legacyPrintTemplateDataKey('picking', 'custom1'), '{"v":2}');
    localStorage.setItem(legacyPrintTemplateLastKey('picking'), '{"id":"custom1"}');

    migrateLegacyPrintTemplateKeys('picking', 'tenantA');
    expect(localStorage.getItem(printTemplateListKey('picking', 'tenantA'))).toContain('旧自定义');
    expect(localStorage.getItem(printTemplateDataKey('picking', 'custom1', 'tenantA'))).toBe('{"v":2}');
    expect(localStorage.getItem(printTemplateLastKey('picking', 'tenantA'))).toBe('{"id":"custom1"}');

    localStorage.setItem(printTemplateDataKey('picking', 'default', 'tenantA'), '{"v":9}');
    migrateLegacyPrintTemplateKeys('picking', 'tenantA');
    expect(localStorage.getItem(printTemplateDataKey('picking', 'default', 'tenantA'))).toBe('{"v":9}');

    migrateLegacyPrintTemplateKeys('picking', 'tenantB');
    expect(localStorage.getItem(printTemplateDataKey('picking', 'default', 'tenantB'))).toBe('{"v":1}');
    expect(localStorage.getItem(printTemplateDataKey('picking', 'default', 'tenantA'))).toBe('{"v":9}');
  });
});
