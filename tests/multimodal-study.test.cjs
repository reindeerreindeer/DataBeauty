const test = require("node:test");
const assert = require("node:assert/strict");
const Study = require("../dist/multimodal-study.js");


const cols = ["sample_id", "image_f1", "image_f2", "audio_f1", "audio_f2", "text_f1", "text_f2"];
const input = (rows, columns = cols, assets = []) => ({ name: "private-patient", table: { columns, rows }, assets });
const opts = { a: "image", b: "audio", c: "text", space: "shared", weights: [2, 1, 1], k: 2, tolerance: .4 };
const run = (dataset, cfg = {}) => Study.analyze(dataset, { ...opts, ...cfg });

test("co-observation, usable pairs and missing combinations have different denominators", () => {
  const d = input([
    ["a", 1, 1, 1, 1, 2, 2, 1, 1],
    ["b", 1, 1, "", "", "", "", 1, ""],
    ["c", 1, 1, 1, 1, "", "", 1, 3],
    ["d", 1, 1, 1, 1, 2, 2, 4, 4],
    ["d", 1, 1, 1, 1, 2, 2, 5, 5],
    ["", 1, 1, 1, 1, 2, 2, 6, 6],
    ["f", 1, 1, 1, 1, 2, 2, 7, ""]
  ], [...cols, "image_time", "audio_time"]);
  const { coverage } = run(d, { pairQuality: "require-time" });
  const pair = coverage.pairs.find(x => x.a === "image" && x.b === "audio");
  assert.deepEqual([pair.co, pair.usable, pair.rate], [6, 1, 1 / 6]);
  assert.equal(pair.reasons["重复样本键"], 2);
  assert.equal(pair.reasons["样本键为空"], 1);
  assert.equal(pair.reasons["配对时间超差"], 1);
  assert.equal(pair.reasons["配对时标不全"], 1);
  assert.equal(coverage.patterns.find(x => x.missing.length === 2).count, 1);
  assert.equal(coverage.patterns.reduce((s, x) => s + x.count, 0), 7);
  assert.equal(run(d, { offsets: { audio: -2 } }).coverage.selected.reviews.find(x => x.row === 1).reasons[0], "配对时间超差");
});

test("file reuse and ambiguous basename matches do not become evaluation examples", () => {
  const d = input([
    ["a", 1, 1, 1, 1, 2, 2, "r.png"],
    ["b", 1, 1, 1, 1, 2, 2, "r.png"],
    ["c", 1, 1, 1, 1, 2, 2, "m.png"]
  ], [...cols, "image_path"], ["r.png", "left/m.png", "right/m.png"].map(sourcePath => ({ type: "image", sourcePath })));
  const s = run(d);
  assert.equal(s.coverage.selected.usable, 0);
  assert.equal(s.coverage.selected.reasons["重复使用同一文件"], 2);
  assert.equal(s.coverage.selected.reasons["文件引用未解析"], 1);
  assert.equal(s.fusion.count, 0);
});

test("shared-space retrieval shows the better candidate and treats a first-place tie conservatively", () => {
  const d = input([
    ["secret1", 1, 0, 0, 1, 1, 0],
    ["secret2", 0, 1, 1, 0, 0, 1],
    ["secret3", -1, -1, -1, -1, -1, -1],
    ["secret4", -1, -1, -1, -1, -1, -1],
    ["secret5", 0, 0, 1, 0, 0, 1]
  ]);
  const r = run(d).retrieval;
  assert.deepEqual([r.n, r.top1, r.topK, r.tied, r.suspected], [4, 0, 4, 2, 2]);
  assert.deepEqual([r.rows[0].row, r.rows[0].bestRow, r.rows[0].score, r.rows[0].bestScore], [1, 2, 0, 1]);
  assert.deepEqual([r.rows[2].rankMin, r.rows[2].rankMax, r.rows[2].bestRow], [1, 2, null]);
  assert.deepEqual(r.rows[0].candidates.map(x => x.row), [2, 1]);
  assert.deepEqual(r.rows[2].candidates.map(x => [x.rankMin, x.rankMax]), [[1,2],[1,2]]);
  assert.equal(r.skipped, 1);
  assert.equal(run(d, { k: 9 }).retrieval.k, 4);
  assert.doesNotMatch(JSON.stringify(run(d)), /secret|private-patient/);
  const report = Study.evidence(run(d));
  assert.match(report.assessments[0].evidence, /2 \/ 4.*第 1、2 行/);
  assert.match(report.assessments[0].action, /原配/);
  assert.doesNotMatch(JSON.stringify(report), /secret|private-patient/);
});

