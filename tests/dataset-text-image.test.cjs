const test = require("node:test");
const assert = require("node:assert/strict");
const {
  loadTextSources, textRecords, prepareText, modelInput, textCleanedTable,
  imageVariant, processPixels, segmentPixels, encodeNpy
} = require("../dist/dataset-text-image.js");

test("text ingestion decodes GB18030 bytes and reads only the chosen record column", async () => {
  const file = new Blob([Uint8Array.of(0x44, 0x2c, 0x54, 0x0a, 0x31, 0x2c, 0xc4, 0xe3, 0xba, 0xc3, 0x0a)]);
  const sources = await loadTextSources({ assets: [{ name: "records.csv", file, type: "table" }] }, { encoding: "gb18030" });
  const { records, columns, selected } = textRecords(sources, "T");
  assert.deepEqual(columns, ["D", "T"]);
  assert.equal(selected, "T");
  assert.deepEqual(records.map(({ text, fields }) => [text, fields]), [["你好", { D: "1" }]]);
});

test("automatic decoding keeps the same UTF-8 or GB18030 text as the standard importer", async () => {
  const file = new Blob([Uint8Array.of(0xc4, 0xe3, 0xba, 0xc3)]);
  const sources = await loadTextSources({ assets: [{ name: "review.txt", file, type: "text" }] });
  assert.deepEqual(textRecords(sources).records.map(({ text }) => text), ["你好"]);
});

test("a workbook sheet uses the parsed cells instead of trying to decode its binary container", async () => {
  const table = { columns: ["评论", "分数"], rows: [["准确", 5]] };
  const file = new File([Uint8Array.of(80, 75, 3, 4, 0)], "notes.xlsx");
  const sources = await loadTextSources({ assets: [
    { name: "notes.xlsx · 评分", sourcePath: "inputs/notes.xlsx#评分", file, table, type: "table" }
  ] });
  assert.deepEqual(textRecords(sources).records.map(({ text, fields }) => [text, fields]), [["准确", { 分数: 5 }]]);
});

test("structured JSON selected by application MIME preserves a record without a filename suffix", async () => {
  const file = new File(['[{"text":"说明","group":"G"}]'], "review", { type: "application/json" });
  const sources = await loadTextSources({ assets: [{ name: "review", file, type: "table" }] });
  assert.deepEqual(textRecords(sources).records.map(({ text, fields }) => [text, fields]), [["说明", { group: "G" }]]);
});

test("JSONL uses stable line references and keeps metadata, including a missing text field", async () => {
  const sources = await loadTextSources({ assets: [{ name: "posts.jsonl", type: "text", text: '\uFEFF{"label":2,"review":"满意"}\n\n{"label":0}\n' }] });
  const { records, selected } = textRecords(sources);
  assert.equal(selected, "review");
  assert.deepEqual(records.map(({ row, text, fields }) => [row, text, fields]), [
    [1, "满意", { label: 2 }], [3, "", { label: 0 }]
  ]);
});

test("missing structured rows are reported while valid text files remain usable", async () => {
  const sources = await loadTextSources({ assets: [
    { name: "bad.jsonl", type: "text", text: '{"review": "good"}\nnot json' },
    { name: "good.txt", type: "text", text: "usable" }
  ] });
  assert.match(sources.errors[0], /bad\.jsonl.+2/);
  assert.deepEqual(textRecords(sources).records.map((record) => record.text), ["usable"]);
});

test("normalized duplicate rows do not leak into vocabulary counts or chunks", () => {
  const settings = { chunkLength: 3, overlap: 1, sequenceLength: 4, vocabSize: 2 };
  const result = prepareText([
    { source: "a.txt", row: 1, text: "\uFEFFＡ  b\r\nc d e f" },
    { source: "a.txt", row: 2, text: "a b c d e f" },
    { source: "a.txt", row: 3, text: " " }
  ], settings);
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.emptyCount, 1);
  assert.equal(result.documents[0].cleaned, "a b c d e f");
  assert.deepEqual(result.positions.map(({ start, end }) => [start, end]), [[0, 3], [2, 5], [4, 6]]);
  assert.deepEqual(result.vocabulary.map(({ token, id, count }) => [token, id, count]), [
    ["[PAD]", 0, 0], ["[UNK]", 1, 0], ["a", 2, 1], ["b", 3, 1]
  ]);
  assert.deepEqual(modelInput(result, result.positions[0]).input_ids, [2, 3, 1, 0]);
  assert.deepEqual(modelInput(result, result.positions[0]).attention_mask, [1, 1, 1, 0]);
});

