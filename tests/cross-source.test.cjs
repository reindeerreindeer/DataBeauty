const test = require("node:test");
const assert = require("node:assert/strict");
const mm = require("../dist/dataset-multimodal.js");
const core = require("../dist/core.js");
const cross = require("../dist/cross-source.js");

const table = rows => ({ columns: ["sample_id", "group", "time", "x", "y"], rows });
const left = { modality: "image", key: 0, group: 1, time: 2, unit: "s", features: [3] };
const right = { ...left, modality: "audio", unit: "ms" };
const options = { left, right, mode: "past", tolerance: .5, offset: 0, reuse: false };
const run = (a, b, overrides) => cross.align(table(a), table(b), { ...options, ...overrides });
const column = (result, name) => result.table.rows.map(row => row[result.table.columns.indexOf(name)]);

test("cross-source keeps every reference row, leading zeros and group boundaries on an exact join", () => {
  const result = run([["01", "A", 2, 1], ["01", "B", 3, 2], ["1", "A", 4, 3], ["", "A", 6, 4], ["a", "", 7, 5]],
    [["01", "B", 3000, 20], ["01", "A", 2000, 10], ["", "A", 6000, 11], ["a", "", 7000, 12]], { mode: "key" });
  assert.deepEqual(column(result, "audio_f1"), [10, 20, "", "", ""]);
  assert.deepEqual(column(result, "target_row"), [2, 1, "", "", ""]);
  assert.equal(result.metrics.missingLeftKeys, 1);
  assert.equal(result.metrics.missingRightKeys, 1);
  assert.equal(result.metrics.missingLeftGroups, 1);
  assert.equal(result.metrics.unused, 2);
  assert.equal(mm.associate({ table: result.table }).duplicate, 0);
});

test("duplicate targets and equal distances are quarantined, with candidate rows for review", () => {
  const a = [["x", "A", 1, 7]], b = [["x", "A", 900, 3], ["x", "A", 1100, 4]];
  for (const mode of ["key", "nearest"]) {
    const result = run(a, b, { mode });
    assert.equal(result.metrics.ambiguous, 1);
    assert.equal(result.metrics.duplicateRightKeys, 2);
    assert.deepEqual(column(result, "audio_f1"), [""]);
    assert.deepEqual(result.records[0].candidates, [1, 2]);
    assert.deepEqual(column(result, "target_row"), [""]);
  }
});

test("history guards both raw and corrected times and never substitutes a later observation", () => {
  const a = [["a", "X", 1, 7], ["b", "Y", 2, 8], ["c", "Z", 3, 9]];
  const b = [["future", "X", 1001, 1], ["previous", "X", 900, 2], ["too late", "Y", 2010, 3], ["bad", "Z", "?", 4]];
  const result = run(a, b, { offset: -.02 });
  assert.deepEqual(column(result, "audio_f1"), [2, "", ""]);
  assert.equal(result.metrics.invalidRightTimes, 1);
  assert.equal(result.metrics.future, 0);
  assert.equal(run(a, b, { offset: .2 }).metrics.matched, 0);
  const near = run(a, b, { mode: "nearest" });
  assert.deepEqual(column(near, "target_row"), [1, 3, ""]);
  assert.equal(near.metrics.future, 2);
});

test("chronological one-use matching falls back to an available earlier candidate and restores input order", () => {
  const a = [["b", "g", 1.1, 2], ["a", "g", 1, 1], ["c", "g", 1.2, 3]];
  const b = [["x", "g", 800, 5], ["y", "g", 980, 7]];
  const single = run(a, b);
  assert.deepEqual(column(single, "target_row"), [1, 2, ""]);
  assert.equal(single.metrics.occupied, 1);
  const many = run(a, b, { reuse: true });
  assert.deepEqual(column(many, "target_row"), [2, 2, 2]);
  assert.equal(many.metrics.reused, 2);
  assert.equal(many.metrics.used, 1);
  assert.equal(many.metrics.complete, 3);
});

test("mixed ISO and numeric units, zero tolerance and corrected timestamps feed the actual multimodal reader", () => {
  const result = run([["i", "A", "2026-01-01T08:00:01+08:00", "3.4"]], [["j", "A", 1767225600750, "0"]],
    { tolerance: 0, offset: .25 });
  assert.equal(result.metrics.matched, 1);
  const sample = mm.associate({ table: result.table }).samples[0];
  assert.equal(sample.modal.image.time, 1767225601);
  assert.equal(sample.modal.audio.time, sample.modal.image.time);
  assert.deepEqual(sample.modal.image.vector, [3.4]);
  assert.deepEqual(sample.modal.audio.vector, [0]);
  assert.equal(result.metrics.median, 0);
  assert.equal(result.metrics.p95, 0);
  assert.equal(result.metrics.bins.reduce((a, b) => a + b, 0), 1);
});

