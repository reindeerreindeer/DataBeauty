const test = require("node:test");
const assert = require("node:assert/strict");
const { profile, preprocess } = require("../dist/corpus-quality.js");

async function* entries(records) {
  for (const [index, record] of records.entries()) yield { record, line: index * 2 + 1 };
}

test("profile measures code points and separates missing text from a zero-length document", async () => {
  const result = await profile(entries([
    { _source_domain: "arxiv", text: "甲😀乙" },
    { _source_path: "valid/arxiv-0-93015664.jsonl", text: "abcde" },
    { _source_domain: "arxiv", content: "" },
    { _source_domain: "github", id: "G1", rps_doc_word_count: 50 },
  ]));

  assert.equal(result.rows, 4);
  assert.equal(result.textRows, 3);
  assert.deepEqual(result.domains, [
    { domain: "arxiv", rows: 3, textRows: 3, meanChars: 8 / 3, maxChars: 5 },
    { domain: "github", rows: 1, textRows: 0, meanChars: null, maxChars: null },
  ]);
  assert.equal(result.lengthBins.reduce((total, bin) => total + bin.count, 0), 3);
  assert.deepEqual(result.preview.map(({ line, length }) => [line, length]), [
    [1, 3], [3, 5], [5, 0], [7, null],
  ]);
  assert.equal(result.records, null);
});

test("profiles finite scalar values and vector positions within each domain", async () => {
  const records = [
    { _source_domain: "arxiv", dsir_books: -8, fluency_en: [0, 10], qurater: [4, null, 8], fineweb_edu: [0.5] },
    { _source_domain: "arxiv", dsir_books: -2, fluency_en: [2, "14"], qurater: [8, 12, Infinity], fineweb_edu: [1.5] },
    { _source_domain: "github", fluency_en: 9, ad_en: [6], "ad_en[0]": 4, modernbert_readability: [0] },
  ];
  const result = await profile(entries(records), { keepRecords: true });
  const signals = Object.fromEntries(result.signals.map(({ field, ...stats }) => [field, stats]));

  assert.deepEqual(signals, {
    "ad_en[0]": { count: 1, mean: 4, min: 4, max: 4 },
    dsir_books: { count: 2, mean: -5, min: -8, max: -2 },
    "fineweb_edu[0]": { count: 2, mean: 1, min: 0.5, max: 1.5 },
    fluency_en: { count: 1, mean: 9, min: 9, max: 9 },
    "fluency_en[0]": { count: 2, mean: 1, min: 0, max: 2 },
    "fluency_en[1]": { count: 1, mean: 10, min: 10, max: 10 },
    "modernbert_readability[0]": { count: 1, mean: 0, min: 0, max: 0 },
    "qurater[0]": { count: 2, mean: 6, min: 4, max: 8 },
    "qurater[1]": { count: 1, mean: 12, min: 12, max: 12 },
    "qurater[2]": { count: 1, mean: 8, min: 8, max: 8 },
  });
  assert.deepEqual(result.domainSignals.find(({ domain, field }) => domain === "arxiv" && field === "qurater[1]"),
    { domain: "arxiv", field: "qurater[1]", count: 1, mean: 12, min: 12, max: 12 });
  assert.equal(result.domainSignals.some(({ domain, field }) => domain === "github" && field === "fluency_en[1]"), false);
  assert.deepEqual(result.records, records);
});

test("marks inferred domains and honors domain metadata before filenames", async () => {
  const records = [
    { _source_domain: "book", _source_path: "github/part-2.jsonl", id: "B1", sub_path: "" },
    { id: "G1", sub_path: "github/part-3.jsonl" },
    { id: "A1", sub_path: "" },
  ];
  const inferred = await profile(entries(records), { sourceName: "C:\\data\\arxiv_part-6777d8857c6e-000486.jsonl.xz" });
  assert.deepEqual(inferred.domainSources, { metadata: 1, path: 1, filename: 1, unknown: 0 });
  assert.deepEqual(inferred.preview.map(({ domain, domainSource }) => [domain, domainSource]), [
    ["book", "metadata"], ["github", "path"], ["arxiv", "filename"],
  ]);
  const unknown = await profile(entries([records[2]]), { sourceName: "arxiv_backup.jsonl" });
  assert.equal(unknown.preview[0].domain, "unknown");
  assert.equal(unknown.domainSources.unknown, 1);
});

test("reads the entire iterator while bounding preview rows and excerpts", async () => {
  const text = "😀".repeat(600);
  async function* manyRows() {
    for (let line = 1; line <= 2000; line++) {
      yield { line, record: { text, _source_domain: "book", rps_doc_word_count: line } };
    }
  }

  const result = await profile(manyRows(), { sampleSize: 2 });
  assert.equal(result.rows, 2000);
  assert.equal(result.records, null);
  assert.deepEqual(result.preview.map(({ line, length }) => [line, length]), [[1, 600], [2, 600]]);
  assert.ok(result.preview.every(({ excerpt }) => /^(😀)+…$/u.test(excerpt) && excerpt.length <= 240));
  assert.deepEqual(result.signals, [{ field: "rps_doc_word_count", count: 2000, min: 1, max: 2000, mean: 1000.5 }]);
  assert.deepEqual((await profile(manyRows(), { sampleSize: 0 })).preview, []);
});

