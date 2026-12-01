const assert = require("node:assert/strict");
const test = require("node:test");
const { applyRecipe, profileColumn } = require("../dist/table-tools.js");

test("quality details count numeric sentinels as missing and keep NA as a text category", () => {
  const table = {
    columns: ["数量", "区域"],
    rows: [["0", "NA"], ["NA", "华南"], ["n/a", "NA"], ["  ", " "]],
  };
  const number = profileColumn(table, 0);
  assert.equal(number.type, "number");
  assert.equal(number.missing, 3);
  assert.equal(number.unique, 1);
  assert.equal(number.median, 0);
  const region = profileColumn(table, 1);
  assert.equal(region.type, "text");
  assert.equal(region.missing, 1);
  assert.equal(region.unique, 2);
  assert.deepEqual(region.topValues, [{ value: "NA", count: 2 }, { value: "华南", count: 1 }]);
});

test("normalization is limited to the selected column and deduplication is exact and ordered", () => {
  const table = Object.freeze({
    columns: Object.freeze(["名称", "标识", "备注"]),
    rows: Object.freeze([
      Object.freeze([" e\u0301 ", "010", "  <img src=x>  "]),
      Object.freeze(["é", "010", "  <img src=x>  "]),
      Object.freeze(["①", "10", "=1+2"]),
      Object.freeze(["1,2", "3", ""]),
      Object.freeze(["1", "2,3", ""]),
    ]),
  });
  const result = applyRecipe(table, [
    { operation: "normalize", column: 0 },
    { operation: "dedupe" },
  ]);
  assert.equal(result.error, null);
  assert.deepEqual(result.table.rows, [
    ["é", "010", "  <img src=x>  "], ["①", "10", "=1+2"], ["1,2", "3", ""], ["1", "2,3", ""],
  ]);
  assert.deepEqual(result.steps.map(step => [step.rowsBefore, step.rowsAfter, step.changedCells]), [[5, 5, 1], [5, 4, 0]]);
  assert.notEqual(result.table.columns, table.columns);
  assert.notEqual(result.table.rows[1], table.rows[2]);
  assert.equal(table.rows[0][0], " e\u0301 ");
});

test("a median is learned from the current preview and fills only missing numeric values", () => {
  const table = {
    columns: ["数量", "状态"],
    rows: [["0", "保留"], [" 2 ", "保留"], ["99", "排除"], ["NA", "保留"], ["", "保留"], ["n/a", "排除"]],
  };
  const result = applyRecipe(table, [
    { operation: "filter", column: 1, comparator: "equals", value: "保留" },
    { operation: "fill", column: 0, method: "median" },
  ]);
  assert.deepEqual(result.table.rows, [["0", "保留"], [" 2 ", "保留"], ["1", "保留"], ["1", "保留"]]);
  assert.equal(result.steps[1].changedCells, 2);
  assert.equal(table.rows[3][0], "NA");
});

test("mode ties use first appearance and text semantics survive filtering", () => {
  const table = {
    columns: ["区域", "状态"],
    rows: [["NA", "待核"], ["0", "待核"], ["华北", "取消"], ["", "待核"], ["\t", "待核"]],
  };
  const result = applyRecipe(table, [
    { operation: "filter", column: 1, comparator: "contains", value: "核" },
    { operation: "fill", column: 0, method: "mode" },
  ]);
  assert.deepEqual(result.table.rows, [["NA", "待核"], ["0", "待核"], ["NA", "待核"], ["NA", "待核"]]);
  assert.equal(result.steps[1].changedCells, 2);
});

test("constant filling and dropping distinguish blanks, numeric sentinels, and literal text", () => {
  const table = {
    columns: ["数量", "区域"],
    rows: [["0", "NA"], ["<NA>", "华南"], ["null", "  "], ["3", ""], ["NA", "NA"]],
  };
  const result = applyRecipe(table, [
    { operation: "drop", column: 1 },
    { operation: "fill", column: 0, method: "constant", value: "0" },
  ]);
  assert.deepEqual(result.table.rows, [["0", "NA"], ["0", "华南"], ["0", "NA"]]);
  assert.equal(result.steps[1].changedCells, 2);
  const withoutMissing = applyRecipe(table, [{ operation: "drop", column: 0 }]);
  assert.deepEqual(withoutMissing.table.rows, [["0", "NA"], ["3", ""]]);
});

test("inequalities ignore non-numeric values and allow a preview with no remaining rows", () => {
  const table = {
    columns: ["值"],
    rows: [["-1"], ["0"], ["0.5"], ["-0"], ["NA"], [" "], ["信息"]],
  };
  const selected = comparator => applyRecipe(table, [
    { operation: "filter", column: 0, comparator, value: "0" },
  ]).table.rows;
  assert.deepEqual(selected("gt"), [["0.5"]]);
  assert.deepEqual(selected("gte"), [["0"], ["0.5"], ["-0"]]);
  assert.deepEqual(selected("lt"), [["-1"]]);
  assert.deepEqual(selected("lte"), [["-1"], ["0"], ["-0"]]);
  const empty = applyRecipe(table, [
    { operation: "filter", column: 0, comparator: "equals", value: "无匹配" },
    { operation: "fill", column: 0, method: "mode" },
  ]);
  assert.equal(empty.error, null);
  assert.deepEqual(empty.table, { columns: ["值"], rows: [] });
});

test("invalid rules report their position and return the last valid preview", () => {
  const table = { columns: ["值"], rows: [["2"], ["2"], ["NA"]] };
  const result = applyRecipe(table, [
    { operation: "dedupe" },
    { operation: "filter", column: 0, comparator: "gt", value: "NA" },
    { operation: "drop", column: 0 },
  ]);
  assert.deepEqual(result.table.rows, [["2"], ["NA"]]);
  assert.equal(result.steps.length, 1);
  assert.equal(result.error.index, 1);
  assert.match(result.error.message, /有效数字/);
  const invalidFill = applyRecipe(table, [{ operation: "fill", column: 0, method: "constant", value: "NA" }]);
  assert.equal(invalidFill.error.index, 0);
  assert.match(invalidFill.error.message, /有效数字/);
});
