const test = require("node:test");
const assert = require("node:assert/strict");
const Corpus = require("../dist/corpus-quality.js");
const RegMix = require("../dist/regmix-workbench.js");

test("threshold comparison reads one stream and keeps all rows in domain denominators", async () => {
  const records = [
    { domain: "A", text: "一 二 samples", rps_clean: [0.9] },
    { domain: "B", text: "一 二 samples", rps_clean: [0.8] },
    { domain: "B", text: "other", rps_clean: [0.4] },
    { domain: "B", text: "missing score" },
  ];
  async function* entries() { for (const record of records) yield { record }; }
  const report = await Corpus.compareThresholds(entries(), { field: "rps_clean[0]", levels: [0.5, 0.9], direction: "above" });
  assert.equal(report.rows, 4);
  assert.equal(report.valid, 3);
  assert.deepEqual(report.scenarios.map(({ kept, tokens, duplicate }) => [kept, tokens, duplicate]),
    [[4, 9, 1], [2, 6, 1], [1, 3, 0]]);
  assert.deepEqual(report.domains.map(({ domain, total, kept }) => [domain, total, kept]),
    [["A", 1, [1, 1, 1]], ["B", 3, [3, 1, 0]]]);
});

test("RegMix holds identical recipes in one split and assesses an independent test set", () => {
  const pairs = Array.from({ length: 100 }, (_, key) => ({
    key: String(key), weights: [key / 100, 1 - key / 100], loss: 10 - key / 20,
  }));
  pairs.push({ ...pairs[13], key: "repeat-13" });
  const result = RegMix.validatePrediction(pairs, { seed: 91 });
  assert.equal(result.uniqueRecipes, 100);
  const split = result.splits.find((entry) => entry.keys.includes("13"));
  assert.ok(split.keys.includes("repeat-13"));
  assert.equal(result.splits.reduce((total, part) => total + part.keys.length, 0), 101);
  assert.ok(result.model.mae < result.baseline.mae / 10);
  assert.ok(result.calibrationRadius >= 0);
  assert.ok(result.candidates.every((entry) => entry.low <= entry.predicted && entry.high >= entry.predicted));
});
