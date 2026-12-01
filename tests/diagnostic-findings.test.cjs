const assert = require("node:assert/strict");
const test = require("node:test");
const { analyze } = require("../dist/diagnostic-findings.js");
const Media = require("../dist/media.js");
const Corpus = require("../dist/corpus-quality.js");

function resultIssue(result, name) {
  const issue = result.issues.find(({ label }) => name.test(label));
  assert.ok(issue, "Expected a finding matching " + name);
  assert.ok(issue.evidence.title);
  assert.ok(issue.evidence.findings.length);
  assert.ok(issue.evidence.suggestions.length);
  assert.ok(Array.isArray(issue.evidence.plots));
  return issue;
}

function detailRows(issue, title) {
  const table = issue.evidence.tables.find(({ caption }) => title.test(caption));
  assert.ok(table, "Expected evidence matching " + title);
  assert.ok(table.rows.every(row => row.length === table.headers.length));
  return table.rows;
}

function metric(result, label) {
  return result.metrics.find(metric => metric.label === label)?.value;
}

function textAsset(text, name = "notes.txt") {
  return { type: "text", name, text, info: Media.inspectText(text, name) };
}

test("text finds long Unicode lines, duplicate source positions and replacement characters", () => {
  const result = analyze(textAsset([" 运行🙂 ", "", "运行🙂", "字".repeat(400), "解码\ufffd\ufffd"].join("\r\n")));
  assert.equal(metric(result, "非空行"), 4);
  assert.deepEqual(detailRows(resultIssue(result, /行长/), /长行位置/), [[4, 400]]);
  assert.deepEqual(detailRows(resultIssue(result, /重复行/), /重复位置/), [[3, 1, 3]]);
  assert.deepEqual(detailRows(resultIssue(result, /替换字符/), /字符位置/), [[5, 2]]);
});

test("subtitle evidence records overlapping parsed cue times", () => {
  const text = "WEBVTT\n\n00:00.000 --> 00:01.500\n甲\n\n00:00.750 --> 00:02.000\n乙";
  const issue = resultIssue(analyze(textAsset(text, "captions.vtt")), /字幕时序/);
  assert.equal(issue.severity, "warning");
  assert.deepEqual(detailRows(issue, /重叠/), [[1, 2, 0.75, 0.75]]);
});

test("an empty text finding has clear evidence even without a text profile", () => {
  const result = analyze({ type: "text", text: " \n\t" });
  assert.equal(metric(result, "非空行"), 0);
  assert.equal(resultIssue(result, /空白文本/).severity, "high");
});

test("image checks sample luminance and semitransparency using the measured alpha-weighted bins", () => {
  const result = analyze({
    type: "image",
    info: { width: 300, height: 100, luminance: .14, luminanceBins: [.4, .6, 0, 0, 0, 0, 0, 0, 0, 0], transparentFraction: .125 },
  });
  assert.equal(metric(result, "分辨率"), "300 × 100");
  const luminance = resultIssue(result, /抽样亮度/);
  assert.equal(luminance.severity, "warning");
  assert.deepEqual(luminance.evidence.plots[0].values.slice(0, 3), [40, 60, 0]);
  assert.equal(resultIssue(result, /透明/).severity, "warning");
  assert.equal(metric(result, "非全不透明像素"), "12.5%");
});

test("a fully transparent image has no measured luminance", () => {
  const result = analyze({
    type: "image", info: { width: 120, height: 90, luminance: null, luminanceBins: [], transparentFraction: 1 },
  });
  assert.equal(metric(result, "抽样平均亮度"), "—");
  assert.equal(resultIssue(result, /透明/).severity, "high");
  assert.equal(result.issues.some(issue => /抽样亮度/.test(issue.label)), false);
});

test("audio evidence uses decoded sample frames and timestamps the low-RMS interval", () => {
  const result = analyze({
    type: "audio",
    info: {
      buffer: { length: 16000 }, duration: 2, channels: 2, sampleRate: 8000, peak: 1,
      clippedFraction: .01, silenceFraction: .25, envelope: [.18, .0003, .77, .09],
    },
  });
  assert.match(resultIssue(result, /近削波/).summary, /160\s*\/\s*16,000/);
  const silence = resultIssue(result, /低幅值/);
  assert.match(silence.summary, /4,000\s*\/\s*16,000/);
  assert.deepEqual(detailRows(silence, /RMS 最低/)[0], [.5, 1, .0003]);
  assert.equal(silence.severity, "warning");
});

test("video keeps metadata available before scanning and uses sample times and the sampled denominator", () => {
  const asset = { type: "video", info: { width: 640, height: 360, duration: 3 } };
  const pending = analyze(asset);
  assert.equal(pending.needsScan, true);
  assert.equal(metric(pending, "分辨率"), "640 × 360");
  resultIssue(pending, /待抽帧/);
  const scan = { frames: [
    { time: .5, luminance: .01, black: true },
    { time: 1.5, luminance: .66, black: false },
    { time: 2.5, luminance: .07, black: true },
  ], blackCount: 2 };
  const result = analyze({ ...asset, scan });
  assert.equal(result.needsScan, false);
  const black = resultIssue(result, /近黑帧/);
  assert.match(black.summary, /2\s*\/\s*3/);
  assert.deepEqual(detailRows(black, /逐帧亮度/), [[.5, .01, "近黑"], [1.5, .66, "—"], [2.5, .07, "近黑"]]);
});

