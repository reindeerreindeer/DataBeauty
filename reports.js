(function exposeReports(global) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const Core = commonJS ? require("./core.js") : global.DataBeautyCore;
  const diagnostics = () => commonJS ? require("./diagnostics.js") : global.DataBeautyDiagnostics;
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

  function timeCoverage(table, profile) {
    let index = profile.columns.findIndex(column => column.type === "time");
    if (index < 0) index = profile.columns.findIndex(column => timeFieldName.test(column.name));
    if (index < 0 || !table) return null;
    const { name, missing } = profile.columns[index];
    let numericMin = Infinity;
    let numericMax = -Infinity;
    let isoMin = Infinity;
    let isoMax = -Infinity;
    let recognized = 0;
    for (const row of table.rows) {
      const cell = row[index];
      const numeric = Core.toNumber(cell);
      if (numeric !== null) {
        numericMin = Math.min(numericMin, numeric);
        numericMax = Math.max(numericMax, numeric);
        recognized++;
        continue;
      }
      const iso = Core.toTime(cell);
      if (iso === null) continue;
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
      const unit = millisecondsField.test(name) ? " 毫秒" : secondsField.test(name) ? " 秒" : "";
      rows.push(["数值时标起点", String(numericMin) + unit], ["数值时标终点", String(numericMax) + unit]);
    }
    if (Number.isFinite(isoMin)) {
      rows.push(
        ["ISO 时间起点（UTC）", new Date(isoMin).toISOString()],
        ["ISO 时间终点（UTC）", new Date(isoMax).toISOString()],
      );
    }
    return { table: metrics("时间覆盖", rows), hasIso: Number.isFinite(isoMin) };
  }

  function tableSection(asset, sourcesById) {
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
        ? "此表由「" + original.name + "」清洗后生成。"
        : "此表为清洗结果，来源表已不在当前会话中。");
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
    const temporal = timeCoverage(asset.table, profile);
    if (temporal) {
      tables.push(temporal.table);
      if (temporal.hasIso) paragraphs.push("未注明时区的 ISO 时间按 UTC 解析。");
    }
    return { paragraphs, tables };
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
    const black = scan.blackCount ?? scan.frames.filter(frame => frame.black).length;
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
      ["可用轨道覆盖跨度", amount(alignment.span ?? span, "秒")],
      ["可用轨道共同重叠", amount(alignment.overlap ?? overlap, "秒")],
    ];
    if (alignment.timeField) body.unshift(["时序时间字段", String(alignment.timeField)]);
    return {
      heading,
      paragraphs: ["时间范围按当前工作台的共同时间轴与偏移设置记录。"],
      tables: [
        metrics("对齐评估", body),
        {
          caption: "轨道范围",
          headers: ["轨道", "来源", "状态", "起点（秒）", "终点（秒）"],
          rows: tracks.map(track => [
            track.name ?? assetTypes[track.type] ?? "时序", track.source ?? unavailable,
            track.missing ? "缺失" : "可用",
            track.missing ? unavailable : amount(track.start), track.missing ? unavailable : amount(track.end),
          ]),
        },
      ],
    };
  }

  function experimentSection(experiment) {
    const heading = "缺失模态分类实验";
    const result = experiment?.result;
    if (!result?.methods?.length) return { heading, paragraphs: ["报告生成时没有已完成的缺失模态分类实验。"] };
    const step = stepReference(experiment.stepId);
    const paragraphs = [...(step.paragraphs || [])];
    if (experiment.source) paragraphs.push("实验数据来自「" + experiment.source + "」。");
    paragraphs.push("基线、补全和蒸馏方法使用同组主模态留出样本，推理时统一遮蔽辅助模态。完整模态教师使用原始配对齐全的留出子集。");
    return {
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
    };
  }

  function stepReference(stepId) {
    return stepId != null && stepId !== "" ? { stepId, paragraphs: ["步骤编号 " + stepId] } : {};
  }

  const partNames = { paragraphs: "范围与方法说明", findings: "诊断发现", tables: "指标与明细表", charts: "证据图表", suggestions: "处理建议" };

  function availableParts(data) {
    return Object.keys(partNames).filter(key => key === "charts"
      ? (data.plots ?? data.charts)?.length : data[key]?.length);
  }

  function reportChapters(sources, options = {}) {
    if (!sources.length) return [];
    const chapters = [];
    const add = (kind, id, heading, parts, data) => chapters.push({ key: JSON.stringify([kind, id]), kind, heading, parts, data });
    add("scope", "", "诊断范围", ["paragraphs", "tables"]);
    const batches = new Map();
    for (const asset of sources) {
      if (!asset.batchId || asset.type === "indexed-table") continue;
      if (!batches.has(asset.batchId)) batches.set(asset.batchId, []);
      batches.get(asset.batchId).push(asset);
    }
    for (const [id, members] of batches) if (members.length > 1 && diagnostics()) {
      add("batch", id, (members[0].batchName ?? "数据集") + " · 批次诊断", ["paragraphs", "tables", "charts"], members);
    }
    for (const asset of sources) {
      const parts = asset.type === "indexed-table" ? ["findings", "tables"] : Object.keys(partNames);
      add("source", asset.id, asset.name, parts, asset);
      if (asset.corpus && global.DataBeautyCorpusWorkbench) {
        add("corpus", asset.id, (asset.file?.name ?? asset.name) + " · 语料全量诊断", ["findings", "tables", "charts", "suggestions"], asset);
      }
    }
    for (const item of options.evidence ?? []) {
      if (!item?.title) continue;
      const parts = availableParts(item);
      const step = item.stepId != null && item.stepId !== "";
      if (!parts.length && step) parts.push("paragraphs");
      add("evidence", item.reportKey ?? [item.stepId ?? "", item.title], item.title, parts, item);
    }
    if (options.alignment !== undefined) add("alignment", "", "多模态时间轴", ["paragraphs", "tables"]);
    if (options.experiment !== undefined) add("experiment", "", "缺失模态分类实验", ["paragraphs", "tables"]);
    return chapters;
  }

  async function sourceSection(asset, sourcesById, options) {
    if (asset.type === "indexed-table") {
      const indexed = commonJS ? require("./indexed-table.js") : global.DataBeautyIndexedTable;
      return indexed.evidence(asset);
    }
    const info = asset.info ?? {};
    let details;
    switch (asset.type) {
      case "table": details = tableSection(asset, sourcesById); break;
      case "text": details = textSection(info); break;
      case "audio": details = audioSection(info); break;
      case "image": details = imageSection(info); break;
      case "video": details = await videoSection(asset, options.scanVideo); break;
    }
    const { rawScan, ...original } = details;
    const analyzed = diagnostics()?.diagnoseAsset(asset, rawScan, options.groupings?.get?.(asset.id) ?? options.grouping);
    return {
      ...original,
      paragraphs: [...original.paragraphs, ...(analyzed?.paragraphs ?? [])],
      findings: analyzed?.findings ?? [], suggestions: analyzed?.suggestions ?? [],
      tables: [...original.tables, ...(analyzed?.tables ?? [])], plots: analyzed?.plots ?? [],
    };
  }

  async function buildReport(sources, options = {}) {
    const selected = sources.filter(asset => Object.hasOwn(assetTypes, asset.type));
    if (!selected.length) throw new Error("请选择至少一个数据文件。");
    const sourcesById = new Map((options.allSources ?? sources).map(asset => [asset.id, asset]));
    const sections = [];
    for (const chapter of reportChapters(selected, options)) {
      if (options.cancelled?.()) return null;
      const parts = options.chapterSelection?.get(chapter.key) ?? (options.chapterSelection ? [] : chapter.parts);
      if (!parts.length) continue;
      let data;
      switch (chapter.kind) {
        case "scope":
          data = { paragraphs: ["本次诊断覆盖 " + count(selected.length) + " 份数据文件。"], tables: [{
            caption: "所选数据", headers: ["数据来源", "类型", "大小（字节）", "来源说明"],
            rows: selected.map(asset => [asset.name, assetTypes[asset.type], count(asset.size),
              asset.demoKey ? "内置示例" : asset.derivedFrom ? "清洗结果" : "导入文件"]),
          }] };
          break;
        case "batch": data = diagnostics().grouped(chapter.data)[0]; break;
        case "source": data = await sourceSection(chapter.data, sourcesById, options); break;
        case "corpus": data = global.DataBeautyCorpusWorkbench.evidence(chapter.data); break;
        case "evidence": data = { ...chapter.data, ...stepReference(chapter.data.stepId) }; break;
        case "alignment": data = alignmentSection(options.alignment); break;
        case "experiment": data = experimentSection(options.experiment); break;
      }
      const available = availableParts(data);
      const selectable = chapter.parts.filter(key => available.includes(key));
      options.onAvailableParts?.(chapter.key, selectable);
      const section = { heading: chapter.heading };
      // Keep the step reference attached when a user includes just a table or a figure from a processing step.
      if (data.stepId != null) Object.assign(section, stepReference(data.stepId));
      let hasContent = false;
      for (const key of parts) {
        if (!available.includes(key)) continue;
        const values = key === "charts" ? (data.plots ?? []).map(plot => diagnostics()?.chartImage(plot)).filter(Boolean) : data[key];
        if (values?.length) { section[key] = values; hasContent = true; }
      }
      if (hasContent) sections.push(section);
    }
    if (!sections.length) throw new Error("所选小节没有可用内容，请调整章节或诊断范围。");
    const generatedAt = options.generatedAt ?? new Date().toISOString();
    return { title: "DataBeauty 数据诊断报告", generatedAt, sections };
  }

  function escape(value) {
    const escaped = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return String(value ?? "").replace(/[&<>"']/g, character => escaped[character]);
  }

  function reportMarkup(report, headingLevel) {
    const title = "h" + headingLevel;
    const heading = "h" + (headingLevel + 1);
    const content = report.sections.map(section => {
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
      return "<section><" + heading + ">" + escape(section.heading) + "</" + heading + ">" + paragraphs +
        describe("诊断发现", section.findings) + tables + figures + describe("处理建议", section.suggestions) + "</section>";
    }).join("");
    return '<article class="diagnostic-report"><header><' + title + ">" + escape(report.title) + "</" + title +
      '><p class="report-generated">生成于 <time datetime="' + escape(report.generatedAt) + '">' +
      escape(formatTime(report.generatedAt)) + "</time></p></header>" + content + "</article>";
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
  table { min-width: 290px; }
}
@page { margin: 14mm; }
@media print {
  body, .diagnostic-report { padding: 0; background: white; }
  .report-print { display: none; }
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
<script>document.querySelector(".report-print").addEventListener("click", function () { window.print(); });</script>
</body>
</html>`;
  }

  function mount(host, { getAlignment, getExperiment, scanVideo, toWord, onEvidence, openWorkbench }) {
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
          <p class="muted" data-report-empty>导入数据文件后，可在这里选择诊断范围。</p>
        </fieldset>
        <section id="quality-workbench" aria-label="诊断发现" hidden></section>
        <fieldset class="report-options">
          <legend>报告选项</legend>
          <label><input type="checkbox" id="report-include-alignment">当前多模态时间轴</label>
          <label><input type="checkbox" id="report-include-experiment">当前分类实验结果</label>
          <label><input type="checkbox" id="report-include-processing" checked>加入报告的处理证据</label>
          <p class="muted" data-report-evidence></p>
        </fieldset>
        <fieldset class="report-outline">
          <legend>报告章节与小节</legend>
          <div class="report-selection">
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
    const chapterList = get("[data-report-chapter-list]");
    const chaptersAll = get("[data-report-chapters-all]");
    const chaptersClear = get("[data-report-chapters-clear]");
    const generate = get("#report-generate");
    const word = get("#report-download-word");
    const html = get("#report-download-html");
    const preview = get("#report-preview");
    const status = get("#report-status");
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
      get("[data-report-chapter-count]").textContent = chapters.length
        ? "已选 " + active.length + " / " + chapters.length + " 章" : "选择诊断数据后可勾选章节。";
    }

    function renderChapters() {
      chapters = reportChapters(selectedSources(), {
        alignment: alignment.checked ? true : undefined, experiment: experiment.checked ? true : undefined,
        evidence: processing.checked ? matchingEvidence() : [],
      });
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
      quality?.setSources(qualitySources());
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
      const availableIds = new Set(eligible.map((asset) => asset.id));
      for (const [key, item] of submitted) if (item.ids.some((id) => !availableIds.has(id))) submitted.delete(key);
      for (const id of groupings.keys()) if (!availableIds.has(id)) groupings.delete(id);
      if (listChanged) renderSources();
      if (changed) invalidate();
      else updateButtons();
    }

    function selectSources(ids) {
      const requested = new Set(ids);
      selected = new Set(sources.filter((asset) => requested.has(asset.id)).map((asset) => asset.id));
      updateCheckboxes();
      invalidate();
    }

    function addEvidence(dataset, evidence) {
      if (!evidence?.title) return;
      const ids = (dataset.assets ?? [dataset]).map((asset) => asset.id);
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
          allSources: sources,
          alignment: alignment.checked ? getAlignment?.() ?? null : undefined,
          experiment: experiment.checked ? getExperiment?.() ?? null : undefined,
          evidence: processing.checked ? matchingEvidence() : [],
          groupings: new Map(groupings),
          chapterSelection,
          onAvailableParts(key, parts) { if (request === version) measuredParts.set(key, parts); },
          scanVideo: typeof scanVideo === "function" ? cachedScan : undefined,
          cancelled: () => request !== version,
        });
        if (request !== version) return;
        preview.innerHTML = reportMarkup(output, 3);
        preview.hidden = false;
        report = output;
        fresh = true;
        feedback("诊断报告已生成，可下载 Word 或 HTML。");
      } catch (error) {
        if (request === version) feedback(error.message || "无法生成诊断报告。", true);
      } finally {
        busy = false;
        syncChapterChecks();
        updateButtons();
        quality?.setSources(qualitySources());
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
      if (input.checked) selected.add(input.value);
      else selected.delete(input.value);
      invalidate();
    });
    selectAll.addEventListener("click", () => {
      selected = new Set(sources.map(asset => asset.id));
      updateCheckboxes();
      invalidate();
    });
    clear.addEventListener("click", () => {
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
      invalidate(false);
    });
    chaptersAll.addEventListener("click", () => {
      for (const entry of chapters) omittedParts.delete(entry.key);
      invalidate(false);
    });
    chaptersClear.addEventListener("click", () => {
      for (const entry of chapters) omittedParts.set(entry.key, new Set(entry.parts));
      invalidate(false);
    });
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