test("a far-away or missing timestamp cannot widen tolerance or count as future information", () => {
  const far = run([["s", "g", 1, 1]], [["old", "g", 300, 2], ["far", "g", 1e23, 3]], { mode: "nearest", tolerance: .05 });
  assert.equal(far.metrics.matched, 0);
  const missing = run([["a", "g", -1, 1]], [["a", "g", "", 2]], { mode: "key" });
  assert.equal(missing.metrics.future, 0);
  assert.equal(missing.metrics.timed, 0);
});

test("a nearest match can consume an upcoming target without skipping the remaining predecessor", () => {
  const a = [["a", "g", 1, 1], ["b", "g", 1.2, 2], ["c", "g", 1.3, 3]];
  const b = [["pre", "g", 900, 1], ["post", "g", 1050, 2], ["late", "g", 2000, 3]];
  const r = run(a, b, { mode: "nearest", tolerance: .4 });
  assert.deepEqual(column(r, "target_row"), [2, 1, ""]);
  assert.equal(r.metrics.future, 1);
  assert.equal(r.metrics.occupied, 1);
});

test("scoped keys and surrogate sample IDs cannot collide with user input or expose raw values in evidence", () => {
  const a = [["DB-A-2", "g", 1, 2], ["", "g", 2, 4], ["private@company.test", "g", 3, 7]];
  const b = [["DB-A-2", "", 1000, 3], ["private@company.test", "", 2900, 9]];
  const r = run(a, b, { left: { ...left, group: -1 }, right: { ...right, group: -1 } });
  assert.equal(new Set(column(r, "sample_id")).size, 3);
  assert.doesNotMatch(JSON.stringify(cross.evidence(r)), /private@company/);
});

test("untimed exact joins work, and incomplete pairs never count as fully observed", () => {
  const cfg = { mode: "key", left: { ...left, time: -1 }, right: { ...right, time: -1 } };
  const result = run([["q", "g", "", 1], ["r", "g", "", 2]], [["q", "g", "", ""], ["r", "g", "", 1]], cfg);
  assert.equal(result.metrics.matched, 2);
  assert.equal(result.metrics.complete, 1);
  assert.equal(result.metrics.median, null);
  assert.deepEqual(column(result, "audio_f1"), ["", 1]);
  assert.equal(result.metrics.timed, 0);
});

test("offset inference uses unique paired anchors, excludes duplicated keys and reports conflicting clocks", () => {
  const a = [1, 2, 3, 4, 5, 6].map(x => [String(x), "g", x, x]);
  const b = a.map(([key, g, time]) => [key, g, time * 1000 - 250, time]);
  b.push(["3", "g", 99000, 99]);
  const calc = () => cross.estimateOffset(table(a), table(b), options);
  assert.equal(calc().anchors, 5);
  assert.equal(calc().offset, .25);
  assert.equal(calc().ambiguous, false);
  b[0][2] += 4000;
  b[1][2] += 4000;
  assert.equal(calc().ambiguous, true);
  assert.equal(cross.estimateOffset(table(a.slice(0, 1)), table(b), options).ambiguous, true);
});

test("rejects unsafe or underspecified configurations instead of guessing matches", () => {
  const a = [["x", "g", 1, 1]];
  for (const bad of [{ tolerance: -1 }, { tolerance: "" }, { offset: Infinity }, { mode: "bogus" },
    { left: { ...left, features: [] } }, { left: { ...left, features: [2] } },
    { right: { ...right, modality: "image" } }, { right: { ...right, group: -1 } },
    { left: { ...left, time: -1 } }, { right: { ...right, unit: "weeks" } }]) {
    assert.throws(() => run(a, a, bad), Error);
  }
});

test("CSV round-trip retains all rows and neutralizes spreadsheet formulas in identifiers", () => {
  const a = [["=HYPERLINK(1)", "g", 1, -3.5], ["a,b", "g", 2, 5]];
  const result = run(a, [["=HYPERLINK(1)", "g", 1000, 1]], { mode: "key" });
  const parsed = core.parseDelimited(cross.csv(result.table));
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].some(cell => cell.startsWith("=")), false);
  assert.deepEqual(column({ table: parsed }, "image_f1"), ["-3.5", "5"]);
});

test("synthetic example exercises real conflicts, partial coverage, report evidence and held-out compensation", () => {
  const [a, b] = cross.examples();
  const result = cross.align(a.table, b.table, cross.exampleSettings());
  const m = result.metrics;
  assert.ok(m.matched > 10 && m.matched < a.table.rows.length);
  assert.ok(m.ambiguous && m.unused && m.complete);
  assert.equal(m.future, 0);
  const evidence = cross.evidence(result);
  assert.ok(evidence.findings.length && evidence.tables.length && evidence.plots.length);
  assert.ok(evidence.suggestions.length);
  const downstream = mm.analyze({ table: result.table }, { a: "image", b: "audio", strategy: "ridge", tolerance: .5 });
  assert.ok(downstream.alignment.testCount > 0);
  assert.ok(downstream.totals.inferred > 0);
});
