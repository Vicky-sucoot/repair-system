// 下載行情資料，寫入 data/prices.json。由 GitHub Actions 每日執行；本機執行：node scripts/fetch-prices.mjs
//
// 資料來源：
// - 0050 收盤價與配息、加權指數：臺灣證券交易所（robots.txt 允許程式讀取）
// - 美元兌新台幣、台指期夜盤：臺灣期貨交易所（無 robots.txt 限制）
// - VOO：Yahoo Finance（使用者選擇；Yahoo 的 robots.txt 不允許程式抓取，日後可能被封鎖）
//
// 證交所與期交所的歷史資料第一次需要逐月回補（0050 約 15 分鐘），之後只抓最近一個月並與既有資料合併。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYahooChart, chartUrl } from '../src/yahoo.js';
import { parseTaifexCsv, nightSessionSeries, settlementSeries, futDataDownBody, parseFxCsv, fxDataDownBody } from '../src/taifex.js';
import { parseCnyesHistory, cnyesHistoryUrl } from '../src/cnyes.js';
import { parseTwseDividends, parseTwseExRights, parseTwseDetail, parseTpexDividends, mergeDividendRows } from '../src/dividends.js';
import { parseStockDay, parseDividends, parseIndexHistory, detectSplits, adjustForSplits, monthStarts } from '../src/twse.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'data/prices.json');
const UA = 'Mozilla/5.0 (compatible; tw-market-intel/1.0)';
const HISTORY_START = '2009-01-01';   // 0050 回補起點
const FX_START = '2010-01-01';        // 匯率回補起點（VOO 自 2010-09 起）

const sleep = ms => new Promise(r => setTimeout(r, ms));
const lastRequest = new Map();
const todayTw = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
/** YYYYMM01 → 該月第一天與最後一天（ISO）。 */
const monthRange = yyyymm01 => {
  const y = Number(yyyymm01.slice(0, 4));
  const m = Number(yyyymm01.slice(4, 6));
  return [`${y}-${String(m).padStart(2, '0')}-01`, new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)];
};

