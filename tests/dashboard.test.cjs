const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeTable, comparisonAxis } = require('../dist/dashboard.js');

const table = {
  columns: ['地区', '金额'],
  rows: [
    ['A', '8'], [' A ', '-3'], ['B', '-7'], ['B', ' '], ['B', '无效'],
    ['C', '0'], ['', 'NA'], ['未定价', ''], ['（空白）', '-2'],
  ],
};

test('sums signed values without treating missing or invalid measures as zero', () => {
  const result = summarizeTable(table, { dimension: 0, metric: 1, aggregation: 'sum' });
  assert.equal(result.value, -4);
  assert.equal(result.rowCount, 9);
  assert.deepEqual(result.coverage, { valid: 5, missing: 3, invalid: 1, unit: '行' });
  assert.deepEqual(result.groups.map(group => [group.key, group.rows, group.numericRows, group.value]), [
    ['A', 2, 2, 5], ['B', 3, 1, -7], ['C', 1, 1, 0],
    [null, 1, 0, null], ['未定价', 1, 0, null], ['（空白）', 1, 1, -2],
  ]);
});

test('the category filter changes the aggregate and its denominator together', () => {
  const settings = { dimension: 0, metric: 1, category: 'B' };
  const result = summarizeTable(table, { ...settings, aggregation: 'mean' });
  assert.equal(result.totalRows, 9);
  assert.equal(result.rowCount, 3);
  assert.equal(result.value, -7);
  assert.equal(result.groups.length, 1);
  assert.deepEqual(result.coverage, { valid: 1, missing: 1, invalid: 1, unit: '行' });
  assert.equal(summarizeTable(table, settings).value, 3);
});

test('an unmatched category returns zero rows and an absent numeric result', () => {
  const result = summarizeTable(table, { dimension: 0, metric: 1, aggregation: 'sum', category: '旧地区' });
  assert.equal(result.totalRows, 9);
  assert.equal(result.rowCount, 0);
  assert.equal(result.value, null);
  assert.deepEqual(result.groups, []);
  assert.deepEqual(result.coverage, { valid: 0, missing: 0, invalid: 0, unit: '行' });
});

test('blank categories can be selected separately from literal category names', () => {
  const result = summarizeTable(table, { dimension: 0, category: null });
  assert.equal(result.rowCount, 1);
  assert.equal(result.value, 1);
  assert.deepEqual(result.coverage, { valid: 0, missing: 1, invalid: 0, unit: '行' });
  assert.equal(result.groups[0].key, null);
});

test('unconfigured grouping counts all rows and measures cell completeness', () => {
  const result = summarizeTable({ columns: ['类别', '数量'], rows: [['A', '0'], ['', '']] });
  assert.equal(result.value, 2);
  assert.equal(result.groups.length, 1);
  assert.deepEqual(result.coverage, { valid: 2, missing: 2, invalid: 0, unit: '格' });
});

test('numeric extrema include negatives and an overflowing sum is left undefined', () => {
  assert.equal(summarizeTable(table, { metric: 1, aggregation: 'min' }).value, -7);
  assert.equal(summarizeTable(table, { metric: 1, aggregation: 'max' }).value, 8);
  const large = { columns: ['金额'], rows: [['1e308'], ['1e308']] };
  assert.equal(summarizeTable(large, { metric: 0, aggregation: 'sum' }).value, null);
  assert.equal(summarizeTable(large, { metric: 0, aggregation: 'mean' }).value, 1e308);
});

test('the comparison axis anchors signed bars at zero and keeps extreme limits finite', () => {
  const axis = comparisonAxis([-Number.MAX_VALUE, 1, Number.MAX_VALUE]);
  assert.equal(axis.position(-Number.MAX_VALUE), 0);
  assert.equal(axis.position(0), 0.5);
  assert.equal(axis.position(Number.MAX_VALUE), 1);
  const negative = comparisonAxis([-25, -3]);
  assert.equal(negative.position(0), 1);
  assert.equal(negative.position(-25), 0);
  assert.equal(comparisonAxis([0, 0]).position(0), 0);
});
