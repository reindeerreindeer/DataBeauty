(function exposeQualityWorkbench(global) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const Core = commonJS ? require("./core.js") : global.DataBeautyCore;
  const Diagnostics = commonJS ? require("./diagnostics.js") : global.DataBeautyDiagnostics;
  const Tabular = commonJS ? require("./dataset-tabular.js") : global.DataBeautyTabularWorkbench;
  const decimal = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 6 });
  const percentage = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
  const repairLabels = { indicator: "保留缺失并增加指示列", grouped: "组内插补", drop: "删除缺失行" };
  const temporalLabels = { forward: "前向填充", linear: "线性插值" };
  const maxTrialWindows = 12;
  const maxReportedGroups = 16;
  const observedGapMultiplier = 1.5;
  const display = value => value == null || value === "" ? "—" : String(value);
  const ratio = value => Number.isFinite(value) ? percentage.format(value) : "—";
  const share = (part, total) => total > 0 ? part / total : null;
  const quantity = value => {
    if (!Number.isFinite(value)) return "—";
    const magnitude = Math.abs(value);
    return magnitude >= 1e9 || magnitude > 0 && magnitude < 1e-5 ? value.toExponential(4) : decimal.format(value);
  };

  function requireField(table, index, label) {
    if (!Number.isInteger(index) || index < 0 || index >= table?.columns?.length) {
      throw new Error("请选择有效的" + label + "。");
    }
  }

  function groupMode(observed) {
    const counts = new Map();
    for (const [cell] of observed) {
      const key = String(cell);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }

  function runRepairTrial(asset, options = {}) {
    const { table } = asset;
    const { valueIndex } = options;
    requireField(table, valueIndex, "试验字段");
    const fields = Diagnostics.tableFields(asset);
    const partition = Diagnostics.partitionTable(asset, options, fields);
    const groupingIndex = partition.config.groupIndex ?? partition.config.timeIndex;
    if (valueIndex === groupingIndex) throw new Error("试验字段和分组字段需要分别选择。");
    if (partition.reason && partition.config.mode !== "off") throw new Error(partition.reason);

    const { name, type } = fields.profile.columns[valueIndex];
    const method = type === "number" ? "median" : "mode";
    const beforeRows = table.rows.length;
    const partitions = partition.config.mode === "off"
      ? [{ label: "全表（未分组）", indices: table.rows.map((_, index) => index), unassigned: true }]
      : [...partition.groups];
    if (partition.unassigned.length) partitions.push({ label: "（未归组）", indices: partition.unassigned, unassigned: true });
    const groups = partitions.map(group => {
      const original = group.indices.map(index => {
        const cell = table.rows[index][valueIndex];
        return [Diagnostics.isMissing(cell, type) ? null : cell];
      });
      const indicator = original.map(([cell]) => [cell, Number(cell === null)]);
      const kept = indicator.filter(([, missing]) => !missing);
      const beforeMissing = original.length - kept.length;
      const observed = kept.length;
      let estimated = original;
      if (!group.unassigned && observed > 0 && beforeMissing > 0) {
        if (method === "median") {
          estimated = Tabular.runTable({ columns: [name], rows: original }, { operation: "impute", columns: [0], method }).table.rows;
        } else {
          const mode = groupMode(kept);
          estimated = original.map(([cell]) => [cell ?? mode]);
        }
      }
      const imputedMissing = estimated.reduce((sum, [cell]) => sum + Number(Diagnostics.isMissing(cell, type)), 0);
      return {
        label: group.label, beforeRows: original.length, beforeMissing, observed, keptRows: kept.length,
        indicatorFlags: indicator.reduce((sum, [, missing]) => sum + missing, 0),
        imputed: beforeMissing - imputedMissing, imputedMissing,
        beforeShare: share(original.length, beforeRows),
      };
    });
    const beforeMissing = groups.reduce((sum, group) => sum + group.beforeMissing, 0);
    const imputed = groups.reduce((sum, group) => sum + group.imputed, 0);
    const dropped = beforeMissing;
    const remaining = beforeRows - dropped;
    for (const group of groups) group.afterDropShare = share(group.keptRows, remaining);
    const comparison = [
      { id: "indicator", rows: beforeRows, missing: beforeMissing, changed: beforeMissing },
      { id: "grouped", rows: beforeRows, missing: beforeMissing - imputed, changed: imputed },
      { id: "drop", rows: remaining, missing: 0, changed: dropped },
    ];
    const rankedGroups = groups.toSorted((a, b) => b.beforeMissing - a.beforeMissing || b.beforeRows - a.beforeRows);
    const findings = [
      "「" + name + "」处理前缺失 " + beforeMissing + " / " + beforeRows + "（" + ratio(share(beforeMissing, beforeRows)) + "）。",
      "保留方案给原始缺失行标记 1、其余标记 0。插补方案只用组内有效值估计" + (method === "median" ? "中位数" : "众数") +
        "，无有效值或未归组的记录保留缺失。删行方案只按当前试验字段判定。",
      "结果比较覆盖率与删行后的样本构成。真实缺失没有已知真值，无法计算插补误差。",
    ];
    if (partition.field) findings.push("使用「" + partition.field + "」" + (partition.config.mode === "time"
      ? "按 " + partition.config.bucketSeconds + " 秒分桶。" : "的类别分组。"));
    else findings.push("可选择分组后比较组内插补。当前试验保留未归组记录的缺失。");
    if (rankedGroups.length > maxReportedGroups) findings.push("下表按原始缺失数列出最多 " + maxReportedGroups + " 组。");
    const config = { ...partition.config, valueIndex };
    const evidence = {
      title: "缺失处理试验 · " + name,
      findings,
      suggestions: dropped ? ["删行前检查关键组的行数和样本占比，建模时使用训练数据估计插补参数。"] : [],
      tables: [
        { caption: "三种处理试验", headers: ["方法", "保留行数", "处理后缺失", "处理后缺失率", "标记 / 填补 / 移除行数"],
          rows: comparison.map(({ id, rows, missing, changed }) => [repairLabels[id], rows, missing, ratio(share(missing, rows)), changed]) },
        { caption: "分组影响", headers: ["分组", "处理前缺失 / 行数", "缺失指示数", "组内插补后缺失 / 行数", "删除后保留", "样本占比（原始 → 删除后）"],
          rows: rankedGroups.slice(0, maxReportedGroups).map(group => [group.label, group.beforeMissing + " / " + group.beforeRows,
            group.indicatorFlags, group.imputedMissing + " / " + group.beforeRows, group.keptRows,
            ratio(group.beforeShare) + " → " + ratio(group.afterDropShare)]) },
      ],
      replay: { kind: "quality-repair", config },
    };
    return { comparison, groups, evidence };
  }

  function typicalStep(points) {
    const gaps = points.slice(1).map((point, index) => point.time - points[index].time).filter(Number.isFinite).sort((a, b) => a - b);
    const middle = Math.floor(gaps.length / 2);
    return gaps.length ? gaps[middle] / 2 + gaps[Math.floor((gaps.length - 1) / 2)] / 2 : null;
  }

  function gapCandidates(points, gapLength, group, output) {
    const step = typicalStep(points);
    if (!(step > 0)) return;
    const width = gapLength + 2;
    let start = 0;
    for (const [index, point] of points.entries()) {
      if (point.raw === null) start = index + 1;
      else {
        const span = index > 0 ? point.time - points[index - 1].time : 0;
        const tolerance = Math.max(1, Math.abs(point.time)) * 4 * Number.EPSILON;
        if (span > step * observedGapMultiplier + tolerance) start = index;
        if (index - start + 1 === width) {
          output.push({ group, points, start });
          start = index + 1;
        }
      }
    }
  }

  function meanError(points, method) {
    if (!points.length) return null;
    const deltas = points.map(point => Math.abs(point.truth - point[method]));
    if (deltas.every(Number.isFinite)) {
      const natural = deltas.reduce((sum, value) => sum + value, 0) / deltas.length;
      if (Number.isFinite(natural)) return natural;
    }
    const scale = points.reduce((max, point) => Math.max(max, Math.abs(point.truth), Math.abs(point[method])), 1);
    const average = points.reduce((sum, point) => sum + Math.abs(point.truth / scale - point[method] / scale) / points.length, 0);
    const mae = average * scale;
    return Number.isFinite(mae) ? mae : null;
  }

  function runTimeGapTrial(asset, options = {}) {
    const { table } = asset;
    const { timeIndex, valueIndex, groupIndex } = options;
    const gapLength = Number(options.gapLength ?? 3);
    requireField(table, timeIndex, "时间字段");
    requireField(table, valueIndex, "数值字段");
    if (timeIndex === valueIndex) throw new Error("时间字段与数值字段需要分别选择。");
    if (!Number.isInteger(gapLength) || gapLength < 1 || gapLength > 24) throw new Error("遮蔽点数应为 1 至 24 的整数。");
    const timeUnit = options.timeUnit ?? Diagnostics.defaultTimeUnit(table.columns[timeIndex]);
    if (timeUnit !== "s" && timeUnit !== "ms") throw new Error("请选择秒或毫秒作为数值时标单位。");
    const axis = Diagnostics.timeAxis(table, timeIndex, timeUnit);
    if (axis.mixed) throw new Error("时间字段混用数字和日期格式。统一时间基准后再模拟缺口。");
    let groups;
    let unassigned = 0;
    if (groupIndex != null) {
      requireField(table, groupIndex, "分组字段");
      if (groupIndex === timeIndex || groupIndex === valueIndex) throw new Error("类别分组需使用独立字段。");
      const partition = Diagnostics.partitionTable(asset, { mode: "category", groupIndex });
      if (partition.reason) throw new Error(partition.reason);
      groups = partition.groups;
      unassigned = partition.unassigned.length;
    } else groups = [{ label: "全表", indices: table.rows.map((_, index) => index) }];

    let duplicateTimes = 0;
    const candidates = [];
    for (const group of groups) {
      const pointsByTime = new Map();
      for (const index of group.indices) {
        const time = axis.times[index];
        if (time === null) continue;
        const point = pointsByTime.get(time);
        if (point) {
          if (!point.duplicate) duplicateTimes++;
          point.duplicate = true;
          point.raw = null;
        } else pointsByTime.set(time, { time, row: index + 1, raw: Core.toNumber(table.rows[index][valueIndex]) });
      }
      const points = [...pointsByTime.values()].sort((a, b) => a.time - b.time);
      group.candidates = candidates.length;
      gapCandidates(points, gapLength, group, candidates);
      group.candidates = candidates.length - group.candidates;
      group.masked = 0;
      group.scored = 0;
    }
    const candidateCount = candidates.length;
    const windowCount = Math.min(maxTrialWindows, candidateCount);
    const supported = [];
    const windows = Array.from({ length: windowCount }, (_, index) => {
      const pick = windowCount > 1 ? Math.floor(index * (candidateCount - 1) / (windowCount - 1)) : 0;
      const { group, points, start } = candidates[pick];
      const observed = points.slice(start, start + gapLength + 2);
      const masked = { columns: ["time", "value"], rows: observed.map((point, row) =>
        [point.time, row === 0 || row === observed.length - 1 ? point.raw : null]) };
      const estimates = Object.fromEntries(Object.keys(temporalLabels).map(imputation => [imputation,
        Core.prepareSeries(masked, { timeIndex: 0, valueIndex: 1, imputation }).points]));
      const held = observed.slice(1, -1).map((point, row) => ({
        row: point.row, time: point.time, truth: point.raw,
        forward: estimates.forward[row + 1].value, linear: estimates.linear[row + 1].value,
      }));
      const scored = held.filter(point => Number.isFinite(point.forward) && Number.isFinite(point.linear));
      group.masked += held.length;
      group.scored += scored.length;
      supported.push(...scored);
      return { label: group.label, points: held, left: observed[0].time, right: observed.at(-1).time };
    });
    const maskedCount = windowCount * gapLength;
    const methods = Object.entries(temporalLabels).map(([id, label]) => ({ id, label, support: supported.length, mae: meanError(supported, id) }));
    const config = { timeIndex, timeUnit, valueIndex, gapLength };
    if (groupIndex != null) config.groupIndex = groupIndex;
    const findings = [
      "用「" + table.columns[timeIndex] + "」排序，回顾性遮蔽「" + table.columns[valueIndex] + "」的已观测读数。共有 " +
        candidateCount + " 个候选窗口，沿各序列顺序最多抽取 " + maxTrialWindows + " 个，实际遮蔽 " + maskedCount + " 点。",
      "每窗遮蔽连续 " + gapLength + " 点，保留左右各一个真实观测。窗口不重叠，跳过缺值、重复时标以及大于该序列典型间隔 " +
        observedGapMultiplier + " 倍的间隙。典型间隔取相邻不同时间的间隔中位数。",
      "两种方法在共同可评分的遮蔽点上计算平均绝对误差（MAE），单位与原读数相同。线性插值使用右侧观测，试验适用于回顾性补缺。",
      "全表无法解析的时标 " + axis.invalid + " 行。评估范围内重复时点 " + duplicateTimes + " 个。" +
        (groupIndex == null ? "" : "按「" + table.columns[groupIndex] + "」分别模拟，跳过 " + unassigned + " 行未归组记录。"),
    ];
    if (!maskedCount) findings.push("有效观测不足以形成符合条件的窗口，暂无误差估计。");
    const tables = [{ caption: "时序缺口回顾性评估", headers: ["方法", "遮蔽点数", "共同可评分点数", "MAE（原量纲）"],
      rows: methods.map(method => [method.label, maskedCount, method.support, quantity(method.mae)]) }];
    if (groupIndex != null && groups.length) {
      const ordered = groups.toSorted((a, b) => b.masked - a.masked || b.indices.length - a.indices.length);
      tables.push({ caption: "分组验证支持量", headers: ["分组", "记录行数", "候选窗口", "遮蔽点数", "可评分点数"],
        rows: ordered.slice(0, maxReportedGroups).map(group => [group.label, group.indices.length, group.candidates, group.masked, group.scored]) });
      if (groups.length > maxReportedGroups) findings.push("分组支持量表列出最多 " + maxReportedGroups + " 组。");
    }
    if (windows.length) tables.push({ caption: "模拟窗口范围（保留的边界）", headers: ["分组", "左边界", "右边界", "遮蔽点数"],
      rows: windows.map(window => [window.label, Diagnostics.formatTimePoint(window.left, axis.calendar),
        Diagnostics.formatTimePoint(window.right, axis.calendar), window.points.length]) });
    const evidence = { title: "时序缺口验证 · " + table.columns[valueIndex], findings, suggestions: [], tables,
      replay: { kind: "quality-time-gap", config } };
    return { methods, candidateCount, windowCount, maskedCount, windows, calendar: axis.calendar,
      invalidTime: axis.invalid, duplicateTimes, evidence };
  }

  function groupedEvidence(asset, result, finding) {
    const profile = asset.profile || Core.profileTable(asset.table);
    const { field, fieldIndex, group } = finding;
    const offending = group.indices.filter(index => Diagnostics.isMissing(asset.table.rows[index][fieldIndex], profile.columns[fieldIndex].type));
    const numbers = offending.slice(0, 16).map(index => index + 1);
    const groupColumn = result.field;
    const config = { ...result.config, groupId: group.id, fieldIndex };
    return {
      title: "分组缺失证据 · " + field,
      findings: [Diagnostics.groupedSummary(finding), ...Diagnostics.groupedScope(result, asset.table.rows.length),
        "按原始数据行编号，从 1 起且不含表头。"],
      suggestions: ["按「" + groupColumn + "」核对缺失记录的采集与字段映射。"],
      tables: [Diagnostics.groupedTable([finding]), Diagnostics.groupCoverageTable(asset, result, fieldIndex, profile),
        { caption: "缺失记录位置（最多 16 行）", headers: ["原始数据行号"],
        rows: numbers.map(number => [number]) }],
      replay: { kind: "quality-grouped", config },
    };
  }

  function materializeEvidence(asset, replay) {
    if (!asset?.table || !replay?.config) throw new Error("找不到重做所需的数据表或参数。");
    if (replay.kind === "quality-repair") return runRepairTrial(asset, replay.config).evidence;
    if (replay.kind === "quality-time-gap") return runTimeGapTrial(asset, replay.config).evidence;
    if (replay.kind === "quality-grouped") {
      const result = Diagnostics.groupedMissing(asset, replay.config);
      const finding = result.findings.find(item => item.fieldIndex === replay.config.fieldIndex && item.group.id === replay.config.groupId);
      if (finding) return groupedEvidence(asset, result, finding);
      throw new Error("当前数据找不到这项分组异常。");
    }
    throw new Error("该诊断步骤没有可重做的设置。");
  }

  function element(document, tag, content, className) {
    const item = document.createElement(tag);
    if (content != null) item.textContent = content;
    if (className) item.className = className;
    return item;
  }

  function optionsFor(select, choices, value) {
    const document = select.ownerDocument;
    select.replaceChildren(...choices.map(([index, label]) => {
      const option = element(document, "option", label);
      option.value = String(index);
      return option;
    }));
    if (choices.some(([index]) => String(index) === String(value))) select.value = String(value);
  }

  function button(document, label) {
    const action = element(document, "button", label, "button secondary small");
    action.type = "button";
    return action;
  }

  function mountGrouping(host, { onChange } = {}) {
    host.classList.add("quality-group-controls");
    host.innerHTML = `
      <label class="field">检查方式<select data-quality-group-mode>
        <option value="auto">自动选择</option><option value="category">按类别</option>
        <option value="time">按时间分桶</option><option value="off">只检查全表</option>
      </select></label>
      <label class="field" data-quality-category>类别字段<select data-quality-group-category></select></label>
      <label class="field" data-quality-bucket>时间字段<select data-quality-group-time></select></label>
      <label class="field" data-quality-bucket>数值时标单位<select data-quality-group-unit>
        <option value="s">秒</option><option value="ms">毫秒</option>
      </select></label>
      <label class="field" data-quality-bucket>时间桶宽度（秒）<input data-quality-group-width type="number" min="0" step="any" placeholder="自动"></label>`;
    const get = (selector) => host.querySelector(selector);
    const mode = get("[data-quality-group-mode]");
    const category = get("[data-quality-group-category]");
    const time = get("[data-quality-group-time]");
    const unit = get("[data-quality-group-unit]");
    const width = get("[data-quality-group-width]");
    const bucket = host.querySelectorAll("[data-quality-bucket]");
    let source;
    let settings;

    function sync() {
      get("[data-quality-category]").hidden = mode.value !== "category";
      for (const field of bucket) field.hidden = mode.value !== "time";
    }

    function config() {
      if (mode.value === "category") return { mode: "category", groupIndex: Number(category.value) };
      if (mode.value === "time") {
        const selected = { mode: "time", timeIndex: Number(time.value), timeUnit: unit.value };
        if (width.value !== "") selected.bucketSeconds = Number(width.value);
        return selected;
      }
      return { mode: mode.value || "auto" };
    }

    host.addEventListener("change", event => {
      if (event.target === time) unit.value = Diagnostics.defaultTimeUnit(source.table.columns[Number(time.value)]);
      sync();
      onChange?.(config());
    });
    return {
      config,
      setAsset(asset, next) {
        if (source === asset && settings === next) return;
        const changed = source !== asset;
        source = asset;
        settings = next;
        if (!asset?.table) return;
        const fields = Diagnostics.tableFields(asset);
        if (changed) {
          const columns = asset.table.columns.map((name, index) => [index, name]);
          optionsFor(category, columns, fields.groupIndex);
          optionsFor(time, columns, fields.timeIndex);
          unit.value = Diagnostics.defaultTimeUnit(asset.table.columns[Number(time.value)]);
          width.value = "";
        }
        mode.value = next?.mode || "auto";
        if (next?.groupIndex != null) category.value = String(next.groupIndex);
        if (next?.timeIndex != null) {
          time.value = String(next.timeIndex);
          unit.value = next.timeUnit ?? Diagnostics.defaultTimeUnit(asset.table.columns[next.timeIndex]);
          width.value = next.bucketSeconds ?? "";
        }
        sync();
      },
    };
  }

  function renderTable(document, { caption, headers, rows }) {
    const region = element(document, "div", null, "quality-table-scroll");
    region.tabIndex = 0;
    region.setAttribute("role", "region");
    region.setAttribute("aria-label", caption);
    const table = element(document, "table");
    const head = element(document, "tr");
    const thead = element(document, "thead");
    const tbody = element(document, "tbody");
    for (const header of headers) {
      const th = element(document, "th", header);
      th.scope = "col";
      head.append(th);
    }
    thead.append(head);
    for (const row of rows) {
      const tr = element(document, "tr");
      for (const cell of row) tr.append(element(document, "td", display(cell)));
      tbody.append(tr);
    }
    table.append(element(document, "caption", caption), thead, tbody);
    region.append(table);
    return region;
  }

  function tableIssues(asset, fields, grouped) {
    const { profile, timeIndex } = fields;
    const { table } = asset;
    const issues = grouped.findings.slice(0, 3).map(finding => ({ kind: "grouped", finding, severity: finding.severity,
      fieldIndex: finding.fieldIndex, label: finding.field + " · " + finding.group.label, summary: Diagnostics.groupedSummary(finding) }));
    const existing = new Set(issues.map(issue => issue.fieldIndex));
    const missing = profile.columns.flatMap((column, index) => column.missing && !existing.has(index) ? [{ ...column, index }] : [])
      .sort((a, b) => b.missing - a.missing);
    if (missing.length) {
      const column = missing[0];
      const part = column.missing / profile.rowCount;
      issues.push({ kind: "missing", fieldIndex: column.index, label: column.name + " 缺失", severity: part >= .5 ? "high" : "warning",
        summary: "缺失 " + column.missing + " / " + profile.rowCount + " 行（" + ratio(part) + "）。" });
    }
    if (profile.duplicateRows) {
      issues.push({ kind: "duplicate", label: "完全重复记录", severity: "warning",
        summary: profile.duplicateRows + " / " + profile.rowCount + " 行在前面出现过完全相同的记录。" });
    }
    if ((grouped.config.timeIndex ?? timeIndex) >= 0 && profile.rowCount) {
      const index = grouped.config.timeIndex ?? timeIndex;
      const axis = grouped.axis ?? Diagnostics.timeAxis(table, index, Diagnostics.defaultTimeUnit(table.columns[index]));
      if (axis.invalid > profile.columns[index].missing) {
        const invalid = axis.invalid - profile.columns[index].missing;
        issues.push({ kind: "time-invalid", fieldIndex: index, label: table.columns[index] + " 含无效时标", severity: "warning",
          summary: "无法解析的非缺失时标 " + invalid + " / " + profile.rowCount + " 行。", axis });
      } else if (!axis.mixed && grouped.config.mode !== "category") {
        const byTime = new Map();
        axis.times.forEach((time, row) => { if (time !== null && !byTime.has(time)) byTime.set(time, row); });
        const points = [...byTime.keys()].sort((a, b) => a - b).map(time => ({ time, row: byTime.get(time) }));
        const typical = typicalStep(points);
        let count = 0;
        let largest = 0;
        let endpoints = [];
        for (let index = 1; index < points.length; index++) {
          const span = points[index].time - points[index - 1].time;
          if (typical > 0 && Number.isFinite(span) && span > typical * observedGapMultiplier) count++;
          if (Number.isFinite(span) && span > largest) {
            largest = span;
            endpoints = [points[index - 1].row, points[index].row];
          }
        }
        if (count) issues.push({ kind: "time-gap", fieldIndex: index, label: "采样时间间隙", severity: "warning", indices: endpoints,
          summary: count + " 个间隔超过中位间隔的 " + observedGapMultiplier + " 倍，最长 " + quantity(largest) + " 秒。" });
      }
    }
    return issues;
  }

  function mount(host, { onEvidence, onGrouping, openWorkbench, scanVideo } = {}) {
    const document = host.ownerDocument;
    host.hidden = true;
    host.classList.add("quality-workbench");
    host.innerHTML = `
      <div class="quality-main-header">
        <div><h3>诊断发现</h3><p class="muted" data-quality-source></p></div>
        <label class="field quality-picker" data-quality-picker hidden>查看对象<select data-quality-target></select></label>
        <button class="button secondary small" type="button" data-quality-scan hidden>抽查视频帧</button>
      </div>
      <dl class="quality-metrics" data-quality-metrics></dl>
      <details class="quality-settings" data-quality-settings>
        <summary>分组检查设置</summary><div data-quality-grouping></div>
      </details>
      <ul class="quality-issues" data-quality-issues></ul>
      <p class="muted" data-quality-empty hidden></p>
      <details class="quality-settings" data-quality-scope-wrap hidden>
        <summary>检查范围与口径</summary><div class="quality-scope" data-quality-scope></div>
      </details>
      <div class="quality-evidence" data-quality-evidence hidden tabindex="-1"></div>
      <div class="actions quality-actions" data-quality-navigation></div>
      <details class="quality-settings" data-quality-repair>
        <summary>缺失处理试验</summary>
        <div class="quality-trial">
          <label class="field">试验字段<select data-quality-repair-field></select></label>
          <button class="button secondary small" type="button" data-quality-run-repair>比较三种处理</button>
        </div>
        <div data-quality-repair-result></div>
      </details>
      <details class="quality-settings" data-quality-gap>
        <summary>时序缺口验证</summary>
        <div class="quality-trial quality-time-trial">
          <label class="field">时间字段<select data-quality-trial-time></select></label>
          <label class="field">数值字段<select data-quality-trial-reading></select></label>
          <label class="field">数值时标单位<select data-quality-trial-unit><option value="s">秒</option><option value="ms">毫秒</option></select></label>
          <label class="field">类别字段<select data-quality-trial-category></select></label>
          <label class="field">遮蔽点数<input data-quality-trial-gap type="number" min="1" max="24" value="3"></label>
          <button class="button secondary small" type="button" data-quality-run-gap>模拟并比较</button>
        </div>
        <div data-quality-gap-result></div>
      </details>
      <p class="notice quality-notice" data-quality-status role="status"></p>`;
    const get = (selector) => host.querySelector(selector);
    const by = name => get("[data-quality-" + name + "]");
    const list = by("issues");
    const detail = by("evidence");
    detail.id = (host.id || "quality-workbench") + "-evidence";
    const repair = by("repair");
    const repairField = by("repair-field");
    const repairOutput = by("repair-result");
    const gap = by("gap");
    const gapOutput = by("gap-result");
    const trialTime = by("trial-time");
    const trialReading = by("trial-reading");
    const trialUnit = by("trial-unit");
    const trialCategory = by("trial-category");
    const trialGap = by("trial-gap");
    const target = by("target");
    const scanAction = by("scan");
    const selections = new WeakMap();
    let sources = [];
    let targets = [];
    let asset;
    let table;
    let fields;
    let grouped;
    let scan;
    let options;
    let columns = [];
    const groupingUI = mountGrouping(by("grouping"), { onChange(config) {
      options = config;
      selections.set(asset, config);
      renderFindings();
      setTrialFields(false);
      status("");
      onGrouping?.(asset.id, config);
    } });

    function status(message, error = false) {
      const feedback = by("status");
      feedback.textContent = message;
      feedback.classList.toggle("is-error", error);
    }

    function include(container, evidence) {
      if (!onEvidence) return;
      const action = button(document, "加入诊断报告");
      action.addEventListener("click", () => {
        try {
          onEvidence(asset, evidence);
          action.disabled = true;
          status("已将证据加入诊断报告。");
        } catch (error) {
          status(error.message, true);
        }
      });
      container.append(action);
    }

    function pageRows(container, caption, headers, rows) {
      const size = 12;
      let offset = 0;
      const grid = element(document, "div");
      const controls = element(document, "div", null, "actions quality-page-controls");
      const previous = button(document, "上一页");
      const next = button(document, "下一页");
      const meter = element(document, "span", "", "muted");
      meter.setAttribute("aria-live", "polite");
      function update() {
        grid.replaceChildren(renderTable(document, { caption, headers, rows: rows.slice(offset, offset + size) }));
        meter.textContent = (offset + 1) + "–" + Math.min(offset + size, rows.length) + " / " + rows.length + " 行";
        previous.disabled = offset === 0;
        next.disabled = offset + size >= rows.length;
      }
      previous.addEventListener("click", () => { offset -= size; update(); });
      next.addEventListener("click", () => { offset += size; update(); });
      controls.append(previous, meter, next);
      controls.hidden = rows.length <= size;
      container.append(grid, controls);
      update();
    }

    function showSuggestions(suggestions) {
      if (!suggestions?.length) return;
      const list = element(document, "ul", null, "quality-suggestions");
      for (const line of suggestions) list.append(element(document, "li", line));
      detail.append(list);
    }

    function showDetail(issue, trigger) {
      for (const action of list.querySelectorAll("[aria-expanded]")) action.setAttribute("aria-expanded", String(action === trigger));
      const heading = element(document, "h4", issue.label);
      detail.replaceChildren(heading, element(document, "p", issue.summary));
      detail.hidden = false;
      if (issue.evidence) {
        const evidence = issue.evidence;
        for (const line of evidence.findings ?? []) {
          if (line !== issue.summary) detail.append(element(document, "p", line));
        }
        for (const table of evidence.tables ?? []) {
          if (table.rows.length > 12) pageRows(detail, table.caption, table.headers, table.rows);
          else detail.append(renderTable(document, table));
        }
        for (const plot of evidence.plots ?? []) {
          const chart = Diagnostics.chartImage(plot);
          if (!chart) continue;
          const figure = element(document, "figure", null, "quality-figure");
          const image = element(document, "img");
          image.src = chart.dataUrl;
          image.alt = chart.title;
          figure.append(image, element(document, "figcaption", chart.title));
          detail.append(figure);
        }
        showSuggestions(evidence.suggestions);
        const actions = element(document, "div", null, "actions quality-actions");
        include(actions, evidence);
        detail.append(actions);
        detail.focus();
        return;
      }
      const columns = ["原始数据行号"];
      let rows;
      let evidence;
      if (issue.kind === "duplicate") {
        columns.push("首次出现行号");
        const seen = new Map();
        rows = table.rows.flatMap((row, index) => {
          const key = JSON.stringify(table.columns.map((_, column) => String(row[column] ?? "")));
          if (seen.has(key)) return [[index + 1, seen.get(key)]];
          seen.set(key, index + 1);
          return [];
        });
      } else {
        const { fieldIndex } = issue;
        const type = fields.profile.columns[fieldIndex].type;
        const missing = index => Diagnostics.isMissing(table.rows[index][fieldIndex], type);
        const indexTime = grouped.config.timeIndex ?? fields.timeIndex;
        const groupingIndex = grouped.config.groupIndex ?? grouped.config.timeIndex;
        const indices = issue.kind === "grouped" ? issue.finding.group.indices.filter(missing)
          : issue.kind === "time-gap" ? issue.indices
            : table.rows.flatMap((_, index) => (issue.kind === "time-invalid" ? issue.axis.times[index] === null && !missing(index)
              : missing(index)) ? [index] : []);
        const related = [...new Set([fieldIndex, groupingIndex, indexTime].filter(index => Number.isInteger(index) && index >= 0))];
        columns.push(...related.map(index => table.columns[index]));
        rows = indices.map(index => [index + 1, ...related.map(column => table.rows[index][column])]);
        if (issue.kind === "grouped") evidence = groupedEvidence(asset, grouped, issue.finding);
      }
      detail.append(element(document, "p", "行号从 1 起，不含表头。", "muted"));
      if (rows.length) pageRows(detail, issue.kind === "time-gap" ? "最长间隙的边界记录" : "相关记录", columns, rows);
      const actions = element(document, "div", null, "actions quality-actions");
      if ((issue.kind === "grouped" || issue.kind === "missing") &&
          [...repairField.options].some(option => Number(option.value) === issue.fieldIndex)) {
        const trial = button(document, "用该字段试验");
        trial.addEventListener("click", () => {
          repair.open = true;
          repairField.value = String(issue.fieldIndex);
          repairOutput.replaceChildren();
          repairField.focus();
        });
        actions.append(trial);
      }
      if (!evidence) {
        const hints = {
          missing: "先核实该字段是否必填，再按对应群组比较保留缺失指示、插补和删行的影响。",
          duplicate: "按业务主键核对重复记录的来源，确认是重传或重复汇入后再去重。",
          "time-invalid": "统一时标格式和单位，再用原始记录核对无法解析的值。",
          "time-gap": "核对间隙两侧原始记录，确认是计划停采还是缺测。用时序缺口验证比较候选填补方法。",
        };
        evidence = { title: "数据诊断证据 · " + issue.label, findings: [issue.summary], suggestions: [hints[issue.kind]], tables: [
          { caption: "原始数据位置（最多 16 行）", headers: columns.slice(0, issue.kind === "duplicate" ? 2 : 1),
            rows: rows.slice(0, 16).map(row => row.slice(0, issue.kind === "duplicate" ? 2 : 1)) },
        ] };
      }
      showSuggestions(evidence.suggestions);
      include(actions, evidence);
      detail.append(actions);
      detail.focus();
    }

    function renderFindings() {
      detail.hidden = true;
      detail.replaceChildren();
      list.replaceChildren();
      const scope = by("scope");
      const empty = by("empty");
      const analysis = global.DataBeautyDiagnosticFindings.analyze(asset, scan);
      const metrics = by("metrics");
      metrics.replaceChildren(...analysis.metrics.map(({ label, value }) => {
        const stat = element(document, "div");
        stat.append(element(document, "dt", label), element(document, "dd", display(value)));
        return stat;
      }));
      let items = analysis.issues;
      let notes = analysis.notes ?? [];
      if (table) {
        grouped = Diagnostics.groupedMissing(asset, options, fields);
        items = [...tableIssues(asset, fields, grouped), ...items];
        const groupedNotes = Diagnostics.groupedScope(grouped, table.rows.length);
        notes = [...notes, ...groupedNotes];
        if (!groupedNotes.length && grouped.reason && table.rows.length) notes.push(grouped.reason);
        if (grouped.findings.length > 3) notes.push("共 " + grouped.findings.length + " 处达到筛查线，优先显示前三处。");
        empty.textContent = table.rows.length ? "当前筛查未发现需要优先处理的问题。" : "这份表没有数据行。";
      } else {
        empty.textContent = "当前文件没有可用的诊断指标。";
      }
      scanAction.hidden = !analysis.needsScan || !scanVideo;
      const severity = { high: "高风险", warning: "需核查", info: "概况" };
      for (const issue of items) {
        const card = element(document, "li", null, "quality-issue");
        if (issue.severity) {
          card.dataset.severity = issue.severity;
          const title = element(document, "div", null, "quality-issue-title");
          title.append(element(document, "strong", issue.label), element(document, "span", severity[issue.severity]));
          card.append(title);
        }
        card.append(element(document, "p", issue.summary));
        if (issue.kind || issue.evidence) {
          const action = button(document, "查看证据");
          action.setAttribute("aria-expanded", "false");
          action.setAttribute("aria-controls", detail.id);
          action.addEventListener("click", () => showDetail(issue, action));
          card.append(action);
        }
        list.append(card);
      }
      scope.replaceChildren(...notes.map(note => element(document, "p", note)));
      by("scope-wrap").hidden = !notes.length;
      empty.hidden = Boolean(items.length);
    }

    function setTrialFields(newAsset) {
      repairOutput.replaceChildren();
      gapOutput.replaceChildren();
      const excluded = grouped.config.groupIndex ?? grouped.config.timeIndex;
      const missing = fields.profile.columns.map((col, index) => ({ index, count: col.missing }))
        .filter(field => field.index !== excluded).sort((a, b) => b.count - a.count);
      const readIndex = grouped.findings[0]?.fieldIndex ?? missing[0]?.index;
      const eligible = columns.filter(([index]) => index !== excluded);
      const previous = !newAsset && eligible.some(([index]) => String(index) === repairField.value) ? repairField.value : readIndex;
      optionsFor(repairField, eligible, previous);
      by("run-repair").disabled = !repairField.options.length || !table.rows.length;
      if (newAsset) {
        optionsFor(trialTime, [["", "选择时间字段"], ...columns], grouped.config.timeIndex ?? fields.timeIndex);
        optionsFor(trialReading, columns, fields.profile.columns.findIndex((column, index) => column.type === "number" &&
          index !== fields.timeIndex && index !== grouped.config.groupIndex));
        trialGap.value = "3";
      }
      if (grouped.config.timeIndex != null) trialTime.value = String(grouped.config.timeIndex);
      trialUnit.value = grouped.config.timeUnit ?? Diagnostics.defaultTimeUnit(table.columns[Number(trialTime.value)]);
      setTimeTargets(grouped.config.groupIndex);
    }

    function setTimeTargets(groupIndex = trialCategory.value) {
      const timeIndex = trialTime.value === "" ? -1 : Number(trialTime.value);
      const available = columns.filter(([index]) => index !== timeIndex);
      const numeric = fields.profile.columns.findIndex((column, index) => column.type === "number" && index !== timeIndex);
      const readingIndex = trialReading.value === "" || Number(trialReading.value) === timeIndex ? numeric : trialReading.value;
      optionsFor(trialReading, available, readingIndex);
      optionsFor(trialCategory, [["", "不按类别分组"], ...available.filter(([index]) => index !== Number(trialReading.value))], groupIndex);
      by("run-gap").disabled = timeIndex < 0 || !trialReading.options.length || !table.rows.length;
    }

    function renderTrial(container, evidence) {
      container.replaceChildren(element(document, "h4", evidence.title),
        ...evidence.findings.map(finding => element(document, "p", finding, "muted")),
        ...evidence.tables.map(table => renderTable(document, table)));
    }

    by("run-repair").addEventListener("click", () => {
      repairOutput.replaceChildren();
      try {
        const { evidence } = runRepairTrial(asset, { ...options, valueIndex: Number(repairField.value) });
        renderTrial(repairOutput, evidence);
        include(repairOutput, evidence);
        status("");
      } catch (error) {
        status(error.message, true);
      }
    });
    repairField.addEventListener("change", () => repairOutput.replaceChildren());
    by("run-gap").addEventListener("click", () => {
      gapOutput.replaceChildren();
      try {
        const config = { timeIndex: Number(trialTime.value), valueIndex: Number(trialReading.value),
          timeUnit: trialUnit.value, gapLength: Number(trialGap.value) };
        if (trialCategory.value !== "") config.groupIndex = Number(trialCategory.value);
        const result = runTimeGapTrial(asset, config);
        renderTrial(gapOutput, result.evidence);
        if (result.windows.length) {
          const observations = element(document, "details", null, "quality-observations");
          observations.append(element(document, "summary", "查看遮蔽点、真值和填补值"));
          pageRows(observations, "遮蔽点明细", ["分组", "原始数据行号", "时间", "已观测真值", "前向填充", "线性插值"],
            result.windows.flatMap(window => window.points.map(point => [window.label, point.row,
              Diagnostics.formatTimePoint(point.time, result.calendar), display(point.truth), quantity(point.forward), quantity(point.linear)])));
          gapOutput.append(observations);
        }
        include(gapOutput, result.evidence);
        status("");
      } catch (error) {
        status(error.message, true);
      }
    });
    gap.addEventListener("change", event => {
      gapOutput.replaceChildren();
      if (event.target === trialTime) trialUnit.value = Diagnostics.defaultTimeUnit(table.columns[Number(trialTime.value)]);
      if (event.target === trialTime || event.target === trialReading) setTimeTargets();
    });
    const familyLabels = { table: "表格", time: "时序", text: "文本", image: "图像", audio: "音频", video: "视频", corpus: "语料" };

    function setAsset(next) {
      if (next === asset && next?.scan === scan) return;
      asset = next;
      scan = next?.scan;
      table = next?.corpus ? null : next?.table;
      host.hidden = !next;
      if (!next) return;
      fields = table ? Diagnostics.tableFields(next) : null;
      options = selections.get(next) ?? { mode: "auto" };
      columns = table ? table.columns.map((name, index) => [index, name]) : [];
      by("source").textContent = next.name;
      by("settings").hidden = !table || !columns.length;
      repair.hidden = !table || !columns.length;
      gap.hidden = !table || columns.length < 2;
      by("scope-wrap").open = repair.open = gap.open = false;
      status("");
      if (table) groupingUI.setAsset(next, options);
      renderFindings();
      if (table) setTrialFields(true);
      const navigation = by("navigation");
      navigation.replaceChildren();
      const families = fields?.timeIndex >= 0 ? ["table", "time"] : [next.corpus ? "corpus" : next.type];
      for (const family of families) {
        if (!openWorkbench || !Object.hasOwn(familyLabels, family)) continue;
        const action = button(document, "打开" + familyLabels[family] + "工作台");
        action.addEventListener("click", () => openWorkbench(family, next.id));
        navigation.append(action);
      }
    }

    function setSources(next) {
      if (next.length !== sources.length || next.some((item, index) => item !== sources[index])) {
        sources = next;
        targets = [...next];
        if (next.length > 1) {
          const mixed = new Set(next.map(item => item.type)).size > 1;
          targets.unshift({ id: "scope-" + next.map(item => item.id).join("-"), type: "multimodal", assets: next,
            name: (mixed ? "多模态总览" : "所选文件总览") + " · " + next.length + " 项" });
        }
        const retained = targets.some(item => item.id === target.value) ? target.value : targets[0]?.id;
        optionsFor(target, targets.map(item => [item.id, item.name]), retained);
        by("picker").hidden = targets.length <= 1;
      }
      setAsset(targets.find(item => item.id === target.value));
    }

    target.addEventListener("change", () => setAsset(targets.find(item => item.id === target.value)));
    scanAction.addEventListener("click", async () => {
      const current = asset;
      scanAction.disabled = true;
      status("正在抽查视频帧…");
      try {
        const result = await scanVideo(current);
        if (asset !== current) return;
        scan = result;
        renderFindings();
        status("已抽查 " + result.frames.length + " 帧。");
      } catch (error) {
        if (asset === current) status(error.message, true);
      } finally {
        scanAction.disabled = false;
      }
    });

    return { setSources };
  }

  const api = { runRepairTrial, runTimeGapTrial, materializeEvidence, mountGrouping, mount };
  if (commonJS) module.exports = api;
  else global.DataBeautyQualityWorkbench = api;
})(globalThis);
