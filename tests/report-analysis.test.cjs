const test = require("node:test");
const assert = require("node:assert/strict");
const { buildReport, reportChapters, renderReportHtml } = require("../dist/reports.js");
const { createWord } = require("../dist/report-word.js");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");
const { inspectText } = require("../dist/media.js");
const { runRepairTrial } = require("../dist/quality-workbench.js");
const table = (id, columns, rows, extra = {}) => ({ id, name: id + ".csv", type: "table", table: { columns, rows }, ...extra });
const chapter = (report, name) => report.sections.find(s => s.heading === name);
const lookup = (section, name) => section.tables.find(t => t.caption === name);
const decisions = (report, name) => chapter(report, name).assessments || [];
const formats = async report => [renderReportHtml(report),
  strFromU8(unzipSync(new Uint8Array(await createWord(report).arrayBuffer()))["word/document.xml"])];

test("the report prioritizes an unestimable group and compares the real repair trial", async () => {
  const asset = table("stations", ["group", "temp"], Array.from({ length: 200 }, (_, i) => i < 180 ? ["A", i] : ["B", ""]));
  const evidence = runRepairTrial(asset, { mode: "category", groupIndex: 0, valueIndex: 1 }).evidence;
  const report = await buildReport([asset], { evidence: [{ ...evidence, stepId: "TRIAL-23" }] });
  const first = report.sections[0].overview?.items[0];
  assert.equal(first?.level, "block");
  assert.match(first.evidence, /20 \/ 20.+20 \/ 200.+90 个百分点/);
  assert.ok(decisions(report, asset.name)[0].check);
  const repair = decisions(report, evidence.title)[0];
  assert.equal(repair.level, "block");
  assert.match(repair.evidence, /20.+180 \/ 200/);
  for (const output of await formats(report)) {
    assert.match(output, /90 个百分点/);
    assert.match(output, /TRIAL-23/);
    assert.match(output, /可能解释/);
    assert.match(output, /复核标准/);
    assert.match(output, /整组|组内没有/);
  }
});

test("omitted findings and actions stay out of the overview and both downloads", async () => {
  const assets = [table("A", ["forbidden_field"], [[null], [null]]), table("B", ["readings"], [[null], [1]])];
  const chapters = reportChapters(assets);
  const selection = new Map([[chapters[0].key, ["overview"]], [chapters[2].key, ["findings"]]]);
  const report = await buildReport(assets, { chapterSelection: selection });
  assert.equal(report.sections.length, 2);
  const assessment = decisions(report, "B.csv")[0];
  assert.ok(assessment.evidence && assessment.impact && assessment.possible);
  assert.equal(assessment.action, undefined);
  assert.equal(assessment.check, undefined);
  for (const output of await formats(report)) {
    assert.match(output, /readings/);
    assert.doesNotMatch(output, /forbidden_field|A\.csv|复核标准|处理建议|字段质量/);
  }
});

test("before and after use actual denominators and selected lineage, leaving empty rates unavailable", async () => {
  const before = table("before", ["id", "y"], [[1, ""], [2, ""], [3, 7], [3, 7]]);
  const after = table("after", ["id", "y"], [[3, 7]], { derivedFrom: before.id });
  const report = await buildReport([before, after]);
  const delta = lookup(chapter(report, after.name), "处理前后对照");
  assert.deepEqual(delta?.rows[0].slice(1), ["4", "1", "−3"]);
  assert.deepEqual(delta.rows.find(row => row[0] === "缺失单元格率").slice(1), ["2 / 8（25%）", "0 / 2（0%）", "−25 个百分点"]);
  assert.match(decisions(report, after.name)[0].evidence, /1 \/ 4/);
  const alone = await buildReport([after], { allSources: [before, after] });
  assert.equal(lookup(chapter(alone, after.name), "处理前后对照"), undefined);
  const empty = await buildReport([before, { ...after, table: { ...after.table, rows: [] } }]);
  assert.deepEqual(lookup(chapter(empty, after.name), "处理前后对照").rows.find(row => row[0] === "缺失单元格率").slice(2), ["—", "—"]);
});

test("time checks separate invalid values, reversals and chronological gaps from mixed units", async () => {
  const good = table("times", ["timestamp_ms"], [[1000], [0], [1000], [2000], [9000], [""], ["bad"]]);
  const mixed = table("mixed", ["time"], [["2026-01-01"], [3]]);
  const report = await buildReport([good, mixed]);
  const checks = new Map(lookup(chapter(report, good.name), "时序完整性")?.rows);
  assert.equal(checks.get("相邻有效记录逆序"), "1 / 4（25%）");
  assert.equal(checks.get("超长间隔"), "1 / 3（33.33%）");
  assert.equal(checks.get("最长间隔"), "7 秒");
  assert.match(JSON.stringify(decisions(report, mixed.name)), /混用/);
  assert.equal(lookup(chapter(report, mixed.name), "时序完整性"), undefined);
});

