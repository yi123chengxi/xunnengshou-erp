/**
 * 订单编辑「收款账户」下拉：数据源、输入检索与落库口径回归。
 *
 * 该下拉与「财务管理-其他应付款」新增窗口的收款银行账户同一套实现：
 * 选项由 buildBankAccountOptions 构建（展示 账户名称/尾号/开户银行/账户类型），
 * 值改用银行账户唯一键 bankAccountUniqueValue —— 账户名称在同户名多账户下不唯一，
 * 用它当值会出现「选尾号8409 回显成同名支付宝账户」的串号问题。
 *
 * 历史缺陷一：把过滤交给 rc-select 内部（filterOption 传函数）时真实页面输入不生效。
 * 现改为受控预筛：onSearch 写入检索词 → 选项按 searchText 预筛 → filterOption={false}。
 *
 * 历史缺陷二：选项 value 用账户名称会撞 rc-select 列表项的 React key
 * （key 取 option.key ?? option.value），React 重复或遗漏渲染节点，弹层不随检索更新。
 * 现由 buildBankAccountOptions 统一显式给出唯一 key。
 *
 * 落库口径不变：记录仍写 payAccount=账户名称（表格列、财审、账套等下游按名称消费），
 * 额外写 payAccountKey=唯一键，供编辑回显与同户名精确入账。
 *
 * 检索字段口径由 utils/bankAccountDisplay 的 bankAccountSearchText 统一：
 * 账户名称 + 账户简称 + 银行账号；开户银行 / 支行 / 账户类型只展示不匹配。
 */
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { Form, Select } from 'antd';
import {
  buildBankAccountOptions, bankAccountUniqueValue,
  resolveBankAccountValue, bankAccountSelectionOf,
} from '../bankAccountDisplay';

(global as any).IS_REACT_ACT_ENVIRONMENT = true;

const banks = [
  { key: 'ba-1', name: '瑞安市初途贸易有限公司', shortName: '初途', bankAccountNo: '22404000058409', bankName: '温州银行', accountType: '一般账户' },
  { key: 'ba-2', name: '瑞安市初途贸易有限公司', shortName: '', bankAccountNo: 'yichengxi@nuolaide.com', bankName: '支付宝', accountType: '支付宝' },
  { key: 'ba-3', name: '瑞安市莱库鞋业有限公司', shortName: '莱库', bankAccountNo: '6228480191123458985', bankName: '浙江网商银行', accountType: '一般账户' },
];

/** 与 ModuleChildPage.orderBankOptions 同构：值为银行账户唯一键 */
const keyOptions = buildBankAccountOptions(banks, bankAccountUniqueValue);

/** 与 ModuleChildPage.getBankAccountOptions 同构：值仍是账户名称（新增订单弹窗用） */
const nameOptions = buildBankAccountOptions(
  banks,
  bank => String((bank as any).name || (bank as any).accountName || (bank as any).id || ''),
);

/** 与 ModuleChildPage 同构的受控预筛写法 */
function Host({ probe }: { probe: { search: string; count: number } }) {
  const [form] = Form.useForm();
  const [search, setSearch] = React.useState('');
  const options = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return keyOptions;
    return keyOptions.filter((o: any) => String(o.searchText || '').includes(q));
  }, [search]);
  probe.search = search;
  probe.count = options.length;
  return (
    <Form form={form}>
      <Form.Item name="payAccount" label="收款账户">
        <Select
          size="small"
          showSearch
          allowClear
          placeholder="选择收款账户（来自财务管理-银行账户）"
          options={options}
          filterOption={false}
          onSearch={setSearch}
          onChange={() => setSearch('')}
          onOpenChange={(open) => { if (!open) setSearch(''); }}
          popupMatchSelectWidth={false}
          style={{ width: 320 }}
        />
      </Form.Item>
    </Form>
  );
}

const typeInto = (container: HTMLElement, text: string) => {
  const input = container.querySelector('.ant-select-selection-search-input') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  act(() => { input.focus(); });
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('订单编辑收款账户下拉输入检索', () => {
  let container: HTMLDivElement;
  let root: Root;
  let probe: { search: string; count: number };

  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false, media: query, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  });

  const mount = () => {
    probe = { search: '', count: 0 };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root.render(<Host probe={probe} />); });
  };

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
  });

  it('未输入时保留全部账户', () => {
    mount();
    expect(probe.count).toBe(3);
  });

  it('输入账户名称命中同名多账户（同户名不因去重而丢失）', () => {
    mount();
    typeInto(container, '初途');
    expect(probe.search).toBe('初途');
    expect(probe.count).toBe(2);
  });

  it('输入账户简称可命中', () => {
    mount();
    typeInto(container, '莱库');
    expect(probe.count).toBe(1);
  });

  it('银行账号尾号与中间段都可命中', () => {
    mount();
    typeInto(container, '8409');
    expect(probe.count).toBe(1);

    typeInto(container, '191123');
    expect(probe.count).toBe(1);
  });

  it('开户银行与账户类型不参与匹配，无命中时为空集', () => {
    mount();
    typeInto(container, '温州银行');
    expect(probe.count).toBe(0);

    typeInto(container, '一般账户');
    expect(probe.count).toBe(0);
  });

  it('清空检索词后恢复全部选项', () => {
    mount();
    typeInto(container, '莱库');
    expect(probe.count).toBe(1);

    typeInto(container, '');
    expect(probe.count).toBe(3);
  });

  it('选项值为银行账户唯一键，同户名多账户不会串号', () => {
    const values = keyOptions.map(o => o.value);
    expect(values).toEqual(['ba-1', 'ba-2', 'ba-3']);
    expect(new Set(values).size).toBe(3);
  });

  it('选项 key 唯一（撞 key 会让弹层不随检索更新）', () => {
    // 新增订单弹窗仍以账户名称为值，同户名多账户时更要依赖显式唯一 key
    expect(nameOptions.map(o => o.value)[0]).toBe(nameOptions.map(o => o.value)[1]);
    for (const options of [keyOptions, nameOptions]) {
      const keys = options.map(o => o.key);
      expect(new Set(keys).size).toBe(options.length);
    }
  });
});

describe('订单编辑收款账户回显与落库口径', () => {
  it('新数据按 payAccountKey 唯一定位（同户名取到正确账户）', () => {
    expect(resolveBankAccountValue(banks, 'ba-2')).toBe('ba-2');
  });

  it('历史数据只有账户名称时按名称反查唯一键', () => {
    expect(resolveBankAccountValue(banks, '瑞安市莱库鞋业有限公司')).toBe('ba-3');
  });

  it('无法匹配的值返回空串，由调用方原样回显（采购商推送的整段账户信息串）', () => {
    expect(resolveBankAccountValue(banks, '户名：X 开户行：Y 账号：123')).toBe('');
    expect(resolveBankAccountValue(banks, '')).toBe('');
  });

  it('落库拆分：唯一键值写成 账户名称 + 唯一键', () => {
    expect(bankAccountSelectionOf(banks, 'ba-2'))
      .toEqual({ key: 'ba-2', name: '瑞安市初途贸易有限公司' });
  });

  it('落库拆分：旧账户名称值同样归一成 名称 + 唯一键', () => {
    expect(bankAccountSelectionOf(banks, '瑞安市莱库鞋业有限公司'))
      .toEqual({ key: 'ba-3', name: '瑞安市莱库鞋业有限公司' });
  });

  it('落库拆分：匹配不到的自由文本保留名称、清空唯一键', () => {
    expect(bankAccountSelectionOf(banks, '收款码收款'))
      .toEqual({ key: '', name: '收款码收款' });
  });
});