test("declared label and post-event columns never enter auto-selected study features", () => {
  const d = input(Array.from({length: 10}, (_, i) => [String(i), i+1, 1, 2*i+1, 1, 0, 1, i%2, i+100, 5]),
    [...cols,"image_label","audio_future_result","text_事后评分"]);
  const s = run(d);
  assert.deepEqual(s.config.features.image, [1,2]);
  assert.deepEqual(s.config.features.audio, [3,4]);
  assert.deepEqual(s.config.features.text, [5,6]);
  assert.equal(s.fusion.width, 2);
  assert.throws(() => run(d, {features:{image:[1,7]}}), /标签|事后/);
});

test("training-only preprocessing, attention and RBF share a chronological holdout and ignore unknown availability", () => {
  const data = Array.from({length: 10}, (_, i) => ["case"+i, i+1, 1, 2*i+1, -i, 3, 4, i === 7 ? 6 : i, i === 7 ? 6 : i]);
  data.push(["unknown", 7, 1, 1000, 2000, 3, 4, "", 90]);
  const chronological = rows => run(input(rows, [...cols, "image_time_s", "audio_time_s"]), { space: "learned" });
  const a = chronological(data.reverse());
  const { comparison: c, retrieval: r } = a;
  assert.equal(c.timed, true);
  assert.deepEqual(c.trainRows, [11, 10, 9, 8, 7, 6]);
  assert.deepEqual(c.testRows, [4, 5, 3, 2]);
  assert.equal(c.missingTime, 1);
  assert.deepEqual(c.methods.map(x => x.key), ["mean", "ridge", "rbf", "attention"]);
  assert.ok(c.methods.every(x => x.count === 4 && Number.isFinite(x.mae) && Number.isFinite(x.rmse)));
  assert.ok(c.methods[1].mae < c.methods[0].mae);
  assert.equal(r.n, 4);
  assert.deepEqual(r.rows.map(x => x.row), c.testRows);
  const mutated = data.map((row, i) => c.testRows.includes(i+1) ? [...row.slice(0, 3), 9999, -9999, ...row.slice(5)] : row);
  const b = chronological(mutated).comparison;
  assert.deepEqual(c.methods.map(x => x.predictedMean), b.methods.map(x => x.predictedMean));
  assert.ok(b.methods.every(x => x.mae > 9000));
});

test("no time boundary, shared input columns and undersized sets report actionable limits", () => {
  const rows = Array.from({length: 8}, (_, i) => [String(i), i+1, 2, 3, 4, 5, 6, 2, 2]);
  assert.match(run(input(rows, [...cols, "image_time", "audio_time"])).comparison.error, /时间/);
  const shared = run(input(rows), { features: { image: [1, 2], audio: [1, 3] } });
  assert.match(shared.retrieval.error, /同一列/);
  assert.match(shared.comparison.error, /同一列/);
  assert.match(shared.fusion.error, /同一列/);
  const small = run(input(rows.slice(0, 1)));
  assert.match(small.retrieval.error, /至少/);
  assert.match(small.comparison.error, /至少/);
  const zero = run(input(rows)).comparison;
  assert.equal(zero.methods[0].mae, 0);
  assert.equal(zero.methods[1].improvement, null);
});

