const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const path = require("node:path");
const studio = require("../dist/dataset-studio.js");
const modulePath = path.join(__dirname, "../dist/indexed-table.js");
const api = existsSync(modulePath) ? require(modulePath) : {};
const engine = () => { assert.equal(typeof api.createEngine, "function"); return api.createEngine(); };

function millionRows() {
  const parts = ["行号,读数,备注\r\n"];
  let lines = [];
  for (let n = 1; n <= 1000003; n++) {
    const value = n === 1000003 ? 911 : n % 2;
    const note = n === 1000003 ? '"唯一的尾行\n含有""引号"""' : "A";
    lines.push(n + "," + value + "," + note + "\r\n");
    if (lines.length === 10000 || n === 1000003) {
      parts.push(Buffer.from(lines.join("")));
      lines = [];
    }
  }
  return new Blob(parts);
}

test("a million-row CSV indexes and bins the entire source, then seeks directly to its last multiline record", async () => {
  const worker = engine();
  const blob = millionRows();
  const reads = [];
  const file = { size: blob.size, slice(start, end) {
    reads.push([start, end]);
    return blob.slice(start, end);
  } };
  const index = await worker.index({ file, name: "测量.csv" });
  const summary = index.summary;
  assert.equal(summary.rowCount, 1000003);
  assert.equal(summary.columns[1].max, 911);
  assert.ok(Math.abs(summary.columns[1].mean - (500001 + 911) / 1000003) < 1e-10);
  assert.ok(index.offsets.length > 1 && index.offsets.length < 2000);
  assert.ok(reads.every(([start, end]) => end - start <= 1024 * 1024));
  reads.length = 0;
  const page = await worker.page({ file, index, start: 1000001, limit: 20 });
  assert.deepEqual(page.rows, [["1000002", "0", "A"], ["1000003", "911", '唯一的尾行\n含有"引号"']]);
  assert.ok(reads[0][0] > file.size * 0.98);
  assert.ok(reads.reduce((sum, [start, end]) => sum + end - start, 0) < 1024 * 1024);
  const bins = await worker.bins({ file, index, settings: { axis: 1, kind: "number", count: 8, measure: 0 } });
  assert.equal(bins.included, 1000003);
  assert.equal(bins.excluded, 0);
  assert.equal(bins.buckets.at(-1).rows, 1);
  assert.equal(bins.buckets.at(-1).mean, 1000003);
  assert.equal(bins.buckets.reduce((sum, bin) => sum + bin.rows, 0), summary.rowCount);
  const asset = { type: "indexed-table", name: "测量.csv", indexed: { summary, lastBins: bins } };
  assert.ok(api.evidence(asset).tables.some(table => table.rows.some(row => row.includes(1000003))));
});

test("CSV and TSV handle byte boundaries, blank lines, UTF-16, duplicate headers, and quoted CRLF", async () => {
  const worker = engine();
  const file = new Blob([Buffer.from('\uFEFF\r\n时刻\t值\t值\r\n2026-10-01\t0\t"甲\r\n""乙"""\r\n\r\n2026-10-02\t4\t\r2026-10-03\t8\t尾', "utf16le")]);
  const index = await worker.index({ file, name: "data.tsv", chunkBytes: 6 });
  assert.equal(index.summary.encoding, "utf-16le");
  assert.deepEqual(index.summary.columns.map(col => col.name), ["时刻", "值", "值_2"]);
  assert.equal(index.summary.columns[0].dateCount, 3);
  assert.equal(index.summary.missingCells, 1);
  const first = await worker.page({ file, index, start: 0, limit: 1, chunkBytes: 6 });
  assert.deepEqual(first.rows[0], ["2026-10-01", "0", '甲\r\n"乙"']);
  const bins = await worker.bins({ file, index, chunkBytes: 8, settings: { axis: 0, kind: "date", count: 2, measure: 1 } });
  assert.deepEqual(bins.buckets.map(b => [b.rows, b.mean]), [[1, 0], [2, 6]]);
});

test("JSONL indexes keys introduced at the end, counts absent keys and rejects unsafe integers", async () => {
  const worker = engine();
  const file = new Blob(['{"x":0}\n\n {"x":null,"nested":{"a":"甲"}}\r\n{"x":2,"late":"尾字"}']);
  const index = await worker.index({ file, name: "data.ndjson", chunkBytes: 7 });
  assert.deepEqual(index.summary.columns.map(c => [c.name, c.missing]), [["x", 1], ["nested", 2], ["late", 2]]);
  assert.equal(index.summary.columns[0].mean, 1);
  const page = await worker.page({ file, index, start: 1, limit: 2, chunkBytes: 5 });
  assert.deepEqual(page.rows, [["", '{"a":"甲"}', ""], ["2", "", "尾字"]]);
  await assert.rejects(worker.index({ file: new Blob(['{}\n\n{"id":9007199254740993}']), name: "n.jsonl" }), /第 3 行.*精确/);
  await assert.rejects(worker.index({ file: new Blob(['a,b\n1,"bad']), name: "bad.csv", chunkBytes: 2 }), /未闭合/);
});

test("ordinary dataset routing only offers an indexed asset to its supported workbenches", () => {
  const indexed = { id: "big", type: "indexed-table", name: "a.csv", batchId: "b" };
  const photo = { id: "photo", type: "image", name: "p.jpg", batchId: "b" };
  assert.equal(studio.suggestFamily([indexed]), "table");
  assert.deepEqual(studio.buildDatasets([indexed, photo], "table").map(data => data.id), ["big"]);
  assert.deepEqual(studio.buildDatasets([indexed, photo], "time").map(data => data.id), ["big"]);
  assert.equal(studio.buildDatasets([indexed, photo], "multimodal").length, 0);
  assert.equal(studio.buildDatasets([indexed, photo], "text").length, 0);
  assert.equal(studio.buildDatasets([indexed], "table")[0].table, null);
});