test("word-cloud frequencies filter common Chinese and English words from the retained records", () => {
  const input = [
    { source: "mixed.txt", row: 1, text: "这是 的 的 没有 THE and 轴承 轴承 1001 https://example.test/data" },
    { source: "mixed.txt", row: 2, text: "以及 the 轴承 温度 温度 ＴＥＭＰ temp" },
    { source: "mixed.txt", row: 3, text: "以及 the 轴承 温度 温度 ＴＥＭＰ temp" },
  ];
  const result = prepareText(input);
  assert.deepEqual(result.keywords.terms, [
    { token: "轴承", count: 3, documents: 2 },
    { token: "temp", count: 2, documents: 1 },
    { token: "温度", count: 2, documents: 1 },
  ]);
  assert.ok(result.documents[0].tokens.includes("and"));
  assert.ok(result.keywords.excluded.some(({ token }) => token === "没有"));
  assert.ok(result.keywords.stopTokens >= 8);
  assert.equal(result.keywords.records, 2);
});

test("custom phrases and protected terms apply before thresholds without rewriting cleaned text", () => {
  const result = prepareText([{ source: "custom.txt", row: 1, text: "in practice 安全 设备管理 温度 泵 ＵＩ" }], {
    stopwordPreset: "none", customStopwords: "in practice，安全，设备管理", protectedKeywords: "设备管理\n泵\nUI",
    keywordMinFrequency: 2,
  });
  assert.deepEqual(result.keywords.terms.map(item => item.token), ["ui", "泵", "设备管理"]);
  assert.match(result.documents[0].cleaned, /in practice 安全/);
  assert.equal(result.keywords.stopTokens, 3);
});

test("opt-in model filtering removes stop tokens before vocabulary and skips empty model sequences", () => {
  const result = prepareText([
    { source: "model.txt", row: 1, text: "the and" },
    { source: "model.txt", row: 2, text: "the 温度 轴承" }
  ], { applyStopwordsToModel: true });
  assert.deepEqual(result.documents.map(document => document.tokens), [[], ["温度", "轴承"]]);
  assert.deepEqual(result.positions.map(position => position.document), [1]);
  assert.equal(result.modelStopTokens, 3);
  assert.match(result.documents[0].cleaned, /the and/);
});

test("model stopwords respect word boundaries even when the model takes individual characters", () => {
  const result = prepareText([{ source: "characters.txt", row: 1, text: "The thermal camera, and bearing" }], {
    tokenizer: "character", applyStopwordsToModel: true,
  });
  assert.equal(result.documents[0].tokens.join(""), "thermalcamera,bearing");
  assert.equal(result.modelStopTokens, 2);
});

test("Chinese source words, lexicon scores and seed-controlled augmentation change real model input", () => {
  const input = [{ source: "评论.txt", row: 1, text: "满意 满意 失望 excellent service quick smooth" }];
  const settings = { seed: 42, augmentation: "drop", variants: 2, chunkLength: 8, overlap: 0, sequenceLength: 3 };
  const result = prepareText(input, settings);
  assert.deepEqual(result.documents[0].tokens.slice(0, 3), ["满意", "满意", "失望"]);
  const { label, score, hits } = result.documents[0].sentiment;
  assert.deepEqual({ label, score, hits }, { label: "混合", score: 2, hits: 4 });
  assert.equal(result.positions.length, 3);
  assert.equal(modelInput(result, result.positions[0]).truncated, 4);
  assert.equal(modelInput(result, result.positions[1]).tokens.length, 6);
  assert.deepEqual(modelInput(result, result.positions[1]), modelInput(prepareText(input, settings), result.positions[1]));
  assert.throws(() => prepareText(input, { chunkLength: 3, overlap: 3 }), /重叠/);
});

test("sentiment distinguishes factual and explicit neutrality from mixed or insufficient evidence", () => {
  const texts = ["入口周一 09:30 开放，展厅有三扇门。", "设备运行正常，未见异常。", "The visit starts at 10:30.",
    "讲解很清晰，但画面卡住了。", "阿塔欧西恩 goodbye"];
  const result = prepareText(texts.map((text, row) => ({ source: "comments.txt", row: row + 1, text })));
  const sentiments = result.documents.map(({ sentiment }) => sentiment);
  assert.deepEqual(sentiments.map(({ label }) => label), ["中性", "中性", "中性", "混合", "证据不足"]);
  assert.deepEqual(sentiments.map(({ score }) => score), [0, 0, 0, 0, null]);
  assert.ok(sentiments.slice(0, 4).every(({ evidence }) => evidence.length > 0));
  assert.deepEqual(sentiments[4].evidence, []);
  const exported = textCleanedTable(result);
  const evidenceIndex = exported.columns.indexOf("判定线索");
  assert.ok(evidenceIndex >= 0);
  assert.match(exported.rows[0][evidenceIndex], /中性/);
});

