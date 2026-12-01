const test = require("node:test");
const assert = require("node:assert/strict");
const { prepareText, textCleanedTable, processPixels } = require("../dist/dataset-text-image.js");

test("requesting a neural run requires its weights and cannot silently yield rule output", () => {
  assert.throws(() => prepareText([{ text: "很好", source: "a.txt", row: 1 }], { sentimentEngine: "neural" }), /权重/);
  assert.throws(() => processPixels(new Uint8ClampedArray([60, 70, 80, 255]), 1, 1, { denoise: "neural" }), /权重/);
});

test("local learned sentiment reaches retained records and CSV with all three scores and abstentions", async () => {
  const runtime = require("../dist/local-inference.js");
  const model = await runtime.load("sentiment");
  const reviews = ["这次的服务真让人满意，体验很愉快。", "太糟糕了，我非常失望。", "I loved the excellent service.",
    "I hated this awful experience.", "The package contains two items.", "氙氪镧"
  ].map((text, index) => ({ text, source: "feedback.txt", row: index + 1 }));
  const result = prepareText(reviews, { sentimentEngine: "neural" }, model);
  assert.deepEqual(result.documents.map(({ sentiment }) => sentiment.label), ["正向", "负向", "正向", "负向", "中性", "证据不足"]);
  const csv = textCleanedTable(result);
  for (const name of ["正向分值", "中性分值", "负向分值"]) assert.ok(csv.columns.includes(name));
  for (const [index, { sentiment }] of result.documents.slice(0, 5).entries()) {
    assert.ok(Math.abs(sentiment.scores.reduce((a, b) => a + b, 0) - 1) < 1e-6);
    assert.equal(csv.rows[index][csv.columns.indexOf("正向分值")], sentiment.scores[0]);
  }
  assert.ok(!csv.columns.includes("识别线索数"));
  assert.equal(csv.rows[5][csv.columns.indexOf("模型判定说明")], "词表未覆盖输入");
  assert.equal(model.classify("excellent ".repeat(300)).truncated, true);
});

test("learned denoising improves a noisy flat field, preserves alpha and isolates transparent neighbours", async () => {
  const runtime = require("../dist/local-inference.js");
  const model = await runtime.load("denoise");
  const field = Uint8ClampedArray.from([116, 132, 118, 138, 105, 128, 119, 133, 110].flatMap(value => [value, value, value, 255]));
  const enhanced = processPixels(field, 3, 3, { denoise: "neural" }, undefined, model);
  const error = values => values.reduce((sum, value, i) => i % 4 === 3 ? sum : sum + (value - 122) ** 2, 0);
  assert.ok(error(enhanced) < error(field));
  assert.notDeepEqual(enhanced, field);
  const edges = new Uint8ClampedArray([225, 3, 160, 0, 40, 80, 110, 172, 40, 80, 110, 255]);
  assert.deepEqual(processPixels(edges, 3, 1, { denoise: "neural" }, undefined, model), edges);
  assert.deepEqual(processPixels(field, 3, 3, { denoise: "none" }), field);
});
