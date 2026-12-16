const assert = require("node:assert/strict");
const test = require("node:test");
const { runTable, runTime } = require("../dist/dataset-tabular.js");

test("numeric validation filters invalid records and retains each violation's input row and value", () => {
  const table = { columns: ["订单", "金额", "折扣"], rows: [
    ["A", "0", 100], ["B", "错值", 120], ["C", "", 80], ["D", -1, 5],
  ] };
  const result = runTable(table, { operation: "validate", method: "range", action: "drop", columns: [1, 2], minimum: 0, maximum: 100 });
  assert.deepEqual(result.table.rows, [table.rows[0], table.rows[2]]);
  const [violations] = result.extras;
  assert.deepEqual(violations.table.rows.map(row => row.slice(0, 3)), [[2, "金额", "错值"], [2, "折扣", 120], [4, "金额", -1]]);
  assert.match(violations.table.rows[0][3], /数值/);
  assert.match(violations.table.rows[1][3], /上限/);
  assert.match(violations.table.rows[2][3], /下限/);
  assert.throws(() => runTable(table, { operation: "validate", method: "range", columns: [1], minimum: 4, maximum: 3 }), /下限.*上限/);
});

test("validation marks rows once while keeping evidence for whitespace, duplicate keys and disallowed values", () => {
  const table = { columns: ["编码", "地区", "规则违规"], rows: [
    ["A", "中区,中心", "原"], [" A ", "南区", "原"], [" ", "未知区", "原"],
  ] };
  const validate = (method, options) => runTable(table, { operation: "validate", method, action: "mark", ...options });
  const unique = validate("unique", { columns: [0] });
  assert.deepEqual(unique.table.columns, ["编码", "地区", "规则违规", "规则违规 (2)"]);
  assert.deepEqual(unique.table.rows.map(row => row.at(-1)), [0, 1, 0]);
  assert.match(unique.extras[0].table.rows[0][3], /第 1 行/);
  assert.deepEqual(validate("required", { columns: [0] }).table.rows.map(row => row.at(-1)), [0, 0, 1]);
  assert.deepEqual(validate("allowed", { columns: [1], allowedValues: "中区,中心\n南区" })
    .table.rows.map(row => row.at(-1)), [0, 0, 1]);
});

test("imputation keeps a missingness flag from before substitution and avoids overwriting an existing flag", () => {
  const table = { columns: ["金额", "金额__缺失"], rows: [[1, "原"], [null, "原"], [3, "原"]] };
  const result = runTable(table, { operation: "impute", columns: [0], method: "median", indicators: true });
  assert.deepEqual(result.table.columns, ["金额", "金额__缺失", "金额__缺失 (2)"]);
  assert.deepEqual(result.table.rows, [[1, "原", 0], [2, "原", 1], [3, "原", 0]]);
});

test("a time limit fills a short interior gap and leaves the entire longer gap missing", () => {
  const table = { columns: ["t", "读数"], rows: [[0, 0], [2, 2], [6, 6]] };
  const settings = { timeIndex: 0, valueIndex: 1, interval: 1, imputation: "linear", anomaly: "none", maxGap: 2 };
  const result = runTime(table, settings);
  assert.deepEqual(result.table.rows.map(row => row[2]), [0, 1, 2, null, null, null, 6]);
  assert.deepEqual(result.table.rows.map(row => row[5]), [0, 1, 0, 0, 0, 0, 0]);
  assert.equal(result.config.maxGap, 2);
  assert.deepEqual(result.extras.find(item => item.name === "超限缺口").table.rows, [[2, 6, 4, 3]]);
  assert.equal(result.stages.rows.find(row => row[0] === "缺失处理")[3], "插补 1 点，超限保留 3 点，仍缺失 3 点");
  assert.deepEqual(runTime(table, { ...settings, maxGap: 0 }).table.rows.map(row => row[2]), [0, 1, 2, 3, 4, 5, 6]);
});

test("time groups align independently, preserve source-row coordinates and identify inserted group rows", () => {
  const table = { columns: ["t", "读数", "站点"], rows: [[0, 100, "B"], [0, 10, "A"], [2, 104, "B"],
    [0, 12, "A"], [2, 13, "A"], [1, 2, " "]] };
  const result = runTime(table, { timeIndex: 0, valueIndex: 1, groupIndex: 2, interval: 1, imputation: "linear", anomaly: "none" });
  const columns = ["序列分组", "相对时间（秒）", "读数 · 处理值", "源记录数", "源记录行号"].map(name => result.table.columns.indexOf(name));
  assert.deepEqual(result.table.rows.map(row => columns.map(index => row[index])), [
    ["B", 0, 100, 1, 1], ["B", 1, 102, 0, null], ["B", 2, 104, 1, 3],
    ["A", 0, 11, 2, 2], ["A", 1, 12, 0, null], ["A", 2, 13, 1, 5],
  ]);
  assert.equal(result.config.groupIndex, 2);
  assert.equal(result.groupPlots.length, 2);
  assert.throws(() => runTime(table, { timeIndex: 0, valueIndex: 1, groupIndex: 0 }), /分组字段/);
});