test("Chinese and English negation alter nearby cues without leaking across punctuation or stopword settings", () => {
  const texts = ["我并不太满意。", "It's not very good.", "Not bad at all.", "没有明显问题。",
    "I did not attend; the exhibit was excellent.", "Not only good, but also recommended."];
  const records = texts.map((text, row) => ({ source: "polarity.txt", row: row + 1, text }));
  const plain = prepareText(records);
  const filtered = prepareText(records, { applyStopwordsToModel: true, customStopwords: "not;good;满意" });
  assert.deepEqual(plain.documents.map(({ sentiment }) => sentiment.label), ["负向", "负向", "正向", "中性", "正向", "正向"]);
  assert.match(plain.documents[0].sentiment.evidence[0].phrase, /并不太满意/);
  assert.equal(plain.documents[0].sentiment.evidence[0].rule, "否定");
  assert.deepEqual(filtered.documents.map(row => row.sentiment), plain.documents.map(row => row.sentiment));
});

test("built-in exhibition feedback has evidence-backed categories for ordinary recorded text", async () => {
  require("../dist/dataset-examples.js");
  const samples = await globalThis.DataBeautyExamples.create("text");
  const sources = await loadTextSources({ assets: samples.map(asset => ({ ...asset, name: asset.file.name })) });
  const { documents } = prepareText(textRecords(sources).records);
  const labels = documents.map(row => row.sentiment.label);
  assert.ok(labels.length >= 350);
  assert.ok(["负向", "中性", "混合"].every(label => labels.includes(label)));
  assert.ok(labels.filter(label => label === "证据不足").length < labels.length / 4);
});

test("contact masking protects source references, cleaned exports and nested model fields while preserving other text", () => {
  const record = {
    source: "team@example.test.csv", row: 4,
    text: "Ａ线 ｄｅｍｏ＠ｅｘａｍｐｌｅ．ｔｅｓｔ，+86 138 0013 8000，https://example.test/a?q=private！保留说明。",
    fields: { category: "保留", contacts: [13900139000, { "case@example.test": "www.example.test/info" }] }
  };
  const original = prepareText([record]);
  assert.equal(original.documents[0].text, record.text);
  assert.ok(textCleanedTable(original).columns.includes("原文"));

  const result = prepareText([record], { unicode: "none", lowercase: false, redactContacts: true });
  const document = result.documents[0];
  assert.equal(document.source, "[EMAIL] · 来源 1");
  assert.equal(document.cleaned, "Ａ线 [EMAIL]，[MOBILE]，[URL]！保留说明。");
  assert.equal(Object.hasOwn(document, "text"), false);
  assert.deepEqual(result.redactions, {
    text: { email: 1, mobile: 1, url: 1 }, fields: { email: 1, mobile: 1, url: 1 }
  });
  const table = textCleanedTable(result);
  const output = modelInput(result, result.positions[0]);
  assert.ok(!table.columns.includes("原文"));
  assert.deepEqual(output.fields, { category: "保留", contacts: ["[MOBILE]", { "[EMAIL]": "[URL]" }] });
  assert.doesNotMatch(JSON.stringify([result.documents, table, output]), /example\.test|13900139000|138 0013 8000|private/);
});

test("length filtering and exact deduplication preserve first-source references without treating redaction as an equality key", () => {
  const result = prepareText([
    { source: "a.txt", row: 1, text: " " },
    { source: "a.txt", row: 2, text: "short" },
    { source: "a.txt", row: 3, text: "contact a@example.test" },
    { source: "a.txt", row: 4, text: "contact b@example.test" },
    { source: "b.txt", row: 1, text: "contact b@example.test" },
    { source: "b.txt", row: 2, text: "one two three" }
  ], { tokenizer: "space", minTokens: 2, maxTokens: 2, redactContacts: true });
  assert.deepEqual(result.documents.map(({ row, cleaned }) => [row, cleaned]), [
    [3, "contact [EMAIL]"], [4, "contact [EMAIL]"]
  ]);
  assert.deepEqual(result.removed, [
    { source: "a.txt", row: 1, tokenCount: 0, reason: "empty" },
    { source: "a.txt", row: 2, tokenCount: 1, reason: "below" },
    { source: "b.txt", row: 1, tokenCount: 2, reason: "duplicate", retainedSource: "a.txt", retainedRow: 4 },
    { source: "b.txt", row: 2, tokenCount: 3, reason: "above" }
  ]);
  assert.throws(() => prepareText([], { minTokens: 4, maxTokens: 3 }), /词元数/);
});

