const assert = require("node:assert/strict");
const test = require("node:test");
const { crc32 } = require("node:zlib");
const { createWord } = require("../dist/report-word.js");
const { buildReport } = require("../dist/reports.js");

async function unpack(blob) {
  const bytes = Buffer.from(await blob.arrayBuffer());
  const finish = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(finish), 0x06054b50);
  const length = bytes.readUInt32LE(finish + 12);
  const central = bytes.readUInt32LE(finish + 16);
  assert.equal(central + length, finish);
  const files = new Map();
  let offset = central;
  for (let index = 0; index < bytes.readUInt16LE(finish + 10); index++) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const filename = bytes.toString("utf8", offset + 46, offset + 46 + nameLength);
    const local = bytes.readUInt32LE(offset + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.equal(bytes.readUInt16LE(local + 8), 0);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + bytes.readUInt32LE(offset + 20));
    assert.equal(crc32(data), bytes.readUInt32LE(offset + 16));
    files.set(filename, data.toString("utf8"));
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  return files;
}

test("packages a genuine Word document with editable diagnostic tables", async () => {
  const blob = createWord({
    title: "数据诊断报告",
    generatedAt: "2026-11-20T10:00:00Z",
    sections: [{ heading: "表格诊断", paragraphs: ["共有 30 条记录。"],
      tables: [{ caption: "字段质量", headers: ["指标", "结果"], rows: [["缺失字段", "2"]] }] }]
  });
  assert.equal(blob.type, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  const files = await unpack(blob);
  assert.match(files.get("[Content_Types].xml"), /wordprocessingml\.document\.main\+xml/);
  assert.match(files.get("_rels/.rels"), /Target="word\/document\.xml"/);
  assert.match(files.get("word/_rels/document.xml.rels"), /Target="styles\.xml"/);
  const doc = files.get("word/document.xml");
  assert.match(doc, /w:pStyle w:val="Title"/);
  assert.match(doc, /数据诊断报告/);
  assert.match(doc, /<w:tblHeader\/>/);
  assert.match(doc, /<w:tblHeader\/>[\s\S]*?<w:pStyle w:val="TableText"\/><w:keepNext\/>/);
  assert.match(doc, /缺失字段/);
});

test("uses XML text for user strings and removes invalid XML control characters", async () => {
  const files = await unpack(createWord({ title: "文件 <A&B>", sections: [
    { heading: "注释", paragraphs: ["空\x00\n下一行"], tables: [{ headers: ["字段"], rows: [["<w:drawing />"]] }] }
  ] }));
  const doc = files.get("word/document.xml");
  assert.match(doc, /文件 &lt;A&amp;B&gt;/);
  assert.match(doc, /&lt;w:drawing \/&gt;/);
  assert.ok(doc.includes("<w:br/>"));
  assert.ok(!doc.includes("\x00"));
  assert.ok(!doc.includes("<w:drawing"));
});

test("embeds chart bytes using editable report tables and valid image relationships", async () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jii8AAAAASUVORK5CYII=";
  const report = { sections: [{ heading: "时序", findings: ["存在断采"], suggestions: ["核对重复时间戳"],
    charts: [{ title: "缺失率 & 覆盖", dataUrl: png }, { title: "外部 URL", dataUrl: "https://example.org/chart.png" }]
  }] };
  const files = await unpack(createWord(report));
  assert.ok(files.has("word/media/chart-1.png"));
  assert.ok(!files.has("word/media/chart-2.png"));
  assert.match(files.get("[Content_Types].xml"), /Extension="png" ContentType="image\/png"/);
  assert.match(files.get("word/_rels/document.xml.rels"), /Id="rId2"[^>]+Target="media\/chart-1\.png"/);
  assert.match(files.get("word/document.xml"), /<a:blip r:embed="rId2"\/>/);
  assert.match(files.get("word/document.xml"), /缺失率 &amp; 覆盖/);
  assert.match(files.get("word/document.xml"), /核对重复时间戳/);
});

test("includes editable grouped diagnostics and stable evidence references in Word", async () => {
  const asset = { id: "device", name: "设备.csv", type: "table", table: {
    columns: ["group", "temp"], rows: Array.from({ length: 20 }, (_, index) => index < 15 ? ["A", 10 + index] : ["B", ""]),
  } };
  const report = await buildReport([asset], {
    evidence: [{ title: "修复试验", stepId: "EV-007", findings: ["保留指示列"] }],
    experiment: { stepId: "EV-008", result: { methods: [{ id: "baseline", n: 1 }] } },
  });
  const doc = (await unpack(createWord(report))).get("word/document.xml");
  assert.match(doc, /分组缺失筛查/);
  assert.match(doc, /5 \/ 5（100%）/);
  assert.match(doc, /步骤编号 EV-007/);
  assert.match(doc, /步骤编号 EV-008/);
});
