// 全部台股的現金股利（每股，元）：給「新增投資項目」的個股計算配息，以及配息預告。
// 上市：證交所 TWT49U（只有「權值+息值」合計，因此只取純除息「息」；同時除權息的個股無法拆出現金部分，略過）。
// 上櫃：櫃買中心除權除息計算結果表（有獨立的「息值」欄）。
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

/** 櫃買中心除權除息計算結果表 → [[代號, 除息日, 每股現金股利（息值）]]。 */
export function parseTpexDividends(json) {
  const table = json?.tables?.[0];
  if (!table || !Array.isArray(table.data)) return [];
  const f = table.fields || [];
  const [di, ci, vi] = ['除權息日期', '代號', '息值'].map(name => f.indexOf(name));
  if ([di, ci, vi].some(i => i < 0)) return [];
  return table.data
    .map(row => [String(row[ci]).trim(), rocToIso(row[di]), num(row[vi])])
    .filter(([code, date, cash]) => code && date && cash > 0);
}

/** 合併成 { 代號: [[日期, 現金股利], …] }（依日期排序；同一天以新資料為準）。keepBefore：舊資料只保留此日期之前的部分。 */
export function mergeDividendRows(previous, rows, keepBefore = null) {
  const map = new Map();
  for (const [code, list] of Object.entries(previous || {})) {
    for (const [date, cash] of list) if (!keepBefore || date < keepBefore) {
      if (!map.has(code)) map.set(code, new Map());
      map.get(code).set(date, cash);
    }
  }
  for (const [code, date, cash] of rows) {
    if (!map.has(code)) map.set(code, new Map());
    map.get(code).set(date, cash);
  }
  const out = {};
  for (const code of [...map.keys()].sort()) out[code] = [...map.get(code).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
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
    .filter(([date]) => date > yearAgo && date <= today)
    .map(([date, perShare]) => ({ date: plusYear(date), perShare, basedOn: date }))
    .filter(c => c.date > today)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  return candidates[0] || null;
}
