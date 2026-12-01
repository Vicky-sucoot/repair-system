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
