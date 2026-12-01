const test = require("node:test");
const assert = require("node:assert/strict");
const {
  analyze, associate, describeFields, exportManifest, outputTable
} = require("../dist/dataset-multimodal.js");

const makeDataset = (columns, rows, assets = []) => ({
  name: "example", family: "multimodal", table: { columns, rows }, assets
});
const settings = {
  a: "image", b: "audio", strategy: "ridge", pair: "manifest", semantic: "lexical",
  privacy: "alias", tolerance: .4, offsets: {}, regularization: .02, temperature: .2, inferredWeight: .25
};

test("strict pairing quarantines late and unresolved pairs while retaining rows with a genuinely missing modality", () => {
  const dataset = makeDataset(["sample_id", "image_f1", "audio_f1", "image_timestamp", "audio_timestamp", "audio_path"], [
    ["valid", 1, 3, 0, .1, ""], ["late", 2, 9, 1, 3, ""],
    ["unchecked", 4, 5, 3, "", ""], ["missing", 7, "", 4, "", ""],
    ["unresolved", 7, 9, 5, 5, "nowhere.wav"],
    ["duplicate", 1, 2, 6, 6, ""], ["duplicate", 1, 2, 7, 7, ""],
  ]);
  const config = { ...settings, strategy: "mask", semantic: "embedding", pairQuality: "require-time" };
  const result = analyze(dataset, config);
  assert.deepEqual(result.rows.map((row) => row.fused), [[2], null, null, [7], null, null, null]);
  assert.deepEqual(result.rows[1].pairIssues, ["配对时间超差"]);
  assert.deepEqual(result.rows[4].pairIssues, ["文件引用未解析"]);
  assert.equal(result.totals.quarantined, 5);
  const payload = exportManifest(result, config, "example");
  assert.equal(payload.records[1].pair_processing_status, "隔离待复核");
  assert.equal(payload.records[3].pair_processing_status, "可处理");
});

test("alias exports omit raw manifest fields, media paths, identifiable titles and prompts", () => {
  const dataset = makeDataset(
    ["sample_id", "member_ref", "image_path", "audio_path", "text_path", "image_f1", "audio_f1", "contact"],
    [
      ["original-user42", "secret-member55", "media/original-user42.png", "original-user42.wav", "original-user42.txt", 4, 2, "contact@example.test"],
      ["original-user42", "second-member", "copy/original-user42.png", "", "", 5, "", ""]
    ]
  );
  const config = { ...settings, prompt: "private-prompt42" };
  const result = analyze(dataset, config);
  const payload = exportManifest(result, config, "private-dataset42");
  assert.equal(payload.records[0].sample_id, "DB-0001");
  assert.equal(payload.records[1].sample_id, "DB-0001");
  assert.equal(payload.records[0].privacy_review, "需复核");
  assert.doesNotMatch(JSON.stringify(payload), /original-user42|secret-member55|second-member|private-prompt42|private-dataset42|contact@example|image_path/);
});

test("a private external identifier is not detected as an embedding feature", () => {
  const { features } = describeFields({ columns: ["image_id", "image_externalId", "image_code", "image_f1"], rows: [[1234, 1379, 829, .52]] });
  assert.deepEqual(features.image, [3]);
});

test("manifest-relative paths resolve before basename matching and explicit nested misses stay unresolved", () => {
  const dataset = makeDataset(
    ["sample_id", "image_filename", "audio_path"],
    [["one", "photos/view.png", "missing/clip.wav"]],
    [
      { type: "image", sourcePath: "batch/photos/view.png", info: { width: 10, height: 10, luminance: .5 } },
      { type: "image", sourcePath: "other/photos/view.png", info: { width: 20, height: 20, luminance: .5 } },
      { type: "audio", sourcePath: "existing/clip.wav", info: { duration: 2, peak: 1, silenceFraction: 0 } }
    ]
  );
  dataset.assets.push({ type: "table", table: dataset.table, sourcePath: "batch/manifest.csv" });
  const matched = associate(dataset);
  assert.equal(matched.samples[0].modal.image.asset.info.width, 10);
  assert.equal(matched.samples[0].modal.audio.asset, null);
  assert.equal(matched.unresolved, 1);
  assert.equal(matched.unused, 2);
});

test("same-space mask fusion averages actual observations, uses one available vector and leaves full gaps empty", () => {
  const dataset = makeDataset(["sample_id", "image_f1", "image_f2", "audio_f1", "audio_f2"], [
    ["one", 1, 3, 3, 5], ["two", 6, 8, "", ""], ["three", "", "", 4, 6], ["four", "", "", "", ""]
  ]);
  const config = { ...settings, strategy: "mask", semantic: "embedding" };
  const result = analyze(dataset, config);
  assert.deepEqual(result.rows.map(({ fused }) => fused), [[2, 4], [6, 8], [4, 6], null]);
  assert.deepEqual(result.rows.map(({ mask }) => [mask[2], mask[3]]), [[1, 1], [1, 0], [0, 1], [0, 0]]);
  assert.ok(result.rows.every(({ inference }) => !inference));
  assert.ok(analyze(dataset, { ...config, semantic: "lexical" }).rows.every(({ fused }) => fused === null));
});

