// 全部台股的現金股利與配股（每股）：給「新增投資項目」的個股計算配息、配股，以及配息預告。
// 上市：證交所 TWT49U 只有「權值+息值」合計，純除息「息」可直接使用；除權（含除權息）的個股需再查
//       TWT49UDetail 取得每股現金股利與「每千股無償配股」（現金增資等有償認購不算配股）。
// 上櫃：櫃買中心除權除息計算結果表有獨立的「息值」與「每仟股無償配股」欄。
// 資料格式：[除息日, 每股現金股利, 每股配股（選填）]。
import { rocToIso } from './twse.js';

const num = value => {
  const n = Number(String(value ?? '').replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** 證交所 TWT49U（一段期間全部個股）→ [[代號, 除息日, 每股現金股利]]。 */
export function parseTwseDividends(json) {
  if (json?.stat !== 'OK' || !Array.isArray(json.data)) return [];
  const f = json.fields || [];
  const [di, ci, vi, ki] = ['資料日期', '股票代號', '權值+息值', '權/息'].map(name => f.indexOf(name));
  if ([di, ci, vi, ki].some(i => i < 0)) return [];
  return json.data
    .filter(row => String(row[ki]).trim() === '息')
    .map(row => [String(row[ci]).trim(), rocToIso(row[di]), num(row[vi])])
    .filter(([code, date, cash]) => code && date && cash > 0);
}

/** 證交所 TWT49U 中需要查詢明細的除權列（「權」「權息」）→ [[代號, 除權日, 明細鍵「代號,YYYYMMDD」]]。 */
export function parseTwseExRights(json) {
  if (json?.stat !== 'OK' || !Array.isArray(json.data)) return [];
  const f = json.fields || [];
  const [di, ci, ki] = ['資料日期', '股票代號', '權/息'].map(name => f.indexOf(name));
  if ([di, ci, ki].some(i => i < 0)) return [];
  return json.data
    .filter(row => String(row[ki]).includes('權'))
    .map(row => {
      const code = String(row[ci]).trim();
      const date = rocToIso(row[di]);
      return [code, date, date ? `${code},${date.replaceAll('-', '')}` : null];
    })
    .filter(([code, date]) => code && date);
}

/** 證交所 TWT49UDetail → { cash: 每股現金股利, ratio: 每股無償配股 }。 */
export function parseTwseDetail(json) {
  const row = json?.data?.[0];
  const f = json?.fields || [];
  if (!row) return null;
  const cashIndex = f.findIndex(name => name.includes('現金股利'));
  const stockIndex = f.findIndex(name => name.includes('每千股無償配股'));
  const cash = cashIndex >= 0 ? num(String(row[cashIndex]).replace(/[^\d.,-]/g, '')) : null;
  const perThousand = stockIndex >= 0 ? num(String(row[stockIndex]).replace(/[^\d.,-]/g, '')) : null;
  return { cash: cash > 0 ? cash : 0, ratio: perThousand > 0 ? perThousand / 1000 : 0 };
}

/** 櫃買中心除權除息計算結果表 → [[代號, 除權息日, 每股現金股利（息值）, 每股配股]]。 */
export function parseTpexDividends(json) {
  const table = json?.tables?.[0];
  if (!table || !Array.isArray(table.data)) return [];
  const f = table.fields || [];
  const [di, ci, vi, si] = ['除權息日期', '代號', '息值', '每仟股無償配股'].map(name => f.indexOf(name));
  if ([di, ci, vi].some(i => i < 0)) return [];
  return table.data
    .map(row => [String(row[ci]).trim(), rocToIso(row[di]), num(row[vi]) || 0, si >= 0 ? (num(row[si]) || 0) / 1000 : 0])
    .filter(([code, date, cash, ratio]) => code && date && (cash > 0 || ratio > 0));
}

/** 合併成 { 代號: [[日期, 現金股利, 配股（選填）], …] }（依日期排序；同一天以新資料為準）。keepBefore：舊資料只保留此日期之前的部分。 */
export function mergeDividendRows(previous, rows, keepBefore = null) {
  const map = new Map();
  const put = (code, date, cash, ratio) => {
    if (!map.has(code)) map.set(code, new Map());
    map.get(code).set(date, ratio > 0 ? [date, cash || 0, ratio] : [date, cash]);
  };
  for (const [code, list] of Object.entries(previous || {})) {
    for (const [date, cash, ratio] of list) if (!keepBefore || date < keepBefore) put(code, date, cash, ratio);
  }
  for (const [code, date, cash, ratio] of rows) put(code, date, cash, ratio);
  const out = {};
  for (const code of [...map.keys()].sort()) out[code] = [...map.get(code).values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return out;
}

/**
 * 配息預告：依過去一年的除息紀錄，估計下一次除息日與每股股利（去年同期的日期加一年、金額相同）。
 * 回傳 { date, perShare, basedOn } 或 null（過去一年沒有配息）。
 */
export function nextDividend(dividends, today) {
  if (!Array.isArray(dividends) || !dividends.length) return null;
  const plusYear = iso => `${Number(iso.slice(0, 4)) + 1}${iso.slice(4)}`;
  const yearAgo = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  const candidates = dividends
    .filter(([date, cash]) => cash > 0 && date > yearAgo && date <= today)
    .map(([date, perShare]) => ({ date: plusYear(date), perShare, basedOn: date }))
    .filter(c => c.date > today)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  return candidates[0] || null;
}
