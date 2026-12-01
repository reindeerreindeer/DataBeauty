const assert = require("node:assert/strict");
const test = require("node:test");
const Diagnostics = require("../dist/diagnostics.js");
const { buildReport, renderReportHtml } = require("../dist/reports.js");

function stationData() {
  return {
    id: "station", name: "设备读数.csv", type: "table",
    table: { columns: ["group", "temperature"], rows: Array.from({ length: 200 }, (_, index) =>
      index < 180 ? ["A", index] : ["B", "NA"]) },
  };
}

test("groups expose a fully missing minority and trace it to the original rows", () => {
  const result = Diagnostics.groupedMissing(stationData());
  assert.equal(result.config.mode, "category");
  assert.equal(result.config.groupIndex, 0);
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.group.label, "B");
  assert.equal(finding.field, "temperature");
  assert.equal(finding.severity, "high");
  assert.deepEqual([finding.missing, finding.total, finding.overallMissing, finding.overallTotal], [20, 20, 20, 200]);
  assert.deepEqual(finding.group.indices, Array.from({ length: 20 }, (_, index) => 180 + index));
});

test("time buckets are explicit, retain the full-table baseline, and disclose unassigned rows", () => {
  const source = { type: "table", table: { columns: ["timestamp_ms", "temperature"], rows: [
    ...Array.from({ length: 16 }, (_, i) => [i < 8 ? i * 1000 : 60_000 + i * 1000, i < 8 ? i : ""]),
    ["bad", "NA"], ["", 0],
  ] } };
  const settings = { mode: "time", timeIndex: 0, timeUnit: "ms", bucketSeconds: 60 };
  const result = Diagnostics.groupedMissing(source, settings);
  assert.equal(result.excluded, 2);
  assert.equal(result.groups.length, 2);
  const [finding] = result.findings;
  assert.deepEqual([finding.group.start, finding.group.end, finding.missing, finding.total], [60, 120, 8, 8]);
  assert.deepEqual([finding.overallMissing, finding.overallTotal], [9, 18]);
  source.table.rows.push(["2026-11-20T00:00:00Z", 0]);
  const mixed = Diagnostics.groupedMissing(source, settings);
  assert.match(mixed.reason, /混用/);
  assert.deepEqual(mixed.findings, []);
});

test("minimum group support and common missingness do not inflate group findings", () => {
  const source = stationData();
  source.table.rows = [
    ...Array.from({ length: 12 }, (_, i) => ["A", ""]),
    ...Array.from({ length: 12 }, (_, i) => ["B", i < 11 ? "" : 42]),
    ["small", ""], ["", 20],
  ];
  const result = Diagnostics.groupedMissing(source, { mode: "category", groupIndex: 0 });
  assert.equal(result.excluded, 1);
  assert.equal(result.smallGroups, 1);
  assert.deepEqual(result.findings, []);
});

test("reports include the selected group with exact support and preserve distinct evidence step IDs", async () => {
  const source = stationData();
  const evidence = [
    { title: "分组修复验证", stepId: "step-001", findings: ["第一次比较"] },
    { title: "分组修复验证", stepId: "step-002", findings: ["第二次比较"] },
  ];
  const report = await buildReport([source], { evidence });
  const summary = report.sections.find(section => section.heading === source.name);
  const groups = summary.tables.find(table => table.caption === "分组缺失筛查");
  assert.match(groups.rows[0].join(" "), /temperature.+B.+20 \/ 20.+100%.+20 \/ 200.+10%/);
  const breakdown = summary.tables.find(table => table.caption === "temperature · 各组覆盖");
  assert.deepEqual(breakdown.rows.map(row => row.slice(0, 4)), [["B", 20, 20, "100%"], ["A", 180, 0, "0%"]]);
  assert.deepEqual(report.sections.filter(section => section.heading === evidence[0].title).map(section => section.stepId),
    ["step-001", "step-002"]);
  const html = renderReportHtml(report);
  assert.match(html, /步骤编号 step-001/);
  assert.match(html, /步骤编号 step-002/);
  const disabled = await buildReport([source], { grouping: { mode: "off" } });
  assert.doesNotMatch(renderReportHtml(disabled), /分组缺失筛查/);
});

test("repair trial counts retained indicators, within-group fills, and lost groups separately", () => {
  const Quality = require("../dist/quality-workbench.js");
  const source = stationData();
  source.table.rows[0][1] = "";
  const initial = structuredClone(source.table);
  const trial = Quality.runRepairTrial(source, { mode: "category", groupIndex: 0, valueIndex: 1 });
  assert.deepEqual(source.table, initial);
  assert.deepEqual(trial.comparison.map(({ id, rows, missing, changed }) => [id, rows, missing, changed]), [
    ["indicator", 200, 21, 21], ["grouped", 200, 20, 1], ["drop", 179, 0, 21],
  ]);
  const alpha = trial.groups.find(group => group.label === "A");
  const beta = trial.groups.find(group => group.label === "B");
  assert.deepEqual([alpha.observed, alpha.imputed, alpha.imputedMissing], [179, 1, 0]);
  assert.deepEqual([beta.beforeRows, beta.indicatorFlags, beta.imputedMissing, beta.keptRows, beta.beforeShare, beta.afterDropShare],
    [20, 20, 20, 0, .1, 0]);
  assert.deepEqual(Quality.materializeEvidence(source, trial.evidence.replay), trial.evidence);
});

test("retrospective masks score only observed, bounded points with a common denominator", () => {
  const Quality = require("../dist/quality-workbench.js");
  const source = { name: "连续读数.csv", type: "table", table: {
    columns: ["timestamp_ms", "value"], rows: [
      ...Array.from({ length: 12 }, (_, i) => [i * 1000, i === 6 ? "" : 2 * i]),
      [11_000, 200], ["bad", 300],
    ],
  } };
  const trial = Quality.runTimeGapTrial(source, { timeIndex: 0, valueIndex: 1, timeUnit: "ms", gapLength: 2 });
  assert.equal(trial.maskedCount, 4);
  assert.equal(trial.windowCount, 2);
  assert.equal(trial.invalidTime, 1);
  assert.equal(trial.duplicateTimes, 1);
  assert.deepEqual(trial.windows.flatMap(window => window.points.map(point => point.row)), [2, 3, 9, 10]);
  assert.deepEqual(trial.methods.map(({ id, support, mae }) => [id, support, Math.round(mae)]),
    [["forward", 4, 3], ["linear", 4, 0]]);
  assert.deepEqual(Quality.materializeEvidence(source, trial.evidence.replay), trial.evidence);

  const noSupport = Quality.runTimeGapTrial(source, { timeIndex: 0, valueIndex: 1, timeUnit: "ms", gapLength: 9 });
  assert.equal(noSupport.maskedCount, 0);
  assert.deepEqual(noSupport.methods.map(method => [method.support, method.mae]), [[0, null], [0, null]]);
});
