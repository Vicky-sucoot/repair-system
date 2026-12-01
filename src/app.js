import { ASSETS, FX_SYMBOL, MARKET_DEFAULTS, simulate, combineTimelines, syntheticSeries } from './dca.js';
import { renderChart } from './chart.js';
import { buildBackup, parseBackup, restoreBackup, backupFileName } from './backup.js';
import { parseGoal, goalProgress, allocation, monthChange, hasRecords, hasEntryInMonth, backupDue, monthTw, transactionsCsv,
  monthlyContribution, monthsToGoal, addMonths, yearlyReport, allocateContribution } from './insights.js';
import { nextDividend } from './dividends.js';

const STORAGE_KEY = 'dca-tracker-plans-v2';
const SELECTED_KEY = 'dca-tracker-selected-plan';
const LEGACY_KEY = 'dca-tracker-plans-v1';
// 多位投資人：各自的投資項目與投入紀錄分開儲存。第 1 位沿用原本的儲存位置，舊資料歸給第 1 位。
const PEOPLE_KEY = 'dca-tracker-people';
const PEOPLE_COUNT = 3;
const GOALS_KEY = 'dca-tracker-goals';          // 存錢目標：{ '0': 金額, '1': …, family: … }
const LAST_BACKUP_KEY = 'dca-tracker-last-backup'; // 上次匯出備份的時間
const TARGETS_KEY = 'dca-tracker-targets'; // 目標配置：{ '0': { 標的: 百分比 }, … }
const people = loadPeople();
const planKey = (person = people.current) => (person === 0 ? STORAGE_KEY : `${STORAGE_KEY}-person${person + 1}`);
const selectedKey = (person = people.current) => (person === 0 ? SELECTED_KEY : `${SELECTED_KEY}-person${person + 1}`);
function loadPeople() {
  const defaults = Array.from({ length: PEOPLE_COUNT }, (_, i) => `人名${i + 1}`);
  try {
    const saved = JSON.parse(localStorage.getItem(PEOPLE_KEY));
    const names = defaults.map((d, i) => (typeof saved?.names?.[i] === 'string' && saved.names[i].trim()) || d);
    const current = Number.isInteger(saved?.current) && saved.current >= 0 && saved.current < PEOPLE_COUNT ? saved.current : 0;
    // family：顯示「全家合計」（current 仍記住最後選擇的個人）
    return { names, current, family: saved?.family === true };
  } catch { return { names: defaults, current: 0, family: false }; }
}
function savePeople() {
  try { localStorage.setItem(PEOPLE_KEY, JSON.stringify(people)); } catch { /* 忽略 */ }
}
const DATA_URL = './data/prices.json';
const QUOTES_URL = './data/quotes.json';
const DEFAULT_PLANS = [
  { symbol: '0050.TW', startDate: '2020-01-02', initial: 100000, ...MARKET_DEFAULTS.TW, reinvest: true, entries: [] },
  { symbol: 'VOO', startDate: '2020-01-02', initial: 100000, ...MARKET_DEFAULTS.US, reinvest: true, entries: [] }
];
// 使用者自行新增的台股項目
const customDefaults = (code, name) => ({ symbol: code, name, custom: true, startDate: todayString(), initial: 0, initialPrice: null,
  ...MARKET_DEFAULTS.TW, reinvest: false, entries: [] });
const NUMBER_FIELDS = ['initial', 'feeRate', 'minFee', 'dividendTax'];
const SETTING_FIELDS = ['symbol', 'startDate', ...NUMBER_FIELDS, 'initialPrice', 'wholeShares', 'reinvest'];

