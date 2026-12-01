const assert = require("node:assert/strict");
const test = require("node:test");
const { buildReport, reportChapters, renderReportHtml } = require("../dist/reports.js");
const { createWord } = require("../dist/report-word.js");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");

test("chapter keys distinguish matching titles, skip excluded video work, and retain evidence provenance", async () => {
  const sources = [{ id: "v", name: "重名", type: "video", info: { duration: 2 } }];
  const options = { alignment: null, evidence: [
    { title: "重名", stepId: "step-a", findings: ["第一个记录"] },
    { title: "重名", stepId: "step-b", findings: ["省略的发现"], suggestions: ["省略的建议"],
      tables: [{ caption: "纳入的指标", headers: ["列名"], rows: [["指标结果"]] }] },
  ], scanVideo() { assert.fail("excluded sources must not be scanned"); } };
  const chapters = reportChapters(sources, options);
  assert.equal(new Set(chapters.map(chapter => chapter.key)).size, 5);
  const key = chapters.find(chapter => chapter.data?.stepId === "step-b").key;
  const report = await buildReport(sources, { ...options, chapterSelection: new Map([[key, ["tables"]]]) });
  assert.equal(report.sections.length, 1);
  assert.deepEqual(report.sections[0].paragraphs, ["步骤编号 step-b"]);
  assert.equal(report.sections[0].stepId, "step-b");
  const html = renderReportHtml(report);
  const bytes = new Uint8Array(await createWord(report).arrayBuffer());
  const xml = strFromU8(unzipSync(bytes)["word/document.xml"]);
  for (const output of [html, xml]) {
    assert.match(output, /纳入的指标/);
    assert.match(output, /步骤编号 step-b/);
    assert.doesNotMatch(output, /诊断范围|省略的发现|省略的建议|第一个记录|多模态时间轴/);
  }
  await assert.rejects(buildReport(sources, { ...options, chapterSelection: new Map() }), /所选小节没有可用内容/);
});

test("an indexed source uses whole-file evidence and its own buckets without in-memory rows", async () => {
  const source = { type: "indexed-table", id: "disk", name: "传感记录.csv", indexed: {
    summary: { rowCount: 135000, columnCount: 1, missingCells: 10, columns: [
      { name: "读数", missing: 10, numericCount: 134990, min: -1, max: 1337, mean: 2.5, dateCount: 0, dateMin: null, dateMax: null },
    ] },
    lastBins: { settings: { kind: "numeric" }, axisName: "读数", measureName: null, included: 134990, excluded: 10,
      buckets: [{ low: -1, high: 1337, rows: 134990 }] },
  } };
  const report = await buildReport([source]);
  const raw = report.sections.find(chapter => chapter.heading === source.name);
  assert.match(raw.findings.join(" "), /135,000 条记录/);
  assert.deepEqual(raw.tables[0].rows[0].slice(0, 6), ["读数", 10, 134990, -1, 1337, 2.5]);
  assert.deepEqual(raw.tables[1].rows[0], [-1, 1337, 134990]);
});