test("applies inclusive filters using normalized text and selected signal positions", async () => {
  const stats = {};
  const src = [
    { _source_domain: "arxiv", content: "  e\u0301\r\n", fineweb_edu: [0.7] },
    { _source_domain: "github", content: "é", fineweb_edu: [0.7] },
    { _source_domain: "arxiv", content: "é", fineweb_edu: [0.6] },
    { _source_domain: "arxiv", content: "éè", fineweb_edu: [0.7] },
    { _source_domain: "arxiv", content: "é", fineweb_edu: 0.7 },
    { _source_domain: "arxiv", fineweb_edu: [0.7] },
    { content: "É", "fineweb_edu[0]": 0.9 },
  ];

  const output = await Array.fromAsync(preprocess(entries(src), {
    sourceName: "arxiv_part-123-000001.jsonl.xz",
    domains: ["arxiv"], normalize: true, minChars: "1", maxChars: 1,
    signalField: "fineweb_edu[0]", minSignal: 0.7, maxSignal: "0.9",
  }, stats));
  assert.deepEqual(output, [
    { _source_domain: "arxiv", content: "é", fineweb_edu: [0.7] },
    { content: "É", "fineweb_edu[0]": 0.9 },
  ]);
  assert.equal(src[0].content, "  e\u0301\r\n");
  assert.deepEqual(stats, { seen: 7, kept: 2, rejected: 5, duplicates: 0 });
});

test("optional bounds preserve metadata-only rows and unmodified vectors by default", async () => {
  const records = [{ id: "A", content: "raw\r\n", fineweb_edu: [1] }, { id: "B", sub_path: "" }];
  const stats = {};
  assert.deepEqual(await Array.fromAsync(preprocess(entries(records), {
    minChars: "", maxChars: null, minSignal: undefined, maxSignal: "", signalField: "fineweb_edu[0]",
  }, stats)), records);
  assert.deepEqual(stats, { seen: 2, kept: 2, rejected: 0, duplicates: 0 });
});

test("exports signal components by index and strips text only when requested", async () => {
  const raw = {
    text: "alternate body", content: "document body", id: "A1", _source_path: "arxiv/part-0.jsonl",
    dsir_wiki: -1, fineweb_edu: [1], modernbert_readability: [2, null, 8],
    "modernbert_readability[0]": 7, facets: ["statistics"],
  };
  const [result] = await Array.fromAsync(preprocess(entries([raw]), { flatten: true, metadataOnly: true }));

  assert.deepEqual(result, {
    id: "A1", _source_path: "arxiv/part-0.jsonl", dsir_wiki: -1, "fineweb_edu[0]": 1,
    "modernbert_readability[0]": 7, "modernbert_readability[1]": null, "modernbert_readability[2]": 8,
    facets: ["statistics"],
  });
  assert.deepEqual(raw.modernbert_readability, [2, null, 8]);
  assert.equal(raw.content, "document body");
});

test("deduplicates kept sample IDs and normalized exact text in stream order", async () => {
  const stats = {};
  const kept = await Array.fromAsync(preprocess(entries([
    { id: "exact-ID", _source_domain: "other", text: "filtered" },
    { id: "exact-ID", _source_domain: "arxiv", text: "first" },
    { id: "exact-ID", _source_domain: "arxiv", text: "different content" },
    { id: "exact-id", _source_domain: "arxiv", text: "first" },
    { _source_domain: "arxiv", text: "  e\u0301\r\n\ttext " },
    { _source_domain: "arxiv", content: "é\n\ttext" },
    { _source_domain: "arxiv", text: "é\n text" },
    { _source_domain: "arxiv", id: "signal-only", sub_path: "" },
    { _source_domain: "arxiv", id: "signal-only", sub_path: "" },
    { _source_domain: "arxiv", dsir_math: 0 },
    { _source_domain: "arxiv", dsir_math: 0 },
  ]), { domains: ["arxiv"], normalize: true, dedupe: true }, stats));

  assert.deepEqual(kept.map((record) => record.id ?? record.text ?? record.dsir_math), [
    "exact-ID", "exact-id", "é\n\ttext", "é\n text", "signal-only", 0, 0,
  ]);
  assert.equal(kept[0].text, "first");
  assert.deepEqual(stats, { seen: 11, kept: 7, rejected: 1, duplicates: 3 });
});

test("preprocessing advances only as quickly as its consumer", async () => {
  let produced = 0;
  async function* source() {
    for (const record of [{ text: "one" }, { text: "two" }]) {
      produced++;
      yield { record, line: produced };
    }
  }
  const stats = {};
  const iterator = preprocess(source(), {}, stats);
  assert.deepEqual(await iterator.next(), { done: false, value: { text: "one" } });
  assert.equal(produced, 1);
  assert.deepEqual(stats, { seen: 1, kept: 1, rejected: 0, duplicates: 0 });
  await iterator.return();
  assert.equal(produced, 1);
});