test("corpus coverage uses the scan instead of the displayed summary table and preserves zero-length text", async () => {
  const records = [
    { domain: "arxiv", text: "甲😀乙", fluency_en: 4 },
    { domain: "arxiv", text: "" },
    { domain: "github", rps_doc_word_count: 10 },
  ];
  const profile = await Corpus.profile(records.map((record, index) => ({ record, line: index * 2 + 1 })));
  const result = analyze({ type: "table", table: { columns: [], rows: [] }, corpus: { profile, summaryOnly: true, repairs: 1 } });
  assert.equal(metric(result, "扫描记录"), 3);
  assert.equal(metric(result, "有正文记录"), "2 / 3");
  const text = resultIssue(result, /正文覆盖/);
  assert.deepEqual(detailRows(text, /无正文字段实例/), [[5, "github"]]);
  const signals = resultIssue(result, /质量信号/);
  assert.deepEqual(detailRows(signals, /信号有效/), [["fluency_en", 1, 2, "33.33%"], ["rps_doc_word_count", 1, 2, "33.33%"]]);
  assert.match(signals.evidence.findings.join(" "), /1 个非有限数值/);
});

test("table evidence identifies constant fields and locates IQR outliers without treating a time axis as a feature", () => {
  const rows = Array.from({ length: 8 }, (_, index) => [index, index + 1, "1", ""]);
  rows.push([9999, 999, "1.0", ""], [10000, "", 1, ""]);
  const result = analyze({ type: "table", table: { columns: ["time", "amount", "unit", "unused"], rows } });
  assert.equal(metric(result, "数据行"), 10);
  const constant = resultIssue(result, /常量字段/);
  assert.deepEqual(detailRows(constant, /常量字段明细/), [["unit", "数值", 10, 0]]);
  const outlier = resultIssue(result, /IQR 外点/);
  assert.deepEqual(detailRows(outlier, /外点记录位置/), [["amount", 9, 999]]);
  const [, effective, low, high, count] = detailRows(outlier, /筛查边界/)[0];
  assert.equal(effective, 9);
  assert.ok(Math.abs(low + 3) < 1e-9);
  assert.ok(Math.abs(high - 13) < 1e-9);
  assert.equal(count, 1);
});

function file(type, sourcePath, batchId = "one") {
  const info = type === "image" ? { width: 10, height: 10, luminance: .5 }
    : { duration: 2, peak: 1, silenceFraction: 0 };
  return { type, name: sourcePath.split("/").at(-1), sourcePath, batchId, info };
}

test("filename-based pairing counts only co-occurrence within a batch and directory", () => {
  const result = analyze({ type: "multimodal", assets: [
    file("image", "a/case.png"), file("audio", "b/case.wav"), file("audio", "a/case.wav", "two"),
    file("image", "a/valid_image.png"), file("audio", "a/valid_audio.wav"),
  ] });
  assert.equal(metric(result, "同名候选共现"), "1 / 4");
  const issue = resultIssue(result, /同名配对候选/);
  assert.match(issue.evidence.findings.join(" "), /同一导入批次和目录/);
  assert.deepEqual(detailRows(issue, /模态观测覆盖/).map(row => row.slice(0, 3)), [["图像", 2, 4], ["音频", 3, 4]]);
});

test("manifest coverage keeps unresolved paths explicit and uses rows as the denominator", () => {
  const manifest = { type: "table", name: "manifest.csv", sourcePath: "batch/manifest.csv", batchId: "one", table: {
    columns: ["sample_id", "image_path", "audio_path"],
    rows: [["s1", "photos/a.png", "missing/a.wav"], ["s2", "photos/b.png", "audio/b.wav"]],
  } };
  const result = analyze({ type: "multimodal", assets: [
    manifest, file("image", "batch/photos/a.png"), file("image", "batch/photos/b.png"),
    file("audio", "batch/audio/b.wav"), file("audio", "elsewhere/a.wav"),
  ] });
  assert.equal(metric(result, "清单行共现"), "1 / 2");
  const issue = resultIssue(result, /配对清单覆盖/);
  assert.match(issue.evidence.findings.join(" "), /未解析引用 1 个/);
  assert.deepEqual(detailRows(issue, /模态观测覆盖/).map(row => row.slice(0, 3)), [["图像", 2, 2], ["音频", 1, 2]]);
  assert.equal(metric(result, "同名候选共现"), undefined);
});

test("same-type assets expose per-file observations without manufacturing pairs", () => {
  const result = analyze({ type: "multimodal", assets: [file("image", "one.png"), file("image", "two.png")] });
  const issue = resultIssue(result, /文件构成/);
  assert.deepEqual(detailRows(issue, /文件概况/).map(row => row.slice(0, 3)), [
    ["one.png", "图像", "10 × 10"], ["two.png", "图像", "10 × 10"],
  ]);
  assert.equal(result.issues.length, 1);
  assert.equal(metric(result, "同名候选共现"), undefined);
});
