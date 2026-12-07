const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../dist/core.js");
const tabular = require("../dist/dataset-tabular.js");
const flow = require("../dist/workflow.js");

function dataset(table, family = "table") {
  return { family, table, assets: [{ type: "table", table, profile: core.profileTable(table) }] };
}

test("Guidance uses the real denominator, typed NA and one-based data row numbers", () => {
  const table = { columns: ["站点", "温度"], rows: [["NA", 2], ["上海", "NA"], ["深圳", ""], ["NA", 6]] };
  const result = flow.guidance(dataset(table));
  assert.match(result.title, /温度.*2 \/ 4.*50/);
  assert.match(result.basis, /2、3/);
  assert.deepEqual(result.plan, { operation: "impute", column: 1, method: "median" });
  assert.equal(table.rows[1][1], "NA");
});

test("A blank or categorical field with no evidence for numeric filling leads to a non-destructive check", () => {
  const table = { columns: ["数量", "备注"], rows: [[5, ""], [8, ""]] };
  assert.equal(flow.guidance(dataset(table)).plan.operation, "validate");
  assert.doesNotMatch(flow.guidance(dataset({ columns: ["编号"], rows: [] })).title, /NaN|Infinity|0%/);
  const indexed = flow.guidance({ family: "table", assets: [{ indexed: { summary: { rowCount: 2080000, missingCells: 30 } } }] });
  assert.match(indexed.title, /2,080,000/);
});

test("A time check does not silently merge different devices or mistake a row number for a timestamp", () => {
  const table = { columns: ["日期", "实测"], rows: [["2026-01-01", 1], ["2026-01-01", 2], ["2026-01-03", 3]] };
  const advice = flow.guidance(dataset(table, "time"));
  assert.match(advice.title, /重复.*1/);
  assert.match(advice.basis, /分组/);
  assert.match(flow.guidance(dataset({ columns: ["x"], rows: [[1], [2]] }, "time")).title, /时间字段/);
});

test("File-level guidance measures media metadata only and avoids claiming a semantic match", () => {
  const image = flow.guidance({ family: "image", assets: [{ info: { width: 5, height: 6 } }, { info: { width: 6, height: 6 } }] });
  assert.match(image.title, /2 种尺寸/);
  const mm = { columns: ["sample_id", "image_f1", "audio_f1"], rows: [["A", .4, 2], ["B", 4, ""]] };
  const summary = flow.guidance(dataset(mm, "multimodal"));
  assert.match(summary.title, /2.*模态/);
  assert.match(summary.basis, /同一.*空间/);
});

test("An audit counts edits once per affected row, preserving row references and prior outputs", () => {
  const table = { columns: ["v", "w"], rows: [[7, 1], ["", ""], [5, "NA"], [0, 3]] };
  const filled = tabular.runTable(table, { operation: "impute", method: "median", columns: [0, 1], indicators: true });
  assert.equal(filled.audit.changedRows, 2);
  assert.equal(filled.audit.changedCells, 3);
  assert.deepEqual(filled.audit.examples.map(row => row[0]), [2, 2, 3]);
  assert.equal(filled.audit.added, 2);
  assert.ok(filled.evidence.tables.some(item => item.title?.includes("变更")));
  assert.equal(table.rows[1][0], "");
  const dropped = tabular.runTable(table, { operation: "impute", method: "drop", columns: [0, 1] });
  assert.equal(dropped.audit.positional, false);
  assert.deepEqual(dropped.audit.examples, []);
  assert.equal(dropped.audit.removedRows, 2);
});

test("Audits keep only bounded examples, distinguish numeric zero, and never align resampled rows by position", () => {
  const table = { columns: ["z"], rows: Array.from({ length: 400 }, (_, i) => [i % 2 ? 0 : ""]) };
  const filled = tabular.runTable(table, { operation: "impute", method: "median", columns: [0] });
  assert.equal(filled.audit.changedCells, 200);
  assert.equal(filled.audit.examples.length, 12);
  assert.equal(filled.audit.examples[0][3], 0);
  const duplicate = tabular.runTable(table, { operation: "dedupe" });
  assert.equal(duplicate.audit.positional, false);
  assert.equal(duplicate.audit.removedRows, 398);
});