test("numeric coercion distinguishes zero, malformed grouping, and missing values", () => {
  const table = { columns: ["金额"], rows: [["0"], [" 1,240.50 "], ["50%"], ["1,2"], ["NA"]] };
  const result = runTable(table, { operation: "coerce", columns: [0], method: "formatted" });
  assert.deepEqual(result.table.rows, [[0], [1240.5], [0.5], [null], [null]]);
  assert.deepEqual(table.rows[1], [" 1,240.50 "]);
});

test("median imputation and robust scaling retain numeric zero and other fields", () => {
  const table = { columns: ["金额", "类别"], rows: [[0, "A"], ["", "B"], [2, "C"], [4, "D"]] };
  const filled = runTable(table, { operation: "impute", columns: [0], method: "median" });
  assert.deepEqual(filled.table.rows, [[0, "A"], [2, "B"], [2, "C"], [4, "D"]]);
  const scaled = runTable(filled.table, { operation: "scale", columns: [0], method: "robust" });
  assert.deepEqual(scaled.table.rows, [[-2, "A"], [0, "B"], [0, "C"], [2, "D"]]);
});

test("mode imputation treats numeric placeholders as missing and retains literal text categories", () => {
  const table = { columns: ["值", "地区"], rows: [["1", "NA"], ["1.0", "NA"], ["2", "华东"], ["NA", ""], ["n/a", ""]] };
  const result = runTable(table, { operation: "impute", columns: [0, 1], method: "mode" });
  assert.deepEqual(result.table.rows.slice(3), [[1, "NA"], [1, "NA"]]);
});

test("table cleaning deduplicates in input order and masks IQR outliers", () => {
  const table = { columns: ["值", "标记"], rows: [[0, "a"], [0, "b"], [0, "b"], [0, "c"], [0, "d"], [90, "e"]] };
  const deduped = runTable(table, { operation: "dedupe" });
  assert.deepEqual(deduped.table.rows, [[0, "a"], [0, "b"], [0, "c"], [0, "d"], [90, "e"]]);
  const result = runTable(deduped.table, { operation: "outliers", columns: [0], method: "mask", factor: 1.5 });
  assert.deepEqual(result.table.rows, [[0, "a"], [0, "b"], [0, "c"], [0, "d"], [null, "e"]]);
});

test("one-hot encoding allocates distinct header names and leaves missing categories as zero flags", () => {
  const table = { columns: ["地区", "地区 · 南"], rows: [["南", 3], ["北", 4], ["", 5]] };
  const result = runTable(table, { operation: "encode", columns: [0], method: "onehot" });
  assert.equal(new Set(result.table.columns).size, 3);
  assert.deepEqual(result.table.rows, [[1, 0, 3], [0, 1, 4], [0, 0, 5]]);
});

test("pairwise Spearman correlation handles ties, missing values, and constant columns", () => {
  const table = { columns: ["x", "y", "常量"], rows: [[1, 4, 7], [2, 2, 7], [2, 2, 7], [4, 1, 7], [null, 3, 7]] };
  const result = runTable(table, { operation: "correlation", columns: [0, 1, 2], method: "spearman" });
  const matrix = result.evidence.plots[0].matrix;
  assert.ok(Math.abs(matrix[0][1] + 1) < 1e-10);
  assert.equal(matrix[0][2], null);
  assert.equal(matrix[2][2], null);
  assert.equal(result.extras[0].table.rows[0][2], 4);
});

test("inverse-frequency class weights average one and SMOTE interpolates only selected numeric features", () => {
  const table = { columns: ["x", "类别", "备注"], rows: [[5, "少", "A"], [9, "少", "B"], [40, "多", "C"], [50, "多", "D"], [60, "多", "E"]] };
  const weighted = runTable(table, { operation: "balance", target: 1, method: "weights" });
  assert.deepEqual(weighted.table.rows.map(row => row.at(-1)), [1.25, 1.25, 5 / 6, 5 / 6, 5 / 6]);
  const synthetic = runTable(table, { operation: "balance", target: 1, method: "smote", columns: [0], neighbors: 1 });
  assert.equal(synthetic.table.rows.length, 6);
  const row = synthetic.table.rows[5];
  assert.ok(row[0] > 5 && row[0] < 9);
  assert.deepEqual(row.slice(1, 3), ["少", null]);
});

