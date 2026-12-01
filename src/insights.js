// 定期定額總覽的輔助計算：存錢目標、資產配置、較上月損益、本月投入提醒、備份提醒、明細匯出（CSV）。
// 皆為純函式，畫面處理在 app.js。

/** 「100萬」「1,000,000」「250000」→ 數字；空白或 0 → null（清除目標）；無法辨識 → NaN。 */
export function parseGoal(input) {
  const text = String(input ?? '').trim().replace(/[,，\s]/g, '').replace(/^NT\$|元$/gi, '');
  if (!text) return null;
  const match = text.match(/^(\d+(?:\.\d+)?)(萬|億)?$/);
  if (!match) return NaN;
  const value = Number(match[1]) * ({ 萬: 1e4, 億: 1e8 }[match[2]] || 1);
  return value > 0 ? Math.round(value) : null;
}

/** 目標進度：達成率（0～1 以上）、還差多少。 */
export function goalProgress(total, goal) {
  if (!(goal > 0)) return null;
  return { ratio: Math.max(0, total) / goal, remaining: Math.max(0, goal - total), reached: total >= goal };
}

/**
 * 資產配置：依標的合併各項目的資產總值（市值＋現金股息），由大到小排列。
 * 超過 maxParts 時，較小的併入「其他」。order 為標的的固定順序（顏色跟著標的，不跟著排名）。
 */
export function allocation(items, maxParts = 6) {
  const bySymbol = new Map();
  for (const { symbol, label, value } of items) {
    if (!(value > 0)) continue;
    const current = bySymbol.get(symbol) || { symbol, label, value: 0 };
    current.value += value;
    bySymbol.set(symbol, current);
  }
  const parts = [...bySymbol.values()].sort((a, b) => b.value - a.value);
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (!total) return { total: 0, parts: [] };
  let shown = parts;
  if (parts.length > maxParts) {
    const rest = parts.slice(maxParts - 1);
    shown = [...parts.slice(0, maxParts - 1), { symbol: 'other', label: `其他 ${rest.length} 項`, value: rest.reduce((s, p) => s + p.value, 0) }];
  }
  return { total, parts: shown.map(p => ({ ...p, share: p.value / total })) };
}

/** 較上月：最新一個月與前一個月的損益（資產總值－累計投入）差額；資料不足兩個月時為 null。 */
export function monthChange(points) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const last = points.at(-1);
  const prev = points.at(-2);
  const profit = p => p.totalTWD - p.investedTWD;
  return { profitChange: profit(last) - profit(prev), month: last.date.slice(0, 7), prevMonth: prev.date.slice(0, 7) };
}

/** 是否有任何投入紀錄（原始投入或每月投入）。 */
export function hasRecords(plans) {
  return plans.some(p => (p.initial > 0) || (p.entries?.length > 0));
}

/** month（YYYY-MM）內是否有每月投入；原始投入日期在該月也算。 */
export function hasEntryInMonth(plans, month) {
  return plans.some(p => (p.entries || []).some(e => e.date?.startsWith(month)) || (p.initial > 0 && p.startDate?.startsWith(month)));
}

/** 備份提醒：有紀錄且從未備份或已超過 days 天。 */
export function backupDue(lastBackupIso, now = new Date(), days = 30) {
  if (!lastBackupIso) return { due: true, days: null };
  const last = Date.parse(lastBackupIso);
  if (!Number.isFinite(last)) return { due: true, days: null };
  const passed = Math.floor((now.getTime() - last) / 86400000);
  return { due: passed >= days, days: passed };
}

/** 台灣時間的 YYYY-MM。 */
export function monthTw(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 7);
}

const CSV_HEAD = ['投資人', '代號', '名稱', '日期', '類型', '成交價', '幣別', '匯率', '股數', '金額（新台幣）', '手續費（新台幣）', '累計股數'];

/** 交易明細 → CSV 文字（含 BOM，Excel 直接開啟中文不亂碼）。rows：{ person, symbol, name, currency, tx }。 */
export function transactionsCsv(rows) {
  const cell = value => {
    const s = value == null ? '' : String(value);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const round = (n, d) => (Number.isFinite(n) ? Number(n.toFixed(d)) : '');
  const lines = rows.map(({ person, symbol, name, currency, tx }) => [
    person, symbol.replace(/\.TW$/, ''), name, tx.date, tx.type,
    round(tx.price, 4), currency === 'USD' ? 'USD' : 'TWD', currency === 'USD' ? round(tx.rate, 4) : '',
    round(tx.shares, 4), round(tx.type === '配息' ? tx.amountTWD : tx.costTWD, 0), round(tx.feeTWD, 0), round(tx.sharesAfter, 4),
  ].map(cell).join(','));
  return `﻿${[CSV_HEAD.join(','), ...lines].join('\r\n')}\r\n`;
}
