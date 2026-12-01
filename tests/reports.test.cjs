const assert = require("node:assert/strict");
const test = require("node:test");
const { buildReport, renderReportHtml } = require("../dist/reports.js");

const generatedAt = "2026-11-20T13:00:00.000Z";
const video = {
  id: "v",
  name: "记录.webm",
  type: "video",
  info: { duration: 5, width: 640, height: 480 },
};

function section(report, heading) {
  return report.sections.find(item => item.heading === heading);
}

function metrics(item) {
  return new Map(item.tables[0].rows);
}

test("diagnoses all five supported asset types without embedding source records", async () => {
  const original = { id: "input", name: "客户原表.csv", type: "table" };
  const table = {
    id: "t",
    name: "清洗表.csv",
    type: "table",
    derivedFrom: original.id,
    table: { columns: ["量", "地区"], rows: [["0", "原始数据测试文本"], ["NA", "NA"], ["0", "原始数据测试文本"]] },
  };
  const text = {
    id: "s", name: "字幕.vtt", type: "text", text: "文本正文不得进入报告",
    info: { lineCount: 7, nonEmptyCount: 5, characterCount: 48, duplicateLines: 1, cues: [{ text: "字幕正文不得进入报告" }] },
  };
  const audio = {
    id: "a", name: "声音.wav", type: "audio",
    info: { duration: 4, sampleRate: 48000, channels: 2, peak: 0.8, clippedFraction: 0, silenceFraction: 0.125 },
  };
  const image = {
    id: "i", name: "照片.png", type: "image",
    info: { width: 320, height: 240, luminance: 0.47, transparentFraction: 0.25 },
  };
  const scan = { frames: [{ time: 1, luminance: 0.05, black: true }, { time: 3, luminance: 0.7, black: false }], blackCount: 1 };
  const sources = [table, text, audio, { ...video, scan }, image];
  const report = await buildReport(sources, {
    allSources: [original, ...sources],
    generatedAt,
    scanVideo() { assert.fail("A cached scan should be reused"); },
  });
  assert.equal(report.generatedAt, generatedAt);
  assert.equal(report.sections.length, 6);
  const tableSection = section(report, "清洗表.csv");
  assert.equal(metrics(tableSection).get("重复记录数"), "1");
  assert.equal(metrics(tableSection).get("缺失单元格数"), "1");
  assert.match(tableSection.paragraphs.join(""), /客户原表\.csv/);
  assert.deepEqual(tableSection.tables[1].rows, [
    ["量", "数值", "1", "33.33%", "1"],
    ["地区", "文本", "0", "0.0%", "2"],
  ]);
  assert.equal(metrics(section(report, "字幕.vtt")).get("有效字幕片段"), "1");
  assert.equal(metrics(section(report, "字幕.vtt")).get("重复非空行数"), "1");
  assert.equal(metrics(section(report, "声音.wav")).get("解码采样率"), "48,000 Hz");
  assert.equal(metrics(section(report, "声音.wav")).get("静音帧比例"), "12.5%");
  assert.equal(metrics(section(report, "记录.webm")).get("近黑样本帧数"), "1");
  assert.equal(metrics(section(report, "照片.png")).get("透明或半透明像素比例"), "25.0%");
  assert.doesNotMatch(JSON.stringify(report), /原始数据测试文本|文本正文不得进入报告|字幕正文不得进入报告/);
});

test("a fresh video scan is used and failed scans are reported as unavailable", async () => {
  let requests = 0;
  const good = await buildReport([video], {
    generatedAt,
    async scanVideo(asset) {
      requests++;
      assert.equal(asset, video);
      return { frames: [{ time: 0.5, luminance: 0.5, black: false }], blackCount: 0 };
    },
  });
  assert.equal(requests, 1);
  assert.equal(metrics(section(good, video.name)).get("近黑样本帧数"), "0");
  const failed = await buildReport([video], {
    generatedAt,
    async scanVideo() { throw new Error("test-only path"); },
  });
  const failedSection = section(failed, video.name);
  assert.equal(metrics(failedSection).get("时长"), "5 秒");
  assert.equal(metrics(failedSection).get("近黑样本帧数"), undefined);
  assert.match(failedSection.paragraphs.join(""), /黑帧抽查未能完成/);
  assert.doesNotMatch(JSON.stringify(failed), /test-only path/);
});