test("equal-width bins include endpoints and quantile bins never split ties", () => {
  const table = { columns: ["x"], rows: [[1], [1], [1], [2], [3], [3], [null]] };
  const width = runTable(table, { operation: "discretize", columns: [0], method: "width", bins: 2 });
  assert.deepEqual(width.table.rows.map(r => r[0]), ["箱 1", "箱 1", "箱 1", "箱 1", "箱 2", "箱 2", null]);
  const quantile = runTable(table, { operation: "discretize", columns: [0], method: "frequency", bins: 4 });
  const codes = quantile.table.rows.map(r => r[0]);
  assert.equal(new Set(codes.slice(0, 3)).size, 1);
  assert.equal(codes[4], codes[5]);
  assert.notEqual(codes[0], codes[4]);
});

test("PCA scores and explained variance reflect the data and preserve rows with missing values", () => {
  const table = { columns: ["x", "y", "id"], rows: [[1, 2, "A"], [2, 4, "B"], [3, 6, "C"], [null, 8, "D"]] };
  const result = runTable(table, { operation: "pca", columns: [0, 1], components: 1, standardized: true });
  assert.deepEqual(result.table.columns, ["id", "PC1"]);
  assert.ok(Math.abs(result.table.rows[0][1] + Math.sqrt(3)) < 1e-10);
  assert.ok(Math.abs(result.table.rows[2][1] - Math.sqrt(3)) < 1e-10);
  assert.deepEqual(result.table.rows[3], ["D", null]);
  assert.ok(Math.abs(result.evidence.plots[0].values[0] - 100) < 1e-10);
});

test("correlation-based selection keeps the more variable representative and protects unrelated columns", () => {
  const table = { columns: ["x", "scaled x", "z", "label"], rows: [[1, 10, 1, "A"], [2, 20, 0, "B"], [3, 30, 1, "C"]] };
  const result = runTable(table, { operation: "select", columns: [0, 1, 2], method: "redundancy", threshold: 0.9 });
  assert.deepEqual(result.table.columns, ["scaled x", "z", "label"]);
  assert.deepEqual(result.table.rows[1], [20, 0, "B"]);
});

test("time alignment sorts input, aggregates duplicates, inserts gap rows, and interpolates by time", () => {
  const table = { columns: ["t", "振幅"], rows: [[3, 30], [0, 0], [1, 10], [1, 14], ["未知", 99]] };
  const result = runTime(table, { timeIndex: 0, valueIndex: 1, interval: 1, imputation: "linear", windowSize: 2, windowStep: 2 });
  const slice = result.table.rows.map(row => row.slice(0, 4));
  assert.deepEqual(slice, [[0, 0, 0, 1], [1, 12, 12, 2], [2, null, 21, 0], [3, 30, 30, 1]]);
  assert.deepEqual(result.extras[0].table.rows.map(row => row.slice(0, 4)), [[0, 1, 2, 6], [2, 3, 2, 25.5]]);
});

test("zero-aligned resampling retains the absolute bin timestamps for off-grid input", () => {
  const table = { columns: ["t", "值"], rows: [[0.2, 5], [0.9, 7], [1.2, 12], [2.4, 20]] };
  const result = runTime(table, { timeIndex: 0, valueIndex: 1, interval: 1, anchor: "zero" });
  assert.deepEqual(result.table.rows.map(row => [row[1], row[3], row[6]]), [[6, 2, 0], [12, 1, 1], [20, 1, 2]]);
});

test("dropping anomalous points leaves them visible in the before chart", () => {
  const table = { columns: ["t", "值"], rows: [[0, 0], [1, 0], [2, 0], [3, 0], [4, 90]] };
  const result = runTime(table, { timeIndex: 0, valueIndex: 1, anomaly: "drop" });
  assert.equal(result.table.rows.length, 4);
  const original = result.evidence.plots.find(plot => plot.title.includes("原读数"));
  assert.deepEqual(original?.values, [0, 0, 0, 0, 90]);
});

test("seasonal decomposition recovers additive periodic oscillations from equal-time observations", () => {
  const table = { columns: ["t", "读数"], rows: Array.from({ length: 8 }, (_, i) => [i, i % 2 ? 13 : 7]) };
  const result = runTime(table, { timeIndex: 0, valueIndex: 1, period: 2 });
  const trend = result.table.columns.indexOf("趋势项");
  const seasonal = result.table.columns.indexOf("季节项");
  const residual = result.table.columns.indexOf("残差项");
  assert.ok(Math.abs(result.table.rows[3][trend] - 10) < 1e-10);
  assert.ok(Math.abs(result.table.rows[3][seasonal] - 3) < 1e-10);
  assert.ok(Math.abs(result.table.rows[4][seasonal] + 3) < 1e-10);
  assert.ok(Math.abs(result.table.rows[4][residual]) < 1e-10);
  assert.equal(result.table.rows[0][trend], null);
  assert.equal(result.table.rows.at(-1)[residual], null);
  assert.deepEqual(result.decomposition.plots.map(plot => plot.title), ["趋势项", "季节项", "残差项"]);
  assert.deepEqual(result.decomposition.plots.map(plot => plot.values[3]),
    result.table.rows[3].slice(trend, residual + 1));
  assert.deepEqual(result.evidence.plots.slice(-3), result.decomposition.plots);
});