const twd = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 0 });
const format = {
  money: n => `NT$${twd.format(Math.round(n))}`,
  signed: n => `${n > 0 ? '+' : n < 0 ? '−' : ''}NT$${twd.format(Math.abs(Math.round(n)))}`,
  percent: n => (n == null || !Number.isFinite(n) ? '—' : `${n > 0 ? '+' : ''}${(n * 100).toFixed(2)}%`),
  compact: n => (n >= 1e8 ? `${+(n / 1e8).toFixed(1)}億` : n >= 1e4 ? `${+(n / 1e4).toFixed(1)}萬` : twd.format(n)),
  price: (n, currency) => `${currency === 'USD' ? 'US$' : 'NT$'}${n.toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  shares: (n, whole) => n.toLocaleString('zh-TW', { maximumFractionDigits: whole ? 0 : 4 })
};

const $ = selector => document.querySelector(selector);
let prices = null;
let quoteData = null; // 全市場最新收盤（自訂項目的現價與名稱）
let dividendData = null; // 全部台股現金股利（data/dividends.json，有自訂項目時才載入）
const DIVIDENDS_URL = './data/dividends.json';
let plans = loadPlans();
const results = [];

// 讀取設定與投入紀錄；舊版（定期定額）只沿用基本設定，不沿用自動扣款。
function loadPlans(person = people.current) {
  const read = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
  const saved = read(planKey(person)) || (person === 0 ? read(LEGACY_KEY) : null);
  if (Array.isArray(saved) && saved.length) {
    return saved.filter(p => p && typeof p.symbol === 'string').map((p, i) => {
      const custom = Boolean(p.custom) && !ASSETS[p.symbol];
      const plan = custom ? customDefaults(p.symbol, p.name || p.symbol)
        : { ...(DEFAULT_PLANS.find(d => d.symbol === p.symbol) || DEFAULT_PLANS[i % DEFAULT_PLANS.length]) };
      for (const key of SETTING_FIELDS) if (p?.[key] !== undefined) plan[key] = p[key];
      if (!custom && !ASSETS[plan.symbol]) plan.symbol = DEFAULT_PLANS[i % DEFAULT_PLANS.length].symbol;
      plan.entries = Array.isArray(p?.entries)
        ? p.entries.filter(e => e && typeof e.date === 'string' && (e.side === 'sell' ? Number(e.shares) > 0 && Number(e.price) > 0 : Number(e.amount) > 0))
          .map(e => (e.side === 'sell'
            ? { id: String(e.id), date: e.date, side: 'sell', shares: Number(e.shares), price: Number(e.price) }
            : { id: String(e.id), date: e.date, amount: Number(e.amount), price: Number(e.price) > 0 ? Number(e.price) : null }))
        : [];
      return plan;
    });
  }
  // 第 2、3 位投資人從空白開始（不帶範例原始投入）
  return DEFAULT_PLANS.map(p => ({ ...p, ...(person === 0 ? {} : { initial: 0 }), entries: [] }));
}
function savePlans() {
  try { localStorage.setItem(planKey(), JSON.stringify(plans)); } catch { /* 忽略 */ }
}

function text(tag, value, className = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}
function tile(label, value, tone = '', sub = '') {
  const box = text('div', '', `tile ${tone}`);
  box.append(text('span', label, 'tile-label'), text('strong', value, 'tile-value'));
  if (sub) box.append(text('span', sub, 'tile-sub'));
  return box;
}
const tone = n => (n > 0 ? 'up' : n < 0 ? 'down' : '');
function table(element, head, rows) {
  const thead = document.createElement('thead');
  const tr = document.createElement('tr');
  head.forEach(h => tr.append(text('th', h)));
  thead.append(tr);
  const tbody = document.createElement('tbody');
  rows.forEach(row => {
    const r = document.createElement('tr');
    row.forEach(cell => r.append(text('td', cell)));
    tbody.append(r);
  });
  element.replaceChildren(thead, tbody);
}

// ---------- 方案表單 ----------
// 表單預設鎖定；按「修改」解鎖編輯，按「送出」驗證、儲存並重新計算。
function assetOf(plan) {
  return ASSETS[plan.symbol] || { short: plan.symbol, name: plan.name || plan.symbol, currency: 'TWD', market: 'TW', custom: true };
}

function buildPlans(selected) {
  const container = $('#plans');
  const template = $('#plan-template');
  container.replaceChildren();
  plans.forEach((plan, index) => {
    const card = template.content.firstElementChild.cloneNode(true);
    card.dataset.index = index;
    const form = card.querySelector('.plan-form');
    // 送出鍵位於表單外（交易紀錄上方），以 form 屬性連結到表單。
    form.id = `plan-form-${index}`;
    card.querySelector('.submit-button').setAttribute('form', form.id);
    const select = form.elements.symbol;
    const custom = Boolean(assetOf(plan).custom);
    if (custom) {
      select.append(new Option(`${plan.symbol} ${plan.name || ''}`, plan.symbol));
      select.disabled = true; // 自訂項目不能改標的（刪除後重新新增）
    } else {
      for (const [symbol, asset] of Object.entries(ASSETS)) select.append(new Option(`${asset.short} ${asset.name}`, symbol));
    }
    card.querySelector('.plan-custom-note').hidden = !custom;
    card.querySelector('.delete-plan').addEventListener('click', () => deletePlan(index));
    fillForm(form, plan);
    setEditing(card, false);
    // 切換標的時先帶入該市場的預設手續費與稅率，按送出才生效。
    if (!custom) select.addEventListener('change', () => {
      const defaults = MARKET_DEFAULTS[ASSETS[select.value].market];
      // 不同標的價格不同，清除原本輸入的成交價。
      fillForm(form, { ...readForm(form), ...defaults, symbol: select.value, initialPrice: null });
    });
    form.addEventListener('submit', event => { event.preventDefault(); submitPlan(index, card); });
    card.querySelector('.edit-button').addEventListener('click', () => {
      setEditing(card, true);
      form.elements.initial.focus();
    });
    setupEntryForm(index, card);
    container.append(card);
  });
  container.querySelectorAll('input[type="date"]').forEach(input => { input.max = todayString(); });
  refreshPlanSelect(selected);
}
// 投資項目下拉選單：一次只顯示一個項目的卡片。
function refreshPlanSelect(selected) {
  const select = $('#plan-select');
  if (selected === undefined) {
    try { selected = Number(localStorage.getItem(selectedKey())) || 0; } catch { selected = 0; }
  }
  if (!(selected >= 0 && selected < plans.length)) selected = 0;
  select.replaceChildren(...plans.map((_, i) => new Option('', String(i))));
  updatePlanOptions();
  select.value = String(selected);
  showPlan(selected);
  try { localStorage.setItem(selectedKey(), String(selected)); } catch { /* 忽略 */ }
}
$('#plan-select').addEventListener('change', () => {
  showPlan(Number($('#plan-select').value));
  try { localStorage.setItem(selectedKey(), $('#plan-select').value); } catch { /* 忽略 */ }
});

// ---------- 新增、刪除投資項目（台股） ----------
const anyCustomPlan = () => people.names.some((_, i) => loadPlans(i).some(p => p.custom));
async function loadDividends() {
  try {
    const response = await fetch(DIVIDENDS_URL, { cache: 'no-cache' });
    if (response.ok) dividendData = await response.json();
  } catch { /* 沒有股利資料時，自訂項目照常計算，只是不含配息 */ }
}
function twStocks() {
  return Object.entries(quoteData?.quotes || {}).filter(([, q]) => q[1] === 'TWSE' || q[1] === 'TPEx');
}
function resolveStock(input) {
  const text = input.trim();
  if (!text) return { error: '請輸入台股代號或名稱。' };
  const stocks = twStocks();
  if (!stocks.length) return { error: '報價資料尚未載入，請稍後再試。' };
  const token = text.split(/\s+/)[0].toUpperCase();
  const byCode = stocks.find(([c]) => c === token);
  if (byCode) return { code: byCode[0], name: byCode[1][0] };
  const exact = stocks.find(([, q]) => q[0] === text);
  if (exact) return { code: exact[0], name: exact[1][0] };
  const partial = stocks.filter(([, q]) => q[0].includes(text));
  if (partial.length === 1) return { code: partial[0][0], name: partial[0][1][0] };
  if (partial.length > 1) return { error: `「${text}」符合 ${partial.length} 檔，請輸入代號或從選單中選擇。` };
  return { error: `找不到「${text}」（目前支援上市、上櫃股票與 ETF）。` };
}
function itemMessage(text, error = false) {
  const m = $('#item-message');
  m.textContent = text;
  m.className = error ? 'error' : 'hint';
}
$('#item-form').addEventListener('submit', event => {
  event.preventDefault();
  const result = resolveStock($('#item-input').value);
  if (result.error) { itemMessage(result.error, true); return; }
  const builtIn = Object.entries(ASSETS).find(([, a]) => a.short === result.code);
  const symbol = builtIn ? builtIn[0] : result.code;
  if (plans.some(p => p.symbol === symbol)) { itemMessage(`${result.name}（${result.code}）已在投資項目中。`, true); return; }
  plans.push(builtIn ? { ...DEFAULT_PLANS.find(d => d.symbol === symbol), initial: 0, entries: [] } : customDefaults(result.code, result.name));
  savePlans();
  $('#item-input').value = '';
  buildPlans(plans.length - 1);
  render();
  if (!builtIn && !dividendData) loadDividends().then(() => { if (dividendData) render(); });
  itemMessage(`已新增 ${result.name}（${result.code}）。請在下方「每月投入」輸入投入金額與成交價。`);
});
function deletePlan(index) {
  const plan = plans[index];
  const asset = assetOf(plan);
  if (plans.length <= 1) { itemMessage('至少需要保留一個投資項目。', true); return; }
  const n = plan.entries.length;
  if (!window.confirm(`確定刪除「${asset.short} ${asset.name}」${n ? `及其 ${n} 筆投入紀錄` : ''}？刪除後無法復原。`)) return;
  plans.splice(index, 1);
  savePlans();
  buildPlans(Math.max(0, index - 1));
  render();
  itemMessage(`已刪除 ${asset.short} ${asset.name}。`);
}
function fillItemOptions() {
  $('#item-options').replaceChildren(...twStocks().map(([c, q]) => new Option(`${c} ${q[0]}`)));
}
function showPlan(index) {
  document.querySelectorAll('.plan').forEach(card => { card.hidden = Number(card.dataset.index) !== index; });
}
function updatePlanOptions() {
  const select = $('#plan-select');
  plans.forEach((plan, i) => {
    const asset = assetOf(plan);
    if (select.options[i]) select.options[i].textContent = `${asset.short} ${asset.name}`;
  });
}
function fillForm(form, plan) {
  form.elements.symbol.value = plan.symbol;
  form.elements.startDate.value = plan.startDate;
  NUMBER_FIELDS.forEach(name => { form.elements[name].value = plan[name]; });
  form.elements.initialPrice.value = plan.initialPrice > 0 ? plan.initialPrice : '';
  form.querySelector('.price-unit').textContent = assetOf(plan).currency === 'USD' ? 'US$' : 'NT$';
  form.elements.wholeShares.checked = plan.wholeShares;
  form.elements.reinvest.checked = plan.reinvest;
}
function readForm(form) {
  const values = { symbol: form.elements.symbol.value, startDate: form.elements.startDate.value };
  NUMBER_FIELDS.forEach(name => { values[name] = Number(form.elements[name].value); });
  const price = Number(form.elements.initialPrice.value);
  values.initialPrice = form.elements.initialPrice.value !== '' && price > 0 ? price : null;
  values.wholeShares = form.elements.wholeShares.checked;
  values.reinvest = form.elements.reinvest.checked;
  return values;
}
function setEditing(card, editing) {
  card.querySelector('.plan-fields').disabled = !editing;
  card.querySelector('.submit-button').disabled = !editing;
  card.querySelector('.edit-button').disabled = editing;
  card.classList.toggle('editing', editing);
  card.querySelector('.edit-status').textContent = editing ? '修改中：調整後請按「送出」重新計算。' : '';
}
function submitPlan(index, card) {
  const form = card.querySelector('.plan-form');
  if (!form.reportValidity()) return;
  const values = readForm(form);
  const previous = plans[index];
  if (previous.custom) {
    // 自訂項目沒有歷史價格，原始投入須填成交價；標的固定
    if (values.initial > 0 && !values.initialPrice) {
      card.querySelector('.edit-status').textContent = '自訂項目有原始投入金額時，請填寫原始投入成交價。';
      form.elements.initialPrice.focus();
      return;
    }
    Object.assign(values, { symbol: previous.symbol, name: previous.name, custom: true });
  }
  let note = '';
  // 換標的後，舊紀錄的手動成交價屬於原標的，清除後改用收盤價。
  if (values.symbol !== previous.symbol && previous.entries.some(e => e.price > 0)) {
    previous.entries.forEach(e => { e.price = null; });
    note = '已更換標的，每月投入的手動成交價已清除，改用收盤價計算。';
  }
  plans[index] = { ...values, entries: previous.entries };
  fillForm(form, plans[index]);
  savePlans();
  setEditing(card, false);
  render();
  card.querySelector('.edit-status').textContent = `已送出並重新計算。${note}`;
}

// ---------- 每月投入（定期不定額） ----------
function todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
const editingEntry = [];
function setupEntryForm(index, card) {
  const form = card.querySelector('.entry-form');
  form.elements.date.value = todayString();
  form.elements.side.addEventListener('change', () => updateEntrySide(index, card));
  updateEntrySide(index, card);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const status = card.querySelector('.entry-status');
    const date = form.elements.date.value;
    const sell = form.elements.side.value === 'sell';
    const plan = plans[index];
    const quantity = Number(form.elements.amount.value);
    const amount = Math.round(quantity);
    if (!(sell ? quantity > 0 : amount > 0)) return;
    // 成交價為必填。
    const price = Number(form.elements.price.value);
    if (!(price > 0)) return;
    if (sell && plan.wholeShares && !Number.isInteger(quantity)) {
      status.className = 'entry-status error';
      status.textContent = '這個項目設定為整股買進，賣出股數請輸入整數。';
      return;
    }
    const editingId = editingEntry[index];
    const record = sell ? { date, side: 'sell', shares: quantity, price } : { date, amount, price };
    const nextEntries = editingId
      ? plan.entries.map(e => (e.id === editingId ? { id: e.id, ...record } : e))
      : [...plan.entries, { id: newId(), ...record }];
    // 先試算：賣出股數不可超過當時的庫存
    if (prices) {
      const trial = { ...plan, entries: nextEntries };
      const asset = assetOf(trial);
      try { simulate(trial, seriesFor(trial, asset), prices.symbols[FX_SYMBOL], asset); } catch (error) {
        status.className = 'entry-status error';
        status.textContent = error.message;
        return;
      }
    }
    const sameMonth = plan.entries.filter(e => e.id !== editingId && e.side !== 'sell' && e.date.slice(0, 7) === date.slice(0, 7)).length;
    plan.entries = nextEntries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    savePlans();
    resetEntryForm(index, card);
    render();
    status.className = 'entry-status hint';
    const currency = assetOf(plan).currency;
    status.textContent = sell
      ? `${editingId ? '已修改' : '已送出'}：${date} 賣出 ${format.shares(quantity, plan.wholeShares)} 股，成交價 ${format.price(price, currency)}。`
      : `${editingId ? '已修改' : '已送出'}：${date} 投入 ${format.money(amount)}，成交價 ${format.price(price, currency)}。${!sell && sameMonth ? `（${date.slice(0, 7)} 共有 ${sameMonth + 1} 筆投入）` : ''}`;
  });
  card.querySelector('.entry-cancel').addEventListener('click', () => {
    resetEntryForm(index, card);
    card.querySelector('.entry-status').textContent = '已取消修改。';
  });
  // 快速帶入：日期今天、金額同上一筆投入、成交價預填最新收盤價（都可以再修改）
  card.querySelector('.entry-quickfill').addEventListener('click', () => {
    const plan = plans[index];
    const asset = assetOf(plan);
    const selling = form.elements.side.value === 'sell';
    const last = selling ? null : [...plan.entries].filter(e => e.side !== 'sell').sort((a, b) => (a.date < b.date ? -1 : 1)).at(-1);
    let latest = null;
    if (asset.custom) {
      const q = quoteData?.quotes?.[plan.symbol];
      if (q?.[2] > 0) latest = { price: q[2], date: (quoteData.dates || {})[q[1]] };
    } else {
      const s = prices?.symbols?.[plan.symbol];
      if (s?.close?.length) latest = { price: s.close.at(-1), date: s.dates.at(-1) };
    }
    form.elements.date.value = todayString();
    if (last) form.elements.amount.value = String(last.amount);
    if (latest) form.elements.price.value = String(latest.price);
    const parts = [last ? `金額 ${format.money(last.amount)}（同上一筆）` : '', latest ? `成交價 ${format.price(latest.price, asset.currency)}（${latest.date || '最新'} 收盤）` : ''].filter(Boolean);
    card.querySelector('.entry-status').textContent = parts.length
      ? `已帶入${parts.join('、')}，請改成實際成交價後再按「送出」。`
      : '還沒有上一筆投入，也沒有最新收盤價可以帶入。';
    if (selling && latest) card.querySelector('.entry-status').textContent = `已帶入成交價 ${format.price(latest.price, asset.currency)}（${latest.date || '最新'} 收盤），請輸入賣出股數並改成實際成交價。`;
    (last || selling ? (selling ? form.elements.amount : form.elements.price) : form.elements.amount).focus();
  });
}
// 買進：輸入金額（新台幣）；賣出：輸入股數
function updateEntrySide(index, card) {
  const form = card.querySelector('.entry-form');
  const sell = form.elements.side.value === 'sell';
  const plan = plans[index];
  card.querySelector('.entry-amount-label').textContent = sell ? '賣出股數' : '投入金額（新台幣）';
  const fractional = sell && !plan.wholeShares; // 碎股（例如 VOO）可輸入小數股數
  form.elements.amount.step = fractional ? 'any' : '1';
  form.elements.amount.min = fractional ? '0.0001' : '1'; // step 以 min 為基準，整數時 min 必須是 1
  form.elements.amount.placeholder = sell ? '例如 100' : '例如 8000';
  form.elements.amount.inputMode = fractional ? 'decimal' : 'numeric';
  form.querySelector('.entry-submit').textContent = editingEntry[index] ? '儲存修改' : sell ? '送出賣出' : '送出';
  card.classList.toggle('entry-selling', sell);
}
function resetEntryForm(index, card) {
  const form = card.querySelector('.entry-form');
  editingEntry[index] = null;
  form.elements.date.value = todayString();
  form.elements.side.value = 'buy';
  form.elements.amount.value = '';
  form.elements.price.value = '';
  form.querySelector('.entry-cancel').hidden = true;
  card.classList.remove('editing-entry');
  updateEntrySide(index, card); // 標籤、按鈕文字回到「買進」
}
function editEntry(index, id) {
  const card = document.querySelector(`.plan[data-index="${index}"]`);
  const entry = plans[index].entries.find(e => e.id === id);
  if (!entry) return;
  const form = card.querySelector('.entry-form');
  editingEntry[index] = id;
  form.elements.date.value = entry.date;
  form.elements.side.value = entry.side === 'sell' ? 'sell' : 'buy';
  updateEntrySide(index, card);
  form.elements.amount.value = entry.side === 'sell' ? entry.shares : entry.amount;
  form.elements.price.value = entry.price > 0 ? entry.price : '';
  form.querySelector('.entry-submit').textContent = '儲存修改';
  form.querySelector('.entry-cancel').hidden = false;
  card.classList.add('editing-entry');
  card.querySelector('.entry-status').className = 'entry-status hint';
  card.querySelector('.entry-status').textContent = `修改 ${entry.date} 的${entry.side === 'sell' ? '賣出' : '投入'}紀錄，完成後按「儲存修改」。`;
  form.elements.amount.focus();
}
function deleteEntry(index, id) {
  const plan = plans[index];
  const entry = plan.entries.find(e => e.id === id);
  const what = entry?.side === 'sell' ? `賣出 ${entry.shares} 股` : `投入 ${format.money(entry?.amount || 0)}`;
  if (!entry || !window.confirm(`確定刪除 ${entry.date} ${what}的紀錄？`)) return;
  plan.entries = plan.entries.filter(e => e.id !== id);
  const card = document.querySelector(`.plan[data-index="${index}"]`);
  if (editingEntry[index] === id) resetEntryForm(index, card);
  savePlans();
  render();
  card.querySelector('.entry-status').textContent = `已刪除 ${entry.date} 的投入紀錄。`;
}
function button(label, className, onClick) {
  const b = text('button', label, className);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
// 投入紀錄表：原始投入與每月投入，含成交結果與累計；每月投入可修改或刪除。
function renderEntryTable(index, element, result) {
  const plan = plans[index];
  const whole = plan.wholeShares;
  const byId = new Map((result?.transactions || []).filter(t => t.id).map(t => [t.id, t]));
  const rows = [];
  if (plan.initial > 0) rows.push({ id: 'initial', date: plan.startDate, amount: plan.initial, type: '原始投入' });
  plan.entries.forEach(e => rows.push({ ...e, type: e.side === 'sell' ? '賣出' : '每月投入' }));
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const head = ['日期', '投入金額／賣出', '操作', '成交價', '股數', '手續費（含稅）', '持有成本', '累計庫存'];
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  head.forEach(h => hr.append(text('th', h)));
  thead.append(hr);
  const tbody = document.createElement('tbody');
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = text('td', '尚無投入紀錄，請在上方輸入本月投入金額並送出。', 'hint');
    td.colSpan = head.length;
    tr.append(td);
    tbody.append(tr);
  }
  for (const row of rows) {
    const t = byId.get(row.id);
    const tr = document.createElement('tr');
    if (editingEntry[index] === row.id) tr.className = 'row-editing';
    // 成交日與投入日期不同（遇假日順延）時一併標示。
    const dateLabel = `${row.date}${row.id === 'initial' ? '（原始投入）' : ''}${t && t.date !== row.date ? `→${t.date.slice(5)}` : ''}`;
    if (row.side === 'sell') tr.classList.add('row-sell');
    tr.append(text('td', dateLabel), text('td', row.side === 'sell'
      ? `賣出 ${format.shares(row.shares, whole)} 股${t ? `（得 ${format.money(t.amountTWD)}）` : ''}`
      : format.money(row.amount)));
    const actions = text('td', '', 'row-actions');
    if (row.id !== 'initial') {
      actions.append(button('修改', 'link-button', () => editEntry(index, row.id)), button('刪除', 'link-button danger', () => deleteEntry(index, row.id)));
    } else {
      actions.textContent = '於基本設定修改';
      actions.classList.add('hint');
    }
    tr.append(actions);
    const cells = t
      ? [`${format.price(t.price, result.currency)}${t.manualPrice ? '（手動）' : ''}`, format.shares(t.shares, whole), t.feeTWD ? format.money(t.feeTWD) : '—', format.money(t.investedAfter), format.shares(t.sharesAfter, whole)]
      : [result ? '待成交' : '—', '—', '—', '—', '—'];
    cells.forEach(c => tr.append(text('td', c)));
    tbody.append(tr);
  }
  element.replaceChildren(thead, tbody);
}

// ---------- 計算與顯示 ----------
// 內建標的用完整歷史價格；自訂台股用投入成交價＋最新收盤價組成簡易序列
function seriesFor(plan, asset) {
  if (!asset.custom) return prices.symbols[plan.symbol];
  const contributions = [{ date: plan.startDate, price: plan.initial > 0 ? plan.initialPrice : null },
    ...plan.entries.map(e => ({ date: e.date, price: e.price }))];
  const q = quoteData?.quotes?.[plan.symbol];
  const latestDate = q ? (quoteData.dates || {})[q[1]] : null;
  return syntheticSeries(contributions, q && latestDate ? { date: latestDate, close: q[2] } : null, dividendData?.dividends?.[plan.symbol]);
}
function renderPlan(index) {
  const plan = plans[index];
  const asset = assetOf(plan);
  const card = document.querySelector(`.plan[data-index="${index}"]`);
  card.querySelector('.plan-title').textContent = `${asset.short} ${asset.name}`;
  updatePlanOptions();
  card.querySelector('.plan-currency').textContent = asset.currency === 'USD' ? '美元計價・換算新台幣' : '新台幣計價';
  card.querySelector('.entry-price-unit').textContent = asset.currency === 'USD' ? 'US$' : 'NT$';
  const message = card.querySelector('.plan-message');
  const tiles = card.querySelector('.plan-tiles');
  const txTable = card.querySelector('.tx-table');
  const entryTable = card.querySelector('.entry-table');
  results[index] = null;
  if (!prices) { tiles.replaceChildren(); renderEntryTable(index, entryTable, null); return; }
  try {
    const r = simulate(plan, seriesFor(plan, asset), prices.symbols[FX_SYMBOL], asset);
    results[index] = r;
    message.className = 'plan-message hint';
    const buys = r.transactions.filter(t => t.id).length;
    message.textContent = (r.investedTWD > 0
      ? `計算至 ${r.asOf}，已累積 ${buys} 筆投入。`
      : '尚無已成交的投入。') + (r.pending.length ? `另有 ${r.pending.length} 筆共 ${format.money(r.pendingTWD)} 待成交（股價更新後計入）。` : '');
    renderEntryTable(index, entryTable, r);
    tiles.replaceChildren(
      tile('庫存股數', `${format.shares(r.shares, plan.wholeShares)} 股`, '', `平均成本 ${r.shares ? format.price(r.averageCost, 'TWD') : '—'}`),
      tile('最新收盤價', format.price(r.price, r.currency), '', r.currency === 'USD' ? `匯率 ${r.rate.toFixed(3)}` : r.asOf),
      r.transactions.some(t => t.type === '賣出')
        ? tile('持有成本', format.money(r.investedTWD), '', `已實現損益 ${format.signed(r.realizedTWD)}`)
        : tile('累計投入', format.money(r.investedTWD), '', `含手續費 ${format.money(r.feesTWD)}`),
      tile('目前市值', format.money(r.marketValueTWD), '', r.cashTWD > 0.5 ? `另有現金股息 ${format.money(r.cashTWD)}` : ''),
      tile('總損益', format.signed(r.profitTWD), tone(r.profitTWD), `報酬率 ${format.percent(r.returnRate)}`),
      tile('年化報酬率', format.percent(r.annualized), tone(r.annualized ?? 0), `累計領息 ${format.money(r.dividendsTWD)}`)
    );
    table(txTable, ['日期', '類型', '成交價／每股股息', '股數', '手續費', '金額（新台幣）', '累計庫存'],
      [...r.transactions].reverse().map(t => [
        t.date, t.type,
        t.type === '配息' ? `${t.price.toFixed(4)}` : t.type === '配股' ? `每股配 ${Number(t.price.toFixed(4))} 股` : format.price(t.price, r.currency),
        t.shares ? format.shares(t.shares, plan.wholeShares) : '—',
        t.feeTWD ? format.money(t.feeTWD) : '—',
        t.type === '配息' || t.type === '賣出' ? `+${format.money(t.amountTWD)}` : t.type === '配股' ? '—' : format.money(t.costTWD),
        format.shares(t.sharesAfter, plan.wholeShares)
      ]));
  } catch (error) {
    message.className = 'plan-message error';
    message.textContent = error.message;
    tiles.replaceChildren();
    txTable.replaceChildren();
    renderEntryTable(index, entryTable, null);
  }
}

const currentPairs = () => plans.map((plan, i) => ({ plan, result: results[i] })).filter(p => p.result);
function renderSummary(pairs = currentPairs()) {
  const done = pairs.map(p => p.result);
  const summary = $('#summary');
  if (!done.length) {
    summary.replaceChildren(text('p', prices ? '尚無可計算的方案。' : '等待股價資料…', 'hint'));
    renderChart($('#chart'), $('#tooltip'), [], format);
    $('#timeline-table').replaceChildren();
    renderGoal(null);
    renderAllocation([]);
    renderYearly([], []);
    renderUpcoming([]);
    return;
  }
  const sum = key => done.reduce((s, r) => s + r[key], 0);
  const invested = sum('investedTWD');
  const total = sum('totalTWD');
  const realized = sum('realizedTWD');
  const bought = sum('boughtTWD');
  const profit = total - invested + realized; // 未實現＋已實現
  const points = combineTimelines(done.map(r => r.timeline));
  const sold = done.some(r => r.transactions.some(t => t.type === '賣出'));
  // 總損益放大顯示，並附上與上個月比較的損益變化
  const change = monthChange(points);
  const hero = tile('總損益', format.signed(profit), `${tone(profit)} tile-hero`,
    change ? `較上月 ${format.signed(change.profitChange)}（${Number(change.prevMonth.slice(5))} 月→${Number(change.month.slice(5))} 月）` : '');
  if (change) hero.querySelector('.tile-sub').classList.add(tone(change.profitChange) || 'flat');
  summary.replaceChildren(
    hero,
    tile(sold ? '持有成本' : '累計投入', format.money(invested), '', sold ? `累計買進 ${format.money(bought)}` : ''),
    tile('資產總值', format.money(total), '', '市值＋現金股息'),
    tile('報酬率', format.percent(bought ? profit / bought : 0), tone(profit), sold ? '總損益 ÷ 累計買進' : '總損益 ÷ 累計投入'),
    tile('累計領息', format.money(sum('dividendsTWD')), '', '已扣預扣稅'),
    ...(sold ? [tile('已實現損益', format.signed(realized), tone(realized), '賣出所得 − 賣出部分的成本'),
      tile('未實現損益', format.signed(total - invested), tone(total - invested), '目前持有部分')] : [])
  );
  renderRebalance(pairs);
  // 目標預估：最近 6 個月的平均每月投入，年報酬取各項目年化報酬（依資產加權），限制在 0%～8% 以免過度樂觀
  const transactions = done.flatMap(r => r.transactions);
  const weighted = done.filter(r => Number.isFinite(r.annualized) && r.totalTWD > 0);
  const weight = weighted.reduce((s, r) => s + r.totalTWD, 0);
  const rate = weight ? Math.min(0.08, Math.max(0, weighted.reduce((s, r) => s + r.annualized * r.totalTWD, 0) / weight)) : 0;
  renderGoal(total, { monthly: monthlyContribution(transactions, todayString()), rate });
  renderAllocation(done.map(r => ({ symbol: r.symbol, label: labelOf(r.symbol), value: r.totalTWD })));
  renderYearly(points, transactions.filter(t => t.type === '配息'));
  renderUpcoming(pairs);
  renderChart($('#chart'), $('#tooltip'), points, format);
  table($('#timeline-table'), ['月份', '累計投入', '資產總值', '損益'],
    [...points].reverse().map(p => [p.date.slice(0, 7), format.money(p.investedTWD), format.money(p.totalTWD), format.signed(p.totalTWD - p.investedTWD + (p.realizedTWD || 0))]));
}

function render() {
  if (people.family) renderFamily();
  else {
    plans.forEach((_, i) => renderPlan(i));
    renderSummary();
  }
  renderReminders();
}

// ---------- 存錢目標 ----------
const goalKey = () => (people.family ? 'family' : String(people.current));
function loadGoals() {
  try {
    const saved = JSON.parse(localStorage.getItem(GOALS_KEY));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}
function renderGoal(total, estimate = null) {
  const box = $('#goal');
  const goal = Number(loadGoals()[goalKey()]) || null;
  const button = text('button', goal ? '修改目標' : '設定存錢目標', 'link-button goal-button');
  button.type = 'button';
  button.addEventListener('click', editGoal);
  if (!goal) {
    box.replaceChildren(text('span', '還沒有設定存錢目標。', 'hint'), button);
    return;
  }
  const progress = goalProgress(total ?? 0, goal);
  const head = text('div', '', 'goal-head');
  head.append(text('strong', `存錢目標 ${format.money(goal)}`), button);
  const bar = text('div', '', 'goal-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', '存錢目標達成率');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', String(Math.min(100, Math.round(progress.ratio * 100))));
  const fill = text('span', '', 'goal-fill');
  fill.style.width = `${Math.min(100, progress.ratio * 100)}%`;
  bar.append(fill);
  const note = progress.reached
    ? `已達成目標！資產總值 ${format.money(total)}（${share(progress.ratio)}）`
    : `已達成 ${share(progress.ratio)}・還差 ${format.money(progress.remaining)}`;
  box.replaceChildren(head, bar, text('span', note, `goal-note${progress.reached ? ' reached' : ''}`));
  if (!progress.reached && estimate) {
    const months = monthsToGoal(total ?? 0, goal, estimate.monthly, estimate.rate);
    const basis = `每月平均投入 ${format.money(estimate.monthly)}、年報酬 ${share(estimate.rate)}`;
    let eta;
    if (months == null) {
      eta = estimate.monthly > 0 ? `依${basis} 估算，需要 50 年以上。` : '最近 6 個月沒有每月投入，無法估算達成時間。';
    } else {
      const month = addMonths(todayString().slice(0, 7), months);
      const years = Math.floor(months / 12);
      const rest = months % 12;
      eta = `依${basis} 估算，約 ${month.slice(0, 4)} 年 ${Number(month.slice(5))} 月達成（${[years ? `${years} 年` : '', rest ? `${rest} 個月` : ''].filter(Boolean).join(' ')}後）。`;
    }
    box.append(text('span', `${eta}僅供參考，實際依市場漲跌。`, 'goal-eta'));
  }
}

// ---------- 目標配置與每月分配建議（個人模式） ----------
function loadTargets() {
  try {
    const saved = JSON.parse(localStorage.getItem(TARGETS_KEY));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}
function saveTargets(all) {
  try { localStorage.setItem(TARGETS_KEY, JSON.stringify(all)); } catch { /* 忽略 */ }
}
let rebalancePairs = [];
function renderRebalance(pairs) {
  const box = $('#rebalance');
  box.hidden = people.family || !plans.length;
  if (box.hidden) return;
  rebalancePairs = pairs;
  const mine = loadTargets()[String(people.current)] || {};
  const values = new Map(pairs.map(p => [p.plan.symbol, p.result.marketValueTWD]));
  const totalValue = [...values.values()].reduce((s, v) => s + v, 0);
  const symbols = [...new Set(plans.map(p => p.symbol))];
  const inputs = $('#target-inputs');
  // 正在輸入時不重畫，避免游標跳走
  if (!inputs.contains(document.activeElement) || inputs.dataset.symbols !== symbols.join(',')) {
    inputs.dataset.symbols = symbols.join(',');
    inputs.replaceChildren(...symbols.map(symbol => {
      const label = text('label', '', 'target-row');
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '100';
      input.step = 'any';
      input.inputMode = 'decimal';
      input.value = mine[symbol] ?? '';
      input.placeholder = '0';
      input.dataset.symbol = symbol;
      input.setAttribute('aria-label', `${labelOf(symbol)} 目標比例（%）`);
      input.addEventListener('input', saveTargetInputs);
      const now = totalValue ? (values.get(symbol) || 0) / totalValue : 0;
      label.append(text('span', labelOf(symbol), 'target-name'), text('span', `目前 ${share(now)}`, 'target-now'), input, text('span', '%', 'target-unit'));
      return label;
    }));
  }
  updateTargetSum();
}
function saveTargetInputs() {
  const all = loadTargets();
  const mine = {};
  document.querySelectorAll('#target-inputs input').forEach(input => {
    const v = Number(input.value);
    if (input.value !== '' && v >= 0) mine[input.dataset.symbol] = v;
  });
  all[String(people.current)] = mine;
  saveTargets(all);
  updateTargetSum();
  $('#rebalance-result').replaceChildren();
}
function updateTargetSum() {
  const mine = loadTargets()[String(people.current)] || {};
  const sumPct = Object.values(mine).reduce((s, v) => s + (Number(v) || 0), 0);
  const el = $('#target-sum');
  el.className = Math.abs(sumPct - 100) < 0.01 || !sumPct ? 'hint' : 'error';
  el.textContent = !sumPct ? '尚未設定目標比例。' : `目標比例合計 ${Number(sumPct.toFixed(2))}%${Math.abs(sumPct - 100) < 0.01 ? '' : '（不是 100%，計算時會依比例換算）'}`;
}
$('#rebalance-form').addEventListener('submit', event => {
  event.preventDefault();
  const amount = Math.round(Number($('#rebalance-form').elements.amount.value));
  const result = $('#rebalance-result');
  const mine = loadTargets()[String(people.current)] || {};
  if (!(amount > 0)) { result.replaceChildren(text('li', '請輸入這次要投入的總金額。', 'error')); return; }
  if (!Object.values(mine).some(v => v > 0)) { result.replaceChildren(text('li', '請先在上方設定各項目的目標比例。', 'error')); return; }
  const current = rebalancePairs.map(p => ({ symbol: p.plan.symbol, value: p.result.marketValueTWD }));
  const rows = allocateContribution(current, mine, amount).filter(r => r.amount > 0 || r.target > 0);
  result.replaceChildren(...rows.map(r => {
    const li = text('li', '');
    li.append(text('span', labelOf(r.symbol), 'rebalance-name'), text('strong', r.amount ? format.money(r.amount) : '本次不用買', 'rebalance-amount'),
      text('span', `目前 ${share(r.before)} → 投入後 ${share(r.after)}（目標 ${share(r.target)}）`, 'rebalance-detail'));
    return li;
  }), text('li', '整股買進時實際金額依股價略有差異；建議以市值計算，不含現金股息。', 'hint rebalance-note'));
});

// ---------- 年度報表 ----------
function renderYearly(points, dividendTxs) {
  const rows = yearlyReport(points, dividendTxs);
  $('#yearly').hidden = !rows.length;
  if (!rows.length) return;
  const thisYear = todayString().slice(0, 4);
  table($('#yearly-table'), ['年度', '當年投入', '當年領息', '年底資產', '當年損益', '報酬率'],
    [...rows].reverse().map(r => [r.year === thisYear ? `${r.year}（至今）` : r.year, format.money(r.invested), format.money(r.dividends),
      format.money(r.endTotal), format.signed(r.profit), format.percent(r.returnRate)]));
  $('#yearly-table').querySelectorAll('tbody tr').forEach((tr, i) => {
    const r = [...rows].reverse()[i];
    const tn = tone(r.profit);
    if (tn) [4, 5].forEach(c => tr.children[c].classList.add(tn));
  });
  // 手機用卡片顯示（表格欄位太多放不下）
  $('#yearly-cards').replaceChildren(...[...rows].reverse().map(r => {
    const li = text('li', '');
    const tn = tone(r.profit);
    li.append(text('strong', r.year === thisYear ? `${r.year}（至今）` : r.year, 'yearly-year'),
      text('span', `${format.signed(r.profit)}（${format.percent(r.returnRate)}）`, `yearly-profit ${tn}`));
    const dl = text('dl', '');
    for (const [k, v] of [['當年投入', format.money(r.invested)], ['當年領息', format.money(r.dividends)], ['年底資產', format.money(r.endTotal)]]) {
      dl.append(text('dt', k), text('dd', v));
    }
    li.append(dl);
    return li;
  }));
}

// ---------- 配息預告：依去年同期推估下一次除息與可領金額 ----------
function dividendHistory(symbol) {
  return ASSETS[symbol] ? prices?.symbols?.[symbol]?.dividends : dividendData?.dividends?.[symbol];
}
function renderUpcoming(pairs) {
  const today = todayString();
  const bySymbol = new Map();
  for (const { plan, result } of pairs) {
    if (!(result.shares > 0)) continue;
    const next = nextDividend(dividendHistory(plan.symbol), today);
    if (!next) continue;
    const amount = result.shares * next.perShare * (1 - (plan.dividendTax || 0) / 100) * (result.rate || 1);
    const item = bySymbol.get(plan.symbol) || { symbol: plan.symbol, next, shares: 0, amount: 0, currency: result.currency };
    item.shares += result.shares;
    item.amount += amount;
    bySymbol.set(plan.symbol, item);
  }
  const items = [...bySymbol.values()].sort((a, b) => (a.next.date < b.next.date ? -1 : 1));
  $('#upcoming').hidden = !items.length;
  $('#upcoming-list').replaceChildren(...items.map(item => {
    const li = text('li', '');
    const perShare = item.currency === 'USD' ? `US$${item.next.perShare.toFixed(3)}` : `${Number(item.next.perShare.toFixed(4))} 元`;
    li.append(text('span', `約 ${item.next.date}`, 'upcoming-date'), text('span', labelOf(item.symbol), 'upcoming-name'),
      text('span', `每股 ${perShare}・持有 ${format.shares(item.shares, false)} 股`, 'upcoming-detail'),
      text('strong', `預估可領 ${format.money(item.amount)}`, 'upcoming-amount'));
    return li;
  }));
}
function editGoal() {
  const goals = loadGoals();
  const who = people.family ? '全家' : people.names[people.current];
  const current = goals[goalKey()];
  const input = window.prompt(`請輸入「${who}」的存錢目標（資產總值），例如 100萬 或 1000000；留空可取消目標。`, current ? String(current) : '');
  if (input === null) return;
  const value = parseGoal(input);
  const message = $('#person-message');
  if (Number.isNaN(value)) { message.className = 'error'; message.textContent = '目標金額看不懂，請輸入數字，例如 100萬 或 1000000。'; return; }
  if (value) goals[goalKey()] = value; else delete goals[goalKey()];
  try { localStorage.setItem(GOALS_KEY, JSON.stringify(goals)); } catch { /* 忽略 */ }
  message.className = 'hint';
  message.textContent = value ? `已設定「${who}」的存錢目標 ${format.money(value)}。` : `已取消「${who}」的存錢目標。`;
  render();
}

// ---------- 資產配置（分段長條＋清單；顏色跟著標的固定，不跟排名） ----------
const share = v => `${(v * 100).toFixed(1)}%`; // 占比、達成率（不加正負號）
const ALLOC_COLORS = 6; // 顏色在 CSS（--alloc-1～6，淺色／深色模式各一組），「其他」為灰色
function labelOf(symbol) {
  if (ASSETS[symbol]) return `${ASSETS[symbol].short} ${ASSETS[symbol].name}`;
  const name = quoteData?.quotes?.[symbol]?.[0] || plans.find(p => p.symbol === symbol)?.name;
  return name ? `${symbol} ${name}` : symbol;
}
const fixedOrder = symbol => ({ '0050.TW': '0', VOO: '1' }[symbol] ?? `2${symbol}`);
function renderAllocation(items) {
  const box = $('#allocation');
  const { total, parts } = allocation(items, ALLOC_COLORS);
  if (!parts.length) { box.hidden = true; return; }
  box.hidden = false;
  const slots = new Map(parts.filter(p => p.symbol !== 'other').map(p => p.symbol)
    .sort((a, b) => (fixedOrder(a) < fixedOrder(b) ? -1 : 1)).map((s, i) => [s, i + 1]));
  const colorOf = p => (p.symbol === 'other' ? 'var(--alloc-other)' : `var(--alloc-${slots.get(p.symbol)})`);
  const bar = $('#alloc-bar');
  bar.setAttribute('aria-label', `資產配置：${parts.map(p => `${p.label} ${share(p.share)}`).join('、')}`);
  bar.replaceChildren(...parts.map(p => {
    const seg = text('span', '', 'alloc-seg');
    seg.style.flexGrow = String(p.share);
    seg.style.background = colorOf(p);
    seg.title = `${p.label}：${format.money(p.value)}（${share(p.share)}）`;
    return seg;
  }));
  $('#alloc-list').replaceChildren(...parts.map(p => {
    const li = text('li', '');
    const swatch = text('span', '', 'alloc-swatch');
    swatch.style.background = colorOf(p);
    li.append(swatch, text('span', p.label, 'alloc-name'), text('span', format.money(p.value), 'alloc-value'), text('span', share(p.share), 'alloc-share'));
    return li;
  }));
  $('#alloc-total').textContent = `合計 ${format.money(total)}`;
}

// ---------- 提醒：本月尚未投入、太久沒備份 ----------
const savedPlans = person => { try { return localStorage.getItem(planKey(person)) != null; } catch { return false; } };
function renderReminders() {
  const month = monthTw();
  const monthNo = Number(month.slice(5));
  const missing = people.names.filter((_, i) => savedPlans(i) && (() => {
    const list = i === people.current && !people.family ? plans : loadPlans(i);
    return hasRecords(list) && !hasEntryInMonth(list, month);
  })());
  const monthBox = $('#month-reminder');
  if (people.family) {
    monthBox.hidden = !missing.length;
    monthBox.textContent = `本月（${monthNo} 月）尚未記錄投入：${missing.join('、')}。`;
  } else {
    const me = missing.includes(people.names[people.current]);
    monthBox.hidden = !me;
    monthBox.textContent = `本月（${monthNo} 月）還沒有記錄投入，記得在下方「每月投入」輸入日期、金額與成交價。`;
  }
  let last = null;
  try { last = localStorage.getItem(LAST_BACKUP_KEY); } catch { /* 忽略 */ }
  const due = backupDue(last);
  const anyRecords = people.names.some((_, i) => savedPlans(i) && hasRecords(loadPlans(i)));
  const banner = $('#backup-reminder');
  banner.hidden = !(anyRecords && due.due);
  $('#backup-reminder-text').textContent = due.days == null
    ? '還沒有備份過投資紀錄。紀錄只存在這台裝置，建議現在匯出備份。'
    : `距離上次備份已經 ${due.days} 天，建議再匯出一次備份。`;
}
$('#backup-reminder-go').addEventListener('click', () => $('#backup-title').scrollIntoView({ behavior: 'smooth', block: 'start' }));

// 全家合計：讀取三位投資人的紀錄分別試算，總覽為全部加總，下方列出每個人的小計。
function computeFamily() {
  return prices ? people.names.map((name, person) => {
    const list = loadPlans(person);
    const all = list.map(plan => {
      try {
        const asset = assetOf(plan);
        return simulate(plan, seriesFor(plan, asset), prices.symbols[FX_SYMBOL], asset);
      } catch { return null; }
    });
    return { name, plans: list, all, results: all.filter(Boolean) };
  }) : [];
}
function renderFamily() {
  const groups = computeFamily();
  renderSummary(groups.flatMap(g => g.plans.map((plan, i) => ({ plan, result: g.all[i] })).filter(p => p.result)));
  const familyTable = $('#family-table');
  if (!groups.length) { familyTable.replaceChildren(); return; }
  const totals = groups.map(g => {
    const sumOf = key => g.results.reduce((s, r) => s + r[key], 0);
    return { name: g.name, invested: sumOf('investedTWD'), total: sumOf('totalTWD'), realized: sumOf('realizedTWD'), bought: sumOf('boughtTWD') };
  });
  const add = key => totals.reduce((s, t) => s + t[key], 0);
  const all = { name: '全家合計', invested: add('invested'), total: add('total'), realized: add('realized'), bought: add('bought') };
  table(familyTable, ['投資人', '累計投入', '資產總值', '總損益', '報酬率'], [...totals, all].map(t => {
    const profit = t.total - t.invested + t.realized;
    return [t.name, format.money(t.invested), format.money(t.total), format.signed(profit), format.percent(t.bought ? profit / t.bought : 0)];
  }));
  familyTable.querySelectorAll('tbody tr').forEach((tr, i) => {
    tr.dataset.person = i < totals.length ? String(i) : 'family';
    const t = [...totals, all][i];
    const tn = tone(t.total - t.invested + t.realized);
    if (tn) [3, 4].forEach(c => tr.children[c].classList.add(tn));
  });
}

// 最新行情卡片：每張可點開來源網站查看最新報價。
const QUOTE_LINKS = {
  [FX_SYMBOL]: 'https://www.taifex.com.tw/cht/3/dailyFXRate',
  TWII: 'https://www.twse.com.tw/zh/indices/taiex/mi-5min-hist.html',
  TX_NIGHT: 'https://www.taifex.com.tw/cht/3/futDailyMarketReport',
  SOX: 'https://invest.cnyes.com/index/GI/SOX',
  GOLD: 'https://www.taifex.com.tw/cht/3/futDailyMarketReport'
};
const indexNumber = n => n.toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function quoteCard({ key, short, name, value, change, detail, date }) {
  const li = text('li', '', 'quote');
  const link = text('a', '', 'quote-link');
  link.href = QUOTE_LINKS[key];
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = `開啟 ${short} 最新行情（新視窗）`;
  link.append(text('span', short, 'quote-symbol'), text('span', name, 'quote-name'),
    text('strong', value, 'quote-price'), text('span', detail, `quote-change ${tone(change)}`), text('span', date, 'quote-date'));
  li.append(link);
  return li;
}
function renderQuotes() {
  const list = $('#quotes');
  const cards = [];
  // 指數放最前面。
  const indexCard = (key, short, name) => {
    const s = prices.indices?.[key];
    if (!s?.close?.length) return;
    const n = s.close.length;
    const change = n > 1 ? s.close[n - 1] / s.close[n - 2] - 1 : 0;
    const diff = n > 1 ? s.close[n - 1] - s.close[n - 2] : 0;
    cards.push(quoteCard({ key, short, name, value: indexNumber(s.close[n - 1]), change,
      detail: `${diff >= 0 ? '+' : ''}${indexNumber(diff)}（${format.percent(change)}）`, date: s.dates[n - 1] }));
  };
  indexCard('TWII', '加權指數', '台灣證券交易所');
  const night = prices.indices?.TX_NIGHT?.series?.at(-1);
  if (night) {
    const pct = night.changePct == null ? null : night.changePct / 100;
    cards.push(quoteCard({ key: 'TX_NIGHT', short: '台指期夜盤', name: `近月 ${night.month.slice(0, 4)}/${night.month.slice(4)}`, value: twd.format(night.close), change: night.change ?? 0,
      detail: `${night.change > 0 ? '+' : ''}${night.change ?? '—'}（${format.percent(pct)}）`, date: `${night.date} 夜盤收盤` }));
  }
  indexCard('SOX', '費城半導體', '美國・指數');
  const gold = prices.indices?.GOLD?.series?.at(-1);
  if (gold) {
    const pct = gold.changePct == null ? null : gold.changePct / 100;
    cards.push(quoteCard({ key: 'GOLD', short: '黃金', name: '美元／盎司', value: `US$${indexNumber(gold.close)}`, change: gold.change ?? 0,
      detail: gold.change == null ? '—' : `${gold.change >= 0 ? '+' : ''}${indexNumber(gold.change)}（${format.percent(pct)}）`,
      date: `${gold.date} 結算價` }));
  }
  const fx = prices.symbols[FX_SYMBOL];
  if (fx?.close?.length) {
    const n = fx.close.length;
    const change = n > 1 ? fx.close[n - 1] / fx.close[n - 2] - 1 : 0;
    cards.push(quoteCard({ key: FX_SYMBOL, short: 'USD/TWD', name: '美元兌新台幣', change,
      value: fx.close[n - 1].toFixed(3), detail: format.percent(change), date: fx.dates[n - 1] }));
  }
  list.replaceChildren(...cards);
}

async function loadPrices() {
  const status = $('#data-status');
  const button = $('#reload-button');
  button.disabled = true;
  status.className = 'hint';
  status.textContent = '讀取股價資料中…';
  try {
    const response = await fetch(DATA_URL, { cache: 'no-cache' });
    if (!response.ok) throw new Error(response.status === 404 ? '尚未產生股價資料檔，請在 GitHub Actions 執行「更新股價資料」。' : `HTTP ${response.status}`);
    const data = await response.json();
    if (!data?.symbols || !Object.keys(data.symbols).length) throw new Error('股價資料檔內容不完整。');
    prices = data;
    try {
      const qr = await fetch(QUOTES_URL, { cache: 'no-cache' });
      if (qr.ok) { quoteData = await qr.json(); fillItemOptions(); }
      if (anyCustomPlan()) await loadDividends();
    } catch { /* 自訂項目會改用最後一筆成交價 */ }
    const updated = new Date(data.updatedAt);
    const ageDays = (Date.now() - updated.getTime()) / 86400000;
    status.textContent = `資料來源：${data.source || '臺灣證券交易所、臺灣期貨交易所、Yahoo Finance'}・每個交易日自動更新・更新於 ${updated.toLocaleString('zh-TW', { hour12: false })}${ageDays > 4 ? '（資料可能已過期）' : ''}`;
    if (ageDays > 4) status.className = 'error';
    renderQuotes();
  } catch (error) {
    status.className = 'error';
    status.textContent = `無法取得股價資料：${error.message}${prices ? '（顯示先前讀取的資料）' : ''}`;
  } finally {
    button.disabled = false;
    render();
  }
}

// ---------- 投資人切換與改名 ----------
function renderPeople() {
  const group = $('#person-tabs');
  const tab = (name, key, pressed) => {
    const button = text('button', name);
    button.type = 'button';
    button.dataset.person = String(key);
    button.setAttribute('aria-pressed', String(pressed));
    button.addEventListener('click', () => switchPerson(key));
    return button;
  };
  group.replaceChildren(...people.names.map((name, i) => tab(name, i, !people.family && i === people.current)),
    tab('全家', 'family', people.family));
  const name = people.family ? '全家合計' : people.names[people.current];
  // 每位投資人有自己的代表色（CSS 依 data-person 設定）
  $('#page-dca').dataset.person = people.family ? 'family' : String(people.current);
  $('#summary-title').textContent = `投資組合總覽・${name}`;
  $('#person-rename').textContent = `修改「${name}」名稱`;
  $('#person-rename').hidden = people.family;
  $('#person-hint').textContent = people.family
    ? '全家合計為三個人的投資組合加總，只能查看；要輸入或修改紀錄請點選個人。'
    : '每個人的投資項目與投入紀錄分開儲存，切換後下方只顯示該人的投資組合。';
  $('#family-breakdown').hidden = !people.family;
  document.querySelectorAll('.person-only').forEach(node => { node.hidden = people.family; });
}
function switchPerson(key) {
  $('#person-message').textContent = '';
  if (key === 'family') {
    if (people.family) return;
    people.family = true;
    savePeople();
    renderPeople();
    render();
    return;
  }
  const changed = key !== people.current;
  if (!changed && !people.family) return;
  people.family = false;
  people.current = key;
  savePeople();
  renderPeople();
  if (changed) {
    plans = loadPlans();
    results.length = 0;
    $('#item-message').textContent = '';
    buildPlans();
  }
  render();
}

// ---------- 資料備份與還原 ----------
function backupMessage(text, error = false) {
  const message = $('#backup-message');
  message.className = error ? 'error' : 'hint';
  message.textContent = text;
}
// 手機優先用分享選單（可存到「檔案」、雲端硬碟或傳到 LINE）；電腦直接下載。回傳 'shared'／'downloaded'／'cancelled'。
async function saveFile(file) {
  if (window.matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name });
      return 'shared';
    } catch (error) {
      if (error.name === 'AbortError') return 'cancelled';
    }
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return 'downloaded';
}
$('#backup-export').addEventListener('click', async () => {
  let backup;
  try { backup = buildBackup(localStorage); } catch { backupMessage('無法讀取這台裝置的紀錄（可能是無痕模式）。', true); return; }
  const name = backupFileName();
  const how = await saveFile(new File([JSON.stringify(backup)], name, { type: 'application/json' }));
  if (how === 'cancelled') { backupMessage('已取消匯出。'); return; }
  try { localStorage.setItem(LAST_BACKUP_KEY, new Date().toISOString()); } catch { /* 忽略 */ }
  backupMessage(how === 'shared' ? `已匯出備份「${name}」，請妥善保存。` : `已下載備份「${name}」，請存到雲端硬碟或傳給自己保存。`);
  renderReminders();
});
// 匯出交易明細（CSV，Excel 可直接開啟）：個人模式為目前的人，全家模式為三個人
$('#export-csv').addEventListener('click', async () => {
  if (!prices) { backupMessage('股價資料尚未載入，請稍後再試。', true); return; }
  const groups = people.family ? computeFamily()
    : [{ name: people.names[people.current], plans, all: plans.map((_, i) => results[i]) }];
  const rows = groups.flatMap(g => g.plans.flatMap((plan, i) => {
    const r = g.all[i];
    if (!r) return [];
    const asset = assetOf(plan);
    return r.transactions.map(tx => ({ person: g.name, symbol: plan.symbol, name: asset.name, currency: asset.currency, tx }));
  })).sort((a, b) => (a.person === b.person ? (a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : 0) : 0));
  if (!rows.length) { backupMessage('目前沒有交易紀錄可以匯出。', true); return; }
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10); // 台灣日期
  const name = `qianjin-transactions-${people.family ? 'family' : `person${people.current + 1}`}-${day}.csv`;
  const how = await saveFile(new File([transactionsCsv(rows)], name, { type: 'text/csv' }));
  if (how === 'cancelled') { backupMessage('已取消匯出。'); return; }
  backupMessage(`已匯出 ${people.family ? '全家' : people.names[people.current]} 的 ${rows.length} 筆交易明細「${name}」，可用 Excel 或 Google 試算表開啟。`);
});
$('#backup-import').addEventListener('click', () => $('#backup-file').click());
$('#backup-file').addEventListener('change', async event => {
  const input = event.target;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  let parsed;
  try { parsed = parseBackup(await file.text()); } catch (error) { backupMessage(error.message, true); return; }
  const when = parsed.exportedAt ? new Date(parsed.exportedAt).toLocaleString('zh-TW', { hour12: false }) : '不明時間';
  if (!window.confirm(`要匯入 ${when} 的備份嗎？\n這台裝置目前的所有紀錄（三個人的投資組合、名稱與自選清單）都會被備份內容取代。`)) {
    backupMessage('已取消匯入。');
    return;
  }
  try { restoreBackup(localStorage, parsed.entries); } catch { backupMessage('無法寫入紀錄（可能是無痕模式或空間不足）。', true); return; }
  backupMessage('匯入完成，重新載入中…');
  window.location.reload();
});
$('#person-rename').addEventListener('click', () => {
  const current = people.names[people.current];
  const input = window.prompt('請輸入新的名稱（最多 10 個字）', current);
  if (input === null) return;
  const name = input.trim().slice(0, 10);
  const message = $('#person-message');
  if (!name) { message.className = 'error'; message.textContent = '名稱不可空白。'; return; }
  if (people.names.some((n, i) => i !== people.current && n === name)) { message.className = 'error'; message.textContent = `「${name}」已經使用，請換一個名稱。`; return; }
  people.names[people.current] = name;
  savePeople();
  message.className = 'hint';
  message.textContent = `已將「${current}」改名為「${name}」。`;
  renderPeople();
});

renderPeople();
buildPlans();
render();
loadPrices();
$('#reload-button').addEventListener('click', loadPrices);
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => (people.family ? renderFamily() : renderSummary()), 150);
});
