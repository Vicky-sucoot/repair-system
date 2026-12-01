import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGoal, goalProgress, allocation, monthChange, hasRecords, hasEntryInMonth, backupDue, monthTw, transactionsCsv } from '../src/insights.js';

test('存錢目標：接受萬、億、逗號，空白清除，其他拒絕', () => {
  assert.equal(parseGoal('100萬'), 1_000_000);
  assert.equal(parseGoal('1,500,000'), 1_500_000);
  assert.equal(parseGoal(' 2.5 萬 '), 25_000);
  assert.equal(parseGoal('NT$300000'), 300_000);
  assert.equal(parseGoal('1億'), 100_000_000);
  assert.equal(parseGoal(''), null);
  assert.equal(parseGoal('0'), null);
  assert.ok(Number.isNaN(parseGoal('很多')));
  assert.deepEqual(goalProgress(250_000, 1_000_000), { ratio: 0.25, remaining: 750_000, reached: false });
  assert.equal(goalProgress(1_200_000, 1_000_000).reached, true);
  assert.equal(goalProgress(100, null), null);
});

test('資產配置：同標的合併、由大到小、超過上限併入其他、略過 0', () => {
  const r = allocation([
    { symbol: '0050.TW', label: '0050', value: 300 },
    { symbol: 'VOO', label: 'VOO', value: 600 },
    { symbol: '0050.TW', label: '0050', value: 100 },
    { symbol: '2330', label: '台積電', value: 0 },
  ]);
  assert.equal(r.total, 1000);
  assert.deepEqual(r.parts.map(p => [p.symbol, p.value, p.share]), [['VOO', 600, 0.6], ['0050.TW', 400, 0.4]]);
  const many = allocation('ABCDEFGH'.split('').map((s, i) => ({ symbol: s, label: s, value: 10 - i })), 6);
  assert.equal(many.parts.length, 6);
  assert.deepEqual(many.parts.at(-1), { symbol: 'other', label: '其他 3 項', value: 5 + 4 + 3, share: 12 / 52 });
  assert.deepEqual(allocation([]), { total: 0, parts: [] });
});

test('較上月損益變化', () => {
  assert.equal(monthChange([{ date: '2026-11-28', investedTWD: 100, totalTWD: 110 }]), null);
  assert.deepEqual(monthChange([
    { date: '2026-10-31', investedTWD: 100, totalTWD: 110 },
    { date: '2026-11-28', investedTWD: 150, totalTWD: 140 },
  ]), { profitChange: -20, month: '2026-11', prevMonth: '2026-10' });
});

test('本月投入與紀錄判斷', () => {
  const plans = [{ initial: 0, entries: [{ date: '2026-11-05' }] }, { initial: 0, entries: [] }];
  assert.equal(hasRecords(plans), true);
  assert.equal(hasRecords([{ initial: 0, entries: [] }]), false);
  assert.equal(hasEntryInMonth(plans, '2026-11'), true);
  assert.equal(hasEntryInMonth(plans, '2026-12'), false);
  assert.equal(hasEntryInMonth([{ initial: 5000, startDate: '2026-12-01', entries: [] }], '2026-12'), true);
  assert.equal(monthTw(new Date('2026-11-30T17:00:00Z')), '2026-12');
});

test('備份提醒', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  assert.deepEqual(backupDue(null, now), { due: true, days: null });
  assert.deepEqual(backupDue('2026-11-20T00:00:00Z', now), { due: false, days: 11 });
  assert.deepEqual(backupDue('2026-10-31T00:00:00Z', now), { due: true, days: 31 });
});

test('交易明細 CSV：BOM、表頭、跳脫、配息金額', () => {
  const csv = transactionsCsv([
    { person: '爸爸', symbol: '0050.TW', name: '元大台灣50', currency: 'TWD', tx: { date: '2026-10-01', type: '每月投入', price: 100, rate: 1, shares: 99, feeTWD: 14.1, costTWD: 9914.1, amountTWD: 10000, sharesAfter: 99 } },
    { person: '媽,媽', symbol: 'VOO', name: 'Vanguard "S&P 500"', currency: 'USD', tx: { date: '2026-09-28', type: '配息', price: 1.823, rate: 32.5, shares: 0, feeTWD: 0, costTWD: -59.2, amountTWD: 59.2, sharesAfter: 1.5 } },
  ]);
  assert.ok(csv.startsWith('﻿投資人,代號,名稱,日期,類型,'));
  const lines = csv.slice(1).trim().split('\r\n');
  assert.equal(lines[1], '爸爸,0050,元大台灣50,2026-10-01,每月投入,100,TWD,,99,9914,14,99');
  assert.equal(lines[2], '"媽,媽",VOO,"Vanguard ""S&P 500""",2026-09-28,配息,1.823,USD,32.5,0,59,0,1.5');
});

