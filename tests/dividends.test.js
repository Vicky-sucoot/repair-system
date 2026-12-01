import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTwseDividends, parseTwseExRights, parseTwseDetail, parseTpexDividends, mergeDividendRows, nextDividend } from '../src/dividends.js';

// 取自證交所 TWT49U 與櫃買中心除權除息計算結果表的實際回應節錄
const TWSE = {
  stat: 'OK',
  fields: ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息'],
  data: [
    ['114年01月02日', '00940', '元大台灣價值高息', '9.41', '9.38', '0.030000', '息'],
    ['114年01月02日', '2454', '聯發科', '1,415.00', '1,386.00', '29.000000', '息'],
    ['114年07月10日', '1101', '台泥', '30.00', '28.50', '1.500000', '權息'], // 權息：現金與配股需另查明細
  ],
};
const TPEX = {
  tables: [{
    fields: ['除權息日期', '代號', '名稱', '除權息前收盤價', '除權息參考價', '權值', '息值', '權值+息值', '權/息', '漲停價', '跌停價', '開始交易基準價', '減除股利參考價', '現金股利', '每仟股無償配股'],
    data: [
      ['114/01/02', '00950B', '凱基A級公司債         ', '14.98', '14.90', '0.000000', '0.080000', '0.080000', '除息', '', '', '', '', '0.08000000', '0.00000000'],
      ['114/08/20', '4109', '加捷生醫', '20.00', '19.00', '0.500000', '0.300000', '0.800000', '除權息', '', '', '', '', '0.30000000', '25.00000000'],
      ['114/09/01', '6488', '環球晶', '500.00', '500.00', '1.000000', '0.000000', '1.000000', '除權', '', '', '', '', '0.00000000', '0.00000000'],
    ],
  }],
};

test('解析上市、上櫃現金股利', () => {
  assert.deepEqual(parseTwseDividends(TWSE), [['00940', '2025-01-02', 0.03], ['2454', '2025-01-02', 29]]);
  // 上櫃：息值與每仟股無償配股（25 股／千股 = 每股 0.025 股）；沒有現金也沒有配股的列略過
  assert.deepEqual(parseTpexDividends(TPEX), [['00950B', '2025-01-02', 0.08, 0], ['4109', '2025-08-20', 0.3, 0.025]]);
  // 上市除權列：需要再查明細
  assert.deepEqual(parseTwseExRights(TWSE), [['1101', '2025-07-10', '1101,20250710']]);
  assert.deepEqual(parseTwseDividends({ stat: '很抱歉，沒有符合條件的資料!' }), []);
  assert.deepEqual(parseTpexDividends({}), []);
});

test('上市除權明細：現金股利與每千股無償配股（有償現金增資不算）', () => {
  // 取自 TWT49UDetail 實際回應（華新：現金增資，無償配股 0 股）
  const rights = { stat: 'ok', fields: ['股票代號', '股票名稱', '(每股配發現金股利)除息', '(增資配股) 除權', 'A. 按普通股股東持股比例每千股無償配股', 'B. 員工紅利轉增資', 'C. (有償) 現金增資'],
    data: [['1605  ', '華新            ', '0.5 元／股', '', '0 股', '0 股', '400,000,000 股']] };
  assert.deepEqual(parseTwseDetail(rights), { cash: 0.5, ratio: 0 });
  const bonus = { ...rights, data: [['1101', '台泥', '1.2 元／股', '', '50 股', '0 股', '0 股']] };
  assert.deepEqual(parseTwseDetail(bonus), { cash: 1.2, ratio: 0.05 });
  assert.equal(parseTwseDetail({ stat: 'ok', data: [] }), null);
});

test('合併股利：舊資料只保留指定日期之前，新資料覆蓋同日', () => {
  const previous = { 2454: [['2024-07-01', 24], ['2025-01-02', 28]], 1234: [['2025-03-01', 1]] };
  const merged = mergeDividendRows(previous, [['2454', '2025-01-02', 29], ['2330', '2025-03-18', 4.5]], '2025-01-01');
  assert.deepEqual(merged, { 2330: [['2025-03-18', 4.5]], 2454: [['2024-07-01', 24], ['2025-01-02', 29]] });
  // 有配股時存成三個值；只有配股的那一筆不會出現在配息預告
  const withStock = mergeDividendRows({}, [['4109', '2025-08-20', 0.3, 0.025], ['4109', '2025-12-01', 0, 0.05]]);
  assert.deepEqual(withStock, { 4109: [['2025-08-20', 0.3, 0.025], ['2025-12-01', 0, 0.05]] });
  assert.deepEqual(nextDividend(withStock['4109'], '2026-01-10'), { date: '2026-08-20', perShare: 0.3, basedOn: '2025-08-20' });
});

test('配息預告：去年同期加一年', () => {
  const div0050 = [['2025-07-21', 0.36], ['2026-01-22', 1], ['2026-07-21', 0.6]];
  assert.deepEqual(nextDividend(div0050, '2026-12-01'), { date: '2027-01-22', perShare: 1, basedOn: '2026-01-22' });
  assert.deepEqual(nextDividend(div0050, '2027-01-23'), { date: '2027-07-21', perShare: 0.6, basedOn: '2026-07-21' });
  assert.equal(nextDividend([['2020-01-01', 1]], '2026-12-01'), null);
  assert.equal(nextDividend([], '2026-12-01'), null);
});