/** 依主機控制請求間隔（證交所約 3 秒一次），失敗時重試。 */
async function request(url, { method = 'GET', body, minInterval = 1000, as = 'json' } = {}) {
  const host = new URL(url).host;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const wait = (lastRequest.get(host) || 0) + minInterval - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest.set(host, Date.now());
    try {
      const response = await fetch(url, {
        method, body,
        headers: { 'User-Agent': UA, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (as === 'json') return await response.json();
      const buffer = await response.arrayBuffer();
      try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return new TextDecoder('big5').decode(buffer); }
    } catch (error) {
      lastError = error;
      await sleep(3000 * (attempt + 1));
    }
  }
  throw new Error(`${url} 下載失敗：${lastError?.message}`);
}

const zip = s => (s?.dates || []).map((d, i) => [d, s.close[i]]);
const unzip = points => ({ dates: points.map(p => p[0]), close: points.map(p => p[1]) });
/** 合併兩段依日期排序的資料，同一天以新資料為準。 */
function merge(oldPoints, newPoints) {
  const map = new Map(oldPoints);
  for (const [d, v] of newPoints) map.set(d, v);
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

// ---------- 0050：證交所 ----------
async function fetch0050(prev) {
  const code = '0050';
  const incremental = prev?.source === 'twse';
  const stored = incremental ? zip(prev) : [];
  const from = incremental ? stored.at(-1)[0] : HISTORY_START;
  let raw = [];
  for (const month of monthStarts(from, todayTw())) {
    const json = await request(`https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=${month}&stockNo=${code}&response=json`, { minInterval: 3000 });
    raw = raw.concat(parseStockDay(json));
  }
  // 配息：逐年查詢除權除息結果表（原始金額）；增量更新時只查最近兩年，其餘沿用已還原過的資料
  const thisYear = Number(todayTw().slice(0, 4));
  const firstYear = incremental ? thisYear - 1 : Number(HISTORY_START.slice(0, 4));
  let dividends = [];
  for (let y = firstYear; y <= thisYear; y += 1) {
    const json = await request(`https://www.twse.com.tw/rwd/zh/exRight/TWT49U?startDate=${y}0101&endDate=${y}1231&response=json`, { minInterval: 3000 });
    dividends = dividends.concat(parseDividends(json, code));
  }
  const keptDividends = incremental ? (prev.dividends || []).filter(([d]) => d < `${firstYear}-01-01`) : [];
  // 已儲存的資料已還原過分割，只需偵測這次新資料中（或接縫處）新發生的分割
  let points = merge(stored.filter(([d]) => d < from), raw);
  let splits = incremental ? [...(prev.splits || [])] : [];
  const found = detectSplits(points, dividends).filter(s => !splits.some(k => k.date === s.date));
  if (found.length) {
    points = adjustForSplits(points, [], found).points;
    splits = splits.concat(found).sort((a, b) => (a.date < b.date ? -1 : 1));
    console.log(`0050 偵測到分割：${found.map(s => `${s.date} 1 拆 ${s.factor}`).join('、')}`);
  }
  const adjDividends = merge(keptDividends, adjustForSplits([], dividends, splits).dividends);
  if (points.length < 20) throw new Error('0050 資料筆數異常');
  const last = points.at(-1);
  return { ...unzip(points), dividends: adjDividends, splits, source: 'twse', last: { price: last[1], time: `${last[0]}T13:30:00+08:00` } };
}

// ---------- 加權指數：證交所 ----------
async function fetchTwii() {
  const today = todayTw();
  let points = [];
  for (const month of monthStarts(addDays(today, -50), today)) {
    const json = await request(`https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?date=${month}&response=json`, { minInterval: 3000 });
    points = points.concat(parseIndexHistory(json));
  }
  if (!points.length) throw new Error('沒有加權指數資料');
  return { name: '加權指數', source: '臺灣證券交易所', ...unzip(points.slice(-45)) };
}

// ---------- 美元兌新台幣：期交所每日外幣參考匯率 ----------
/** 期交所偶爾回應錯誤頁（不是 CSV），稍等後重試，避免單月失敗讓整段回補作廢。 */
async function fxMonth(start, end) {
  // 本月：查詢到今天為止；月初（例如 1 日下午前）還沒有任何匯率時期交所回應錯誤頁，視為本月尚無資料
  const today = todayTw();
  const current = end >= today;
  if (current) end = today;
  let lastError;
  for (let attempt = 0; attempt < (current ? 2 : 4); attempt += 1) {
    if (attempt) await sleep(10000 * attempt);
    try {
      const text = await request('https://www.taifex.com.tw/cht/3/dailyFXRateDown', { method: 'POST', body: fxDataDownBody(start, end), minInterval: 1500, as: 'text' });
      return parseFxCsv(text);
    } catch (error) {
      lastError = error;
    }
  }
  if (current) {
    console.log(`TWD=X：${start}～${end} 期交所尚無本月匯率，下次更新再補`);
    return [];
  }
  throw new Error(`${start}～${end}：${lastError.message}`);
}

async function fetchFx(prev) {
  const incremental = prev?.source === 'taifex';
  const stored = incremental ? zip(prev) : [];
  const from = incremental ? addDays(stored.at(-1)[0], -7) : FX_START;
  let raw = [];
  for (const month of monthStarts(from, todayTw())) {
    const [start, end] = monthRange(month);
    raw = raw.concat(await fxMonth(start, end));
  }
  const points = merge(stored, raw);
  if (points.length < 20) throw new Error('匯率資料筆數異常');
  const last = points.at(-1);
  return { ...unzip(points), dividends: [], source: 'taifex', last: { price: last[1], time: `${last[0]}T16:00:00+08:00` } };
}

// ---------- VOO：Yahoo Finance（使用者選擇） ----------
async function fetchYahoo(symbol, days = null) {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const json = await request(chartUrl(symbol, hosts[attempt % hosts.length], days), { minInterval: 1000 });
      return { ...parseYahooChart(json), source: 'yahoo' };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`${symbol} 下載失敗：${lastError?.message}`);
}

// ---------- 費城半導體指數：鉅亨網（robots.txt 未禁止） ----------
async function fetchSox() {
  const json = await request(cnyesHistoryUrl('GI:SOX:INDEX', 70), { minInterval: 1500 });
  const points = parseCnyesHistory(json).slice(-45);
  if (points.length < 2) throw new Error('費城半導體指數資料筆數異常');
  return { name: '費城半導體指數', source: '鉅亨網', ...unzip(points) };
}

// ---------- 黃金：期交所美元黃金期貨（GDF）近月結算價 ----------
async function fetchGold() {
  const end = new Date(Date.now() + 8 * 3600000);
  const start = new Date(end.getTime() - 30 * 86400000); // 期交所一次最多查詢約一個月
  const text = await request('https://www.taifex.com.tw/cht/3/futDataDown', { method: 'POST', body: futDataDownBody(start, end, 'GDF'), minInterval: 1500, as: 'text' });
  const series = settlementSeries(parseTaifexCsv(text), 'GDF');
  if (series.length < 2) throw new Error('黃金期貨資料筆數異常');
  return { name: '美元黃金期貨（近月結算價）', source: '臺灣期貨交易所', series };
}

// ---------- VOO：股價用鉅亨網（robots.txt 未禁止），與既有歷史合併 ----------
// 第一次（沒有歷史資料）才用 Yahoo 回補；配息鉅亨網沒有提供，仍嘗試從 Yahoo 補，失敗時沿用舊的配息紀錄。
async function fetchVoo(prev) {
  const stored = zip(prev);
  if (stored.length < 20) return fetchYahoo('VOO');
  const behind = Math.ceil((Date.now() - Date.parse(stored.at(-1)[0])) / 86400000);
  const points = parseCnyesHistory(await request(cnyesHistoryUrl('USS:VOO:STOCK', Math.min(behind + 10, 380)), { minInterval: 1500 }));
  if (!points.length) throw new Error('鉅亨網沒有 VOO 資料');
  const merged = merge(stored, points);
  const dividendMap = new Map(prev.dividends || []);
  try {
    const yahoo = await fetchYahoo('VOO', 400);
    for (const [date, amount] of yahoo.dividends) dividendMap.set(date, amount);
  } catch (error) {
    console.error(`VOO 配息（Yahoo）更新失敗，沿用舊的配息紀錄：${error.message}`);
  }
  const dividends = [...dividendMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const last = merged.at(-1);
  return { ...unzip(merged), dividends, source: 'cnyes', last: { price: last[1], time: `${last[0]}T16:00:00-05:00` } };
}

// ---------- 台指期夜盤：期交所 ----------
async function fetchNightSession() {
  const end = new Date(Date.now() + 8 * 3600000); // 台灣日期
  const start = new Date(end.getTime() - 30 * 86400000);
  // 週末執行時，週五夜盤歸在下週一，因此結束日往後延；期交所不接受時再改用今天。
  for (const endDate of [new Date(end.getTime() + 4 * 86400000), end]) {
    try {
      const text = await request('https://www.taifex.com.tw/cht/3/futDataDown', { method: 'POST', body: futDataDownBody(start, endDate), minInterval: 1500, as: 'text' });
      const series = nightSessionSeries(parseTaifexCsv(text));
      if (series.length) return { name: '台指期夜盤（近月）', source: '臺灣期貨交易所', series };
    } catch (error) {
      console.error(`夜盤（結束日 ${endDate.toISOString().slice(0, 10)}）：${error.message}`);
    }
  }
  throw new Error('台指期夜盤下載失敗');
}

let previous = { symbols: {}, indices: {} };
try { previous = JSON.parse(await readFile(output, 'utf8')); } catch { /* 第一次執行 */ }

const data = {
  updatedAt: new Date().toISOString(),
  source: '臺灣證券交易所（0050、加權指數）、臺灣期貨交易所（匯率、夜盤、黃金）、鉅亨網（VOO、費城半導體）、Yahoo Finance（VOO 配息）',
  symbols: {}, indices: {},
};
const jobs = [
  ['symbols', '0050.TW', () => fetch0050(previous.symbols?.['0050.TW'])],
  ['symbols', 'VOO', () => fetchVoo(previous.symbols?.VOO)],
  ['symbols', 'TWD=X', () => fetchFx(previous.symbols?.['TWD=X'])],
  ['indices', 'TWII', fetchTwii],
  ['indices', 'TX_NIGHT', fetchNightSession],
  ['indices', 'SOX', fetchSox],
  ['indices', 'GOLD', fetchGold],
];
const failures = [];
for (const [group, key, job] of jobs) {
  const started = Date.now();
  try {
    data[group][key] = await job();
    const v = data[group][key];
    console.log(`${key}: 完成（${v.dates?.length ?? v.series?.length} 筆，最新 ${v.dates?.at(-1) ?? v.series?.at(-1)?.date}，${Math.round((Date.now() - started) / 1000)} 秒）`);
  } catch (error) {
    failures.push(key);
    console.error(`${key}: ${error.message}`);
    // 下載失敗時保留上一版資料，避免網站整個無法試算。
    if (previous[group]?.[key]) data[group][key] = previous[group][key];
  }
}
if (failures.length === jobs.length) {
  console.error('全部下載失敗，不更新資料檔。');
  process.exit(1);
}
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(data)}\n`);
console.log(`已寫入 ${output}${failures.length ? `（${failures.join('、')} 沿用舊資料）` : ''}`);

// ---------- 全部台股現金股利與配股（data/dividends.json）：新增的個股計算配息、配股、配息預告 ----------
// 第一次（或資料格式更新後）自 DIVIDEND_START_YEAR 起逐年回補，之後只重抓去年與今年。
// 上市除權（含除權息）需逐檔查明細，每次最多查 DETAIL_PER_RUN 筆，其餘記在 pending 下次再查（避免單次執行過久）。
const DIVIDEND_START_YEAR = 2020;
const DIVIDEND_VERSION = 2;
const DETAIL_PER_RUN = 100;
const dividendOutput = resolve(root, 'data/dividends.json');
try {
  const started = Date.now();
  let prevDividends = null;
  try { prevDividends = JSON.parse(await readFile(dividendOutput, 'utf8')); } catch { /* 第一次執行 */ }
  const upToDate = prevDividends?.version === DIVIDEND_VERSION;
  const thisYear = Number(todayTw().slice(0, 4));
  const firstYear = upToDate ? thisYear - 1 : DIVIDEND_START_YEAR;
  const details = upToDate ? { ...(prevDividends.details || {}) } : {}; // 明細鍵 → [現金股利, 配股]
  let rows = [];
  let exRights = upToDate ? [...(prevDividends.pending || [])] : [];
  for (let y = firstYear; y <= thisYear; y += 1) {
    const twse = await request(`https://www.twse.com.tw/rwd/zh/exRight/TWT49U?startDate=${y}0101&endDate=${y}1231&response=json`, { minInterval: 3000 });
    const tpex = await request(`https://www.tpex.org.tw/www/zh-tw/bulletin/exDailyQ?startDate=${y}/01/01&endDate=${y}/12/31&response=json`, { minInterval: 2000 });
    const yearRows = [...parseTwseDividends(twse), ...parseTpexDividends(tpex)];
    if (!yearRows.length && y < thisYear) throw new Error(`${y} 年沒有任何股利資料`);
    rows = rows.concat(yearRows);
    exRights = exRights.concat(parseTwseExRights(twse));
  }
  // 上市除權明細：已查過的直接使用，未查過的依序查詢（每次有上限）
  const seen = new Set();
  exRights = exRights.filter(([, , key]) => key && !seen.has(key) && seen.add(key));
  let fetched = 0;
  const pending = [];
  for (const [code, date, key] of exRights) {
    if (!details[key] && fetched < DETAIL_PER_RUN) {
      try {
        const [stk, day] = key.split(',');
        const detail = parseTwseDetail(await request(`https://www.twse.com.tw/rwd/zh/exRight/TWT49UDetail?STK_NO=${encodeURIComponent(stk)}&T1=${day}&response=json`, { minInterval: 3000 }));
        if (detail) details[key] = [detail.cash, detail.ratio];
      } catch (error) {
        console.error(`除權明細 ${key}：${error.message}`);
      }
      fetched += 1;
    }
    if (details[key]) {
      const [cash, ratio] = details[key];
      if (cash > 0 || ratio > 0) rows.push([code, date, cash, ratio]);
    } else {
      pending.push([code, date, key]);
    }
  }
  const dividends = mergeDividendRows(upToDate ? prevDividends.dividends : null, rows, upToDate ? `${firstYear}-01-01` : null);
  await writeFile(dividendOutput, `${JSON.stringify({
    version: DIVIDEND_VERSION,
    updatedAt: new Date().toISOString(),
    source: '臺灣證券交易所（TWT49U、除權明細 TWT49UDetail）、證券櫃檯買賣中心（除權除息計算結果表）',
    from: `${DIVIDEND_START_YEAR}-01-01`,
    dividends,
    details,
    pending,
  })}\n`);
  console.log(`台股股利：完成（${Object.keys(dividends).length} 檔，查詢除權明細 ${fetched} 筆，尚待查詢 ${pending.length} 筆，${Math.round((Date.now() - started) / 1000)} 秒）`);
} catch (error) {
  console.error(`台股股利：${error.message}（沿用舊資料）`);
}