import { monthlyContribution, monthsToGoal, addMonths, yearlyReport } from '../src/insights.js';

test('每月平均投入：最近 6 個月，不滿 6 個月以實際月數計', () => {
  const tx = (date, costTWD, type = '每月投入') => ({ date, costTWD, type });
  const all = [tx('2026-01-05', 99999, '原始投入'), tx('2026-05-02', 6000), tx('2026-07-02', 6000), tx('2026-09-02', 6000), tx('2026-11-02', 6000), tx('2026-11-20', 6000)];
  assert.equal(monthlyContribution(all, '2026-12-01'), 24000 / 6); // 7～12 月：7、9、11、11 月四筆
  assert.equal(monthlyContribution([tx('2026-11-02', 9000)], '2026-12-01'), 9000 / 2); // 11～12 月
  assert.equal(monthlyContribution([tx('2025-01-01', 9000)], '2026-12-01'), 0);
  assert.equal(monthlyContribution([], '2026-12-01'), 0);
});

test('目標預估月數', () => {
  assert.equal(monthsToGoal(100, 100, 0, 0), 0);
  assert.equal(monthsToGoal(0, 120000, 10000, 0), 12);
  assert.equal(monthsToGoal(0, 124000, 10000, 0), 13);
  assert.equal(monthsToGoal(0, 124000, 10000, 0.08), 12);       // 有報酬時提早一個月
  assert.equal(monthsToGoal(50000, 100000, 0, 0), null);       // 沒有投入也沒有成長
  assert.equal(monthsToGoal(50000, 100000, 0, 0.07), 123);     // 只靠 7% 年報酬，約 10 年 3 個月翻倍
  assert.equal(monthsToGoal(0, 1e12, 100, 0.05), null);        // 超過 50 年
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(addMonths('2026-12', 55), '2031-07');
});

test('年度報表', () => {
  const points = [
    { date: '2025-06-30', investedTWD: 50000, totalTWD: 52000 },
    { date: '2025-12-31', investedTWD: 100000, totalTWD: 110000 },
    { date: '2026-06-30', investedTWD: 130000, totalTWD: 150000 },
    { date: '2026-11-28', investedTWD: 160000, totalTWD: 170000 },
  ];
  const rows = yearlyReport(points, [{ date: '2025-07-21', amountTWD: 300 }, { date: '2026-01-22', amountTWD: 1000 }, { date: '2026-07-21', amountTWD: 600 }]);
  assert.deepEqual(rows.map(r => [r.year, r.invested, r.dividends, r.endTotal, r.profit, r.asOf]), [
    ['2025', 100000, 300, 110000, 10000, '2025-12-31'],
    ['2026', 60000, 1600, 170000, 0, '2026-11-28'],
  ]);
  assert.equal(rows[0].returnRate, 10000 / 50000);
  assert.equal(rows[1].returnRate, 0);
  assert.deepEqual(yearlyReport([]), []);
});

import { allocateContribution } from '../src/insights.js';

test('目標配置分配：先補缺口、補滿後依比例、取整數', () => {
  // 目前 0050 70,000、VOO 30,000；目標 60/40；投入 20,000 → 投入後總額 120,000，目標 72,000／48,000
  const r = allocateContribution([{ symbol: '0050.TW', value: 70000 }, { symbol: 'VOO', value: 30000 }], { '0050.TW': 60, VOO: 40 }, 20000);
  assert.deepEqual(r.map(x => [x.symbol, x.amount]), [['VOO', 18000], ['0050.TW', 2000]]);
  assert.equal(r[0].after, 0.4);
  assert.equal(r[1].before, 0.7);
  // 缺口小於投入金額：補滿後餘額依比例
  const r2 = allocateContribution([{ symbol: 'A', value: 50 }, { symbol: 'B', value: 50 }], { A: 50, B: 50 }, 101);
  assert.deepEqual(r2.map(x => [x.symbol, x.amount]).sort(), [['A', 51], ['B', 50]]);
  // 新標的（目前沒有市值）與沒有目標的標的
  const r3 = allocateContribution([{ symbol: 'A', value: 100 }, { symbol: 'X', value: 100 }], { A: 50, C: 50 }, 100);
  // 投入後總額 300：A 目標 150（缺 50）、C 目標 150（缺 150），依缺口比例分配 100
  assert.deepEqual(Object.fromEntries(r3.map(x => [x.symbol, x.amount])), { A: 25, C: 75, X: 0 });
  // 比例合計不是 100 時依比例換算
  const r4 = allocateContribution([], { A: 1, B: 3 }, 400);
  assert.deepEqual(Object.fromEntries(r4.map(x => [x.symbol, x.amount])), { A: 100, B: 300 });
  assert.deepEqual(allocateContribution([], {}, 100), []);
  assert.deepEqual(allocateContribution([{ symbol: 'A', value: 1 }], { A: 100 }, 0), []);
});