test("three-way fusion reweights genuine absences, preserves masks and supports unaligned spaces", () => {
  const d = input([
    ["private-id", 2, 4, 6, 8, 10, 12],
    ["row-two", 2, 4, "", "", 5, 7],
    ["row-three", "", "", "", "", 8, 9],
  ]);
  const f = run(d).fusion;
  assert.deepEqual(f.rows[0].vector, [5, 7]);
  assert.deepEqual(f.rows[1].vector, [3, 5]);
  assert.deepEqual(f.rows[1].weights, [2/3, 0, 1/3]);
  assert.deepEqual(f.rows[1].mask, [1, 0, 1]);
  assert.equal(f.rows[2].vector, null);
  assert.equal(run(d, { minSources: 3 }).fusion.count, 1);
  const concat = run(d, { space: "learned" }).fusion;
  assert.equal(concat.width, 6);
  assert.deepEqual(concat.rows[1].vector.slice(2,4), [0,0]);
  const table = Study.fusionTable(f);
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[2][table.columns.indexOf("fused_1")], "");
  assert.doesNotMatch(JSON.stringify(table), /private-id|row-two/);
  assert.throws(() => run(d, { weights: [0, 0, 0] }), /权重/);
});

test("report evidence and run metadata include all outcomes and never echo prompts, paths or source names", () => {
  const rows = Array.from({length: 12}, (_, i) => ["private-"+i, i+1, 2, i+1, 2, 5, 6, "private-caption"]);
  const result = run(input(rows, [...cols, "text_caption"]), { prompt: "private-prompt" });
  const proof = Study.evidence(result), history = Study.runRecord(result);
  assert.ok(proof.tables.length >= 3 && proof.plots[0].values.every(Number.isFinite));
  assert.match(proof.findings.join(" "), /Top 1/);
  assert.ok(Object.values(history.metrics).includes(12));
  assert.doesNotMatch(JSON.stringify({ proof, history, result }), /private-|patient/);
});

test("retrieval and model fits bound work deterministically while reporting complete coverage", () => {
  const d = input(Array.from({length: 2300}, (_, i) => [String(i), i+1, 1, i+1, 1, 1, 2]));
  const s = run(d);
  assert.equal(s.coverage.total, 2300);
  assert.ok(s.retrieval.n < s.retrieval.eligible && s.retrieval.n <= 512);
  assert.deepEqual([s.retrieval.rows[0].row, s.retrieval.rows.at(-1).row], [1, 2300]);
  assert.ok(s.comparison.trainRows.length < s.comparison.trainTotal);
  assert.ok(s.comparison.testRows.length < s.comparison.testTotal);
  assert.equal(s.fusion.count, 2300);
});


test("cross-table joins preserve original source and target flags even when aliases make sample IDs unique", () => {
  const rows = [
    ["p1",1,2,2,3,5,6,1,2,"目标被复用"], ["p2",2,3,2,3,2,3,1,2,"目标被复用"],
    ["p3",3,4,4,5,2,3,2,1,"来源重复键"], ["p4",4,5,5,6,3,4,3,1,""],
    ["p5",5,6,5,6,3,4,4,1,""], ["p6",6,7,5,6,3,4,5,1,""], ["p7",7,8,5,6,3,4,6,1,""]
  ].map(row => [...row, "", ""]);
  const d = input(rows, [...cols,"target_row","target_use_count","review_reason","image_time_s","audio_time_s"]);
  d.assets.push({type:"table", table:d.table, pairedSources:["left","right"]});
  const s = run(d);
  assert.equal(s.coverage.selected.usable, 4);
  assert.equal(s.coverage.selected.reasons["跨表目标行被复用"], 2);
  assert.equal(s.coverage.selected.reasons["跨表原始键重复或为空"], 1);
  assert.deepEqual(s.comparison.trainRows, [4,5,6]);
  assert.deepEqual(s.comparison.testRows, [7]);
  assert.equal(s.comparison.timed, false);
});

test("an entirely blank third modality stays in coverage and never turns a zero denominator into 0%", () => {
  const s = run(input([["a",1,1,2,2,"",""],["b",3,4,5,6,"",""]]));
  assert.equal(s.coverage.modalities.find(m => m.type === "text")?.observed, 0);
  assert.equal(s.coverage.pairs.find(p => p.b === "text")?.rate, null);
  assert.deepEqual(s.coverage.patterns, [{missing:["text"], count:2}]);
  assert.match(s.fusion.error, /三路/);
});