test("lexical alignment measures two available modality captions and avoids self-matching text fallback", () => {
  const dataset = makeDataset(["sample_id", "image_caption", "text_caption"], [
    ["both", "蓝色蓝色 红色", "蓝色蓝色 红色"], ["text-only", "", "设备发热"]
  ]);
  const result = analyze(dataset, { ...settings, b: "text", strategy: "mask" });
  assert.equal(result.totals.comparable, 1);
  assert.ok(Math.abs(result.rows[0].semantic - 1) < 1e-12);
  assert.equal(result.rows[1].semantic, null);
});

test("two redacted contact values do not become evidence of lexical agreement", () => {
  const dataset = makeDataset(["sample_id", "image_caption", "audio_caption"], [
    ["one", "foo@example.test", "different@example.test"]
  ]);
  const result = analyze(dataset, { ...settings, strategy: "mask" });
  assert.equal(result.rows[0].semantic, null);
  assert.equal(result.totals.privacy, 1);
});

test("chronological fit excludes duplicate keys and keeps equal availability timestamps entirely in holdout", () => {
  const columns = ["sample_id", "image_time_s", "audio_time_ms", "image_f1", "audio_f1"];
  const input = [
    ["a", 0, 500, 1, 3], ["b", 1, 1500, 2, 5], ["c", 2, 2500, 3, 7],
    ["d", 2.2, 3500, 4, 9], ["e", 3.0, 3500, 5, 11], ["f", 4.0, 4500, 6, 13],
    ["dup", 0, 400, 12, 100], ["dup", 5, 5100, 13, 250],
    ["missing", 5, "", 7, ""]
  ];
  const result = analyze(makeDataset(columns, input), settings);
  assert.equal(result.alignment.timed, true);
  assert.equal(result.alignment.pairCount, 6);
  assert.equal(result.alignment.trainCount, 3);
  assert.equal(result.alignment.testCount, 3);
  assert.ok(result.alignment.maes[0] < .1);
  assert.equal(result.rows[0].distance, .5);
  assert.equal(result.rows.at(-1).mask[3], 0);
  assert.ok(Math.abs(result.rows.at(-1).inference[0] - 15) < .1);
  const corrupted = input.map((row, index) => index >= 3 && index <= 7 ? [...row.slice(0, -1), 999] : row);
  const second = analyze(makeDataset(columns, corrupted), settings);
  assert.deepEqual(second.rows.at(-1).inference, result.rows.at(-1).inference);
  assert.ok(second.alignment.maes[0] > 900);
});

test("a compensation weight is an explicit derived field and observed masks stay unchanged", () => {
  const dataset = makeDataset(["sample_id", "image_f1", "audio_f1"], [
    ["a", 1, 2], ["b", 2, 4], ["c", 3, 6], ["d", 4, 8], ["missing", 5, ""]
  ]);
  const result = analyze(dataset, { ...settings, inferredWeight: .15 });
  const out = outputTable(result, settings);
  const get = (row, col) => out.rows[row][out.columns.indexOf(col)];
  assert.equal(get(0, "audio_feature_weight"), 1);
  assert.equal(get(4, "audio_feature_weight"), .15);
  assert.equal(get(4, "audio_observed"), 0);
  assert.equal(get(4, "audio_features_observed"), 0);
  assert.equal(get(4, "audio_feature_provenance"), "补偿");
  assert.ok(result.rows[4].fused.every(Number.isFinite));
});

test("a decimal time difference on the tolerance boundary counts after the target offset", () => {
  const dataset = makeDataset(["sample_id", "image_time_s", "audio_time_ms", "image_f1", "audio_f1"], [
    ["one", 4, 3900, 1, 2], ["two", 4, 3901, 1, 2]
  ]);
  const result = analyze(dataset, { ...settings, strategy: "mask", offsets: { audio: .5 } });
  assert.deepEqual(result.rows.map(({ timeAligned }) => timeAligned), [true, false]);
});

test("prompt words change attention weights through donor captions", () => {
  const dataset = makeDataset(["sample_id", "image_f1", "audio_f1", "audio_caption"], [
    ["a", 1, 10, "红色"], ["b", 1, 30, "蓝色"], ["c", 1, 30, "蓝色"], ["d", 1, 19, "红色"], ["missing", 1, "", ""]
  ]);
  const config = { ...settings, strategy: "attention", temperature: .04 };
  const red = analyze(dataset, { ...config, prompt: "红色" });
  const blue = analyze(dataset, { ...config, prompt: "蓝色" });
  assert.ok(red.rows[4].inference[0] < 12);
  assert.ok(blue.rows[4].inference[0] > 28);
});