test("cross-source coverage checks unique paths, incomplete pairs and separate folders", async () => {
  const media = (type, id, props = {}) => ({ type, name: id.split("/").at(-1), id, sourcePath: id, batchId: "x", info: { duration: 5, ...props } });
  const manifest = table("manifest", ["sample_id", "audio_path", "video_path"], [
    ["private-abc", "s/a.wav", "s/a.mp4"], ["private-def", "s/missing.wav", "x/b.mp4"], ["private-b", "", ""]],
    { batchId: "x" });
  const assets = [media("audio", "s/a.wav"), media("video", "s/a.mp4", { duration: 7 }), media("video", "x/b.mp4")];
  const report = await buildReport([manifest, ...assets]);
  const batch = chapter(report, "数据集 · 批次诊断");
  const coverage = lookup(batch, "模态观测覆盖");
  assert.deepEqual(coverage?.rows.map(row => row.slice(0, 4)), [["音频", 1, 3, 2], ["视频", 2, 3, 1]]);
  assert.match(JSON.stringify(batch.assessments), /未解析引用 1/);
  assert.match(JSON.stringify(batch), /时长差.+2 秒/);
  assert.doesNotMatch(JSON.stringify(report), /private-abc|private-def|private-b/);
  const other = await buildReport([media("audio", "one/a.wav"), media("video", "two/a.mp4")]);
  assert.match(JSON.stringify(other.sections[1].assessments), /0 \/ 2.+候选/);
  const duplicate = await buildReport([manifest, { ...manifest, id: "another", name: "other.csv" }, ...assets]);
  assert.equal(lookup(duplicate.sections[1], "模态观测覆盖"), undefined);
  assert.match(JSON.stringify(duplicate.sections[1].assessments), /2 份候选清单/);
});

test("cross-table checks count distinct non-empty identifiers and never disclose raw keys", async () => {
  const left = table("left", ["sample_id", "a"], [["p-secret", 1], ["p-secret", 2], ["q-secret", 4], ["", 0]], { batchId: "z" });
  const right = table("right", ["sample_id", "b"], [["p-secret", 2], ["r-secret", 8]], { batchId: "z" });
  const report = await buildReport([left, right]);
  const result = lookup(report.sections[1], "跨表样本键覆盖");
  assert.deepEqual(result?.rows[0].slice(2), [2, 2, 1, 1, 1]);
  assert.doesNotMatch(JSON.stringify(report), /p-secret|q-secret|r-secret/);
  assert.match(JSON.stringify(report.sections[1].assessments), /重复键/);
});

test("media checks distinguish decoded frames, sampled pixels, line numbers and unavailable scans", async () => {
  const text = "PRIVATE\nPRIVATE\n\ufffd\n";
  const assets = [{ id: "t", name: "a.txt", type: "text", text, info: inspectText(text) },
    { id: "a", name: "b.wav", type: "audio", info: { sampleRate: 12000, buffer: { length: 3000 }, silenceFraction: .5, clippedFraction: .001, duration: .25 } },
    { id: "i", name: "c.png", type: "image", info: { width: 640, height: 320, luminance: null, transparentFraction: 1 } },
    { id: "v", name: "d.mp4", type: "video", info: { duration: 3 } }];
  const report = await buildReport(assets);
  assert.match(JSON.stringify(decisions(report, "a.txt")), /第 3 行/);
  assert.match(JSON.stringify(decisions(report, "b.wav")), /3 \/ 3,000/);
  assert.match(JSON.stringify(decisions(report, "c.png")), /8,192/);
  assert.match(JSON.stringify(decisions(report, "d.mp4")), /未取得.+抽样/);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|NaN|Infinity/);
});

test("indexed evidence uses the complete profile and latest bins without requesting pages", async () => {
  const asset = { type: "indexed-table", id: "huge", name: "large.csv", indexed: {
    summary: { rowCount: 1000000, columnCount: 1, missingCells: 250000,
      columns: [{ name: "v", missing: 250000, numericCount: 750000, dateCount: 0, dateMin: null, dateMax: null }] },
    lastBins: { settings: { kind: "numeric" }, axisName: "v", measureName: null, included: 750000, excluded: 250000,
      buckets: [{ low: 0, high: 5, rows: 250000 }, { low: 5, high: 10, rows: 500000 }] },
    page() { throw new Error("page should not be read"); },
  } };
  const report = await buildReport([asset]);
  assert.match(JSON.stringify(decisions(report, asset.name)), /250,000 \/ 1,000,000（25%）/);
  assert.match(JSON.stringify(decisions(report, asset.name)), /500,000 \/ 750,000/);
});

