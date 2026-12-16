'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const corePath = path.join(__dirname, '../dist/core.js');
const core = require(corePath);

function api(name) {
  assert.equal(typeof core[name], 'function', `Missing core API: ${name}`);
  return core[name];
}

function near(actual, expected, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} should be near ${expected}`);
}

test('parses UTF-8 BOM, CSV quotes, embedded line breaks, and short rows', () => {
  const parse = api('parseDelimited');
  const table = parse('\uFEFF  编号 ,备注,读数\r\n1,"a,b\r\n说""好""",4\r\n2,\r\n\r\n');
  assert.deepEqual(table, {
    columns: ['编号', '备注', '读数'],
    rows: [['1', 'a,b\r\n说"好"', '4'], ['2', '', '']],
  });
});

test('detects TSV and assigns distinct nonempty column names', () => {
  const parse = api('parseDelimited');
  assert.deepEqual(parse('读数\t\t读数\t读数_2\n1\t\t2\t3'), {
    columns: ['读数', '列2', '读数_3', '读数_2'],
    rows: [['1', '', '2', '3']],
  });
  assert.deepEqual(parse('备注\n"值,1"\n', '\t'), {
    columns: ['备注'],
    rows: [['值,1']],
  });
});

test('reports extra fields and broken quoting instead of dropping data', () => {
  const parse = api('parseDelimited');
  assert.throws(() => parse('列1,列2\n1,2,3'), /列.*多|多.*列/);
  assert.throws(() => parse('列1,列2\n1,"未闭合'), /引号/);
});

test('keeps a physical blank record inside a single-field sequence', () => {
  assert.deepEqual(api('parseDelimited')('value\r\n1\r\n\r\n3\r\n').rows, [['1'], [''], ['3']]);
});

test('numeric missing markers do not coerce numeric columns or erase text categories', () => {
  const table = api('parseDelimited')('reading,region\n1,NA\nNA,EMEA\n3,NA\nNaN,APAC');
  const result = api('profileTable')(table);
  assert.deepEqual(result.columns.map(({ type, missing }) => [type, missing]), [['number', 2], ['text', 0]]);
  const prepared = api('prepareSeries')(table, { valueIndex: 0, imputation: 'linear' });
  assert.equal(prepared.points[1].filled, 2);
  assert.equal(table.rows[1][0], 'NA');
});

test('CSV serialization round-trips commas, quotes, line breaks, and blank cells', () => {
  const parse = api('parseDelimited');
  const stringify = api('stringifyCsv');
  const columns = ['时间', '说明'];
  const rows = [[1, '引号 " 和逗号,\n第二行'], [null, ''], [2, '\r单独换行']];
  assert.deepEqual(parse(stringify(columns, rows), ','), {
    columns,
    rows: [['1', '引号 " 和逗号,\n第二行'], ['', ''], ['2', '\r单独换行']],
  });
  assert.deepEqual(parse(stringify(['值'], [['']]), ','), {
    columns: ['值'],
    rows: [['']],
  });
});

test('CSV export quotes literal tab characters in headers so auto detection stays CSV', () => {
  const columns = ['左\t右', '备注'];
  const rows = [['4', '甲\t乙']];
  assert.deepEqual(api('parseDelimited')(api('stringifyCsv')(columns, rows)), { columns, rows });
});

test('numeric and time conversion distinguish blank, invalid, and zero', () => {
  const toNumber = api('toNumber');
  const toTime = api('toTime');
  assert.deepEqual(['0', ' -1.75e2 ', '.5', ' ', '0xff', true, '1e500', Infinity].map(toNumber),
    [0, -175, 0.5, null, null, null, null, null]);
  assert.equal(toTime('2500', 'ms'), 2.5);
  assert.equal(toTime(-3, 's'), -3);
  assert.equal(toTime('2025-01-01T08:00:00+08:00'), 1735689600);
  assert.equal(toTime('2025-01-01T00:00:00'), 1735689600);
  assert.equal(toTime('2025-02-29'), null);
  assert.equal(toTime(''), null);
});

test('profiling counts repeated rows and missing cells, and uses Tukey fences', () => {
  const profile = api('profileTable');
  const table = {
    columns: ['读数', '时间', '说明'],
    rows: [
      ['1', '2025-01-01', '甲'],
      ['2', '2025-01-02', '乙'],
      ['2', '2025-01-02', '乙'],
      ['3', '', '乙'],
      ['100', '2025-01-03', ''],
      ['', '', '甲'],
    ],
  };
  assert.deepEqual(profile(table), {
    rowCount: 6,
    columnCount: 3,
    missingCells: 4,
    duplicateRows: 1,
    columns: [
      { name: '读数', type: 'number', missing: 1, unique: 4, min: 1, max: 100, median: 2, outliers: 1 },
      { name: '时间', type: 'time', missing: 2, unique: 3, min: null, max: null, median: null, outliers: 0 },
      { name: '说明', type: 'text', missing: 1, unique: 2, min: null, max: null, median: null, outliers: 0 },
    ],
  });
});

test('series sorts timestamps and weights linear interpolation by elapsed time', () => {
  const prepare = api('prepareSeries');
  const result = prepare({
    columns: ['时间', '读数'],
    rows: [['5000', '30'], ['1000', '10'], ['2000', ''], ['无效', '12'], ['6000', '']],
  }, { valueIndex: 1, timeIndex: 0, timeUnit: 'ms', imputation: 'linear', scaling: 'minmax' });

  assert.deepEqual(result.points.map(({ row, time }) => [row, time]), [[1, 0], [2, 1], [0, 4], [4, 5]]);
  assert.deepEqual(result.points.map(({ raw, filled, value, imputed }) => [raw, filled, value, imputed]),
    [[10, 10, 0, false], [null, 15, 0.25, true], [30, 30, 1, false], [null, null, null, false]]);
  assert.deepEqual(result.fit, { method: 'minmax', center: 10, scale: 20 });
  assert.equal(result.timeOrigin, 1);
  assert.equal(result.invalidTime, 1);
  assert.equal(result.missingCount, 2);
  assert.equal(result.imputedCount, 1);
  assert.equal(result.mae, null);
});

test('series evaluates imputation only where a known value was masked and filled', () => {
  const prepare = api('prepareSeries');
  const result = prepare({ columns: ['值'], rows: [[8], [10], [14], [14], [16], ['']] }, {
    valueIndex: 0,
    imputation: 'linear',
    maskRange: { start: 2, end: 2 },
  });
  assert.equal(result.timeOrigin, 0);
  assert.deepEqual(result.points[2], {
    row: 2, time: 2, original: 14, raw: null, filled: 12, value: 12, imputed: true,
    trend: null, seasonal: null, residual: null,
  });
  assert.equal(result.mae, 2);
  assert.equal(result.imputedCount, 1);
});

test('forward and median imputation preserve gaps they lack evidence to fill', () => {
  const prepare = api('prepareSeries');
  const table = { columns: ['值'], rows: [[''], [4], [''], [10], ['']] };
  const filled = imputation => prepare(table, { valueIndex: 0, imputation }).points.map(point => point.filled);
  assert.deepEqual(filled('none'), [null, 4, null, 10, null]);
  assert.deepEqual(filled('forward'), [null, 4, 4, 10, 10]);
  assert.deepEqual(filled('median'), [7, 4, 7, 10, 7]);
  const allMissing = prepare({ columns: ['值'], rows: [[''], ['']] },
    { valueIndex: 0, imputation: 'median', scaling: 'robust' });
  assert.deepEqual(allMissing.points.map(point => point.value), [null, null]);
});

test('robust and z-score scaling fit the working numeric values and handle constants', () => {
  const prepare = api('prepareSeries');
  const scaled = (data, scaling) => prepare({ columns: ['值'], rows: data.map(value => [value]) },
    { valueIndex: 0, scaling });
  const robust = scaled([1, 2, 5, 100], 'robust');
  assert.deepEqual(robust.fit, { method: 'robust', center: 3.5, scale: 27 });
  near(robust.points[1].value, -1.5 / 27);
  const z = scaled([1, 2, 3], 'zscore');
  near(z.fit.center, 2);
  near(z.fit.scale, Math.sqrt(2 / 3));
  assert.deepEqual(scaled([20, 20], 'zscore').points.map(point => point.value), [0, 0]);
});

test('centered moving average decomposes a regular series without fabricating trend edges', () => {
  const prepare = api('prepareSeries');
  for (const season of [[1, -2, 3, -2], [2, -3, 1]]) {
    const rows = Array.from({ length: 20 }, (_, i) => [3 + i * 0.5 + season[i % season.length]]);
    const result = prepare({ columns: ['值'], rows }, { valueIndex: 0, period: season.length });
    assert.equal(result.decompositionError, null);
    assert.equal(result.points[0].trend, null);
    assert.equal(result.points.at(-1).residual, null);
    result.points.forEach((point, i) => near(point.seasonal, season[i % season.length]));
    near(result.points[7].trend, 6.5);
    near(result.points[7].residual, 0);
  }
});

test('multiplicative factors have unit mean and reconstruct observations with odd and even cycles', () => {
  for (const wave of [[0.8, 1.2], [0.6, 1, 1.4], [1, 1.3, 1, 0.7]]) {
    const rows = Array.from({ length: 10 * wave.length }, (_, i) => [30 * wave[i % wave.length]]);
    const series = core.prepareSeries({ columns: ['y'], rows }, {
      valueIndex: 0, period: wave.length, decomposition: 'multiplicative',
    });
    assert.equal(series.decomposition.method, 'multiplicative');
    assert.equal(series.decompositionError, null);
    assert.equal(series.points[0].trend, null);
    assert.equal(series.points.at(-1).residual, null);
    series.points.forEach((p, i) => {
      near(p.seasonal, wave[i % wave.length]);
      if (p.trend == null) return;
      near(p.trend, 30);
      near(p.residual, 1);
      near(p.trend * p.seasonal * p.residual, p.value);
    });
  }
});

test('automatic choice compares fits on the same scale and respects a manual override', () => {
  const run = (relative, unit, decomposition = 'auto') => {
    const rows = Array.from({ length: 48 }, (_, i) => {
      const level = 30 + 3 * i, wave = [0, 0.3, 0, -0.3][i % 4];
      return [unit * (level + wave * (relative ? level : 20))];
    });
    return core.prepareSeries({ columns: ['y'], rows }, { valueIndex: 0, period: 4, decomposition });
  };
  for (const unit of [1e-150, 1, 1e150]) {
    const series = run(true, unit);
    assert.equal(series.decomposition.method, 'multiplicative');
    assert.match(series.decomposition.reason, /平均绝对误差/);
    near(series.points.slice(0, 4).reduce((sum, p) => sum + p.seasonal, 0), 4);
    for (const point of series.points) {
      if (point.trend != null) near(point.trend * point.seasonal * point.residual / point.value, 1);
    }
    assert.equal(run(false, unit).decomposition.method, 'additive');
  }
  const manual = run(true, 1, 'additive').decomposition;
  assert.equal(manual.recommended, 'multiplicative');
  assert.equal(manual.method, 'additive');
  assert.equal(run(false, 1, 'multiplicative').decomposition.method, 'multiplicative');
});

test('ties, limited evidence and nonpositive processed values do not trigger multiplicative decomposition', () => {
  const run = (values, decomposition = 'auto', scaling = 'none') => core.prepareSeries(
    { columns: ['y'], rows: values.map(value => [value]) }, { valueIndex: 0, period: 2, decomposition, scaling });
  for (const values of [[1, 1, 1, 1, 1, 1], [3, 4, 2, 3], [1, 0, 1, 0, 1, 0], [1, -1, 1, -1, 1, -1]]) {
    assert.equal(run(values).decomposition.method, 'additive');
  }
  for (const scaling of ['minmax', 'zscore']) {
    const values = [1, 4, 2, 8, 3, 12, 4, 16];
    const blocked = run(values, 'multiplicative', scaling);
    assert.equal(blocked.decomposition.method, null);
    assert.match(blocked.decompositionError, /大于 0/);
    assert.ok(blocked.points.every(p => p.trend === null && p.seasonal === null && p.residual === null));
    assert.equal(run(values, 'auto', scaling).decomposition.method, 'additive');
  }
});

test('decomposition identifies gaps, irregular times, and insufficient cycles', () => {
  const prepare = api('prepareSeries');
  const run = rows => prepare({ columns: ['时间', '值'], rows }, { valueIndex: 1, timeIndex: 0, period: 2 });
  assert.match(run([[0, 1], [1, 2], [2, ''], [3, 2]]).decompositionError, /缺失/);
  assert.match(run([[0, 1], [1, 2], [3, 3], [4, 2]]).decompositionError, /间隔/);
  assert.match(run([[0, 1], [1, 2], [2, 3]]).decompositionError, /至少|太短/);
});

test('decomposition recognizes irregularity at sub-nanosecond intervals', () => {
  const result = api('prepareSeries')({
    columns: ['时间', '值'],
    rows: [[0, 1], [1e-12, 2], [3e-12, 3], [4e-12, 4]],
  }, { valueIndex: 1, timeIndex: 0, period: 2 });
  assert.match(result.decompositionError, /间隔/);
});

const modelOptions = { labelIndex: 3, primaryIndices: [1], auxiliaryIndices: [2], timeIndex: 0 };

function modelTable() {
  return {
    columns: ['时间', '主模态', '辅模态', '状态'],
    rows: Array.from({ length: 40 }, (_, i) => {
      const positive = i % 2 === 1;
      const sign = positive ? 1 : -1;
      return [i, 2 * sign + (i % 5) / 10, 3 * sign + (i % 6) / 10, positive ? '乙' : '甲'];
    }).reverse(),
  };
}

test('modality experiment gives deployed methods identical held-out sample counts', () => {
  const evaluate = api('evaluateModalExperiment');
  const table = modelTable();
  table.rows.find(row => row[0] === 4)[2] = '';
  table.rows.find(row => row[0] === 8)[1] = '';
  table.rows.find(row => row[0] === 31)[2] = '';
  table.rows.find(row => row[0] === 33)[1] = '';
  table.rows.push(['坏时间', 1, 1, '甲']);
  const result = evaluate(table, modelOptions);
  assert.equal(result.trainCount, 26);
  assert.equal(result.testCount, 11);
  assert.equal(result.droppedCount, 4);
  assert.equal(result.invalidTime, 1);
  assert.equal(result.missingPrimary, 2);
  assert.equal(result.missingAuxiliary, 2);
  assert.equal(result.pairedTestCount, 10);
  assert.deepEqual(result.classes, ['乙', '甲']);
  assert.deepEqual(result.methods.map(({ id, n }) => [id, n]),
    [['baseline', 11], ['completion', 11], ['distilled', 11], ['teacher', 10]]);
  for (const method of result.methods) {
    assert.ok(method.accuracy >= 0.9 && method.macroF1 >= 0.9);
    assert.equal(method.confusion.flat().reduce((sum, count) => sum + count, 0), method.n);
  }
  assert.ok(Number.isFinite(result.reconstructionMAE) && result.reconstructionMAE > 0);
});

test('held-out auxiliary values affect only teacher and reconstruction evaluations', () => {
  const evaluate = api('evaluateModalExperiment');
  const table = modelTable();
  const original = evaluate(table, modelOptions);
  table.rows.filter(row => row[0] >= 28).forEach(row => { row[2] *= -1000; });
  const changed = evaluate(table, modelOptions);
  assert.deepEqual(changed.methods.slice(0, 3), original.methods.slice(0, 3));
  assert.ok(changed.methods[3].accuracy < original.methods[3].accuracy);
  assert.ok(changed.reconstructionMAE > original.reconstructionMAE);
});

test('an unpaired training row cannot influence any fitted method', () => {
  const evaluate = api('evaluateModalExperiment');
  const table = modelTable();
  const unpaired = table.rows.find(row => row[0] === 4);
  unpaired[2] = '';
  const original = evaluate(table, modelOptions);
  unpaired[1] = 1e9;
  assert.deepEqual(evaluate(table, modelOptions), original);
});

test('ridge completion works with more primary columns than paired training samples', () => {
  const evaluate = api('evaluateModalExperiment');
  const result = evaluate({
    columns: ['主1', '主2', '主3', '辅1', '状态'],
    rows: Array.from({ length: 5 }, (_, i) =>
      i % 2 ? [1, 2, 3, 2, '甲'] : [-1, -2, -3, -2, '乙']),
  }, { labelIndex: 4, primaryIndices: [0, 1, 2], auxiliaryIndices: [3], trainFraction: 0.4 });
  assert.equal(result.trainCount, 2);
  assert.equal(result.methods.find(method => method.id === 'completion').accuracy, 1);
  assert.ok(result.reconstructionMAE < 0.1);
});

test('experiment reports teacher and reconstruction absent when held-out auxiliaries are absent', () => {
  const evaluate = api('evaluateModalExperiment');
  const table = modelTable();
  table.rows.filter(row => row[0] >= 28).forEach(row => { row[2] = ''; });
  const result = evaluate(table, modelOptions);
  assert.equal(result.testCount, 12);
  assert.equal(result.pairedTestCount, 0);
  assert.equal(result.reconstructionMAE, null);
  assert.deepEqual(result.methods.at(-1), {
    id: 'teacher', accuracy: null, macroF1: null, confusion: [[0, 0], [0, 0]], n: 0,
  });
});

test('rows with the same timestamp stay on one side of the experiment split', () => {
  const evaluate = api('evaluateModalExperiment');
  const table = modelTable();
  table.rows.filter(row => row[0] >= 26 && row[0] <= 29).forEach(row => { row[0] = 26; });
  const result = evaluate(table, modelOptions);
  assert.equal(result.trainCount, 26);
  assert.equal(result.testCount, 14);
  assert.equal(result.splitTime, 26);
});

test('experiment validates feature groups and needs both classes in paired training data', () => {
  const evaluate = api('evaluateModalExperiment');
  const table = modelTable();
  assert.throws(() => evaluate(table, { ...modelOptions, auxiliaryIndices: [1] }), /重复|重叠/);
  table.rows.filter(row => row[0] < 28).forEach(row => { row[3] = '甲'; });
  assert.throws(() => evaluate(table, modelOptions), /训练.*两|训练.*两个/);
});

test('the deterministic demonstration has 16 seconds of 32 Hz data and naturally missing auxiliary features', () => {
  const makeDemo = api('makeDemo');
  const evaluate = api('evaluateModalExperiment');
  const toNumber = api('toNumber');
  const { signal, samples } = makeDemo();
  assert.deepEqual(makeDemo(), { signal, samples });
  assert.deepEqual(signal.columns.slice(0, 2), ['时间（秒）', '振动（g）']);
  assert.equal(signal.rows.length, 512);
  assert.equal(toNumber(signal.rows[0][0]), 0);
  assert.equal(toNumber(signal.rows.at(-1)[0]), 511 / 32);
  assert.ok(Math.max(...signal.rows.map(row => toNumber(row[1]))) > 1);
  const primaryIndices = samples.columns.flatMap((name, i) => name.startsWith('振动_') ? [i] : []);
  const auxiliaryIndices = samples.columns.flatMap((name, i) => name.startsWith('音频_') ? [i] : []);
  assert.ok(primaryIndices.length >= 2 && auxiliaryIndices.length >= 2);
  const result = evaluate(samples, {
    labelIndex: samples.columns.indexOf('状态'), primaryIndices, auxiliaryIndices,
    timeIndex: samples.columns.indexOf('时间（秒）'),
  });
  assert.ok(result.testCount >= 30);
  assert.ok(result.pairedTestCount < result.testCount);
  assert.ok(result.methods[0].accuracy > 0.6);
});

test('classic script exposes its API without CommonJS in a browser-like global', () => {
  assert.ok(fs.existsSync(corePath), 'Missing browser core script');
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(corePath, 'utf8'), context);
  assert.equal(typeof context.DataBeautyCore.parseDelimited, 'function');
  assert.equal(context.DataBeautyCore.toNumber('5'), 5);
});