test("alignment and experiments use their own measured ranges and sample sets", async () => {
  const table = { id: "t", type: "table", name: "空表.csv", table: { columns: ["量"], rows: [] } };
  const report = await buildReport([table], {
    generatedAt,
    alignment: {
      timeField: "时标",
      tracks: [
        { name: "时序", type: "series", start: 0, end: 6, source: "空表.csv" },
        { name: "音频", type: "audio", start: -1, end: 4, source: "声音.wav" },
        { name: "视频", type: "video", start: -6, end: 2, missing: true, source: "片段.mp4" },
      ],
    },
    experiment: {
      source: "分类.csv",
      result: { trainCount: 30, testCount: 12, pairedTestCount: 7, methods: [
        { id: "baseline", n: 12, accuracy: 0.75, macroF1: 0.72 },
        { id: "teacher", n: 7, accuracy: null, macroF1: null },
      ] },
    },
  });
  assert.equal(section(report, "空表.csv").tables[1].rows[0][3], "—");
  const timeline = section(report, "多模态时间轴");
  assert.equal(metrics(timeline).get("可用轨道覆盖跨度"), "7 秒");
  assert.equal(metrics(timeline).get("可用轨道共同重叠"), "4 秒");
  assert.deepEqual(timeline.tables[1].rows[2], ["视频", "片段.mp4", "缺失", "—", "—"]);
  const experiment = section(report, "缺失模态分类实验");
  assert.equal(metrics(experiment).get("配对留出样本数"), "7");
  assert.deepEqual(experiment.tables[1].rows[0], ["主模态基线", "12", "75.0%", "72.0%"]);
  assert.deepEqual(experiment.tables[1].rows[1], ["完整模态教师", "7", "—", "—"]);
});

test("temporal coverage separates raw numeric units from ISO dates and counts invalid values", async () => {
  const numeric = {
    id: "n", name: "毫秒.csv", type: "table",
    table: { columns: ["timestamp_ms"], rows: [["1735689600001"], ["1735689600003"], ["错误"], [""]] },
  };
  const iso = {
    id: "d", name: "日期.csv", type: "table",
    table: { columns: ["采集日期"], rows: [["2026-11-20T08:00:00+08:00"], ["2026-11-20T08:00:03+08:00"], ["NA"]] },
  };
  const fractional = {
    id: "f", name: "毫秒日期.csv", type: "table",
    table: { columns: ["采集日期"], rows: [["1970-01-01T00:00:01.001Z"]] },
  };
  const report = await buildReport([numeric, iso, fractional], { generatedAt });
  const temporalMetrics = name => new Map(section(report, name).tables.find(item => item.caption === "时间覆盖").rows);
  assert.equal(temporalMetrics(numeric.name).get("无效时间值数"), "1");
  assert.equal(temporalMetrics(numeric.name).get("时间值缺失数"), "1");
  assert.equal(temporalMetrics(numeric.name).get("数值时标起点"), "1735689600001 毫秒");
  assert.equal(temporalMetrics(numeric.name).get("数值时标终点"), "1735689600003 毫秒");
  assert.equal(temporalMetrics(iso.name).get("ISO 时间起点（UTC）"), "2026-11-20T00:00:00.000Z");
  assert.equal(temporalMetrics(iso.name).get("无效时间值数"), "0");
  assert.equal(temporalMetrics(fractional.name).get("ISO 时间起点（UTC）"), "1970-01-01T00:00:01.001Z");
});

test("HTML report is standalone, printable and escapes filename and fields", async () => {
  const table = {
    id: "t",
    name: "<i>报告&名称</i>.csv",
    type: "table",
    table: { columns: ['字段 "<i>甲</i>"'], rows: [["private raw cell"]] },
  };
  const report = await buildReport([table], { generatedAt });
  const document = renderReportHtml(report);
  assert.match(document, /^<!doctype html>/i);
  assert.match(document, /&lt;i&gt;报告&amp;名称&lt;\/i&gt;/);
  assert.match(document, /字段 &quot;&lt;i&gt;甲&lt;\/i&gt;&quot;/);
  assert.match(document, /window\.print\(\)/);
  assert.match(document, /@media print/);
  assert.doesNotMatch(document, /<i>|private raw cell|<link|<script src=/);
  await assert.rejects(buildReport([]), /选择至少一个数据文件/);
});