test("only methods on the shared holdout get deltas and disjoint tracks block simultaneous analysis", async () => {
  const report = await buildReport([table("T", ["v"], [[1]])], {
    alignment: { tracks: [{ name: "A", start: 0, end: 4 }, { name: "B", start: 5, end: 10 }] },
    experiment: { result: { trainCount: 12, testCount: 8, pairedTestCount: 4, methods: [
      { id: "baseline", n: 8, macroF1: .63 }, { id: "completion", n: 8, macroF1: .65 },
      { id: "teacher", n: 4, macroF1: .9 }, { id: "distilled", n: 5, macroF1: .7 }] } },
  });
  assert.equal(decisions(report, "多模态时间轴")[0]?.level, "block");
  const comparison = lookup(chapter(report, "缺失模态分类实验"), "同一留出集上的变化");
  assert.equal(comparison.rows.length, 1);
  assert.equal(comparison.rows[0].at(-1), "+2 个百分点");
});

test("a declared but unobserved third modality stays in the denominator and missing pattern", async () => {
  const asset = table("manifest", ["sample_id", "image_f1", "audio_f1", "text_f1"], [["a", 1, 0, ""], ["b", 9, 2, ""]]);
  const section = chapter(await buildReport([asset]), asset.name);
  assert.deepEqual(lookup(section, "模态观测覆盖")?.rows.find(row => row[0] === "文本"), ["文本", 0, 2, 2, "0%"]);
  assert.deepEqual(lookup(section, "缺失组合").rows, [["文本", 2, "100%"]]);
});

test("an actual type-coercion audit identifies the field losing values and how to locate the affected rows", async () => {
  const asset = table("conversion", ["amount"], [["12"], ["invalid-secret"], ["4"]]);
  const { evidence } = require("../dist/dataset-tabular.js").runTable(asset.table, { operation: "coerce", columns: [0], method: "strict" });
  const report = await buildReport([asset], { evidence: [{ ...evidence, stepId: "coerce-1" }] });
  const decision = decisions(report, evidence.title)[0];
  assert.equal(decision?.level, "review");
  assert.match(decision.evidence, /amount.+1.+转为空值.+2/);
  assert.doesNotMatch(JSON.stringify(report), /invalid-secret/);
});

test("a manual millisecond grouping overrides the default seconds assumption in both statistics and text", async () => {
  const asset = table("log", ["time", "reading"], [[0, 4], [1000, 3], [2000, 2], [3000, 1]]);
  const report = await buildReport([asset], { grouping: { mode: "time", timeIndex: 0, timeUnit: "ms", bucketSeconds: 2 } });
  const section = chapter(report, asset.name);
  assert.equal(new Map(lookup(section, "时序完整性").rows).get("最长间隔"), "1 秒");
  assert.doesNotMatch(JSON.stringify(section), /中位间隔 1,000 秒/);
});

test("an unavailable accuracy metric is never treated as zero in a paired comparison", async () => {
  const report = await buildReport([table("f1", ["v"], [[1]])], { experiment: { result: { testCount: 4, methods: [
    { id: "baseline", n: 4, accuracy: null, macroF1: .41 }, { id: "completion", n: 4, accuracy: .8, macroF1: .44 }] } } });
  const rows = lookup(chapter(report, "缺失模态分类实验"), "同一留出集上的变化").rows;
  assert.equal(rows[0][2], "—");
});

test("a large regular table retains group coverage, and cancellation prevents stale outputs", async () => {
  const asset = table("large", ["group", "value"], Array.from({ length: 20001 }, (_, i) => i < 19991 ? ["A", i] : ["B", ""]));
  const report = await buildReport([asset]);
  assert.match(report.sections[0].overview.items[0].evidence, /10 \/ 10（100%）/);
  let cancel = false;
  const output = await buildReport([asset], { onProgress() { cancel = true; }, cancelled: () => cancel });
  assert.equal(output, null);
});

test("valid grouped amounts report the parsing basis and leave imported strings intact", async () => {
  const asset = table("invoices", ["amount"], [["1,710.29"], ["2,015.21"], ["10"]]);
  const report = await buildReport([asset]);
  const section = chapter(report, asset.name);
  assert.match(JSON.stringify(section), /千分位.+2 \/ 3/);
  assert.equal(asset.table.rows[0][0], "1,710.29");
});

