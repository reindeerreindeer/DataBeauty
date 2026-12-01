const assert = require("node:assert/strict");
const test = require("node:test");

const mixtureColumns = ["index", "train_the_pile_arxiv", "train_the_pile_github", "train_the_pile_pile_cc"];
const lossColumns = ["index", "metric/the_pile_arxiv_val_loss", "metric/the_pile_github_val_loss"];
const guideColumns = ["mixture_domain", "quality_domain", "mapping_type", "note"];
const table = (columns, rows) => ({ columns, rows });

function workbench() {
  return require("../dist/regmix-workbench.js");
}

test("recognizes RegMix inputs by headers and suggests the exact split and size", () => {
  const { catalogSources, suggestedLoss } = workbench();
  const asset = (id, sourcePath, columns, batchId) => ({ id, name: sourcePath.split("/").at(-1), sourcePath, type: "table", table: table(columns, []), batchId });
  const mixture = asset("1", "A_data_value/regmix_tables/test_mixture_1B.csv", mixtureColumns, "batch");
  const otherSize = asset("2", "A_data_value/regmix_tables/test_pile_loss_1m.csv", lossColumns, "batch");
  const otherBatch = asset("3", "A_data_value/regmix_tables/test_pile_loss_1B.csv", lossColumns, "copy");
  const counterpart = asset("4", "A_data_value/regmix_tables/test_pile_loss_1B.csv", lossColumns, "batch");
  const guide = asset("5", "A_data_value/domain_mapping_guide.csv", guideColumns, "batch");
  const unrelated = asset("6", "A_data_value/regmix_domain_summary.csv", ["domain", "sample_rows"], "batch");
  const sources = catalogSources([otherSize, guide, otherBatch, mixture, unrelated, counterpart]);
  assert.deepEqual(sources.mixtures.map(item => item.id), ["1"]);
  assert.deepEqual(sources.losses.map(item => item.id), ["2", "3", "4"]);
  assert.deepEqual(sources.guides.map(item => item.id), ["5"]);
  assert.equal(suggestedLoss(mixture, sources.losses).id, "4");
  assert.equal(suggestedLoss(mixture, [otherSize, otherBatch]), null);
  assert.equal(suggestedLoss(mixture, [counterpart, { ...counterpart, id: "7" }]), null);
});

test("aligns exact index values and accounts for duplicates on either side", () => {
  const { analyze } = workbench();
  const mixture = table(mixtureColumns, ["001", "01", "a", "b", "dup", "dup", "blocked", "", 0]
    .map(key => [key, 0.25, 0.25, 0.5]));
  const loss = table(lossColumns, [[1, 9, 9], [" b ", 4, 7], ["a", 5, 8], ["dup", 9, 9],
    ["blocked", 9, 9], ["blocked", 8, 8], [" ", 3, 3], ["0", 3, 1]]);
  const { match, losses } = analyze(mixture, loss, { outcome: "arxiv" });
  assert.equal(match.matched, 3);
  assert.deepEqual(match.mixture, { rows: 9, missing: 1, duplicateKeys: 1, duplicateRows: 2, unmatched: 2, blocked: 1 });
  assert.deepEqual(match.loss, { rows: 8, missing: 1, duplicateKeys: 1, duplicateRows: 2, unmatched: 1, blocked: 1 });
  assert.deepEqual(losses.find(entry => entry.domain === "arxiv"), { domain: "arxiv", n: 3, mean: 4, median: 4, min: 3, max: 5 });
});

test("checks complete, nonnegative recipes against the selected closure tolerance", () => {
  const { analyze } = workbench();
  const mixture = table(mixtureColumns, [[1, "0.500", "0.300", "0.204"], [2, 0.7, 0.3, 0.01],
    [3, -0.5, 0.5, 1], [4, "", 0.5, 0.5], [5, "0.5", "oops", 0.5], [6, 0, 0.5, 0.5]]);
  const loss = table(lossColumns, [[1, 5], [2, 3], [3, 1], [4, 0], [5, 10], [6, 2]]);
  const result = analyze(mixture, loss, { outcome: "arxiv", tolerance: 0.004 });
  assert.equal(result.check.rows, 6);
  assert.equal(result.check.complete, 4);
  assert.equal(result.check.incomplete, 2);
  assert.equal(result.check.negative, 1);
  assert.equal(result.check.outsideTolerance, 1);
  assert.equal(result.check.valid, 2);
  assert.ok(Math.abs(result.check.maxDeviation - 0.01) < 1e-12);
  assert.equal(result.predictors[0].n, 2);
});

test("reports pair counts, signed Pearson correlations, and unmapped guide domains", () => {
  const { analyze } = workbench();
  const mixture = table(mixtureColumns, [[1, 0, 0.9, 0.1], [2, 0.25, 0.65, 0.1], [3, 0.5, 0.4, 0.1], [4, 0.75, 0.15, 0.1]]);
  const loss = table(lossColumns, [[4, "NA", 7], [2, 2, 8], [1, 1, 9], [3, 3, ""]]);
  const guideTable = table(guideColumns, [["arxiv", "arxiv", "direct"], ["github", "(none)", "inferred"]]);
  const { predictors, losses, evidence, table: output } = analyze(mixture, loss, { outcome: "arxiv", guideTable });
  assert.deepEqual(predictors.map(row => row.n), [3, 3, 3]);
  assert.ok(Math.abs(predictors[0].r - 1) < 1e-12);
  assert.ok(Math.abs(predictors[1].r + 1) < 1e-12);
  assert.equal(predictors[2].r, null);
  assert.equal(predictors[0].meanWeight, 0.25);
  assert.equal(predictors[0].qualityDomain, "arxiv");
  assert.equal(predictors[1].qualityDomain, null);
  assert.equal(predictors[1].mappingType, "inferred");
  assert.equal(predictors[2].mappingType, null);
  assert.equal(losses[0].median, 2);
  assert.equal(losses[1].mean, 8);
  assert.equal(output.rows.length, 3);
  assert.ok(output.rows.every(row => row.length === output.columns.length));
  assert.equal(evidence.plots.length, 1);
  assert.equal(evidence.plots[0].type, "bar");
  assert.deepEqual(evidence.plots[0].labels, ["arxiv", "github"]);
});

test("does not claim correlations when all aligned keys lack the selected loss", () => {
  const { analyze } = workbench();
  const result = analyze(table(mixtureColumns, [[0, 0.5, 0, 0.5]]), table(lossColumns, [[0, null, 42]]), { outcome: "arxiv" });
  assert.equal(result.match.matched, 1);
  assert.equal(result.losses[0].n, 0);
  assert.equal(result.losses[0].median, null);
  assert.notEqual(result.losses[1].mean, null);
  assert.ok(result.predictors.every(row => row.n === 0 && row.r === null));
  assert.deepEqual(result.evidence.plots, []);
});
