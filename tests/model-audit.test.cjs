'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const Core = require('../dist/core.js');

const model = { timeIndex: 0, labelIndex: 3, primaryIndices: [1, 4], auxiliaryIndices: [2] };
const audit = {
  cutoffIndex: 0,
  primaryAvailableIndex: 0,
  auxiliaryAvailableIndex: 0,
  labelAvailableIndex: 6,
  featureAvailableIndices: { 4: 5 },
};

function samples(interval = 1) {
  return {
    columns: ['预测时点', '主模态', '辅模态', '标签', '事后维修码', '维修记录时点', '标签确认时点', '事件时点'],
    rows: Array.from({ length: 40 }, (_, i) => {
      const time = i * interval;
      const positive = i % 2 === 1;
      return [time, 0, positive ? 1 : -1, positive ? '乙' : '甲', Number(positive), time + 1, time + 0.5, 100 - time];
    }).reverse(),
  };
}

function method(result, id) {
  return result.methods.find(method => method.id === id);
}

test('post-event maintenance codes inflate the unguarded result but are excluded with a feature-level availability override', () => {
  const table = samples();
  assert.equal(method(Core.evaluateModalExperiment(table, model), 'baseline').macroF1, 1);
  const guarded = Core.evaluateModalExperiment(table, { ...model, audit });
  assert.equal(guarded.audit.status, 'checked');
  assert.deepEqual(guarded.audit.effectiveFeatures.primaryIndices, [1]);
  assert.deepEqual(guarded.audit.excludedColumns.map(({ index, reason }) => [index, reason]), [[4, 'unavailable-in-training']]);
  assert.equal(guarded.audit.counts.lateFeatureValues, 40);
  assert.equal(guarded.testCount, 12);
  assert.equal(method(guarded, 'baseline').macroF1, 1 / 3);
});

test('the prediction cutoff controls split order, the isolation gap, and label maturity', () => {
  const table = samples();
  table.rows.find(row => row[0] === 24)[6] = 26;
  table.rows.find(row => row[0] === 39)[6] = '';
  const result = Core.evaluateModalExperiment(table, { ...model, timeIndex: 7, audit: { ...audit, isolationSeconds: 3 } });
  assert.equal(result.audit.chronology, 'prediction-cutoff');
  assert.equal(result.splitTime, 28);
  assert.equal(result.audit.trainingCutoff, 25);
  assert.equal(result.audit.counts.isolatedTrainRows, 3);
  assert.equal(result.audit.counts.lateTrainLabels, 1);
  assert.equal(result.audit.counts.invalidTestLabels, 1);
  assert.equal(result.trainCount, 24);
  assert.equal(result.testCount, 11);
});

test('partially late primary values are excluded as rows and invalid auxiliary timing leaves primary inference available', () => {
  const table = samples();
  for (const row of table.rows) row[5] = row[7] = row[0];
  table.rows.find(row => row[0] === 30)[5] = 31;
  table.rows.find(row => row[0] === 10)[7] = 11;
  table.rows.find(row => row[0] === 31)[7] = '';
  const result = Core.evaluateModalExperiment(table, { ...model, primaryIndices: [1], audit: {
    ...audit,
    featureAvailableIndices: {},
    primaryAvailableIndex: 5,
    auxiliaryAvailableIndex: 7,
  } });
  assert.equal(result.trainCount, 27);
  assert.equal(result.testCount, 11);
  assert.equal(result.pairedTestCount, 10);
  assert.equal(result.audit.counts.lateFeatureValues, 2);
  assert.equal(result.audit.counts.invalidFeatureAvailability, 1);
});

test('row-order exploration is flagged and availability checks require an explicit cutoff', () => {
  const table = samples();
  const result = Core.evaluateModalExperiment(table, { ...model, timeIndex: -1, audit: {} });
  assert.equal(result.audit.status, 'exploratory');
  assert.equal(result.audit.chronology, 'row-order');
  assert.match(result.audit.warnings.join(' '), /配置.*预测时点/);
  assert.throws(() => Core.evaluateModalExperiment(table, { ...model, audit: { labelAvailableIndex: 6 } }), /预测时点/);
});

test('pressure experiments keep the test cohort fixed and use past source time without crossing the split', () => {
  assert.equal(typeof Core.runModalPressureExperiment, 'function');
  const table = samples(3);
  table.rows.find(row => row[0] === 6)[2] = '';
  const settings = { ...model, audit };
  const pressure = { missingRates: [0, 0.25, 0.5, 1], shiftsSeconds: [0, 2], pattern: 'contiguous', seed: 72 };
  const result = Core.runModalPressureExperiment(table, settings, pressure);
  assert.deepEqual(Core.runModalPressureExperiment(table, settings, pressure), result);
  assert.equal(result.trainCount, 27);
  assert.equal(result.allPrimaryTrainCount, 28);
  assert.equal(result.testCount, 12);
  assert.deepEqual(result.testClassCounts, [6, 6]);
  assert.equal(result.scenarios.length, 8);
  for (const scenario of result.scenarios) {
    assert.equal(method(scenario, 'baseline').n, 12);
    assert.equal(method(scenario, 'all-primary').n, 12);
    assert.equal(method(scenario, 'fallback-completion').n, 12);
    assert.equal(method(scenario, 'fallback-distilled').n, 12);
    assert.equal(method(scenario, 'teacher').n, scenario.availableAuxiliaryCount);
  }
  assert.equal(method(result.scenarios.find(s => s.missingRate === 0 && s.shiftSeconds === 0), 'teacher').accuracy, 1);
  const shifted = result.scenarios.find(s => s.missingRate === 0 && s.shiftSeconds === 2);
  assert.equal(shifted.noDonorCount, 1);
  assert.equal(shifted.actualLag.median, 3);
  assert.equal(method(shifted, 'teacher').accuracy, 0);
  const missing = result.scenarios.find(s => s.missingRate === 1);
  assert.equal(missing.actualMissingCount, 12);
  assert.equal(method(missing, 'teacher').macroF1, null);
  const quarter = result.masks.find(mask => mask.missingRate === 0.25).rows;
  const half = result.masks.find(mask => mask.missingRate === 0.5).rows;
  assert.equal(quarter.length, 3);
  assert.ok(quarter.every(row => half.includes(row)));
  assert.equal(Math.max(...half) - Math.min(...half), half.length - 1);
  assert.throws(() => Core.runModalPressureExperiment(table, { ...model, timeIndex: -1 }, pressure), /时间列|预测时点/);
});

test('the classic browser script exposes the audit mount for the classification panel', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve('../dist/model-audit.js'), 'utf8'), context);
  assert.equal(typeof context.DataBeautyModelAudit.mount, 'function');
});
