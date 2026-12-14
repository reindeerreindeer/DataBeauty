(function exposeDiagnostics(root) {
  "use strict";

  const Core = root.DataBeautyCore || (typeof require === "function" ? require("./core.js") : null);
  const Explorer = root.DataBeautyExplorer || (typeof require === "function" ? require("./dashboard-explorer.js") : null);
  const fmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 });
  const pct = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
  const nameOf = { table: "表格", text: "文本", image: "图像", audio: "音频", video: "视频", signal: "数值信号" };
  const show = (value) => Number.isFinite(value) ? fmt.format(value) : "—";
  const percent = (part, total) => total > 0 ? pct.format(part / total) : "—";
  const timeName = /(?:^|[^a-z])(?:timestamp|datetime|date|time)(?=$|[^a-z])|^(?:采集)?(?:日期|时间|时刻)/i;
  const millisecondsName = /(?:^|[^a-z])(?:ms|msec|milliseconds?)(?=$|[^a-z])|毫秒/i;
  const categoryName = /(?:^|[^a-z])(?:group|class|label|category|type|cohort|source|site|station|device|region|batch|segment|status)(?=$|[^a-z])|分组|组别|类别|标签|设备|站点|地区|区域|来源|状态|批次/i;
  const identifierName = /^(?:id|name|text|message|email|phone|key|url|path|地址|文本|姓名|电话|邮箱|编号)$/i;
  const missingToken = /^(?:na|n\/a|nan|null|<na>)$/i;
  const screening = Object.freeze({ minimum: 5, rate: .15, gap: .10, high: .50 });
  const maximumGroups = 512;
  const bucketWidths = [.001, .01, .1, 1, 5, 15, 30, 60, 300, 900, 3600, 10800, 21600, 43200, 86400, 604800, 2592000];

  function isMissing(value, type) {
    const text = String(value ?? "").trim();
    return !text || (type === "number" || type === "time") && missingToken.test(text);
  }

  function tableFields(asset) {
    const profile = asset.profile || Core.profileTable(asset.table);
    const timeIndex = profile.columns.findIndex(column => column.type === "time" || timeName.test(column.name));
    const categoryLimit = Math.min(20, Math.floor(profile.rowCount / screening.minimum));
    const categories = profile.columns.flatMap((column, index) => {
      if (index === timeIndex || column.type === "time" || column.unique < 2 || column.unique > categoryLimit) return [];
      const named = categoryName.test(column.name);
      if (!named && (column.type !== "text" || identifierName.test(column.name))) return [];
      return [{ index, named, unique: column.unique, missing: column.missing }];
    });
    categories.sort((a, b) => Number(b.named) - Number(a.named) || a.missing - b.missing || a.unique - b.unique || a.index - b.index);
    return { profile, groupIndex: categories[0]?.index ?? -1, timeIndex };
  }

  function defaultTimeUnit(name) {
    return millisecondsName.test(name) ? "ms" : "s";
  }

  function timeAxis(table, index, unit) {
    let numeric = false;
    let calendar = false;
    let min = Infinity;
    let max = -Infinity;
    let invalid = 0;
    const times = table.rows.map(row => {
      const raw = row[index];
      let time = Core.toNumber(raw);
      if (time !== null) {
        numeric = true;
        if (unit === "ms") time /= 1000;
      } else {
        time = Core.toTime(raw);
        if (time === null) invalid++;
        else calendar = true;
      }
      if (time !== null) {
        min = Math.min(min, time);
        max = Math.max(max, time);
      }
      return time;
    });
    return { times, calendar, mixed: numeric && calendar, invalid, min, max };
  }

  function formatTimePoint(time, calendar) {
    if (calendar) {
      const date = new Date(Math.round(time * 1000));
      if (Number.isFinite(date.getTime())) return date.toISOString();
    }
    return String(time) + " 秒";
  }

  function partitionTable(asset, options = {}, fields = tableFields(asset)) {
    const { table } = asset;
    const requested = options.mode || "auto";
    const autoCategory = fields.groupIndex >= 0;
    const autoTime = fields.timeIndex >= 0;
    const mode = requested === "auto" ? (autoCategory ? "category" : autoTime ? "time" : "off") : requested;
    const result = { config: { mode }, groups: [], unassigned: [], axis: null, reason: "" };
    if (mode === "off") {
      if (requested === "auto") result.reason = "可手动选择类别字段或选择时间字段分桶。";
      return result;
    }
    const index = mode === "category" ? options.groupIndex ?? fields.groupIndex : options.timeIndex ?? fields.timeIndex;
    if (!Number.isInteger(index) || index < 0 || index >= table.columns.length) {
      result.reason = "请选择用于检查的分组字段。";
      return result;
    }
    const byKey = new Map();
    let groupFor;
    if (mode === "category") {
      result.config.groupIndex = index;
      result.field = table.columns[index];
      const { type } = fields.profile.columns[index];
      groupFor = (row) => {
        if (isMissing(row[index], type)) return null;
        return String(row[index]).trim();
      };
    } else if (mode === "time") {
      const timeUnit = options.timeUnit ?? defaultTimeUnit(table.columns[index]);
      if (timeUnit !== "s" && timeUnit !== "ms") {
        result.reason = "请选择秒或毫秒作为数值时标单位。";
        return result;
      }
      const axis = timeAxis(table, index, timeUnit);
      result.axis = axis;
      result.field = table.columns[index];
      if (axis.mixed) {
        result.reason = "时间字段混用数字和日期格式。统一时间基准后再分桶。";
        return result;
      }
      if (axis.invalid === table.rows.length) {
        result.reason = "该字段没有可解析的时间记录。";
        return result;
      }
      const target = (axis.max - axis.min) / 10;
      const width = options.bucketSeconds == null || options.bucketSeconds === ""
        ? bucketWidths.find(value => value >= target) ?? target
        : Number(options.bucketSeconds);
      if (!Number.isFinite(width) || width <= 0) {
        result.reason = "时间桶宽度应为正数，单位是秒。";
        return result;
      }
      if (!Number.isSafeInteger(Math.floor(axis.min / width)) || !Number.isSafeInteger(Math.floor(axis.max / width))) {
        result.reason = "当前宽度不足以区分时标。请增加时间桶宽度。";
        return result;
      }
      result.config = { mode, timeIndex: index, timeUnit, bucketSeconds: width };
      groupFor = (_, offset) => {
        const time = axis.times[offset];
        if (time === null) return null;
        const scaled = time / width;
        const nearest = Math.round(scaled);
        return Math.abs(scaled - nearest) <= 2 * Number.EPSILON * Math.max(1, Math.abs(scaled)) ? nearest : Math.floor(scaled);
      };
    } else {
      result.reason = "请选择可用的分组方式。";
      return result;
    }
    for (const [offset, row] of table.rows.entries()) {
      const key = groupFor(row, offset);
      if (key === null) {
        result.unassigned.push(offset);
        continue;
      }
      if (!byKey.has(key)) {
        if (byKey.size === maximumGroups) {
          result.reason = "分组超过 " + maximumGroups + " 组。请选择类别较少的字段或增大时间桶宽度。";
          result.unassigned = [];
          return result;
        }
        const label = typeof key === "string" && key.length > 80 ? key.slice(0, 79) + "…" : String(key);
        const group = { id: byKey.size, label, indices: [] };
        if (mode === "time") {
          const width = result.config.bucketSeconds;
          const calendar = result.axis.calendar;
          group.start = Number((key * width).toPrecision(15));
          group.end = Number(((key + 1) * width).toPrecision(15));
          if (!Number.isFinite(group.start) || !Number.isFinite(group.end) || group.start >= group.end) {
            result.reason = "时间桶边界超出可表示范围。请选择其他宽度或时标单位。";
            result.unassigned = [];
            return result;
          }
          group.label = formatTimePoint(group.start, calendar) + " 至 " + formatTimePoint(group.end, calendar);
        }
        byKey.set(key, group);
      }
      byKey.get(key).indices.push(offset);
    }
    result.groups = [...byKey.values()];
    return result;
  }

  function groupedMissing(asset, options = {}, fields = tableFields(asset)) {
    const partition = partitionTable(asset, options, fields);
    const { table } = asset;
    const overallTotal = table.rows.length;
    const result = { ...partition, findings: [], excluded: partition.unassigned.length, smallGroups: 0 };
    if (partition.config.mode === "off" || partition.reason) return result;
    const eligible = partition.groups.filter(group => group.indices.length >= screening.minimum);
    result.smallGroups = partition.groups.length - eligible.length;
    if (partition.groups.length < 2) {
      result.reason = "分组筛查需要至少两个有记录的分组。";
      return result;
    }
    const groupingIndex = partition.config.groupIndex ?? partition.config.timeIndex;
    for (const [fieldIndex, column] of fields.profile.columns.entries()) {
      if (fieldIndex === groupingIndex || !column.missing) continue;
      const overallMissing = column.missing;
      for (const group of eligible) {
        const total = group.indices.length;
        let missing = 0;
        for (const offset of group.indices) if (isMissing(table.rows[offset][fieldIndex], column.type)) missing++;
        const rate = missing / total;
        const gap = rate - overallMissing / overallTotal;
        if (rate < screening.rate || gap + Number.EPSILON < screening.gap) continue;
        const severity = rate >= screening.high ? "high" : "warning";
        result.findings.push({ group, fieldIndex, field: column.name, missing, total, overallMissing, overallTotal, severity, rate, gap });
      }
    }
    result.findings.sort((a, b) => Number(b.severity === "high") - Number(a.severity === "high") ||
      b.gap - a.gap || b.missing - a.missing || b.total - a.total || a.fieldIndex - b.fieldIndex || a.group.id - b.group.id);
    return result;
  }

  function groupedScope(result, rowCount) {
    if (result.config.mode === "off") return [];
    if (result.reason && !result.groups.length) return ["分组缺失筛查未完成。" + result.reason];
    const method = result.config.mode === "time"
      ? "按「" + result.field + "」以 " + result.config.bucketSeconds + " 秒为宽度分桶（左闭右开，按绝对时间零点对齐）"
      : "按「" + result.field + "」的类别分组";
    const notes = [
      method + "，共 " + result.groups.length + " 组，" + result.excluded + " / " + rowCount + " 行未归组。组内分母为组内所有记录，全表分母包含未归组记录。",
      "优先核查线为组内至少 " + screening.minimum + " 行、缺失率至少 " + percent(screening.rate, 1) +
        " 且比全表高至少 " + show(screening.gap * 100) + " 个百分点。在此基础上，缺失率达到 " +
        percent(screening.high, 1) + " 标为高风险。" + result.smallGroups + " 组低于最小行数。",
    ];
    if (result.reason) notes.push(result.reason);
    return notes;
  }

  function groupedSummary(finding) {
    const { field, group, missing, total, overallMissing, overallTotal } = finding;
    return "「" + field + "」在「" + group.label + "」缺失 " + missing + " / " + total + "（" + percent(missing, total) +
      "），全表缺失 " + overallMissing + " / " + overallTotal + "（" + percent(overallMissing, overallTotal) + "）。";
  }

  function groupedTable(findings) {
    return {
      caption: "分组缺失筛查",
      headers: ["级别", "字段", "分组", "组内缺失 / 行数", "全表缺失 / 行数", "差值（百分点）"],
      rows: findings.map(({ severity, field, group, missing, total, overallMissing, overallTotal, gap }) => [
        severity === "high" ? "高风险" : "需核查", field, group.label, missing + " / " + total + "（" + percent(missing, total) + "）",
        overallMissing + " / " + overallTotal + "（" + percent(overallMissing, overallTotal) + "）", show(100 * gap),
      ]),
    };
  }

  function groupCoverageTable(asset, result, fieldIndex, profile = asset.profile || Core.profileTable(asset.table)) {
    const { type, name } = profile.columns[fieldIndex];
    const rates = result.groups.map(group => {
      const total = group.indices.length;
      const missing = group.indices.reduce((sum, index) => sum + Number(isMissing(asset.table.rows[index][fieldIndex], type)), 0);
      return { group, total, missing };
    }).sort((a, b) => b.missing / b.total - a.missing / a.total || b.total - a.total);
    return {
      caption: name + " · 各组覆盖" + (rates.length > 12 ? "（缺失率最高的 12 组）" : ""),
      headers: ["分组", "组内行数", "组内缺失", "缺失率", "筛查支持量"],
      rows: rates.slice(0, 12).map(({ group, total, missing }) => [group.label, total, missing, percent(missing, total),
        total < screening.minimum ? "低于最小行数" : "达到最小行数"]),
    };
  }

  function quantile(sorted, proportion) {
    if (!sorted.length) return null;
    const index = (sorted.length - 1) * proportion;
    const left = Math.floor(index);
    return sorted[left] + (index - left) * (sorted[Math.ceil(index)] - sorted[left]);
  }

  function distribution(values, title, unit = "") {
    if (!values.length) return null;
    const [min, max] = values.reduce(([low, high], value) => [Math.min(low, value), Math.max(high, value)], [Infinity, -Infinity]);
    if (min === max) return { title, type: "bar", labels: [show(min) + unit], values: [values.length], unit: "个" };
    const bins = Math.max(3, Math.min(10, Math.ceil(Math.log2(values.length) + 1)));
    const width = (max - min) / bins;
    if (!Number.isFinite(width) || width <= 0) return null;
    const counts = Array(bins).fill(0);
    for (const value of values) counts[Math.min(bins - 1, Math.floor((value - min) / width))]++;
    return { title, type: "bar", labels: counts.map((_, i) => show(min + i * width) + "–" + show(i === bins - 1 ? max : min + (i + 1) * width) + unit),
      values: counts, unit: "个" };
  }

  function diagnoseTime(table, temporalIndex, result) {
    const label = table.columns[temporalIndex];
    const axis = timeAxis(table, temporalIndex, defaultTimeUnit(label));
    const times = axis.times.filter(Number.isFinite);
    if (axis.mixed) {
      result.suggestions.push("「" + label + "」同时使用数字时标和日期字符串。先统一时间基准，再检查时间覆盖和间隔。");
      return;
    }
    if (times.length < 2) return;
    const outOfOrder = times.slice(1).filter((time, i) => time < times[i]).length;
    const distinct = [...new Set(times)].sort((a, b) => a - b);
    const intervals = distinct.slice(1).map((time, i) => time - distinct[i]);
    const typical = quantile(intervals.toSorted((a, b) => a - b), .5);
    const gaps = typical === null ? 0 : intervals.filter((length) => length > typical * 1.5).length;
    result.findings.push("「" + label + "」中 " + times.length + " / " + table.rows.length + " 行具有有效时间戳，" +
      (times.length - distinct.length) + " 条重复时标，" + outOfOrder + " 处相邻有效记录逆序。" +
      (typical !== null ? "中位间隔 " + show(typical) + " 秒，" + gaps + " 个间隔超过中位数的 1.5 倍。" : ""));
    if (gaps || outOfOrder || times.length !== distinct.length) {
      result.suggestions.push("先按时间排序，把重复时标按业务含义聚合。确认趋势图中的大时间间隔是计划停采还是缺测，对连续缺口单独保留标记。");
    }
    const chart = distribution(intervals, "相邻不同时间戳的间隔分布", " s");
    if (chart) result.plots.push(chart);
  }

  function diagnoseTable(asset, result, grouping) {
    const { table } = asset;
    const profile = asset.profile || Core.profileTable(table);
    const n = table.rows.length;
    if (!n) {
      result.findings.push("所选数据表没有记录。");
      result.suggestions.push("确认导入的工作表或分隔符，然后重新导入包含记录的数据。");
      return;
    }
    const fields = tableFields({ ...asset, profile });
    const grouped = groupedMissing(asset, grouping, fields);
    result.paragraphs = groupedScope(grouped, n);
    if (grouped.findings.length) {
      result.tables.push(groupedTable(grouped.findings.slice(0, 12)));
      if (grouped.findings.length > 12) result.paragraphs.push("共有 " + grouped.findings.length + " 处达到筛查线，表中列出优先级最高的 12 处。");
      result.findings.push(...grouped.findings.slice(0, 3).map(groupedSummary));
      result.suggestions.push("优先核查高缺失组的采集流程与字段映射，检查是否存在整组断采。建模前比较各组的观测覆盖。");
    } else if (result.paragraphs.length && !grouped.reason) {
      result.paragraphs.push("已检查的分组没有达到分组缺失优先核查线。");
    }
    if (!grouped.reason && grouped.groups.length >= 2) {
      const groupingIndex = grouped.config.groupIndex ?? grouped.config.timeIndex;
      const firstField = grouped.findings[0]?.fieldIndex ?? profile.columns.map((column, index) => ({ index, missing: column.missing }))
        .filter(column => column.index !== groupingIndex && column.missing).sort((a, b) => b.missing - a.missing)[0]?.index;
      if (firstField != null) result.tables.push(groupCoverageTable(asset, grouped, firstField, profile));
    }
    const missing = profile.columns.map((column, index) => ({ ...column, index })).sort((a, b) => b.missing - a.missing);
    const severe = missing.filter((column) => column.missing / n >= .15);
    result.plots.push({ title: "各字段缺失率（按缺失率排序，最多 12 列）",
      type: "bar", labels: missing.slice(0, 12).map((column) => column.name),
      values: missing.slice(0, 12).map((column) => 100 * column.missing / n), unit: "%" });
    if (missing[0]?.missing) {
      result.findings.push("「" + missing[0].name + "」缺失最多，缺失 " + missing[0].missing + " / " + n + " 行（" +
        percent(missing[0].missing, n) + "）。" + severe.length + " 个字段达到本报告 15% 优先核查线。");
      result.suggestions.push("先分群核对高缺失字段的来源。建模时把插补参数拟合在训练集，并比较保留缺失指示列前后的表现。");
    }
    if (profile.duplicateRows) {
      result.findings.push(profile.duplicateRows + " / " + n + " 行为完全重复记录。");
      result.suggestions.push("先确认记录粒度和主键。若重复来自重传或重复汇入，再按键及记录时间保留正本。");
    }
    const constants = profile.columns.filter((column) => column.unique <= 1);
    if (constants.length) result.findings.push(constants.length + " 个字段在非空记录中至多只有一个不同值，包括「" +
      constants.slice(0, 4).map((column) => column.name).join("、") + "」。");
    const temporalIndex = fields.timeIndex;
    if (temporalIndex >= 0) diagnoseTime(table, temporalIndex, result);
    const numerics = missing.filter((column) => column.type === "number" && column.index !== temporalIndex);
    const widest = numerics.toSorted((a, b) => b.outliers - a.outliers || b.unique - a.unique)[0];
    if (widest) {
      const vals = table.rows.flatMap((row) => {
        const value = Core.toNumber(row[widest.index]);
        return value === null ? [] : [value];
      });
      const chart = distribution(vals, "「" + widest.name + "」数值分布");
      if (chart) result.plots.push(chart);
      if (widest.outliers) {
        result.findings.push("「" + widest.name + "」出现 " + widest.outliers + " 个 IQR 外点，分析基于 " + vals.length + " 个有效数值。");
        result.suggestions.push("按业务范围和采集设备复核 IQR 外点。若尺度易受极端值影响，比较稳健缩放与异常截尾的结果。");
      }
    }
    if (numerics.length >= 2 && n >= 3) {
      const chosen = numerics.slice(0, 12);
      const rows = table.rows.map((row) => ({ row }));
      const pairs = [];
      for (const [i, a] of chosen.entries()) {
        for (const b of chosen.slice(i + 1)) {
          const { r, n: overlap } = Explorer.pearson(rows, a.index, b.index);
          if (r !== null) pairs.push([a.name, b.name, r, overlap]);
        }
      }
      pairs.sort((a, b) => Math.abs(b[2]) - Math.abs(a[2]));
      if (pairs.length) result.tables.push({ caption: "绝对值最高的 Pearson 相关（至多 12 个数值字段、5 对）",
        headers: ["字段 A", "字段 B", "相关系数", "共同有效行"], rows: pairs.slice(0, 5).map(([a, b, r, n]) => [a, b, show(r), n]) });
      if (pairs[0] && Math.abs(pairs[0][2]) >= .85) result.suggestions.push("绝对相关系数达到 0.85 的字段对优先检查口径重叠、派生关系和目标泄漏，再决定特征取舍。");
    }
    const label = profile.columns.findIndex((column) => /^(labels?|target|class|status|标签|状态|类别|目标)$/i.test(column.name));
    if (label >= 0) {
      const totals = new Map();
      for (const row of table.rows) {
        const key = String(row[label] ?? "").trim();
        if (key) totals.set(key, (totals.get(key) || 0) + 1);
      }
      const counts = [...totals.values()].sort((a, b) => b - a);
      if (counts.length >= 2 && counts.length <= 20) {
        const sum = counts.reduce((a, b) => a + b, 0);
        result.plots.push({ title: "「" + table.columns[label] + "」类别频数（按频数排序）",
          type: "bar", labels: counts.map((_, i) => "类别 " + (i + 1)), values: counts, unit: "行" });
        result.findings.push("标签列共 " + counts.length + " 类。最少类 " + counts.at(-1) + " / " + sum +
          "（" + percent(counts.at(-1), sum) + "），最多类 " + counts[0] + " / " + sum + "。");
        if (counts.at(-1) / counts[0] <= .25) result.suggestions.push("最少类与最多类数量之比不超过 1:4。只在训练集内做重采样或类加权，配合每类召回率与 Macro-F1 查看效果。");
      }
    }
    if (!result.findings.length) result.findings.push("在当前字段类型推断与筛查阈值下，未发现明显缺失、整行重复或离群警讯。");
    if (!result.suggestions.length) result.suggestions.push("补充字段字典与取值范围，再用业务约束验证主键、单位和取值合法性。");
  }

  function diagnoseAsset(asset, scan, grouping) {
    const info = asset.info || {};
    const result = { findings: [], suggestions: [], tables: [], plots: [] };
    if (asset.type === "table") {
      diagnoseTable(asset, result, grouping);
    } else if (asset.type === "text") {
      const text = String(asset.text || "");
      const rows = text.replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim());
      const lengths = rows.map((line) => Array.from(line.trim()).length).sort((a, b) => a - b);
      const replacements = text.split("\ufffd").length - 1;
      if (lengths.length) {
        const long = lengths.filter((length) => length >= 400).length;
        result.findings.push("抽取 " + lengths.length + " 个非空文本行，长度中位数 " + show(quantile(lengths, .5)) +
          " 字符，第 95 百分位 " + show(quantile(lengths, .95)) + " 字符，" + long + " 行达到 400 字符。");
        const chart = distribution(lengths, "非空文本行长度分布", " 字符");
        if (chart) result.plots.push(chart);
        if (long) result.suggestions.push("长文本按任务的词元预算分块，保留重叠窗口、源文档与片段序号。");
      }
      if (replacements) {
        result.findings.push("文本中检测到 " + replacements + " 个 Unicode 替换字符。");
        result.suggestions.push("按原始文件的实际编码重新解码，复查 GB18030、UTF-8 或 UTF-16 的选择。");
      }
      if (info.duplicateLines) {
        result.findings.push(info.duplicateLines + " / " + info.nonEmptyCount + " 个非空行为去除首尾空白后的重复。");
        result.suggestions.push("分训练和评估集前在文档或组级别去重，避免同源片段同时进入两侧。");
      }
      if (!result.suggestions.length) result.suggestions.push("根据下游任务选择统一编码、保留标点和分句规则，清洗后抽查高频和罕见词。");
    } else if (asset.type === "audio") {
      const envelope = info.envelope || [];
      if (envelope.length) result.plots.push({ title: "跨声道 RMS 包络", type: "line",
        labels: envelope.map((_, index) => show((index + .5) * info.duration / envelope.length) + " s"), values: envelope, unit: "RMS" });
      result.findings.push("近削波帧比例 " + (Number.isFinite(info.clippedFraction) ? pct.format(info.clippedFraction) : "—") +
        "，静音帧比例 " + (Number.isFinite(info.silenceFraction) ? pct.format(info.silenceFraction) : "—") + "。");
      if (info.clippedFraction >= .001) result.suggestions.push("近削波帧达到 0.1% 筛查线。检查源录音的增益或重录；归一化只能调整现有幅度。");
      if (info.silenceFraction >= .2) result.suggestions.push("至少五分之一为低幅值帧。按录音用途设置 VAD 阈值，并试听弱语音和静音边界。");
      if (!result.suggestions.length) result.suggestions.push("合并音频文件前统一采样率和声道数，保留原始增益并用相同响度口径比较。");
    } else if (asset.type === "image") {
      const bins = info.luminanceBins || [];
      if (bins.length) result.plots.push({ title: "不透明度加权亮度分布", type: "bar",
        labels: bins.map((_, i) => show(i / bins.length) + "–" + show((i + 1) / bins.length)),
        values: bins.map((value) => value * 100), unit: "%" });
      if (info.luminance !== null && Number.isFinite(info.luminance)) {
        result.findings.push("抽样平均亮度为 " + show(info.luminance) + "，检查阈值为 0.18（偏暗）和 0.88（偏亮）。");
        if (info.luminance <= .18 || info.luminance >= .88) result.suggestions.push("复查曝光和前景覆盖，试用对比度拉伸后比较暗部或亮部细节。");
      }
      if (info.transparentFraction > .05) result.suggestions.push("透明和半透明像素超过 5%。统一背景填充或保留透明通道，避免把透明边界读作黑色。");
      if (!result.suggestions.length) result.suggestions.push("统一目标尺寸时优先考虑保留长宽比，增强前后抽查边缘细节和标注是否同步变换。");
    } else if (asset.type === "video") {
      const frames = scan?.frames || [];
      if (frames.length) {
        const nearBlack = frames.filter((frame) => frame.black);
        result.plots.push({ title: "抽样帧平均亮度（0–1）", type: "line", labels: frames.map((frame) => show(frame.time) + " s"),
          values: frames.map((frame) => frame.luminance), unit: "亮度" });
        if (nearBlack.length) {
          result.findings.push("抽查 " + frames.length + " 帧，其中 " + nearBlack.length + " 帧接近全黑。候选时间点 " +
            nearBlack.slice(0, 6).map((frame) => show(frame.time) + " 秒").join("、") + "。");
          result.suggestions.push("复看候选时间点附近的原视频，区分正常过场、遮挡和采集错误。再按镜头边界调整抽帧密度。");
        }
      }
      if (!result.suggestions.length) result.suggestions.push("以不同密度核对镜头边界及短瞬态，导出时保留原时间戳和帧到源文件的映射。");
    }
    return result;
  }

  function grouped(assets) {
    const batches = new Map();
    for (const asset of assets) {
      if (!asset.batchId) continue;
      if (!batches.has(asset.batchId)) batches.set(asset.batchId, []);
      batches.get(asset.batchId).push(asset);
    }
    return [...batches.values()].flatMap((members) => {
      if (members.length < 2) return [];
      const countByType = new Map();
      for (const item of members) countByType.set(item.type, (countByType.get(item.type) || 0) + 1);
      const { batchName = "数据集" } = members[0];
      const output = { heading: batchName + " · 批次诊断", paragraphs: [], tables: [], plots: [] };
      const measure = (type, title, getter, unit) => {
        const candidates = members.filter((asset) => asset.type === type);
        if (candidates.length < 2) return;
        const values = candidates.map(getter).filter(Number.isFinite);
        const plot = distribution(values, title, unit);
        if (plot) output.plots.push(plot);
      };
      measure("text", "文件非空行数分布", (asset) => asset.info?.nonEmptyCount, " 行");
      measure("image", "图像长宽比分布", (asset) => asset.info?.width / asset.info?.height, "");
      measure("audio", "音频时长分布", (asset) => asset.info?.duration, " s");
      measure("video", "视频时长分布", (asset) => asset.info?.duration, " s");
      const signatures = (type, valueOf, label) => {
        const items = members.filter((asset) => asset.type === type);
        const counts = new Map();
        for (const item of items) {
          const value = valueOf(item.info || {});
          if (value) counts.set(value, (counts.get(value) || 0) + 1);
        }
        if (counts.size > 1) {
          output.tables.push({ caption: label + "差异", headers: [label, "文件数"], rows: [...counts] });
          output.paragraphs.push("建议为" + nameOf[type] + "制定统一的" + label + "规则，并记录每个源文件的原始规格。");
        }
      };
      signatures("image", ({ width, height }) => width && height ? width + " × " + height : "", "分辨率");
      signatures("audio", ({ sampleRate, channels }) => sampleRate && channels ? sampleRate + " Hz / " + channels + " 声道" : "", "采样率与声道");
      signatures("video", ({ width, height }) => width && height ? width + " × " + height : "", "分辨率");
      const manifest = members.find((asset) => asset.type === "table" && /manifest|清单|配对/i.test(asset.name));
      const mediaKinds = [...countByType.keys()].filter((type) => type !== "table");
      if ((mediaKinds.length > 1 || manifest && mediaKinds.length) && root.DataBeautyMultimodalWorkbench) {
        const raw = root.DataBeautyMultimodalWorkbench.associate({ assets: members, table: manifest?.table || null });
        if (raw.samples.length) {
          const types = Object.keys(raw.samples[0].modal);
          const observed = types.map((type) => raw.samples.filter((sample) => sample.modal[type].present).length);
          output.tables.push({ caption: "样本配对覆盖", headers: ["模态", "观测数", "缺失数"], rows: types.map((type, i) =>
            [nameOf[type], observed[i], raw.samples.length - observed[i]]) });
          output.plots.push({ title: "模态观测覆盖（分母 " + raw.samples.length + " 条样本）", type: "bar", labels: types.map((type) => nameOf[type]), values: observed, unit: "条" });
          output.paragraphs.push((manifest ? "按配对清单检查" : "按同名文件主干检查") + raw.samples.length + " 条样本。未解析引用 " +
            raw.unresolved + " 个，重复键 " + raw.duplicate + " 个，未关联媒体 " + raw.unused + " 个。");
          output.paragraphs.push("先核对配对键与时间戳，再针对实际需要的模态生成缺失掩码，按缺失组合报告下游表现。");
        }
      }
      if (!output.paragraphs.length) output.paragraphs.push("此批次包含 " + members.length + " 份所选文件。建议按统一粒度与单位比较文件间分布。");
      return [output];
    });
  }

  function chartImage(plot) {
    if (!root.document || !plot) return null;
    const canvas = root.document.createElement("canvas");
    if (plot.type === "wordcloud") {
      const placed = root.DataBeautyTextKeywords?.drawCloud(canvas, plot.terms || [], plot.options);
      return placed?.length ? { title: plot.title || "词云", dataUrl: canvas.toDataURL("image/png"),
        width: canvas.width, height: canvas.height } : null;
    }
    const heat = plot.type === "heatmap";
    const line = plot.type === "line";
    const matrix = Array.isArray(plot.matrix) ? plot.matrix : [];
    const labels = (plot.labels || []).slice(0, heat ? 12 : line ? Infinity : 20);
    const raw = (plot.values || []).map((value) => Number.isFinite(value) ? value : null);
    const values = line ? raw : raw.slice(0, labels.length);
    const numbers = heat ? matrix.slice(0, 12).flatMap((row) => row.slice(0, 12)).filter(Number.isFinite) : values.filter(Number.isFinite);
    if (!numbers.length) return null;
    const lo = Math.min(0, ...numbers), hi = Math.max(1e-9, ...numbers);
    const width = canvas.width = 920;
    const chartRows = heat ? Math.min(matrix.length, 12) : labels.length;
    const height = canvas.height = line ? 336 : heat ? Math.min(482, 130 + chartRows * 29) : Math.max(176, 72 + chartRows * 25);
    const g = canvas.getContext("2d");
    if (!g) return null;
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, width, height);
    g.font = '600 17px "Segoe UI", "Microsoft YaHei", sans-serif';
    const shortened = (name, max = 19) => {
      const chars = Array.from(String(name ?? ""));
      return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : String(name ?? "");
    };
    const left = line ? 101 : 263, right = 90, top = 26, bottom = 39, chartW = width - left - right, chartH = height - top - bottom;
    g.fillStyle = "#434c5b";
    if (plot.unit) g.fillText(plot.unit, 18, height - 13, 70);
    if (heat) {
      const rows = matrix.slice(0, 12), dx = chartW / Math.max(1, labels.length), dy = chartH / rows.length;
      rows.forEach((row, y) => {
        g.fillStyle = "#172e3f"; g.textAlign = "right";
        g.fillText(shortened((plot.rowLabels || labels)[y]), left - 12, top + (y + .68) * dy, left - 26);
        row.slice(0, labels.length).forEach((value, x) => {
          if (!Number.isFinite(value)) return;
          const shade = (value - lo) / (hi - lo);
          g.fillStyle = "hsl(" + (210 + 14 * shade) + " 51% " + (92 - 54 * shade) + "%)";
          g.fillRect(left + dx * x, top + y * dy, dx - 1, dy - 1);
          if (rows.length <= 10) {
            g.fillStyle = shade > .65 ? "#fff" : "#152939"; g.textAlign = "center";
            g.fillText(show(value), left + (x + .5) * dx, top + (y + .65) * dy, dx - 3);
          }
        });
      });
      labels.forEach((label, x) => { g.fillStyle = "#172e3f"; g.textAlign = "center"; g.fillText(shortened(label, 8), left + (x + .5) * dx, height - 12, dx - 4); });
    } else if (line) {
      const y = (value) => top + chartH - (value - lo) / (hi - lo) * chartH;
      const x = (index) => left + index / Math.max(1, values.length - 1) * chartW;
      for (let step = 0; step <= 4; step++) {
        const value = lo + (hi - lo) * step / 4, at = y(value);
        g.strokeStyle = "#dfe2e7"; g.beginPath(); g.moveTo(left, at); g.lineTo(left + chartW, at); g.stroke();
        g.fillStyle = "#434c5b"; g.textAlign = "right"; g.fillText(show(value), left - 8, at + 5, 75);
      }
      g.strokeStyle = "#176b96"; g.lineWidth = 3; g.beginPath();
      let continuous = false;
      values.forEach((value, index) => {
        if (value === null) { continuous = false; return; }
        if (continuous) g.lineTo(x(index), y(value)); else g.moveTo(x(index), y(value));
        continuous = true;
      });
      g.stroke();
      if (values.length < 50) for (const [index, value] of values.entries()) if (value !== null) {
        g.fillStyle = "#324ec9"; g.beginPath(); g.arc(x(index), y(value), 4, 0, 2 * Math.PI); g.fill();
      }
      g.fillStyle = "#434c5b"; g.textAlign = "left"; g.fillText(shortened(labels[0] ?? "起点"), left, height - 12);
      g.textAlign = "right"; g.fillText(shortened(labels.at(-1) ?? "终点"), left + chartW, height - 12);
    } else {
      const horizontal = (value) => left + (value - lo) / (hi - lo) * chartW;
      const zero = horizontal(0);
      const dy = chartH / Math.max(1, labels.length);
      g.strokeStyle = "#dfe2e7"; g.beginPath(); g.moveTo(zero, top - 6); g.lineTo(zero, top + chartH + 6); g.stroke();
      labels.forEach((label, index) => {
        const value = values[index];
        const y = top + dy * index + dy / 2;
        g.fillStyle = "#172e3f"; g.textAlign = "right"; g.fillText(shortened(label), left - 10, y + 5, left - 20);
        if (value === null || value === undefined) return;
        const end = horizontal(value);
        g.fillStyle = index % 4 === 0 ? "#3752c9" : "#215882";
        g.fillRect(Math.min(zero, end), y - 7, Math.max(1, Math.abs(end - zero)), 14);
        g.fillStyle = "#172e3f"; g.textAlign = "left";
        g.fillText(show(value) + (plot.unit === "%" ? "%" : ""), Math.max(left + 5, end + 7), y + 5, right - 7);
      });
    }
    return { title: plot.title || "诊断图表", dataUrl: canvas.toDataURL("image/png"), width, height };
  }

  root.DataBeautyDiagnostics = {
    diagnoseAsset, grouped, chartImage, groupedMissing, groupedScope, groupedSummary, groupedTable, groupCoverageTable,
    tableFields, partitionTable, isMissing, defaultTimeUnit, timeAxis, formatTimePoint,
  };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyDiagnostics;
})(globalThis);