test("groups can choose different models without mixing factor and offset columns", () => {
  const rows = [];
  for (let i = 0; i < 48; i++) {
    const level = 30 + i * 3, wave = [0, .3, 0, -.3][i % 4];
    if (i < 4) rows.push(["短", i, level]);
    rows.push(["固定", i, level + 20 * wave], ["比例", i, level * (1 + wave)]);
  }
  const result = runTime({ columns: ["类别", "时间", "读数"], rows },
    { groupIndex: 0, timeIndex: 1, valueIndex: 2, period: 4, decomposition: "auto" });
  assert.equal(result.decomposition.method, "mixed");
  assert.match(result.decomposition.error, /1 个分组/);
  assert.deepEqual(result.groupPlots.map(g => g.decomposition.method), [null, "additive", "multiplicative"]);
  const column = name => result.table.columns.indexOf(name);
  for (const row of result.table.rows) {
    assert.equal(row.length, result.table.columns.length);
    assert.equal(row[column("类别")], row[0]);
    assert.equal(row[column("季节因子")] != null, row[0] === "比例");
    assert.equal(row[column("季节项")] != null, row[0] === "固定");
    assert.equal(row[column("分解方式")], ({ 短: null, 固定: "加性分解", 比例: "乘性分解" })[row[0]]);
  }
  const choices = result.evidence.tables.find(t => t.title === "各组分解选择");
  assert.match(choices.rows[2][2], /推荐乘性分解/);
  assert.ok(result.evidence.plots.some(p => p.title === "比例 · 季节因子"));
});

test("turning off decomposition excludes components even with a retained period", () => {
  const table = { columns: ["t", "读数"], rows: [[0, 2], [1, 3], [2, 2], [3, 3]] };
  const result = runTime(table, { timeIndex: 0, valueIndex: 1, decomposition: "none", period: 2 });
  assert.equal(result.decomposition, null);
  assert.equal(result.config.period, 0);
  assert.equal(result.table.columns.includes("季节项"), false);
  assert.equal(result.evidence.plots.length, 1);
});

test("a decomposition request provides correction guidance for short, gapped, and incomplete data", () => {
  const settings = { timeIndex: 0, valueIndex: 1, decomposition: "additive", period: 2 };
  const run = rows => runTime({ columns: ["t", "读数"], rows }, settings);
  const short = run([[0, 2], [1, 3], [2, 2]]);
  const gapped = run([[0, 2], [1, 3], [4, 2], [5, 3]]);
  const incomplete = run([[0, 2], [1, null], [2, 2], [3, 3]]);
  assert.match(short.decomposition.error, /至少 4 点.*减小周期点数或增加观测/);
  assert.match(gapped.decomposition.error, /采样间隔不一致.*重采样间隔/);
  assert.match(incomplete.decomposition.error, /仍有缺失.*线性插值.*中位数填充/);
  for (const result of [short, gapped, incomplete]) {
    assert.deepEqual(result.decomposition.plots, []);
    assert.equal(result.table.columns.includes("趋势项"), false);
    assert.ok(result.table.rows.length > 0);
  }
});

test("the station examples produce fourteen daily cycles after grid alignment and interpolation", async () => {
  require("../dist/dataset-examples.js");
  const stations = await globalThis.DataBeautyExamples.create("time");
  for (const [{ table }, expectedFills] of [[stations[0], 23], [stations[1], 42]]) {
    const result = runTime(table, { timeIndex: 0, valueIndex: 1, decomposition: "additive", period: 48,
      interval: 1800, anchor: "zero", imputation: "linear" });
    assert.equal(result.decomposition.error, null);
    assert.equal(result.table.rows.length, 672);
    assert.equal(result.table.rows[0][6], Date.parse("2026-10-03T00:00:00Z") / 1000);
    assert.equal(result.table.rows.at(-1)[0] - result.table.rows[0][0], 671 * 1800);
    assert.equal(result.table.rows.reduce((count, row) => count + row[5], 0), expectedFills);
    const [trend, seasonal, residual] = ["趋势项", "季节项", "残差项"].map(name => result.table.columns.indexOf(name));
    assert.equal(result.table.rows.filter(row => Number.isFinite(row[trend])).length, 624);
    assert.ok(result.table.rows.every(row => row[trend] === null || Math.abs(row[2] - row[trend] - row[seasonal] - row[residual]) < 1e-9));
  }
});
