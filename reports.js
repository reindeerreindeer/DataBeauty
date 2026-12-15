(function exposeReports(global) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const Core = commonJS ? require("./core.js") : global.DataBeautyCore;
  const Analysis = commonJS ? require("./report-analysis.js") : global.DataBeautyReportAnalysis;
  const diagnostics = () => commonJS ? require("./diagnostics.js") : global.DataBeautyDiagnostics;
  const review = () => commonJS ? require("./source-review.js") : global.DataBeautySourceReview;
  const assetTypes = { table: "表格", "indexed-table": "索引大表", text: "文本／字幕", audio: "音频", video: "视频", image: "图像" };
  const fieldTypes = { number: "数值", time: "日期时间", text: "文本" };
  const methodNames = { baseline: "主模态基线", completion: "跨模态补全与融合", distilled: "教师蒸馏学生", teacher: "完整模态教师" };
  const integer = new Intl.NumberFormat("zh-CN");
  const decimal = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 6 });
  const percentage = new Intl.NumberFormat("zh-CN", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 2 });
  const timestamp = new Intl.DateTimeFormat("zh-CN", { dateStyle: "long", timeStyle: "medium" });
  const unavailable = "—";
  const timeFieldName = /(?:^|[^a-z])(?:timestamp|datetime|date|time)(?=$|[^a-z])|(?:时间戳|时间|日期|时刻)(?=$|[\s_[（(])/i;
  const millisecondsField = /(?:^|[^a-z])(?:ms|msec|milliseconds?)(?=$|[^a-z])|毫秒/i;
  const secondsField = /(?:^|[^a-z])(?:s|sec|seconds?)(?=$|[^a-z])|秒/i;

  function count(value) {
    return Number.isFinite(value) ? integer.format(value) : unavailable;
  }

  function amount(value, unit = "") {
    if (!Number.isFinite(value)) return unavailable;
    return decimal.format(value) + (unit ? " " + unit : "");
  }

  function ratio(value) {
    if (!Number.isFinite(value)) return unavailable;
    if (value > 0 && value < 0.0001) return "<0.01%";
    if (value > 0.9999 && value < 1) return ">99.99%";
    return percentage.format(value);
  }

  function share(numerator, denominator) {
    return denominator > 0 && Number.isFinite(numerator) ? ratio(numerator / denominator) : unavailable;
  }

  function resolution({ width, height }) {
    return Number.isFinite(width) && Number.isFinite(height) ? count(width) + " × " + count(height) + " 像素" : unavailable;
  }

  function formatTime(value) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? timestamp.format(date) : unavailable;
  }

  function metrics(caption, rows) {
    return { caption, headers: ["指标", "结果"], rows };
  }

  function timeCoverage(table, profile, grouping) {
    const manual = grouping?.mode === "time" && Number.isInteger(grouping.timeIndex) && profile.columns[grouping.timeIndex];
    let index = manual ? grouping.timeIndex : profile.columns.findIndex(column => column.type === "time");
    if (index < 0) index = profile.columns.findIndex(column => timeFieldName.test(column.name));
    if (index < 0 || !table) return null;
    const { name, missing, type } = profile.columns[index];
    const explicitUnit = manual && ["ms", "s"].includes(grouping.timeUnit);
    const ms = explicitUnit ? grouping.timeUnit === "ms" : millisecondsField.test(name);
    const stats = { name, total: table.rows.length, numeric: 0, calendar: 0, missing, invalid: 0, badRows: [],
      times: table.rows.length <= 20000 ? [] : null, unit: ms ? "毫秒" : explicitUnit || secondsField.test(name) ? "秒" : "秒（列名未标明单位时的默认值）" };
    let numericMin = Infinity;
    let numericMax = -Infinity;
    let isoMin = Infinity;
    let isoMax = -Infinity;
    let recognized = 0;
    for (const [position, row] of table.rows.entries()) {
      const cell = row[index];
      const numeric = Core.toNumber(cell);
      if (numeric !== null) {
        stats.numeric++;
        stats.times?.push(ms ? numeric / 1000 : numeric);
        numericMin = Math.min(numericMin, numeric);
        numericMax = Math.max(numericMax, numeric);
        recognized++;
        continue;
      }
      const iso = Core.toTime(cell);
      if (iso === null) {
        if (stats.badRows.length < 8) stats.badRows.push(position + 1);
        if (!diagnostics().isMissing(cell, type)) stats.invalid++;
        continue;
      }
      stats.calendar++;
      stats.times?.push(iso);
      const milliseconds = Math.round(iso * 1000);
      isoMin = Math.min(isoMin, milliseconds);
      isoMax = Math.max(isoMax, milliseconds);
      recognized++;
    }
    const rows = [
      ["时间字段", name],
      ["有效时间值数", count(recognized)],
      ["时间值缺失数", count(missing)],
      ["无效时间值数", count(table.rows.length - recognized - missing)],
    ];
    if (Number.isFinite(numericMin)) {
      const unit = ms ? " 毫秒" : explicitUnit || secondsField.test(name) ? " 秒" : "";
      rows.push(["数值时标起点", String(numericMin) + unit], ["数值时标终点", String(numericMax) + unit]);
    }
    if (Number.isFinite(isoMin)) {
      rows.push(
        ["ISO 时间起点（UTC）", new Date(isoMin).toISOString()],
        ["ISO 时间终点（UTC）", new Date(isoMax).toISOString()],
      );
    }
    return { table: metrics("时间覆盖", rows), hasIso: Number.isFinite(isoMin), stats };
  }

  function tableSection(asset, sourcesById, grouping) {
    const profile = asset.profile ?? Core.profileTable(asset.table);
    const body = [
      ["记录数", count(profile.rowCount)],
      ["字段数", count(profile.columnCount)],
      ["缺失单元格数", count(profile.missingCells)],
      ["缺失单元格比例", share(profile.missingCells, profile.rowCount * profile.columnCount)],
      ["重复记录数", count(profile.duplicateRows)],
      ["重复记录比例", share(profile.duplicateRows, profile.rowCount)],
    ];
    const paragraphs = [];
    if (asset.derivedFrom) {
      const original = sourcesById.get(asset.derivedFrom);
      paragraphs.push(original
        ? "此表由「" + original.name + "」处理后生成。"
        : "此表为处理结果，当前缺少对应来源表。");
    }
    paragraphs.push("完全相同的记录从第二次出现起计入重复数。空白计为缺失，数值和日期时间字段也识别 NA 等缺失标记。");
    const tables = [
      metrics("表格概况", body),
      {
        caption: "字段质量",
        headers: ["字段", "推断类型", "缺失数", "缺失率", "不同值"],
        rows: profile.columns.map(column => [
          column.name, fieldTypes[column.type] ?? column.type, count(column.missing),
          share(column.missing, profile.rowCount), count(column.unique),
        ]),
      },
    ];
    const numeric = profile.columns.filter(column => column.type === "number");
    if (numeric.length) tables.push({
      caption: "数值字段分布",
      headers: ["字段", "最小值", "中位数", "最大值", "IQR 离群数"],
      rows: numeric.map(column => [
        column.name, amount(column.min), amount(column.median), amount(column.max), count(column.outliers),
      ]),
    });
    const temporal = timeCoverage(asset.table, profile, grouping);
    if (temporal) {
      tables.push(temporal.table);
      if (temporal.hasIso) paragraphs.push("未注明时区的 ISO 时间按 UTC 解析。");
    }
    return { paragraphs, tables, temporal: temporal?.stats };
  }

  function textSection(info) {
    const blanks = Number.isFinite(info.lineCount) && Number.isFinite(info.nonEmptyCount)
      ? info.lineCount - info.nonEmptyCount : null;
    return {
      paragraphs: ["重复行按去除首尾空白后的非空文本计算，字幕片段按可解析的有效时间段计数。"],
      tables: [metrics("文本概况", [
        ["行数", count(info.lineCount)], ["非空行数", count(info.nonEmptyCount)], ["空白行数", count(blanks)],
        ["字符数", count(info.characterCount)], ["重复非空行数", count(info.duplicateLines)],
        ["有效字幕片段", count(info.cues?.length)],
      ])],
    };
  }

  function audioSection(info) {
    return {
      paragraphs: ["任一声道幅值达到 32767/32768 的音频帧计为接近削波。各声道绝对幅值均小于或等于 0.001 的帧计为静音。"],
      tables: [metrics("音频概况", [
        ["时长", amount(info.duration, "秒")],
        ["解码采样率", Number.isFinite(info.sampleRate) ? count(info.sampleRate) + " Hz" : unavailable],
        ["声道数", count(info.channels)], ["峰值幅度", amount(info.peak)],
        ["近削波帧比例", ratio(info.clippedFraction)], ["静音帧比例", ratio(info.silenceFraction)],
      ])],
    };
  }

  function imageSection(info) {
    return {
      paragraphs: ["亮度和透明度基于缩放后的像素计算，亮度按像素不透明度加权。"],
      tables: [metrics("图像概况", [
        ["分辨率", resolution(info)], ["平均亮度（0 到 1）", amount(info.luminance)],
        ["透明或半透明像素比例", ratio(info.transparentFraction)],
      ])],
    };
  }

  async function videoSection(asset, scanVideo) {
    const info = asset.info ?? {};
    const metadata = [["时长", amount(info.duration, "秒")], ["分辨率", resolution(info)]];
    let scan = asset.scan;
    if (!scan?.frames?.length && typeof scanVideo === "function") {
      try {
        scan = await scanVideo(asset);
      } catch {
        return {
          paragraphs: ["黑帧抽查未能完成，本节列出已读取的视频元数据。"],
          tables: [metrics("视频概况", metadata)],
        };
      }
    }
    if (!scan?.frames?.length) return {
      paragraphs: ["当前没有可用的黑帧抽查结果。"],
      tables: [metrics("视频概况", metadata)],
    };
    scan = { frames: scan.frames.filter(frame => Number.isFinite(frame?.time) && Number.isFinite(frame.luminance))
      .map(frame => ({ ...frame, black: frame.luminance < .08 })) };
    if (!scan.frames.length) return { paragraphs: ["抽样帧缺少有效时间或亮度。"], tables: [metrics("视频概况", metadata)] };
    const black = scan.frames.filter(frame => frame.black).length;
    return {
      rawScan: scan,
      paragraphs: ["样本帧的平均亮度低于 0.08 时计为近黑。抽查结果对应下表列出的采样点。"],
      tables: [
        metrics("视频概况", [...metadata, ["抽样帧数", count(scan.frames.length)], ["近黑样本帧数", count(black)],
          ["近黑样本帧比例", share(black, scan.frames.length)]]),
        {
          caption: "视频帧抽查",
          headers: ["采样时间（秒）", "平均亮度（0 到 1）", "抽查结果"],
          rows: scan.frames.map(frame => [amount(frame.time), amount(frame.luminance), frame.black ? "近黑" : "通过亮度阈值"]),
        },
      ],
    };
  }

  function alignmentSection(alignment) {
    const heading = "多模态时间轴";
    const tracks = alignment?.tracks ?? [];
    if (!tracks.length) return { heading, paragraphs: ["报告生成时没有可用的时间轴轨道。"] };
    const live = tracks.filter(track => !track.missing && Number.isFinite(track.start) && Number.isFinite(track.end) && track.end >= track.start);
    const starts = live.map(track => track.start);
    const ends = live.map(track => track.end);
    const span = live.length ? Math.max(...ends) - Math.min(...starts) : null;
    const overlap = live.length >= 2 ? Math.max(0, Math.min(...ends) - Math.max(...starts)) : null;
    const body = [
      ["可用轨道覆盖跨度", amount(span, "秒")],
      ["可用轨道共同重叠", amount(overlap, "秒")],
    ];
    if (alignment.timeField) body.unshift(["时序时间字段", String(alignment.timeField)]);
    return Analysis.alignment({
      heading,
      paragraphs: ["时间范围按当前工作台的共同时间轴与偏移设置记录，可能包含诊断所选文件之外的轨道。"],
      tables: [
        metrics("对齐评估", body),
        {
          caption: "轨道范围",
          headers: ["轨道", "来源", "状态", "起点（秒）", "终点（秒）"],
          rows: tracks.map(track => [
            track.name ?? assetTypes[track.type] ?? "时序", track.source ?? unavailable,
            track.missing ? "缺失" : live.includes(track) ? "可用" : "时段无效",
            live.includes(track) ? amount(track.start) : unavailable, live.includes(track) ? amount(track.end) : unavailable,
          ]),
        },
      ],
    }, tracks, live, span, overlap);
  }

  function experimentSection(experiment) {
    const heading = "缺失模态分类实验";
    const result = experiment?.result;
    if (!result?.methods?.length) return { heading, paragraphs: ["报告生成时没有已完成的缺失模态分类实验。"] };
    const step = stepReference(experiment.stepId);
    const paragraphs = [...(step.paragraphs || [])];
    if (experiment.source) paragraphs.push("实验数据来自「" + experiment.source + "」。");
    paragraphs.push("基线、补全和蒸馏方法使用同组主模态留出样本，推理时统一遮蔽辅助模态。完整模态教师使用原始配对齐全的留出子集。");
    return Analysis.experiment({
      heading,
      ...step,
      paragraphs,
      tables: [
        metrics("样本构成", [
          ["配对训练样本数", count(result.trainCount)], ["主模态留出样本数", count(result.testCount)],
          ["配对留出样本数", count(result.pairedTestCount)], ["未纳入比较样本数", count(result.droppedCount)],
          ["主模态缺失样本数", count(result.missingPrimary)], ["辅助模态缺失样本数", count(result.missingAuxiliary)],
        ]),
        {
          caption: "方法评估",
          headers: ["方法", "评估样本数", "准确率", "宏平均 F1"],
          rows: result.methods.map(method => [
            methodNames[method.id] ?? String(method.id), count(method.n), ratio(method.accuracy), ratio(method.macroF1),
          ]),
        },
      ],
    }, result, methodNames);
  }

  function stepReference(stepId) {
    return stepId != null && stepId !== "" ? { stepId, paragraphs: ["步骤编号 " + stepId] } : {};
  }

  const partNames = { paragraphs: "范围与方法说明", findings: "诊断发现", tables: "指标与明细表", charts: "证据图表", suggestions: "处理建议" };
  const contentParts = Object.keys(partNames);
  partNames.overview = "优先级总览";
  const mediaTypes = ["image", "audio", "video", "text"];
  const mergeThreshold = 10;
  const isMedia = asset => mediaTypes.includes(asset.type);

  function mediaPlan(chapters, merge, chosen) {
    const ids = new Set();
    let eligible = 0;
    for (const chapter of chapters) {
      if (chapter.kind !== "batch") continue;
      const media = chapter.data.filter(isMedia);
      if (media.length < mergeThreshold) continue;
      eligible += media.length;
      if (merge && chosen(chapter)) {
        chapter.mergedMedia = media;
        for (const asset of media) ids.add(asset.id);
      }
    }
    return { eligible, ids, visible: ids.size ? chapters.filter(c => c.kind !== "source" || !ids.has(c.data.id)) : chapters };
  }

  function inventory(sources, merged) {
    const rows = [], groups = new Map();
    for (const asset of sources) {
      if (!merged.has(asset.id)) {
        rows.push([asset.name, assetTypes[asset.type], count(asset.size), asset.demoKey ? "内置示例" : asset.derivedFrom ? "处理结果" : "导入文件"]);
        continue;
      }
      const key = JSON.stringify([asset.batchId, asset.type]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(asset);
    }
    for (const files of groups.values()) {
      const first = files[0];
      rows.push([first.batchName ?? "数据集", assetTypes[first.type], count(files.reduce((n, file) => n + file.size, 0)),
        "合并 " + count(files.length) + " 个文件" + (first.demoKey ? "（内置示例）" : "")]);
    }
    return rows;
  }

  function availableParts(data) {
    return Object.keys(partNames).filter(key => {
      if (key === "charts") return data.plots?.length || data.charts?.length;
      if (key === "overview") return data.overview;
      if (key === "findings" && data.assessments?.length) return true;
      if (key === "suggestions" && data.assessments?.some(item => item.action || item.check)) return true;
      return data[key]?.length;
    });
  }

  function reportChapters(sources, options = {}) {
    if (!sources.length) return [];
    const chapters = [];
    const add = (kind, id, heading, parts, data) => chapters.push({ key: JSON.stringify([kind, id]), kind, heading, parts, data });
    const oneBatch = sources[0].batchId && sources.every(a => a.batchId === sources[0].batchId);
    add("scope", "", "诊断范围", ["overview", ...(sources.length > 1 && !oneBatch ? contentParts : ["paragraphs", "tables"])]);
    if (options.rawReview) {
      const { dataset } = options.rawReview;
      const included = new Set(sources.map(asset => asset.id));
      if (dataset.assets.length && dataset.assets.every(a => included.has(a.id))) {
        add("original", [dataset.family, dataset.id], "预处理前分析 · " + review().labels[dataset.family], contentParts, options.rawReview);
      }
    }
    const batches = new Map();
    for (const asset of sources) {
      if (!asset.batchId) continue;
      if (!batches.has(asset.batchId)) batches.set(asset.batchId, []);
      batches.get(asset.batchId).push(asset);
    }
    for (const [id, members] of batches) if (members.length > 1 && diagnostics()) {
      add("batch", id, (members[0].batchName ?? "数据集") + " · 批次诊断", contentParts, members);
    }
    for (const asset of sources) {
      add("source", asset.id, asset.name, contentParts, asset);
      if (asset.corpus && global.DataBeautyCorpusWorkbench) {
        add("corpus", asset.id, (asset.file?.name ?? asset.name) + " · 语料全量诊断", ["findings", "tables", "charts", "suggestions"], asset);
      }
    }
    for (const item of options.evidence ?? []) {
      if (!item?.title) continue;
      const enriched = Analysis.evidence(item);
      const parts = availableParts(enriched);
      const step = item.stepId != null && item.stepId !== "";
      if (!parts.length && step) parts.push("paragraphs");
      add("evidence", item.reportKey ?? [item.stepId ?? "", item.title], item.title, parts, enriched);
    }
    if (options.alignment !== undefined) add("alignment", "", "多模态时间轴", contentParts.filter(p => p !== "charts"));
    if (options.experiment !== undefined) add("experiment", "", "缺失模态分类实验", contentParts);
    return mediaPlan(chapters, options.mergeMedia !== false,
      chapter => !options.chapterSelection || options.chapterSelection.get(chapter.key)?.length).visible;
  }

  function compactDiagnostics(asset, grouping) {
    const api = diagnostics(), profile = asset.profile;
    const work = profile.rowCount * (1 + profile.columns.filter(column => column.missing).length);
    const output = { paragraphs: [], findings: [], tables: [], suggestions: [], plots: [] };
    if (work > 350000) {
      output.paragraphs.push("分组逐行检查预计超过 350,000 次字段读取，本节仅保留全表统计。");
      return output;
    }
    const grouped = api.groupedMissing(asset, grouping);
    output.paragraphs = api.groupedScope(grouped, profile.rowCount);
    if (grouped.findings.length) {
      output.tables.push(api.groupedTable(grouped.findings.slice(0, 12)));
      output.tables.push(api.groupCoverageTable(asset, grouped, grouped.findings[0].fieldIndex, profile));
    }
    return output;
  }

  async function sourceSection(asset, sourcesById, options, before, solo) {
    if (asset.type === "indexed-table") {
      const indexed = commonJS ? require("./indexed-table.js") : global.DataBeautyIndexedTable;
      return Analysis.source({ paragraphs: [], ...indexed.evidence(asset) }, asset, {});
    }
    const info = asset.info ?? {};
    const grouping = options.groupings?.get?.(asset.id) ?? options.grouping;
    let details;
    switch (asset.type) {
      case "table": details = tableSection(asset, sourcesById, grouping); break;
      case "text": details = textSection(info); break;
      case "audio": details = audioSection(info); break;
      case "image": details = imageSection(info); break;
      case "video": details = await videoSection(asset, options.scanVideo); break;
    }
    const { rawScan, temporal, ...original } = details;
    const lean = asset.type === "table" ? asset.profile.rowCount > 20000 || asset.profile.rowCount * asset.profile.columnCount > 200000 :
      asset.type === "text" && (info.lineCount > 20000 || asset.text?.length > 1000000);
    const analyzed = lean ? asset.type === "table" ? compactDiagnostics(asset, grouping) : null :
      diagnostics()?.diagnoseAsset(asset, rawScan, grouping);
    if (temporal && grouping?.mode === "time" && analyzed) {
      // The legacy automatic interval plot uses its own unit inference, which may conflict with the user's selection.
      analyzed.findings = analyzed.findings.filter(line => !line.includes("行具有有效时间戳"));
      analyzed.plots = analyzed.plots.filter(plot => plot.title !== "相邻不同时间戳的间隔分布");
    }
    return Analysis.source({
      ...original,
      paragraphs: [...original.paragraphs, ...(analyzed?.paragraphs ?? [])],
      findings: analyzed?.findings ?? [], suggestions: analyzed?.suggestions ?? [],
      tables: [...original.tables, ...(analyzed?.tables ?? [])], plots: analyzed?.plots ?? [],
    }, asset, { scan: rawScan, temporal, lean, before, solo, grouping });
  }

  function batchSection(assets, mergedMedia) {
    const data = { paragraphs: [], tables: [], plots: [] };
    // Reuse the distribution charts without a second (and less restrictive) file matching pass.
    for (const type of mediaTypes) {
      const group = assets.filter(asset => asset.type === type);
      if (group.length < 2) continue;
      const own = diagnostics().grouped(group)[0];
      if (own) {
        data.plots.push(...own.plots);
        if (!mergedMedia) data.tables.push(...own.tables.map(t => ({ ...t, caption: assetTypes[type] + " · " + t.caption })));
      }
    }
    Analysis.cross(data, assets);
    if (mergedMedia) Analysis.mediaSummary(data, mergedMedia);
    return data;
  }

  function filterAssessments(section, data, parts) {
    if (!data.assessments?.length) return;
    const findings = parts.includes("findings"), suggestions = parts.includes("suggestions");
    const assessments = data.assessments.map(item => ({ ...item, label: Analysis.labels[item.level] ?? Analysis.labels.info }))
      .sort(Analysis.byLevel);
    if (findings) section.assessments = suggestions ? assessments : assessments.map(({ action, check, ...facts }) => facts);
    else if (suggestions) {
      const actions = assessments.flatMap(item => [item.action, item.check && "复核标准为" + item.check]).filter(Boolean);
      if (actions.length) section.suggestions = [...actions, ...(section.suggestions ?? [])];
    }
  }

  function boundedTable(table) {
    const limit = Math.min(500, Math.max(10, Math.floor(3000 / Math.max(1, table.headers?.length ?? 1))));
    const caption = table.caption || table.title;
    return table.rows.length > limit ? { ...table, caption: (caption || "明细") + "（共 " + count(table.rows.length) +
      " 行，列出前 " + count(limit) + " 行）", rows: table.rows.slice(0, limit) } : { ...table, caption };
  }

  function chartForReport(plot) {
    if (plot.type !== "line" || !global.document || !plot.series?.length && !Number.isFinite(plot.overlay)) {
      return diagnostics()?.chartImage(plot);
    }
    // Use numeric time positions for irregular series. A missing value must break the line.
    const traces = plot.series?.length ? [...plot.series] : [{ label: "RMS", values: plot.values }];
    const length = traces[0].values.length;
    if (!length) return null;
    const hasX = plot.x?.length === length && plot.x.every(Number.isFinite);
    const sequence = hasX ? plot.x : Array.from({ length }, (_, i) => i);
    if (Number.isFinite(plot.overlay)) traces.push({ label: "阈值 " + amount(plot.overlay), values: Array(length).fill(plot.overlay) });
    let lo = Infinity, hi = -Infinity, start = Infinity, end = -Infinity;
    for (const x of sequence) { start = Math.min(start, x); end = Math.max(end, x); }
    for (const trace of traces) for (const y of trace.values) if (Number.isFinite(y)) {
      lo = Math.min(lo, y); hi = Math.max(hi, y);
    }
    if (!Number.isFinite(lo)) return null;
    if (Number.isFinite(plot.min)) lo = Math.min(plot.min, lo);
    if (Number.isFinite(plot.max)) hi = Math.max(plot.max, hi);
    if (hi === lo) { const margin = Math.max(1, Math.abs(lo) * .05); lo -= margin; hi += margin; }
    const canvas = global.document.createElement("canvas");
    const width = canvas.width = 920, height = canvas.height = 370;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const x = value => end === start ? 496 : 108 + 769 * ((value - start) / (end - start));
    const y = value => 303 - 243 * ((value - lo) / (hi - lo));
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, width, height);
    ctx.font = '16px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillStyle = "#354d5c"; ctx.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const value = lo * (1 - i / 4) + hi * (i / 4);
      ctx.strokeStyle = "#d5e3e8"; ctx.beginPath(); ctx.moveTo(108, y(value)); ctx.lineTo(877, y(value)); ctx.stroke();
      ctx.fillText(amount(value), 96, y(value) + 5, 88);
    }
    ctx.textAlign = "left"; ctx.fillText(hasX ? amount(start) : plot.labels?.[0] ?? "", 108, 331, 160);
    ctx.textAlign = "right"; ctx.fillText(hasX ? amount(end) : plot.labels?.at(-1) ?? "", 877, 331, 160);
    ctx.textAlign = "center"; ctx.fillText(plot.axisLabel ?? "采样时间", 493, 349, 350);
    const colors = ["#255982", "#b45c2e", "#28786b", "#704c91"];
    const legendWidth = 770 / traces.length;
    for (const [index, trace] of traces.entries()) {
      const color = colors[index % colors.length], left = 108 + index * legendWidth;
      ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 3;
      ctx.setLineDash(index % 2 ? [7, 5] : []);
      ctx.beginPath(); ctx.moveTo(left, 25); ctx.lineTo(left + 32, 25); ctx.stroke();
      ctx.textAlign = "left"; ctx.fillText(trace.label ?? "", left + 40, 31, Math.max(1, legendWidth - 50));
      let open = false;
      ctx.beginPath();
      for (const [i, value] of trace.values.entries()) {
        if (!Number.isFinite(value) || !Number.isFinite(sequence[i])) { open = false; continue; }
        const px = x(sequence[i]), py = y(value);
        if (open) ctx.lineTo(px, py); else ctx.moveTo(px, py);
        const isolated = !open && !Number.isFinite(trace.values[i + 1]);
        if (isolated || (length <= 40 && !Number.isFinite(plot.overlay))) ctx.fillRect(px - 2.5, py - 2.5, 5, 5);
        open = true;
      }
      ctx.stroke();
    }
    return { title: plot.title, width, height, dataUrl: canvas.toDataURL("image/png") };
  }

  async function yieldToPage() {
    if (global.scheduler?.yield) await global.scheduler.yield();
    else await new Promise(resolve => global.setTimeout(resolve, 0));
  }

  async function buildReport(sources, options = {}) {
    const selected = sources.filter(asset => Object.hasOwn(assetTypes, asset.type));
    if (!selected.length) throw new Error("请选择至少一个数据文件。");
    const sourcesById = new Map((options.allSources ?? sources).map(asset => [asset.id, asset]));
    const sections = [], chapters = reportChapters(selected, options);
    const partsOf = chapter => options.chapterSelection?.get(chapter.key) ?? (options.chapterSelection ? [] : chapter.parts);
    const active = chapters.filter(chapter => partsOf(chapter).length);
    const merged = new Set(active.flatMap(chapter => (chapter.mergedMedia ?? []).map(asset => asset.id)));
    const visibleSources = new Map(active.filter(chapter => chapter.kind === "source").map(chapter => [chapter.data.id, chapter]));
    const groupedIds = new Set(chapters.filter(chapter => chapter.kind === "batch").flatMap(chapter => chapter.data.map(asset => asset.id)));
    const profiles = new Map();
    const inline = options.inlineReview;
    const analyzeSource = async (context, parts) => review().analyze({
      dataset: context.dataset, input: context.read ? await context.read() : context.input,
    }, { ...options, includeAdvice: parts.includes("suggestions") });
    const profile = asset => {
      if (!profiles.has(asset.id)) profiles.set(asset.id, asset.profile ?? Core.profileTable(asset.table));
      return profiles.get(asset.id);
    };
    let lastYield = Date.now();
    const yieldIfNeeded = async () => {
      if (!global.document || Date.now() - lastYield < 16) return;
      await yieldToPage();
      lastYield = Date.now();
    };
    for (const [index, chapter] of active.entries()) {
      await yieldIfNeeded();
      if (options.cancelled?.()) return null;
      options.onProgress?.(index + 1, active.length, chapter.heading);
      const parts = partsOf(chapter);
      let data;
      switch (chapter.kind) {
        case "scope":
          data = { overview: true, plots: [], paragraphs: ["本次选择 " + count(selected.length) +
            " 个文件或工作表。计数以各表列出的分母为准，破折号表示无法计算或未取得数据。"], tables: [{
            caption: "所选数据", headers: ["数据来源", "类型", "大小（字节）", "来源说明"],
            rows: inventory(selected, merged),
          }] };
          if (merged.size) data.paragraphs.push("本次按批次合并 " + count(merged.size) +
            " 个媒体文件，按类型统计已核验范围，逐文件章节已收起。取消「合并同批媒体明细」可生成独立章节。");
          if (chapter.parts.includes("findings") && parts.some(key => key !== "overview")) {
            const eligible = selected.filter(a => visibleSources.has(a.id));
            if (eligible.length > 1) Analysis.cross(data, eligible, eligible.every(a => !a.batchId));
          }
          break;
        case "original": data = await analyzeSource(chapter.data, parts); break;
        case "batch": data = batchSection(chapter.data, chapter.mergedMedia); break;
        case "source": {
          const asset = chapter.data;
          const original = visibleSources.get(asset.derivedFrom);
          const before = original?.data.type === "table" && partsOf(original).some(key => key === "tables" || key === "findings")
            ? profile(original.data) : null;
          const prepared = asset.type === "table" ? { ...asset, profile: profile(asset) } : asset;
          data = await sourceSection(prepared, sourcesById, options, before, !groupedIds.has(asset.id) && selected.length === 1);
          break;
        }
        case "corpus": data = global.DataBeautyCorpusWorkbench.evidence(chapter.data); break;
        case "evidence": {
          data = { ...chapter.data };
          if (data.stepId != null && data.stepId !== "") data.paragraphs = [...stepReference(data.stepId).paragraphs, ...(data.paragraphs ?? [])];
          break;
        }
        case "alignment": data = alignmentSection(options.alignment); break;
        case "experiment": data = experimentSection(options.experiment); break;
      }
      // Manual reports inherit the selected chapter's filters without changing the outline.
      if (inline && ((chapter.kind === "source" && selected.length === 1) ||
          (chapter.kind === "batch" && chapter.data.length === selected.length))) {
        const extra = await analyzeSource(inline, parts);
        for (const [part, values] of Object.entries(extra)) data[part] = [...(data[part] ?? []), ...values];
      }
      const available = availableParts(data);
      const selectable = chapter.parts.filter(key => available.includes(key));
      options.onAvailableParts?.(chapter.key, selectable);
      const section = { heading: chapter.heading };
      // Keep the step reference attached when a user includes just a table or a figure from a processing step.
      if (data.stepId != null) Object.assign(section, stepReference(data.stepId));
      if (options.cancelled?.()) return null;
      filterAssessments(section, data, parts);
      let hasContent = Boolean(section.assessments?.length || section.suggestions?.length);
      for (const key of parts) {
        if (!available.includes(key)) continue;
        if (key === "overview") { section.overview = true; hasContent = true; continue; }
        if (key === "suggestions" && section.suggestions) continue;
        let values = data[key];
        if (key === "tables") values = values.map(boundedTable);
        if (key === "charts") {
          values = [...(data.charts ?? [])];
          for (const plot of data.plots ?? []) {
            await yieldIfNeeded();
            if (options.cancelled?.()) return null;
            const image = chartForReport(plot);
            if (image) values.push(image);
          }
        }
        if (values?.length) { section[key] = values; hasContent = true; }
      }
      if (hasContent) sections.push(section);
    }
    if (!sections.length) throw new Error("所选小节没有可用内容，请调整章节或诊断范围。");
    if (sections[0].overview) sections[0].overview = Analysis.overview(sections);
    const generatedAt = options.generatedAt ?? new Date().toISOString();
    return { title: "DataBeauty 数据诊断报告", generatedAt, sections };
  }

  function escape(value) {
    const escaped = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return String(value ?? "").replace(/[&<>"']/g, character => escaped[character]);
  }

  const assessmentFields = [["evidence", "实测依据"], ["impact", "影响范围"], ["possible", "可能解释"], ["action", "核验步骤"], ["check", "复核标准"]];

  function overviewMarkup(overview) {
    if (!overview) return "";
    const items = overview.items.map(item => '<li><a href="#' + escape(item.target) + '" class="report-priority-link">' +
      '<span class="report-level" data-level="' + escape(item.level) + '">' + escape(item.label) + '</span>' +
      '<span><strong>' + escape(item.title) + '</strong><small>' + escape(item.heading) + '</small><span>' +
      escape(item.evidence) + '</span>' + (item.action ? '<span class="report-first-action"><b>下一步</b>　' +
      escape(item.action) + '</span>' : "") + '</span><span class="report-detail-arrow" aria-hidden="true">↘</span></a></li>').join("");
    return '<div class="report-overview"><strong class="report-overview-title">优先级总览</strong>' +
      (overview.total ? '<div class="report-counts">' + Object.entries(overview.counts).map(([level, n]) =>
        '<span data-level="' + escape(level) + '"><b>' + count(n) + '</b>' + escape(Analysis.labels[level]) + '</span>').join("") + "</div>" : "") +
      '<div class="report-overview-note">' + escape(overview.note) + '</div>' +
      (items ? '<ol class="report-priorities" aria-label="跳转至核验依据">' + items + '</ol>' : "") + "</div>";
  }

  function assessmentsMarkup(section, index) {
    return (section.assessments ?? []).map((item, position) => '<div class="report-assessment" tabindex="-1" id="db-check-' +
      index + "-" + position + '" data-level="' + escape(item.level) + '"><div class="report-check-title"><span class="report-level" data-level="' +
      escape(item.level) + '">' + escape(item.label) + '</span><strong>' + escape(item.title) + '</strong></div><dl>' +
      assessmentFields.filter(([key]) => item[key]).map(([key, label]) => "<dt>" + label + "</dt><dd>" + escape(item[key]) + "</dd>").join("") +
      "</dl></div>").join("");
  }

  function reportMarkup(report, headingLevel, shellOnly = false) {
    const title = "h" + headingLevel;
    const nav = report.sections.length < 2 ? "" : '<nav class="report-jump" aria-label="报告章节导航"><label>跳转章节<select data-report-jump>' +
      report.sections.map((section, index) => '<option value="db-chapter-' + index + '">' + (index + 1) + " · " +
        escape(section.heading) + (section.stepId ? " · " + escape(section.stepId) : "") + "</option>").join("") +
      '</select></label><span>' + count(report.sections.length) + " 章</span></nav>";
    const content = shellOnly ? "" : report.sections.map((section, index) => sectionMarkup(section, index, headingLevel)).join("");
    return '<article class="diagnostic-report" id="db-report-top" tabindex="-1"><header><' + title + ">" + escape(report.title) + "</" + title +
      '><p class="report-generated">生成于 <time datetime="' + escape(report.generatedAt) + '">' +
      escape(formatTime(report.generatedAt)) + "</time></p>" + nav + "</header>" + content + "</article>";
  }

  function sectionMarkup(section, index, headingLevel) {
      const heading = "h" + (headingLevel + 1);
      const paragraphs = (section.paragraphs ?? []).map(value => "<p>" + escape(value) + "</p>").join("");
      const describe = (label, items) => items?.length ? '<div class="diagnostic-notes"><strong>' + label + "</strong><ul>" +
        items.map(value => "<li>" + escape(value) + "</li>").join("") + "</ul></div>" : "";
      const tables = (section.tables ?? []).map(table => {
        const labels = table.headers.map(label => '<th scope="col">' + escape(label) + "</th>").join("");
        const rows = table.rows.map(row => "<tr>" + row.map(cell => "<td>" + escape(cell) + "</td>").join("") + "</tr>").join("");
        return '<div class="report-table-scroll" role="region" tabindex="0" aria-label="' + escape(table.caption ?? "诊断结果") + '">' +
          "<table>" + (table.caption ? "<caption>" + escape(table.caption) + "</caption>" : "") +
          "<thead><tr>" + labels + "</tr></thead><tbody>" + rows + "</tbody></table></div>";
      }).join("");
      const figures = (section.charts ?? []).filter(({ dataUrl }) => /^data:image\/png;base64,[\w+/=]+$/.test(dataUrl)).map((chart) =>
        '<figure class="diagnostic-figure"><figcaption>' + escape(chart.title) + '</figcaption><img loading="lazy" src="' + escape(chart.dataUrl) +
        '" alt="' + escape(chart.title) + '" width="' + (Number(chart.width) || 920) + '" height="' + (Number(chart.height) || 360) + '"></figure>').join("");
      const top = index ? '<a class="report-back" href="#db-report-top">返回报告开头 ↑</a>' : "";
      return '<section id="db-chapter-' + index + '" tabindex="-1"><' + heading + ">" + escape(section.heading) + "</" + heading + ">" +
        overviewMarkup(section.overview) + paragraphs + assessmentsMarkup(section, index) +
        describe("诊断发现", section.findings) + tables + figures + describe("处理建议", section.suggestions) + top + "</section>";
  }

  function renderReportHtml(report) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(report.title)}</title>
<style>
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; color: #192936; background: #ebeef7; font: 16px/1.6 system-ui, "Microsoft YaHei", "PingFang SC", sans-serif; font-variant-numeric: tabular-nums; }
main { max-width: 880px; margin: auto; }
.report-print { display: block; margin: 0 0 14px auto; padding: 8px 14px; border: 1px solid #192936; border-radius: 8px; color: #192936; background: #cdd8ea; font: inherit; cursor: pointer; }
.diagnostic-report { padding: clamp(16px, 4vw, 42px); border: 1px solid #788293; border-radius: 14px; background: white; box-shadow: 3px 3px 0 #c1c9d5; overflow-wrap: anywhere; }
header { border-bottom: 2px solid #192936; padding-bottom: 12px; }
h1, h2, p { margin: 0; }
h1 { font-size: clamp(1.45rem, 4vw, 2.1rem); line-height: 1.3; }
h2 { margin: 0 0 8px; font-size: 1.15rem; }
.report-generated { margin-top: 6px; color: #4b5564; font-size: .9rem; }
.report-jump, .report-jump label, .report-check-title { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
.report-jump { margin-top: .75rem; font-size: .85rem; }
.report-jump label { flex: 1; min-width: 0; }
.report-jump select { min-width: 0; max-width: 100%; flex: 1; font: inherit; padding: .4rem; }
.report-overview, .report-assessment { margin: 14px 0; padding: 14px; border: 1px solid #ccdcda; border-radius: 10px; }
.report-counts { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 8px; margin: 10px 0; }
.report-level, .report-counts > span { background: #e7f1f5; color: #275a69; border-radius: 6px; padding: 4px 9px; font-size: .84rem; }
.report-counts > span { text-align: center; }
.report-counts b { display: block; font-size: 1.45rem; }
.report-counts > [data-level=block], .report-level[data-level=block] { background: #fae8e2; color: #873c29; }
.report-counts > [data-level=review], .report-level[data-level=review] { background: #fcf1dd; color: #774f13; }
.report-overview-note, .report-priority-link small { font-size: .84rem; color: #485f68; }
.report-priorities { list-style: none; padding: 0; margin: .65rem 0 0; }
.report-priority-link { display: grid; grid-template-columns: auto 1fr auto; align-items: start; gap: .65rem; text-decoration: none; color: inherit; border-top: 1px solid #d8e4e5; padding: 10px 0; font-size: .91rem; }
.report-priority-link small { display: block; }
.report-first-action { display: block; margin-top: .36rem; color: #285181; }
.report-priority-link:hover, .report-assessment:target { background: #f2f8f8; }
.report-assessment dl { display: grid; grid-template-columns: 4.8em 1fr; gap: 6px; margin: .65rem 0 0; font-size: .91rem; }
.report-assessment dt { font-weight: 650; color: #35565c; }
.report-assessment dd { margin: 0; }
.report-back { display: inline-block; margin-top: .65rem; font-size: .85rem; color: #23586a; }
section { margin-top: 22px; }
section > p + p { margin-top: 5px; }
.diagnostic-notes { margin-top: .65rem; }
.diagnostic-notes ul { margin: .22rem 0 .6rem; padding-left: 1.25rem; }
.diagnostic-figure { margin: 12px 0 16px; break-inside: avoid; }
.diagnostic-figure img { display: block; width: 100%; height: auto; border: 1px solid #dbdfe5; border-radius: 4px; }
.diagnostic-figure figcaption { font-weight: 700; font-size: .92rem; margin-bottom: 6px; }
.report-table-scroll { margin-top: 10px; overflow: auto; }
table { width: 100%; border-collapse: collapse; font-size: .92rem; }
caption { margin-bottom: 4px; text-align: left; font-weight: 700; }
th, td { border: 1px solid #dbdfe5; padding: 6px 9px; text-align: left; }
th { background: #e2eef7; }
tbody tr:nth-child(even) { background: #f7f8fa; }
@media (max-width: 560px) {
  body { padding: 10px; }
  .report-overview, .report-assessment { padding: 10px; }
  .report-priority-link, .report-assessment dl { grid-template-columns: minmax(0, 1fr); justify-items: start; }
  .report-detail-arrow { display: none; }
  .report-counts > span { font-size: .75rem; padding: 4px; }
  table { min-width: 290px; }
}
@page { margin: 14mm; }
@media print {
  body, .diagnostic-report { padding: 0; background: white; }
  .report-print, .report-jump, .report-back, .report-detail-arrow { display: none; }
  .report-priority-link, .report-assessment { break-inside: avoid; }
  .diagnostic-report { box-shadow: none; border: 0; }
  .report-table-scroll { overflow: visible; }
  table { width: 100%; min-width: 0; table-layout: fixed; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  h2, caption { break-after: avoid; }
}
</style>
</head>
<body>
<main>
<button type="button" class="report-print">打印或保存 PDF</button>
${reportMarkup(report, 1)}
</main>
<script>
document.querySelector(".report-print").addEventListener("click", function () { window.print(); });
document.querySelector("[data-report-jump]")?.addEventListener("change", function () {
  const section = document.getElementById(this.value);
  section.focus({ preventScroll: true });
  section.scrollIntoView({ block: "start" });
});
</script>
</body>
</html>`;
  }

  function mount(host, { getAlignment, getExperiment, scanVideo, toWord, onEvidence, openWorkbench, getReview }) {
    const document = host.ownerDocument;
    let sources = [];
    let selected = new Set();
    let report = null;
    let fresh = false;
    let busy = false;
    let version = 0;
    const scans = new WeakMap();
    const submitted = new Map();
    const groupings = new Map();
    const omittedParts = new Map();
    const measuredParts = new Map();
    let chapters = [];
    let allChapters = [];
    let rawReview = null;
    let sourceOnly = false;

    host.classList.add("report-tools");
    host.innerHTML = `
      <div class="report-controls">
        <fieldset class="report-scope">
          <legend>选择诊断数据</legend>
          <div class="report-selection" hidden>
            <button type="button" class="button secondary small" data-report-select-all>全选</button>
            <button type="button" class="button ghost small" data-report-clear>清空</button>
          </div>
          <div class="report-source-list" data-report-source-list></div>
          <p class="muted" data-report-empty>请先在工作台导入文件或示例数据，再勾选要检查的数据。</p>
        </fieldset>
        <section id="quality-workbench" aria-label="诊断发现" hidden></section>
        <fieldset class="report-options">
          <legend>报告选项</legend>
          <label><input type="checkbox" id="report-include-alignment">当前多模态时间轴</label>
          <label><input type="checkbox" id="report-include-experiment">当前分类实验结果</label>
          <label><input type="checkbox" id="report-include-processing" checked>加入报告的处理证据</label>
          <p class="muted" data-report-evidence></p>
          <label hidden><input type="checkbox" id="report-merge-media" checked>合并同批媒体明细</label>
          <p class="muted" data-report-merge-note hidden></p>
        </fieldset>
        <fieldset class="report-outline">
          <legend>报告章节与小节</legend>
          <p class="report-outline-help">选「结论版」查看风险、依据和下一步建议。选「全选章节」保留统计表和图表。预览和下载使用相同的章节设置。</p>
          <div class="report-selection">
            <button type="button" class="button secondary small" data-report-brief>结论版</button>
            <button type="button" class="button secondary small" data-report-chapters-all>全选章节</button>
            <button type="button" class="button ghost small" data-report-chapters-clear>清空章节</button>
            <span class="muted" data-report-chapter-count aria-live="polite"></span>
          </div>
          <div class="report-chapter-list" data-report-chapter-list></div>
        </fieldset>
        <div class="actions report-actions">
          <button type="button" class="button primary" id="report-generate" disabled>生成诊断报告</button>
          <button type="button" class="button secondary" id="report-download-word" disabled>下载 Word</button>
          <button type="button" class="button secondary" id="report-download-html" disabled>下载 HTML</button>
          <button type="button" class="button ghost" data-report-back hidden>返回推荐预设</button>
        </div>
        <p id="report-status" class="notice report-status" role="status"></p>
      </div>
      <div id="report-preview" class="report-preview" hidden></div>`;
    const get = selector => host.querySelector(selector);
    const list = get("[data-report-source-list]");
    const selectAll = get("[data-report-select-all]");
    const clear = get("[data-report-clear]");
    const alignment = get("#report-include-alignment");
    const experiment = get("#report-include-experiment");
    const processing = get("#report-include-processing");
    const mergeMedia = get("#report-merge-media");
    const mergeNote = get("[data-report-merge-note]");
    const chapterList = get("[data-report-chapter-list]");
    const chaptersAll = get("[data-report-chapters-all]");
    const chaptersClear = get("[data-report-chapters-clear]");
    const brief = get("[data-report-brief]");
    const generate = get("#report-generate");
    const word = get("#report-download-word");
    const html = get("#report-download-html");
    const preview = get("#report-preview");
    const status = get("#report-status");
    const back = get("[data-report-back]");
    back.addEventListener("click", () => rawReview?.back?.());
    const quality = global.DataBeautyQualityWorkbench?.mount(get("#quality-workbench"), {
      scanVideo: typeof scanVideo === "function" ? cachedScan : undefined,
      onEvidence,
      openWorkbench,
      onGrouping(id, config) {
        groupings.set(id, config);
        invalidate();
      },
    });

    const selectedSources = () => sources.filter(asset => selected.has(asset.id));
    const qualitySources = () => selectedSources().filter(asset => asset.type !== "indexed-table");

    function matchingEvidence() {
      return [...submitted].filter(([, item]) => item.ids.every(id => selected.has(id)))
        .map(([key, item]) => ({ ...item.evidence, reportKey: key }));
    }

    function enabledParts(chapter) {
      const available = measuredParts.get(chapter.key) ?? chapter.parts;
      return available.filter(part => !omittedParts.get(chapter.key)?.has(part));
    }

    function syncChapterChecks() {
      const byKey = new Map(chapters.map(chapter => [chapter.key, chapter]));
      for (const input of chapterList.querySelectorAll("input")) {
        const chapter = byKey.get(input.value);
        const allowed = measuredParts.get(chapter.key) ?? chapter.parts;
        const parts = enabledParts(chapter);
        if (input.dataset.part) {
          input.checked = parts.includes(input.dataset.part);
          input.disabled = !allowed.includes(input.dataset.part);
        } else {
          input.checked = parts.length > 0 && parts.length === allowed.length;
          input.indeterminate = parts.length > 0 && !input.checked;
          input.disabled = !allowed.length;
        }
      }
      const active = chapters.filter(chapter => enabledParts(chapter).length);
      const fullySelected = chapters.every(chapter => enabledParts(chapter).length === (measuredParts.get(chapter.key) ?? chapter.parts).length);
      chaptersAll.disabled = fullySelected;
      chaptersClear.disabled = !active.length;
      brief.disabled = !chapters.length;
      get("[data-report-chapter-count]").textContent = chapters.length
        ? "已选 " + active.length + " / " + chapters.length + " 章" : "选择诊断数据后可勾选章节。";
    }

    function renderChapters() {
      allChapters = reportChapters(selectedSources(), {
        rawReview,
        mergeMedia: false,
        alignment: alignment.checked ? true : undefined, experiment: experiment.checked ? true : undefined,
        evidence: processing.checked ? matchingEvidence() : [],
      });
      const plan = mediaPlan(allChapters, mergeMedia.checked, chapter => enabledParts(chapter).length);
      chapters = plan.visible;
      mergeMedia.parentElement.hidden = mergeNote.hidden = !plan.eligible;
      mergeNote.textContent = plan.eligible ? "同一批次选中至少 " + mergeThreshold + " 个媒体文件时，可合并为类型统计和风险清单。" +
        (plan.ids.size ? "本次合并 " + count(plan.ids.size) + " 个文件。视频仅使用已有抽帧，取消合并可逐个检查。" :
          "当前逐文件列章。勾选合并并保留批次诊断可精简报告。") : "";
      const fragment = document.createDocumentFragment();
      for (const chapter of chapters) {
        const group = document.createElement("div");
        group.className = "report-chapter";
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", chapter.heading);
        const checkbox = (title, part) => {
          const label = document.createElement("label");
          const input = document.createElement("input");
          input.type = "checkbox";
          input.value = chapter.key;
          if (part) input.dataset.part = part;
          else label.className = "report-chapter-title";
          label.append(input, document.createTextNode(title));
          return label;
        };
        group.append(checkbox(chapter.heading));
        const children = document.createElement("div");
        children.className = "report-chapter-parts";
        for (const part of chapter.parts) children.append(checkbox(partNames[part], part));
        group.append(children);
        fragment.append(group);
      }
      chapterList.replaceChildren(fragment);
      syncChapterChecks();
    }

    function feedback(message, error = false) {
      status.textContent = message;
      status.classList.toggle("is-error", error);
    }

    function updateButtons() {
      back.hidden = !rawReview?.back || !fresh || busy;
      generate.disabled = busy || !chapters.some(chapter => enabledParts(chapter).length);
      word.disabled = !fresh || busy || typeof toWord !== "function";
      html.disabled = !fresh || busy;
      selectAll.disabled = selected.size === sources.length;
      clear.disabled = !selected.size;
      alignment.disabled = experiment.disabled = !sources.length;
      const included = matchingEvidence();
      processing.disabled = !included.length;
      get("[data-report-evidence]").textContent = included.length ? included.length + " 份证据匹配当前范围" : "";
    }

    function invalidate(refreshOutline = true) {
      version++;
      fresh = false;
      if (refreshOutline !== false) {
        measuredParts.clear();
        renderChapters();
      } else syncChapterChecks();
      preview.hidden = true;
      preview.replaceChildren();
      feedback(!selected.size || !chapters.some(chapter => enabledParts(chapter).length) ? "" :
        report ? "当前选择已更新，请重新生成报告。" : "");
      if (refreshOutline !== false) quality?.setSources(qualitySources());
      updateButtons();
    }

    function updateCheckboxes() {
      for (const input of list.querySelectorAll("[data-report-source]")) input.checked = selected.has(input.value);
    }

    function renderSources() {
      const fragment = document.createDocumentFragment();
      for (const asset of sources) {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = asset.id;
        input.checked = selected.has(asset.id);
        input.dataset.reportSource = "";
        const name = document.createElement("span");
        name.textContent = asset.name;
        name.title = asset.name;
        const type = document.createElement("small");
        type.textContent = asset.corpus ? "语料" : assetTypes[asset.type];
        label.append(input, name, type);
        fragment.append(label);
      }
      list.replaceChildren(fragment);
      get(".report-selection").hidden = !sources.length;
      get("[data-report-empty]").hidden = Boolean(sources.length);
    }

    function setSources(next) {
      const eligible = next.filter(asset => Object.hasOwn(assetTypes, asset.type));
      const prior = new Map(sources.map(asset => [asset.id, asset]));
      const nextSelected = new Set(eligible.filter(asset => !sources.length || selected.has(asset.id)).map(asset => asset.id));
      const changed = nextSelected.size !== selected.size ||
        eligible.some(asset => nextSelected.has(asset.id) && prior.get(asset.id) !== asset);
      const listChanged = eligible.length !== sources.length || eligible.some((asset, index) => asset !== sources[index]);
      sources = eligible;
      selected = nextSelected;
      const available = new Map(eligible.map(asset => [asset.id, asset]));
      if (rawReview?.dataset.assets.some(a => !selected.has(a.id) || available.get(a.id) !== a)) clearReview();
      for (const [key, item] of submitted) if (item.ids.some((id) => !available.has(id))) submitted.delete(key);
      for (const id of groupings.keys()) if (!available.has(id)) groupings.delete(id);
      if (listChanged) renderSources();
      if (changed) invalidate();
      else updateButtons();
    }

    function clearReview() {
      rawReview = null;
      if (sourceOnly) processing.checked = true;
      sourceOnly = false;
    }

    function selectSources(ids, workspace) {
      const requested = new Set(ids);
      selected = new Set(sources.filter((asset) => requested.has(asset.id)).map((asset) => asset.id));
      clearReview();
      rawReview = workspace?.rawReview ?? null;
      if (workspace) {
        // A workspace request starts a fresh complete report, independent of a previous brief or empty outline.
        sourceOnly = Boolean(rawReview);
        processing.checked = !sourceOnly;
        if (sourceOnly) alignment.checked = experiment.checked = false;
        for (const chapter of reportChapters(selectedSources(), { mergeMedia: false, rawReview,
          evidence: processing.checked ? matchingEvidence() : [] })) omittedParts.delete(chapter.key);
      }
      updateCheckboxes();
      invalidate();
    }

    function addEvidence(dataset, evidence) {
      if (!evidence?.title) return;
      const ids = (dataset.assets ?? [dataset]).map((asset) => asset.id);
      if (sourceOnly && ids.every(id => selected.has(id))) {
        sourceOnly = false;
        processing.checked = true;
      }
      const token = evidence.stepId != null && evidence.stepId !== "" ? ["step", evidence.stepId] : ["title", evidence.title];
      submitted.set(JSON.stringify([dataset.family, dataset.id, token]), { ids, evidence });
      invalidate();
    }

    async function cachedScan(asset) {
      if (asset.scan?.frames?.length) return asset.scan;
      if (!scans.has(asset)) scans.set(asset, Promise.resolve().then(() => scanVideo(asset)));
      try {
        return await scans.get(asset);
      } catch (error) {
        scans.delete(asset);
        throw error;
      }
    }

    async function generateReport() {
      if (busy || generate.disabled) return;
      const active = !rawReview && getReview?.();
      const inlineReview = active && active.dataset.assets.length === selected.size &&
        active.dataset.assets.every(a => selected.has(a.id)) ? active : null;
      const request = ++version;
      const chosen = selectedSources();
      const chapterSelection = new Map(chapters.map(chapter => [chapter.key, enabledParts(chapter)]));
      busy = true;
      fresh = false;
      updateButtons();
      feedback(chapters.some(chapter => chapter.kind === "source" && chapter.data.type === "video" &&
        chapterSelection.get(chapter.key).length && !chapter.data.scan?.frames?.length && !scans.has(chapter.data))
        ? "正在生成报告并抽查视频帧…" : "正在生成诊断报告…");
      try {
        const output = await buildReport(chosen, {
          rawReview, inlineReview,
          allSources: sources,
          alignment: alignment.checked ? getAlignment?.() ?? null : undefined,
          experiment: experiment.checked ? getExperiment?.() ?? null : undefined,
          evidence: processing.checked ? matchingEvidence() : [],
          groupings: new Map(groupings),
          chapterSelection,
          mergeMedia: mergeMedia.checked,
          onProgress(index, total, name) {
            if (request === version) feedback("正在核验第 " + index + " / " + total + " 章 · " + name);
          },
          onAvailableParts(key, parts) { if (request === version) measuredParts.set(key, parts); },
          scanVideo: typeof scanVideo === "function" ? cachedScan : undefined,
          cancelled: () => request !== version,
        });
        if (request !== version) return;
        const stage = document.createElement("template");
        stage.innerHTML = reportMarkup(output, 3, true);
        const article = stage.content.firstElementChild;
        let started = Date.now();
        for (const [index, section] of output.sections.entries()) {
          if (Date.now() - started >= 16) {
            feedback("正在排版第 " + (index + 1) + " / " + output.sections.length + " 章…");
            await yieldToPage();
            if (request !== version) return;
            started = Date.now();
          }
          article.insertAdjacentHTML("beforeend", sectionMarkup(section, index, 3));
        }
        preview.replaceChildren(article);
        preview.hidden = false;
        report = output;
        fresh = true;
        const overview = output.sections[0].overview;
        feedback("已生成 " + count(output.sections.length) + " 章。" + (overview?.total ? overview.summary + "。" : "") + "可下载 Word 或 HTML。");
      } catch (error) {
        if (request === version) feedback(error.message || "无法生成诊断报告。", true);
      } finally {
        busy = false;
        syncChapterChecks();
        updateButtons();
        if (chosen.some(asset => asset.type === "video")) quality?.setSources(qualitySources());
      }
    }

    function download(blob, extension) {
      const url = global.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "DataBeauty-数据诊断报告-" + report.generatedAt.slice(0, 10) + "." + extension;
      document.body.append(link);
      link.click();
      link.remove();
      global.setTimeout(() => global.URL.revokeObjectURL(url), 1000);
    }

    list.addEventListener("change", event => {
      const input = event.target;
      if (!input.matches("[data-report-source]")) return;
      clearReview();
      if (input.checked) selected.add(input.value);
      else selected.delete(input.value);
      invalidate();
    });
    selectAll.addEventListener("click", () => {
      clearReview();
      selected = new Set(sources.map(asset => asset.id));
      updateCheckboxes();
      invalidate();
    });
    clear.addEventListener("click", () => {
      clearReview();
      selected.clear();
      updateCheckboxes();
      invalidate();
    });
    chapterList.addEventListener("change", event => {
      const input = event.target;
      const chapter = chapters.find(entry => entry.key === input.value);
      if (!chapter) return;
      const excluded = new Set(omittedParts.get(chapter.key));
      const part = input.dataset.part;
      if (!part) omittedParts.set(chapter.key, new Set(input.checked ? [] : chapter.parts));
      else {
        if (input.checked) excluded.delete(part);
        else excluded.add(part);
        omittedParts.set(chapter.key, excluded);
      }
      invalidate(chapter.kind === "batch" && mergeMedia.checked && !mergeNote.hidden);
    });
    chaptersAll.addEventListener("click", () => {
      for (const entry of allChapters) omittedParts.delete(entry.key);
      invalidate(mergeMedia.checked && !mergeNote.hidden);
    });
    brief.addEventListener("click", () => {
      for (const entry of allChapters) omittedParts.set(entry.key,
        new Set(entry.parts.filter(part => !["overview", "findings", "suggestions"].includes(part))));
      invalidate(mergeMedia.checked && !mergeNote.hidden);
    });
    preview.addEventListener("change", event => {
      if (!event.target.matches("[data-report-jump]")) return;
      const section = document.getElementById(event.target.value);
      if (!section || !preview.contains(section)) return;
      section.focus({ preventScroll: true });
      section.scrollIntoView({ block: "start" });
    });
    chaptersClear.addEventListener("click", () => {
      for (const entry of allChapters) omittedParts.set(entry.key, new Set(entry.parts));
      invalidate(mergeMedia.checked && !mergeNote.hidden);
    });
    mergeMedia.addEventListener("change", invalidate);
    alignment.addEventListener("change", invalidate);
    experiment.addEventListener("change", invalidate);
    processing.addEventListener("change", invalidate);
    generate.addEventListener("click", generateReport);
    word.addEventListener("click", () => {
      if (!fresh || !report || typeof toWord !== "function") return;
      try {
        download(toWord(report), "docx");
      } catch {
        feedback("无法生成 Word 文件，仍可下载 HTML。", true);
      }
    });
    html.addEventListener("click", () => {
      if (fresh && report) download(new Blob([renderReportHtml(report)], { type: "text/html;charset=utf-8" }), "html");
    });
    renderChapters();
    updateButtons();
    return { setSources, selectSources, addEvidence, generateReport,
      sourceChanged(id) { if (selected.has(id)) invalidate(); } };
  }

  const api = { buildReport, reportChapters, mount, renderReportHtml };
  if (commonJS) module.exports = api;
  else global.DataBeautyReports = api;
})(globalThis);
