const test = require("node:test");
const assert = require("node:assert/strict");
const review = require("../dist/source-review.js");
const presets = require("../dist/workbench-presets.js");
const reports = require("../dist/reports.js");

function dataset(family, columns, rows) {
  const table = { columns, rows };
  return { family, id: "alpha", name: "example", table, assets: [{ table, type: "table", id: "alpha", name: "sample.csv" }] };
}

test("Multi-select orders row edits before independent analyses regardless of click order", () => {
  const picked = ["pca", "discretize", "scale", "correlation", "impute", "dedupe"].map(operation =>
    ({ name: operation, settings: { operation } }));
  const plan = presets.selectionPlan(picked);
  assert.deepEqual(plan.batch.map(e => e.name), ["dedupe", "impute", "scale", "correlation", "discretize", "pca"]);
  assert.equal(plan.chainLength, 3);
  assert.ok(presets.conflicts({operation: "impute"}, {operation: "impute", groupIndex: 1}));
  assert.ok(!presets.conflicts({operation: "impute", method: "median"}, {operation: "scale", method: "zscore"}));
  assert.equal(presets.selectionPlan(picked.slice(0, 2)).chainLength, 0);
});

test("All 13 manual table operations survive combination and column-changing results stay independent", () => {
  const names = ["validate", "dedupe", "coerce", "impute", "outliers", "balance", "scale", "geography",
    "encode", "correlation", "discretize", "pca", "select"];
  const plan = presets.selectionPlan(names.map(operation => ({ name: operation, settings: { operation } })));
  assert.deepEqual(plan.batch.slice(0, plan.chainLength).map(item => item.name),
    ["coerce", "validate", "dedupe", "impute", "outliers", "geography", "balance", "scale"]);
  assert.deepEqual(plan.batch.slice(plan.chainLength).map(item => item.name),
    ["correlation", "discretize", "encode", "pca", "select"]);
});

test("Compatible presets merge, while differing preprocessing choices are explicit alternatives", () => {
  const choices = family => presets.recommendations({family, assets: [{}]});
  const [cloud, topic, chunk] = choices("text");
  assert.ok(presets.conflicts(cloud.settings, topic.settings));
  assert.ok(!presets.conflicts(chunk.settings, topic.settings));
  assert.equal(presets.selectionPlan([chunk]).settings.keywordWeight, "documents");
  assert.equal(presets.selectionPlan([topic, chunk]).settings.keywordWeight, "tfidf");
  assert.equal(presets.selectionPlan([cloud, chunk]).settings.dedupe, true);
  assert.equal(presets.selectionPlan(choices("image")).settings.segment, "dark");
  assert.equal(presets.selectionPlan(choices("audio")).batch.length, 3);
  assert.ok(presets.conflicts({duplicates: "keep"}, {imputation: "linear"}));
  assert.ok(presets.conflicts({bins: 24}, {bins: 12}));
});

test("Preprocessing diagnosis is read-only and differentiates partial from complete cases", async () => {
  const data = dataset("table", ["id", "金额", "运费"], [[11, 10, 1], [12, 20, null], [13, "", 3], [14, 90, 5]]);
  const before = JSON.stringify(data);
  const report = await reports.buildReport(data.assets, { rawReview: { dataset: data } });
  assert.equal(report.sections[1].heading, "预处理前分析 · 表格");
  assert.match(report.sections[1].assessments[0].evidence, /2 \/ 4/);
  assert.match(report.sections[1].findings.join(""), /额外排除 1 个/);
  const plans = presets.recommendations(data);
  assert.equal(plans[0].settings.column, 1);
  assert.ok(plans[0].settings.indicators);
  assert.ok(!plans.some(p => p.settings.columns?.includes(0)));
  assert.equal(JSON.stringify(data), before);
  const limited = await reports.buildReport(data.assets, { rawReview: { dataset: data },
    chapterSelection: new Map([[JSON.stringify(["original", ["table", data.id]]), ["tables"]]]) });
  assert.equal(limited.sections.length, 1);
  assert.doesNotMatch(JSON.stringify(limited.sections), /推荐预设|复核方法|额外排除/);
  const other = { ...data.assets[0], id: "other" };
  assert.ok(!reports.reportChapters([other], { rawReview: { dataset: data } }).some(c => c.kind === "original"));
});

test("Time review respects device boundaries and milliseconds, without assuming a daily period", async () => {
  const data = dataset("time", ["device", "timestamp_ms", "value"], [
    ["A", 0, 1], ["B", 0, 4], ["A", 1000, null], ["A", 2000, 3], ["A", 5000, 3],
    ["B", 1000, 5], ["B", 2000, 7], ["B", 3000, 4], ["B", 2000, 4],
  ]);
  const output = await review.analyze({ dataset: data, input: { groupIndex: 0, timeIndex: 1, valueIndex: 2, timeUnit: "ms" } });
  assert.deepEqual(output.tables[0].rows.map(r => r.slice(-4)), [[0, 0, "1", 2], [1, 1, "1", 0]]);
  assert.deepEqual(output.tables[1].rows, [[1, 4, 5, "3", 2]]);
  assert.match(output.assessments[0].evidence, /1 个不可用读数/);
  assert.ok(!presets.recommendations(data).some(p => p.settings.period));
});

test("Text report counts normalized repeats separately and avoids disclosing the raw message", async () => {
  const records = ["Ａ", "A", "A", "   ", "a@example.com", "bad\uFFFD"].map((text, i) => ({ row: i + 1, text }));
  const out = await review.analyze({ dataset: { family:"text", assets: [{type:"text"}] }, input: { records, column: "正文" } });
  assert.deepEqual(out.tables[0].rows.map(r => r[1]), [1,1,1,1,1,1]);
  assert.doesNotMatch(JSON.stringify(out), /a@example.com/);
  assert.match(out.paragraphs.join(""), /正文/);
});

test("Video audit names failed decodes and never treats a missing scan as zero black frames", async () => {
  const assets = [{ type:"video", info:{ duration: 1 } }, { type:"video", info:{ duration: 5 } }];
  const out = await review.analyze({ dataset: { family:"video", assets } }, {
    scanVideo(asset) { if (asset === assets[0]) throw Error("cannot decode"); return { frames:[{ time:2,black:true }] }; }
  });
  assert.equal(out.tables[0].rows[0][4], "未抽帧");
  assert.deepEqual(out.plots[0].values, [1]);
  assert.match(out.assessments[0].evidence, /1 \/ 2/);
});

test("Large index analysis works from the full summary and does not request any rows", async () => {
  const summary = { rowCount: 1000000, columns: [{ name:"x", missing:100, numericCount:999900, dateCount:0 }] };
  const data = { family:"table", assets:[{ indexed:{ summary } }] };
  const out = await review.analyze({ dataset: data });
  assert.deepEqual(out.plots[0].values, [100]);
  assert.deepEqual(presets.recommendations(data).map(p=>p.settings.bins), [12,24]);
});
