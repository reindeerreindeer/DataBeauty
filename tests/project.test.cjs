const test = require("node:test");
const assert = require("node:assert/strict");
const Project = require("../dist/project.js");
const Tabular = require("../dist/dataset-tabular.js");

const source = { id: "local-1", name: "stations.csv", type: "table",
  file: new Blob(["site,reading\nA,10\nA,\nA,30\n"]),
  table: { columns: ["site", "reading"], rows: [["A", "10"], ["A", ""], ["A", "30"]] } };

test("project packages verify source content and reproduce chained table operations in order", async () => {
  const journal = Project.createJournal();
  const impute = journal.record({ kind: "table", title: "填补缺失", sourceId: source.id,
    settings: { operation: "impute", method: "mean", columns: [1] } });
  journal.record({ kind: "table", title: "缩放", sourceId: source.id, previous: impute,
    settings: { operation: "scale", method: "minmax", columns: [1] } });
  const manifest = await journal.build([source]);
  assert.equal(manifest.format, "databeauty.project");
  assert.equal(manifest.sources[0].descriptor.fingerprint.length, 64);
  assert.deepEqual(manifest.steps.map((step) => step.input), [{ source: "source-1" }, { step: impute, output: 0 }]);
  assert.equal(JSON.stringify(manifest).includes('["A","10"]'), false);
  
  const identical = { ...source, id: "new-id", name: "renamed.csv", file: new Blob(["site,reading\nA,10\nA,\nA,30\n"]) };
  const replayed = await Project.replay(manifest, [identical], {
    table: (asset, step) => Tabular.runTable(asset.table, step.settings),
  });
  const calculate = (table, step) => Tabular.runTable(table, step.settings).table;
  assert.deepEqual(replayed.results.get(manifest.steps[1].id).table,
    calculate(calculate(source.table, manifest.steps[0]), manifest.steps[1]));
  assert.equal(replayed.bindings.get("source-1").id, "new-id");

  await assert.rejects(Project.replay(manifest, [{ ...identical, file: new Blob(["site,reading\nA,99\n"]) }],
    { table: () => assert.fail("mismatched source must not run") }), /stations\.csv/);
});

test("a derived output can be a replay input, and invalid references cannot run", async () => {
  const journal = Project.createJournal();
  const first = journal.record({ kind: "table", title: "处理", sourceId: source.id, settings: { operation: "impute" } });
  journal.record({ kind: "time", title: "继续处理", sourceId: "derived", settings: { timeUnit: "s" } });
  const manifest = await journal.build([source, { id: "derived", name: "derived.csv", type: "table", project: { step: first, output: 1 } }]);
  assert.deepEqual(manifest.steps[1].input, { step: first, output: 1 });
  const result = await Project.replay(manifest, [source], {
    table: () => ({ table: source.table, extras: [{ name: "派生", table: { columns: ["v"], rows: [["42"]] } }] }),
    time: (asset) => ({ table: asset.table }),
  });
  assert.equal(result.results.get(manifest.steps[1].id).table.rows[0][0], "42");
  const invalid = structuredClone(manifest);
  invalid.steps[1].input.step = invalid.steps[1].id;
  assert.throws(() => Project.read(invalid), /依赖/);
});
