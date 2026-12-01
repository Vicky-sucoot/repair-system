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
  const profit = p => p.totalTWD - p.investedTWD + (p.realizedTWD || 0); // 含已實現損益
  return { profitChange: profit(last) - profit(prev), month: last.date.slice(0, 7), prevMonth: prev.date.slice(0, 7) };
}

/** 是否有任何投入紀錄（原始投入或每月投入）。 */
export function hasRecords(plans) {
  return plans.some(p => (p.initial > 0) || (p.entries?.length > 0));
}

/** month（YYYY-MM）內是否有每月投入；原始投入日期在該月也算。 */
export function hasEntryInMonth(plans, month) {
  return plans.some(p => (p.entries || []).some(e => e.side !== 'sell' && e.date?.startsWith(month)) || (p.initial > 0 && p.startDate?.startsWith(month)));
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
    round(tx.shares, 4), round(['配息', '賣出', '配股'].includes(tx.type) ? tx.amountTWD : tx.costTWD, 0), round(tx.feeTWD, 0), round(tx.sharesAfter, 4),
  ].map(cell).join(','));
  return `﻿${[CSV_HEAD.join(','), ...lines].join('\r\n')}\r\n`;
}

/**
 * 每月平均投入：最近 months 個月內「每月投入」交易的成本合計 ÷ 月數
 * （第一筆每月投入不到 months 個月前時，以實際經過的月數計，至少 1 個月）。
 */
export function monthlyContribution(transactions, today, months = 6) {
  const monthly = transactions.filter(t => t.type === '每月投入' && t.costTWD > 0);
  if (!monthly.length) return 0;
  const monthIndex = iso => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
  const now = monthIndex(today);
  const recent = monthly.filter(t => now - monthIndex(t.date) < months);
  if (!recent.length) return 0;
  const first = Math.min(...monthly.map(t => monthIndex(t.date)));
  const span = Math.max(1, Math.min(months, now - first + 1));
  return recent.reduce((s, t) => s + t.costTWD, 0) / span;
}

/**
 * 存錢目標預估：以目前資產、每月投入與年報酬率（逐月複利）推算達成目標需要幾個月。
 * 已達成回傳 0；無法達成（沒有投入也沒有成長）或超過 maxMonths 回傳 null。
 */
export function monthsToGoal(total, goal, monthly, annualRate, maxMonths = 600) {
  if (!(goal > 0)) return null;
  if (total >= goal) return 0;
  const r = Math.pow(1 + Math.max(0, annualRate || 0), 1 / 12) - 1;
  if (!(monthly > 0) && !(r > 0 && total > 0)) return null;
  let value = total;
  for (let m = 1; m <= maxMonths; m += 1) {
    value = value * (1 + r) + Math.max(0, monthly || 0);
    if (value >= goal) return m;
  }
  return null;
}

/** 從 YYYY-MM 加上 n 個月。 */
export function addMonths(month, n) {
  const index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + n;
  return `${Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, '0')}`;
}

/**
 * 年度報表：依每月資產走勢（combineTimelines 的結果）與配息交易，計算每年的投入、領息、年底資產與損益。
 * 報酬率以簡易法估算：當年損益 ÷（年初資產＋當年投入的一半）。
 */
export function yearlyReport(points, dividendTxs = []) {
  const yearEnd = new Map();
  for (const p of points) yearEnd.set(p.date.slice(0, 4), p);
  const dividends = new Map();
  for (const t of dividendTxs) dividends.set(t.date.slice(0, 4), (dividends.get(t.date.slice(0, 4)) || 0) + t.amountTWD);
  let prev = { investedTWD: 0, totalTWD: 0, realizedTWD: 0 };
  return [...yearEnd.keys()].sort().map(year => {
    const end = yearEnd.get(year);
    const invested = end.investedTWD - prev.investedTWD;
    // 當年淨投入＝持有成本的變化（買進增加、賣出依平均成本減少）；損益另加當年的已實現損益
    const profit = end.totalTWD - prev.totalTWD - invested + ((end.realizedTWD || 0) - (prev.realizedTWD || 0));
    const base = prev.totalTWD + invested / 2;
    const row = { year, invested, dividends: dividends.get(year) || 0, endTotal: end.totalTWD, endInvested: end.investedTWD, profit, returnRate: base > 0 ? profit / base : 0, asOf: end.date };
    prev = end;
    return row;
  });
}

/**
 * 目標配置的每月分配建議：current 為 [{ symbol, value }]（各標的目前市值），targets 為 { 標的: 百分比 }，amount 為這次要投入的總金額。
 * 先補足低於目標的標的（依缺口比例分配），缺口都補滿後的餘額依目標比例分配。金額取整數元，零頭給建議金額最大的標的。
 * 回傳 [{ symbol, amount, before, after, target }]（before／after／target 為占比 0～1），沒有有效目標時回傳 []。
 */
export function allocateContribution(current, targets, amount) {
  const pcts = Object.entries(targets || {}).filter(([, p]) => p > 0);
  const sumPct = pcts.reduce((s, [, p]) => s + p, 0);
  if (!sumPct || !(amount > 0)) return [];
  const target = new Map(pcts.map(([s, p]) => [s, p / sumPct]));
  const value = new Map(current.map(c => [c.symbol, Math.max(0, c.value || 0)]));
  for (const s of target.keys()) if (!value.has(s)) value.set(s, 0);
  const totalBefore = [...value.values()].reduce((s, v) => s + v, 0);
  const totalAfter = totalBefore + amount;
  const need = new Map([...target].map(([s, t]) => [s, Math.max(0, t * totalAfter - value.get(s))]));
  const needSum = [...need.values()].reduce((s, v) => s + v, 0);
  const alloc = new Map([...target.keys()].map(s => [s, needSum >= amount
    ? amount * need.get(s) / needSum
    : need.get(s) + (amount - needSum) * target.get(s)]));
  // 取整數，零頭補到最大的一筆
  const rounded = new Map([...alloc].map(([s, a]) => [s, Math.floor(a)]));
  const rest = amount - [...rounded.values()].reduce((s, v) => s + v, 0);
  const biggest = [...alloc].sort((a, b) => b[1] - a[1])[0][0];
  rounded.set(biggest, rounded.get(biggest) + rest);
  return [...value.keys()].map(symbol => {
    const add = rounded.get(symbol) || 0;
    return { symbol, amount: add, before: totalBefore ? value.get(symbol) / totalBefore : 0, after: (value.get(symbol) + add) / totalAfter, target: target.get(symbol) || 0 };
  }).sort((a, b) => b.amount - a.amount || b.target - a.target);
}
