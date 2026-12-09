import {
  businessLicenseImportField,
  findBusinessLicenseDuplicate,
  isFormulaWorksheetCell,
  normalizeBusinessLicenseTaxpayer,
} from '../businessLicenseImport';

describe('businessLicenseImport 营业执照导入与去重', () => {
  const rows = [
    { key: 'one', companyName: '瑞安 市甲公司', taxpayerCode: '9133 0001x' },
    { key: 'two', companyName: '乙公司', taxpayerCode: '92330002Y' },
  ];

  it('公司名称忽略空格和大小写重复', () => {
    expect(findBusinessLicenseDuplicate(rows, { companyName: '瑞安市甲公司' })?.field).toBe('companyName');
  });

  it('纳税人识别码忽略空格和大小写重复，编辑时排除自身', () => {
    expect(findBusinessLicenseDuplicate(rows, { taxpayerCode: '91330001X' })?.field).toBe('taxpayerCode');
    expect(findBusinessLicenseDuplicate(rows, { companyName: '瑞安市甲公司', taxpayerCode: '91330001X' }, 'one')).toBeNull();
    expect(normalizeBusinessLicenseTaxpayer(' 9133 0001x ')).toBe('91330001X');
  });

  it('只映射基础字段，派生字段和公式列不参与导入', () => {
    expect(businessLicenseImportField('公司名称')).toBe('companyName');
    expect(businessLicenseImportField('统一社会信用代码')).toBe('taxpayerCode');
    expect(businessLicenseImportField('注册地址')).toBe('registeredAddress');
    expect(businessLicenseImportField('住所')).toBe('registeredAddress');
    expect(businessLicenseImportField('店铺销售额')).toBeNull();
    expect(businessLicenseImportField('进项差额')).toBeNull();
  });

  it('Excel 公式单元格会被识别并跳过', () => {
    expect(isFormulaWorksheetCell({ f: 'SUM(A1:A2)', v: 3 })).toBe(true);
    expect(isFormulaWorksheetCell({ v: '=B1+C1' })).toBe(true);
    expect(isFormulaWorksheetCell({ v: '普通文本' })).toBe(false);
  });
});

export {};
