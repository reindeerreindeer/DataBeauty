const test = require("node:test");
const assert = require("node:assert/strict");
const Runs = require("../dist/run-history.js");
const Project = require("../dist/project.js");
const MM = require("../dist/dataset-multimodal.js");
const AV = require("../dist/dataset-av.js");
const Explorer = require("../dist/dashboard-explorer.js");

test("saved runs compare ordered parameters, fingerprints and actual numeric results after a JSON round trip", async () => {
  const source = { name: "review.csv", method: "file-sha256-chunks", fingerprint: "ab".repeat(32) };
  const first = { title: "填充", kind: "table", assets: [{}], at: new Date().toISOString(),
    settings: { operation: "impute", targets: [0], mode: "mean" }, metrics: {}, table: { columns: ["读数"], rows: [[2], [4], [""]] } };
  const save = (candidate, name) => Runs.snapshot(candidate, name, async () => source, Project.digestTable);
  const a = await save(first, "基准"), b = await save({ ...first, settings: { mode: "median", targets: [0], operation: "impute" },
    table: { columns: ["读数"], rows: [[2], [4], [3]] } }, "对照");
  const [old, next] = Runs.unpack(JSON.parse(JSON.stringify(Runs.pack([a, b]))));
  const diff = Runs.compare(old, next);
  assert.equal(diff.sameSources, true);
  assert.equal(diff.sameOperation, true);
  assert.equal(diff.outputMatch, false);
  assert.deepEqual(diff.settings.map(row => row.field), ["mode"]);
  assert.equal(diff.metrics.find(row => row.field === "输出空白单元格").delta, -1);
  assert.equal(diff.metrics.find(row => row.field.endsWith("有效数")).delta, 1);
  assert.equal(Runs.compare(a, { ...a, sources: [{ ...source, name: "renamed.csv" }] }).sameSources, true);
  assert.equal(Runs.compare(a, { ...a, sources: [{ ...source, selection: "另一个工作表" }] }).sameSources, false);
  assert.equal(Runs.compare(a, await save({ ...first, inputTable: first.table }, "衍生输入")).sameSources, false);
  assert.throws(() => Runs.unpack({ format: "databeauty.runs", version: 1, records: [{ ...a, sources: [] }] }), /指纹/);
  assert.doesNotMatch(JSON.stringify(a), /"rows":\[/);
});

test("radial features recover a curved cross-modal relation on unseen pairs and use only training targets", () => {
  const table = { columns: ["sample_id", "image_f1", "audio_f1"], rows: Array.from({ length: 90 }, (_, i) => {
    const x = ((i * 37) % 89 - 44) / 10;
    return ["pair" + i, x, x * x];
  }) };
  table.rows.push(["missing", 2.35, ""]);
  const options = { a: "image", b: "audio", strategy: "rbf", pair: "manifest", semantic: "lexical", privacy: "alias", centers: 14, bandwidth: .45 };
  const analyze = t => MM.analyze({ name: "curve", assets: [], table: t }, options);
  const result = analyze(table);
  assert.ok(result.alignment.maes[0] < .15, JSON.stringify(result.alignment));
  assert.ok(result.alignment.maes[0] < result.alignment.linearMaes[0] / 10);
  assert.ok(Math.abs(result.rows.at(-1).inference[0] - 2.35 ** 2) < .1);
  assert.equal(result.rows.at(-1).mask[3], 0);
  const changed = { ...table, rows: table.rows.map((row, i) => i >= result.alignment.trainCount && i < 90 ? [row[0], row[1], 1000] : row) };
  assert.deepEqual(analyze(changed).rows.at(-1).inference, result.rows.at(-1).inference);
  assert.deepEqual(MM.exportManifest(result, options, "curve").evaluation.linear_baseline_mae, result.alignment.linearMaes);
  assert.match(MM.analyze({ name: "bad", assets: [], table }, { ...options, centers: 8.5 }).alignment.error, /整数/);
});

test("scan indexing preserves batch boundaries, the final sample and every CSV row above the old video limit", async () => {
  const plan = AV.scenePlan(0, 40, .05);
  assert.equal(plan.count, 800);
  const frames = Array.from({ length: 800 }, (_, i) => ({ time: i / 20, luminance: .1, difference: i === 32 ? .75 : 0 }));
  const white = Uint8ClampedArray.of(255, 255, 255, 255), black = Uint8ClampedArray.of(0, 0, 0, 255);
  assert.equal(AV.metricBatch([white], [1.6], black)[2], 1);
  const output = AV.sceneResult({ count: frames.length, at: i => frames[i], cuts: [1.6], step: .05 }, { start: 0, end: 40, offset: 2, threshold: .4 });
  assert.equal(output.rows.length, 50);
  assert.equal(output.index.page(32, 1)[0][4], "切点");
  assert.equal(output.index.page(799, 50)[0][1], 41.95);
  const csv = await output.index.csv().text();
  assert.equal(csv.split("\r\n").length, 801);
  assert.equal(Math.max(...output.plots[0].values), .75);
});

test("large time plots retain a one-point peak, dip, missing segment and original endpoints", () => {
  const rows = Array.from({ length: 103001 }, (_, i) => [i, i === 71111 ? 999 : i === 71112 ? -999 : i === 35555 ? "" : i % 10]);
  const chart = Explorer.buildChart(Explorer.selectRows(rows, ""), { type: "time", x: 0, y: 1, unit: "s" }, ["相对时间", "值"]);
  const vals = new Map(chart.playback.map(p => [p[2], p[1]]));
  assert.equal(vals.get(71112), 999);
  assert.equal(vals.get(71113), -999);
  assert.equal(vals.get(35556), null);
  assert.ok(vals.has(1) && vals.has(103001) && vals.size <= 50000);
});
