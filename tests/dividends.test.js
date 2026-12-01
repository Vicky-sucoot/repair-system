import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTwseDividends, parseTpexDividends, mergeDividendRows, nextDividend } from '../src/dividends.js';

// 取自證交所 TWT49U 與櫃買中心除權除息計算結果表的實際回應節錄
const TWSE = {
  stat: 'OK',
  fields: ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息'],
  data: [
    ['114年01月02日', '00940', '元大台灣價值高息', '9.41', '9.38', '0.030000', '息'],
    ['114年01月02日', '2454', '聯發科', '1,415.00', '1,386.00', '29.000000', '息'],
    ['114年07月10日', '1101', '台泥', '30.00', '28.50', '1.500000', '權息'], // 權息：無法拆出現金，略過
  ],
};
const TPEX = {
  tables: [{
    fields: ['除權息日期', '代號', '名稱', '除權息前收盤價', '除權息參考價', '權值', '息值', '權值+息值', '權/息'],
    data: [
      ['114/01/02', '00950B', '凱基A級公司債         ', '14.98', '14.90', '0.000000', '0.080000', '0.080000', '除息'],
      ['114/08/20', '4109', '加捷生醫', '20.00', '19.00', '0.500000', '0.300000', '0.800000', '除權息'],
      ['114/09/01', '6488', '環球晶', '500.00', '500.00', '1.000000', '0.000000', '1.000000', '除權'],
    ],
  }],
};

test('解析上市、上櫃現金股利', () => {
  assert.deepEqual(parseTwseDividends(TWSE), [['00940', '2025-01-02', 0.03], ['2454', '2025-01-02', 29]]);
  assert.deepEqual(parseTpexDividends(TPEX), [['00950B', '2025-01-02', 0.08], ['4109', '2025-08-20', 0.3]]);
  assert.deepEqual(parseTwseDividends({ stat: '很抱歉，沒有符合條件的資料!' }), []);
  assert.deepEqual(parseTpexDividends({}), []);
});

test('合併股利：舊資料只保留指定日期之前，新資料覆蓋同日', () => {
  const previous = { 2454: [['2024-07-01', 24], ['2025-01-02', 28]], 1234: [['2025-03-01', 1]] };
  const merged = mergeDividendRows(previous, [['2454', '2025-01-02', 29], ['2330', '2025-03-18', 4.5]], '2025-01-01');
  assert.deepEqual(merged, { 2330: [['2025-03-18', 4.5]], 2454: [['2024-07-01', 24], ['2025-01-02', 29]] });
});

test('配息預告：去年同期加一年', () => {
  const div0050 = [['2025-07-21', 0.36], ['2026-01-22', 1], ['2026-07-21', 0.6]];
  assert.deepEqual(nextDividend(div0050, '2026-12-01'), { date: '2027-01-22', perShare: 1, basedOn: '2026-01-22' });
  assert.deepEqual(nextDividend(div0050, '2027-01-23'), { date: '2027-07-21', perShare: 0.6, basedOn: '2026-07-21' });
  assert.equal(nextDividend([['2020-01-01', 1]], '2026-12-01'), null);
  assert.equal(nextDividend([], '2026-12-01'), null);
});