test("time preprocessing evidence separates residual missing points from actual interpolations", async () => {
  const asset = table("device", ["time_s", "reading"], [[0, 1], [1, ""], [2, 4], [3, ""]]);
  const { evidence } = require("../dist/dataset-tabular.js").runTime(asset.table,
    { timeIndex: 0, valueIndex: 1, imputation: "linear", anomaly: "none" });
  const report = await buildReport([asset], { evidence: [{ ...evidence, stepId: "time-1" }] });
  const assessment = decisions(report, evidence.title)[0];
  assert.match(assessment?.evidence || "", /插补 1 点.+仍缺失 1 \/ 4/);
});

test("the brief keeps an explicitly selected derivative's comparison without reintroducing tables", async () => {
  const assets = [table("original", ["v"], [[1], [1], [2]]), table("deduped", ["v"], [[1], [2]], { derivedFrom: "original" })];
  const outline = reportChapters(assets);
  const selection = new Map(outline.map(c => [c.key, c.kind === "scope" ? ["overview"] : ["findings", "suggestions"]]));
  const report = await buildReport(assets, { chapterSelection: selection });
  assert.match(JSON.stringify(decisions(report, "deduped.csv")), /2 \/ 3（66.67%）/);
  assert.ok(report.sections.every(section => !section.tables));
});

test("a completed imputation keeps the distribution judgment and makes before and after sample sizes chartable", async () => {
  const asset = table("inputs", ["x"], [["1"], [""], ["3"], ["8"]]);
  const { evidence } = require("../dist/dataset-tabular.js").runTable(asset.table, { operation: "impute", columns: [0], method: "median" });
  const proof = reportChapters([asset], { evidence: [evidence] }).find(c => c.kind === "evidence");
  assert.deepEqual(proof.data.plots.find(p => /有效数/.test(p.title))?.values, [3, 4]);
  const report = await buildReport([asset], { evidence: [evidence] });
  assert.match(decisions(report, evidence.title)[0].evidence, /总体标准差/);
});

test("a reused referenced file is counted separately from a duplicate sample key", async () => {
  const manifest = table("manifest", ["sample_id", "image_path", "text_caption"], [["a", "one.png", "na"], ["b", "one.png", "nb"]], { batchId: "test" });
  const photo = { id: "img", type: "image", name: "one.png", batchId: "test", info: { width: 10, height: 10, luminance: .5, transparentFraction: 0 } };
  const report = await buildReport([manifest, photo]);
  const check = report.sections[1].assessments[0];
  assert.match(check.evidence, /重复键 0 .+复用文件 1/);
  assert.match(check.impact, /独立/);
});

test("large batches merge media only, preserve evidence, and distinguish actual scans from unread videos", async () => {
  const batchId = "big";
  const media = Array.from({ length: 10 }, (_, i) => i < 8 ?
    { id: "i" + i, type: "image", name: "photo" + i + ".png", batchId, info: { width: 10, height: 5,
      luminance: i ? .46 : .02, transparentFraction: 0 } } :
    { id: "v" + i, type: "video", name: "video" + i + ".mp4", batchId, info: { duration: 12, width: 80, height: 40 },
      scan: i === 9 ? { frames: [{ time: 1, luminance: .03 }, { time: 2, luminance: .7 }] } : undefined });
  const data = [table("observations", ["x"], [[2]], { batchId }), ...media];
  const evidence = [{ title: "对齐试验", stepId: "ST-1", findings: ["额外工作台证据"] }];
  let scans = 0;
  const options = { evidence, scanVideo() { scans++; return null; } };
  const merged = await buildReport(data, options);
  assert.equal(scans, 0);
  assert.deepEqual(merged.sections.map(s => s.heading), ["诊断范围", "数据集 · 批次诊断", "observations.csv", "对齐试验"]);
  const batch = merged.sections[1];
  assert.deepEqual(lookup(batch, "媒体筛查汇总").rows.map(row => row.slice(0, 5)),
    [["图像", 8, 8, 1, 0], ["视频", 2, 1, 1, 1]]);
  const risks = lookup(batch, "需复核的媒体文件");
  assert.equal(risks.rows.length, 2);
  for (const output of await formats(merged)) {
    assert.match(output, /合并.+10 个媒体文件/);
    assert.match(output, /额外工作台证据/);
    assert.match(output, /photo0\.png/);
    assert.match(output, /video9\.mp4/);
    assert.doesNotMatch(output, /photo1\.png/);
  }
  const all = await buildReport(data, { ...options, mergeMedia: false });
  assert.equal(all.sections.length, 14);
  assert.equal(scans, 1);
  const key = reportChapters(data, { mergeMedia: false }).find(c => c.data?.id === "v8").key;
  const one = await buildReport(data, { ...options, chapterSelection: new Map([[key, ["tables"]]]) });
  assert.deepEqual(one.sections.map(s => s.heading), ["video8.mp4"]);
  assert.equal(scans, 2);
  assert.equal(reportChapters(data.slice(0, 10)).filter(c => c.kind === "source").length, 10);
});