test("a true 3 × 3 mean filter reduces an impulse and leaves alpha intact", () => {
  const pixels = new Uint8ClampedArray(36);
  for (let index = 3; index < pixels.length; index += 4) pixels[index] = 255;
  pixels.set([255, 255, 255], 16);
  const result = processPixels(pixels, 3, 3, { denoise: "mean" });
  assert.deepEqual([...result.slice(16, 20)], [28, 28, 28, 255]);
  assert.deepEqual([...pixels.slice(16, 20)], [255, 255, 255, 255]);
});

test("3 × 3 median denoising ignores invisible colors and preserves partially transparent foreground", () => {
  const input = new Uint8ClampedArray(36);
  input.set([10, 90, 40, 255], 12);
  input.set([250, 1, 252, 120], 16);
  input.set([210, 220, 230, 0], 20);
  const result = processPixels(input, 3, 3, { denoise: "median" });
  assert.deepEqual([...result.slice(16, 20)], [10, 90, 40, 120]);
  assert.deepEqual([...result.slice(20, 24)], [210, 220, 230, 0]);
  assert.deepEqual([...input.slice(16, 20)], [250, 1, 252, 120]);
});

test("robust image contrast uses visible luminance percentiles and keeps constant images stable", () => {
  const grayPixels = (values) => new Uint8ClampedArray(values.flatMap(([value, alpha]) => [value, value, value, alpha]));
  const input = grayPixels([[0, 0], [50, 255], [125, 255], [200, 255], [255, 0]]);
  const settings = { levels: "percentile" };
  assert.deepEqual(processPixels(input, 5, 1, settings),
    grayPixels([[0, 0], [0, 255], [128, 255], [255, 255], [255, 0]]));
  const constant = grayPixels([[120, 80], [120, 255]]);
  assert.deepEqual(processPixels(constant, 2, 1, settings), constant);
  const outliers = grayPixels([[10, 255], ...Array(49).fill([50, 255]), [125, 255], ...Array(49).fill([200, 255]), [250, 255]]);
  const stretched = processPixels(outliers, outliers.length / 4, 1, settings);
  assert.deepEqual([stretched[4], stretched[50 * 4], stretched[51 * 4]], [0, 128, 255]);
});

test("thresholding writes a real binary mask, preserves foreground alpha and ignores transparent pixels", () => {
  const pixels = new Uint8ClampedArray([240, 240, 240, 190, 5, 5, 5, 255, 255, 255, 255, 0]);
  const { mask, foreground, fraction } = segmentPixels(pixels, 128, "bright");
  assert.deepEqual([...mask], [255, 0, 0]);
  assert.deepEqual([...foreground], [240, 240, 240, 190, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(fraction, 1 / 3);
});

test("NumPy export uses HWC little-endian Float32 and composites transparent RGB over white", async () => {
  const blob = encodeNpy(new Uint8ClampedArray([0, 128, 255, 255, 10, 20, 30, 0]), 2, 1, { normalization: "signed", channels: "rgb" });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 8)], [147, 78, 85, 77, 80, 89, 1, 0]);
  const view = new DataView(bytes.buffer);
  const headEnd = 10 + view.getUint16(8, true);
  const header = new TextDecoder().decode(bytes.slice(10, headEnd));
  assert.match(header, /'descr': '<f4'.*'shape': \(1, 2, 3\)/);
  assert.equal(headEnd % 16, 0);
  assert.equal(bytes.length - headEnd, 24);
  assert.deepEqual([0, 4, 8, 12, 16, 20].map((offset) => view.getFloat32(headEnd + offset, true)), [-1, Math.fround(1 / 255), 1, 1, 1, 1]);
});

test("constant grayscale images yield zero standard scores and seeded image variants remain reproducible", async () => {
  const blob = encodeNpy(new Uint8ClampedArray([50, 50, 50, 255, 50, 50, 50, 255]), 1, 2, { normalization: "standard", channels: "grayscale" });
  const bytes = await blob.arrayBuffer();
  assert.deepEqual([...new Uint8Array(bytes).slice(-8)], new Array(8).fill(0));
  const first = imageVariant("objects/a.png", 1, { seed: 9 });
  assert.deepEqual(first, imageVariant("objects/a.png", 1, { seed: 9 }));
  assert.notDeepEqual(first, imageVariant("objects/a.png", 2, { seed: 9 }));
  assert.notDeepEqual(first, imageVariant("objects/a.png", 1, { seed: 10 }));
});