test("Grouped amounts are already numeric for profiling and imputation, while inconsistent units stay in review", () => {
  const table = { columns: ["订单金额"], rows: [["1,940.03"], [""], [9], [75], ["2,800"]] };
  const result = flow.guidance(dataset(table));
  assert.deepEqual(result.plan, { operation: "impute", column: 0, method: "median" });
  assert.match(result.basis, /千分位.*1、5/);
  const converted = tabular.runTable(table, { ...result.plan, columns: [result.plan.column] });
  assert.equal(converted.table.rows[0][0], "1,940.03");
  assert.equal(converted.table.rows[1][0], (75 + 1940.03) / 2);
  table.rows.push(["4 kg"]);
  assert.equal(flow.guidance(dataset(table)).plan.operation, "validate");
  table.rows[5] = ["2%"];
  assert.equal(flow.guidance(dataset(table)).plan.operation, "validate");
});

test("The built-in order amount is a real number on every observed row and has the expected dashboard denominator", () => {
  require("../dist/dataset-examples.js");
  const { table } = globalThis.DataBeautyExamples.tableExample();
  const index = table.columns.indexOf("订单金额");
  const amount = table.rows.map(row => row[index]).filter(value => value !== "");
  assert.equal(amount.length, 509);
  assert.ok(amount.every(Number.isFinite));
  const stats = core.profileTable(table).columns[index];
  assert.equal(stats.type, "number");
  assert.equal(stats.missing, 41);
  assert.equal(flow.guidance(dataset(table)).plan.operation, "impute");
  assert.equal(require("../dist/dashboard.js").summarizeTable(table, { metric: index, aggregation: "sum" }).coverage.valid, 509);
});

test("Numeric parsing agrees in ordinary CSV, charts, normalization and the indexing worker without changing raw cells", async () => {
  const input = 'id,订单金额\nA,"1,710.29"\nB,"-1,001.25"\nC,20.96\nD,';
  const table = core.parseDelimited(input);
  assert.equal(core.toNumber(" +12,345,678.90 "), 12345678.9);
  for (const invalid of ["1,2", "12,34.56", "1.234,56", "1,000kg", "4%", "1,234,5", "4, 500", "00,045", "0,020", "1,000.2.3"]) {
    assert.equal(core.toNumber(invalid), null, invalid);
  }
  const profile = core.profileTable(table).columns[1];
  assert.equal(profile.type, "number");
  assert.equal(profile.groupedNumbers, 2);
  assert.equal(profile.median, 20.96);
  const scaled = tabular.runTable(table, { operation: "scale", method: "minmax", columns: [1] });
  assert.equal(scaled.table.rows[0][1], 1);
  assert.equal(scaled.table.rows[1][1], 0);
  const summary = require("../dist/dashboard.js").summarizeTable(table, { metric: 1, aggregation: "sum" });
  assert.equal(summary.value, 730);
  const worker = require("../dist/indexed-table.js").createEngine();
  const source = await worker.index({ file: new Blob([input]), name: "orders.csv" });
  assert.equal(source.summary.columns[1].numericCount, 3);
  assert.equal(source.summary.columns[1].max, 1710.29);
  assert.equal(table.rows[0][1], "1,710.29");
});

test("The imputation audit measures the observed and resulting distributions separately", () => {
  const table = { columns: ["a"], rows: [[1], [3], [8], [null]] };
  const result = tabular.runTable(table, { operation: "impute", method: "median", columns: [0] });
  const row = result.evidence.tables.find(t => t.title?.includes("分布复核")).rows[0];
  assert.deepEqual(row.slice(0, 5), ["a", 3, 4, 4, 3.75]);
  assert.ok(row[5] > row[6]);
  assert.ok(result.evidence.assessments[0].check.includes("遮蔽"));
});
