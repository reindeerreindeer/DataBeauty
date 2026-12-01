(function exposeDiagnosticFindings(root) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const Core = commonJS ? require("./core.js") : root.DataBeautyCore;
  const Diagnostics = commonJS ? require("./diagnostics.js") : root.DataBeautyDiagnostics;
  const Media = commonJS ? require("./media.js") : root.DataBeautyMedia;
  const Tabular = commonJS ? require("./dataset-tabular.js") : root.DataBeautyTabularWorkbench;
  const Multimodal = commonJS ? require("./dataset-multimodal.js") : root.DataBeautyMultimodalWorkbench;
  const number = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 6 });
  const integer = new Intl.NumberFormat("zh-CN");
  const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
  const modalNames = { signal: "数值信号", text: "文本", image: "图像", audio: "音频", video: "视频" };
  const typeNames = { table: "表格", corpus: "语料", ...modalNames };
  const maxEvidenceRows = 12;
  const longLineLength = 400;

  const display = (value) => Number.isFinite(value) ? number.format(value) : "—";
  const percentage = (value) => value > 0 && value < .0001 ? "<0.01%" : Number.isFinite(value) ? percent.format(value) : "—";
  const countOf = (count, total) => integer.format(count) + " / " + integer.format(total);
  const positive = (value) => Number.isFinite(value) && value > 0;
  const sizeOf = ({ width, height }) => positive(width) && positive(height) ? display(width) + " × " + display(height) : "—";
  const durationOf = ({ duration }) => positive(duration) ? display(duration) + " 秒" : "—";
  const metrics = (entries) => entries.map(([label, value]) => ({ label, value }));
  const tableEvidence = (caption, headers, rows) => ({ caption, headers, rows });
  const bar = (title, labels, values, unit) => ({ title, type: "bar", labels, values, unit });

  function issue(label, severity, summary, findings, suggestions, tables = [], plots = []) {
    return { label, severity, summary, evidence: { title: label, findings, suggestions, tables, plots } };
  }

  function codePointCount(value) {
    let count = 0;
    for (const _ of value) count++;
    return count;
  }

  function subtitleIssue(cues) {
    const count = cues.length;
    if (!count) return issue("字幕时序", "warning", "没有解析出有效字幕时间段。",
      ["有效时间段需要可解析的起止时码，且结束时间晚于开始时间。"],
      ["在原始字幕核对 WEBVTT 标头、毫秒分隔符与起止时点，再重新导入。"]);

    const ordered = cues.map((cue, index) => ({ ...cue, number: index + 1 })).sort((a, b) => a.start - b.start);
    const outOfOrder = cues.reduce((total, cue, index) => total + Number(index > 0 && cue.start < cues[index - 1].start), 0);
    const overlapping = [];
    let overlapCount = 0;
    let previous = ordered[0];
    for (const cue of ordered.slice(1)) {
      if (cue.start < previous.end) {
        overlapCount++;
        if (overlapping.length < maxEvidenceRows) {
          overlapping.push([previous.number, cue.number, cue.start, Math.min(previous.end, cue.end) - cue.start]);
        }
      }
      if (cue.end > previous.end) previous = cue;
    }
    const tables = [tableEvidence("已解析时间段（最多 " + maxEvidenceRows + " 条）", ["字幕序号", "开始（秒）", "结束（秒）", "持续（秒）"],
      cues.slice(0, maxEvidenceRows).map(({ start, end }, index) => [index + 1, start, end, end - start]))];
    if (overlapping.length) tables.push(tableEvidence("重叠位置（最多 " + maxEvidenceRows + " 条）",
      ["已有字幕序号", "新增字幕序号", "重叠开始（秒）", "重叠长度（秒）"], overlapping));
    return issue("字幕时序", overlapCount || outOfOrder ? "warning" : "info",
      "解析出 " + integer.format(count) + " 条字幕，其中 " + integer.format(overlapCount) + " 条在开始时已有字幕覆盖。",
      [
        "已解析字幕覆盖 " + display(ordered[0].start) + " 至 " + display(previous.end) + " 秒，原文件中有 " + integer.format(outOfOrder) + " 处相邻开始时点逆序。",
        "重叠按开始时点排序，后一条与此前结束最晚的一条比较。表中序号使用成功解析的字幕顺序。",
      ],
      ["对照音视频复看交叠或逆序的位置，区分说话人同时发言和时间码偏移。"], tables);
  }

  function analyzeText(asset) {
    const info = Array.isArray(asset.info?.lines) ? asset.info : Media.inspectText(asset.text, asset.name);
    const lines = info.lines;
    const bins = [0, 0, 0, 0];
    const longRows = [], duplicateRows = [], replacementRows = [];
    const firstOccurrence = new Map();
    let longest = 0, nonempty = 0, duplicates = 0, replacements = 0;
    for (const [index, line] of lines.entries()) {
      const value = line.trim();
      if (!value) continue;
      const position = index + 1;
      const length = codePointCount(value);
      nonempty++;
      longest = Math.max(longest, length);
      const bucket = length >= longLineLength ? 3 : length >= 200 ? 2 : length >= 80 ? 1 : 0;
      bins[bucket]++;
      if (bucket === 3 && longRows.length < maxEvidenceRows) longRows.push([position, length]);
      const previous = firstOccurrence.get(value);
      if (previous !== undefined) {
        duplicates++;
        if (duplicateRows.length < maxEvidenceRows) duplicateRows.push([position, previous, length]);
      } else firstOccurrence.set(value, position);
      const replacementCount = line.match(/\ufffd/g)?.length ?? 0;
      replacements += replacementCount;
      if (replacementCount && replacementRows.length < maxEvidenceRows) replacementRows.push([position, replacementCount]);
    }
    const blank = lines.length - nonempty;
    const subtitle = /\.(srt|vtt)$/i.test(asset.name || "") || /^WEBVTT(?:\s|$)/.test(lines[0] || "") || info.cues?.length;
    const issues = [];
    if (!nonempty) {
      issues.push(issue("空白文本", "high", "未读到非空文本行。",
        ["读到 " + integer.format(lines.length) + " 个文本行位置，按去除首尾空白后的内容判定。"],
        ["确认文件有内容且使用正确的字符编码，再重新导入。"]));
    } else {
      const labels = ["1–79", "80–199", "200–399", "≥400"];
      const findings = [
        "在 " + integer.format(lines.length) + " 个行位置中，" + integer.format(blank) + " 行去除首尾空白后为空。",
        "行长按去除首尾空白后的 Unicode 码点计数。最长 " + integer.format(longest) + " 个字符。",
      ];
      if (subtitle) findings.push("字幕原文的时码、标记与正文都参与行长统计。");
      const tables = [tableEvidence("非空行长度分布", ["字符数区间", "行数", "占非空行"],
        bins.map((count, index) => [labels[index], count, percentage(count / nonempty)]))];
      if (longRows.length) tables.push(tableEvidence("长行位置（前 " + maxEvidenceRows + " 处）", ["原始行号", "字符数"], longRows));
      issues.push(issue("文本结构与行长", bins[3] ? "warning" : "info",
        countOf(bins[3], nonempty) + " 个非空行达到 " + longLineLength + " 字符。",
        findings,
        [bins[3] ? "先核对长行是否为多段文本被拼接，再按任务的词元预算分块并保留源行号。"
          : "如需按行构造样本，先确认空行在原文中承担的分段作用。"],
        tables, [bar("非空行长度分布", labels, bins, "行")]));
      issues.push(issue("重复行", duplicates ? "warning" : "info",
        countOf(duplicates, nonempty) + " 个非空行与此前的行相同。",
        ["比较时去掉首尾空白，保留大小写、标点和内部空白。首次出现的行保留为参照。"
          + (subtitle ? " 字幕中的重复时码、序号或固定标记也可能计入。" : "")],
        ["按原始行核对是模板复用、正常复现还是重复录入。切分训练与评估集时按同源文档检查交叉重复。"],
        duplicateRows.length ? [tableEvidence("重复位置（前 " + maxEvidenceRows + " 处）",
          ["原始行号", "首次出现行号", "字符数"], duplicateRows)] : []));
    }
    if (replacements) issues.unshift(issue("Unicode 替换字符", "warning",
      "识别到 " + integer.format(replacements) + " 个 Unicode 替换字符（U+FFFD）。",
      ["证据按原始行号列出替换字符的出现次数。替换字符可能源于解码，也可能是文件中已有的内容。"],
      ["核对原文件编码，重新导入后检查相同行号及原文。"],
      [tableEvidence("替换字符位置（前 " + maxEvidenceRows + " 行）", ["原始行号", "U+FFFD 个数"], replacementRows)]));
    if (subtitle) issues.push(subtitleIssue(info.cues || []));
    return { metrics: metrics([["原始行", lines.length], ["非空行", nonempty], ["最长非空行", nonempty ? display(longest) + " 字符" : "—"],
      ["重复非空行", nonempty ? countOf(duplicates, nonempty) : "—"]]), issues };
  }

  function imageSampleSize({ width, height }) {
    if (!positive(width) || !positive(height)) return "—";
    const scale = Math.min(1, 128 / Math.max(width, height));
    return sizeOf({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
  }

  function analyzeImage({ info = {} }) {
    const { width, height, luminance, luminanceBins = [], transparentFraction } = info;
    const resolution = sizeOf(info);
    const aspect = resolution === "—" ? "—" : display(width / height) + " : 1";
    const sampleSize = imageSampleSize(info);
    const issues = [];
    if (resolution !== "—") issues.push(issue("分辨率与比例", "info",
      "原图 " + resolution + " 像素，宽高比 " + aspect + "。",
      ["浏览器解码取得原图尺寸，亮度与透明度使用缩放后的 " + sampleSize + " 像素画面。"],
      ["统一输入大小时先比较留边和裁切，处理后检查主体、边缘及标注位置。"],
      [tableEvidence("原图与像素抽样尺寸", ["原图分辨率", "宽高比", "像素抽样尺寸"], [[resolution, aspect, sampleSize]])]));
    if (Number.isFinite(luminance)) {
      const dark = luminance <= .18;
      const bright = luminance >= .88;
      const labels = luminanceBins.map((_, index) => display(index / luminanceBins.length) + "–" + display((index + 1) / luminanceBins.length));
      issues.push(issue("抽样亮度", dark || bright ? "warning" : "info",
        "加权平均亮度 " + display(luminance) + (dark ? "，达到偏暗筛查线。" : bright ? "，达到偏亮筛查线。" : "，位于偏暗与偏亮筛查线之间。"),
        ["亮度尺度为 0 至 1，按像素不透明度加权。平均值 ≤ 0.18 或 ≥ 0.88 分别提示偏暗或偏亮。",
          "动态图的统计取自浏览器解码时检查的画面。"],
        [dark || bright ? "打开原图复查主体曝光、背景与局部细节，再比较亮度或对比度调整后的效果。"
          : "如主体难以辨认，结合原图局部查看阴影与高光细节。"],
        luminanceBins.length ? [tableEvidence("按不透明度加权的亮度区间", ["亮度区间", "加权占比"],
          luminanceBins.map((value, index) => [labels[index], percentage(value)]))] : [],
        luminanceBins.length ? [bar("抽样亮度分布", labels, luminanceBins.map(value => value * 100), "%")] : []));
    }
    if (Number.isFinite(transparentFraction)) {
      const invisible = transparentFraction === 1 && luminance === null;
      issues.push(issue("抽样透明度", invisible ? "high" : transparentFraction > .05 ? "warning" : "info",
        invisible ? "抽样画面完全透明，暂无可测亮度。" : "抽样画面中透明或半透明像素占 " + percentage(transparentFraction) + "。",
        ["分母是缩放后抽样画面的全部像素。透明或半透明指 alpha 小于 1，像素占比超过 5% 时提示核查。"],
        [invisible ? "核对原图的透明通道和导出图层，确认主体是否被隐藏。"
          : "按目标用途保留透明通道或统一背景色，并在实际背景上检查边缘。"],
        [tableEvidence("抽样透明像素比例", ["像素抽样尺寸", "透明或半透明", "全不透明"],
          [[sampleSize, percentage(transparentFraction), percentage(1 - transparentFraction)]])]));
    }
    return { metrics: metrics([["分辨率", resolution], ["宽高比", aspect], ["抽样平均亮度", display(luminance)],
      ["非全不透明像素", percentage(transparentFraction)]]), issues };
  }

  function audioFrameShare(fraction, frames) {
    const rate = percentage(fraction);
    return frames ? countOf(Math.round(fraction * frames), frames) + " 帧（" + rate + "）" : rate + " 的帧";
  }

  function audioEnvelope(info) {
    const { buffer, duration, sampleRate, envelope = [] } = info;
    const frameCount = buffer?.length;
    const exact = positive(frameCount) && positive(sampleRate);
    if (!exact && !positive(duration)) return [];
    const boundary = (index) => exact ? Math.floor(index * frameCount / envelope.length) / sampleRate : duration * index / envelope.length;
    return envelope.map((value, index) => [boundary(index), boundary(index + 1), value]).filter((row) => Number.isFinite(row[2]));
  }

  function analyzeAudio({ info = {} }) {
    const { clip, clippedFraction = clip, silenceFraction, channels, sampleRate, peak } = info;
    const frameCount = positive(info.buffer?.length) ? info.buffer.length : null;
    const duration = durationOf(info);
    const rate = positive(sampleRate) ? integer.format(sampleRate) + " Hz" : "—";
    const amplitude = display(peak);
    const issues = [];
    if (duration !== "—" || rate !== "—") issues.push(issue("录音规格", "info",
      "解码时长 " + duration + "，采样率 " + rate + "，声道数 " + display(channels) + "。",
      ["采样帧沿时间计数，同一时点的各声道合为一帧。峰值取各声道各采样点的最大绝对幅度。"],
      ["合并文件前核对采样率、声道布局和响度目标，保留原始录音作对照。"],
      [tableEvidence("解码音频参数", ["时长", "采样率", "声道数", "采样帧", "峰值幅度"],
        [[duration, rate, channels ?? "—", frameCount ?? "—", amplitude]])]));
    if (Number.isFinite(clippedFraction)) issues.push(issue("近削波采样帧", clippedFraction >= .001 ? "warning" : "info",
      audioFrameShare(clippedFraction, frameCount) + "达到近满量程。",
      ["任一声道在该帧的绝对幅度达到 32767 / 32768 即计入。近削波比例达到 0.1% 时提示核查。"],
      ["回听峰值附近并对照源设备的输入增益。若存在削波失真，使用未削波的原始录音或重录。"],
      [tableEvidence("近满量程筛查", ["近削波采样帧", "帧分母", "近削波率", "峰值幅度"],
        [[frameCount ? Math.round(clippedFraction * frameCount) : "—", frameCount ?? "—", percentage(clippedFraction), amplitude]])]));
    if (Number.isFinite(silenceFraction)) {
      const segments = audioEnvelope(info);
      const lowest = [...segments].sort((left, right) => left[2] - right[2]).slice(0, Math.min(6, maxEvidenceRows));
      const rmsTable = tableEvidence("RMS 最低的时段（最多 6 段）", ["开始（秒）", "结束（秒）", "跨声道 RMS"], lowest);
      const graph = { title: "解码音频的跨声道 RMS 包络", type: "line", unit: "RMS",
        labels: segments.map(([start, end]) => display((start + end) / 2) + " s"), values: segments.map(row => row[2]) };
      issues.push(issue("低幅值采样帧", silenceFraction >= .2 ? "warning" : "info",
        audioFrameShare(silenceFraction, frameCount) + "处于低幅值范围。",
        ["各声道的绝对幅度均 ≤ 0.001 时计为低幅值帧。比例达到 20% 时提示核查。",
          "RMS 表用于定位能量较低的窗口。同一窗口中也可能含有正常幅度的采样帧。"],
        ["试听低 RMS 时段及边界，区分正常停顿、微弱声音和长期无信号，再确认静音分割阈值。"],
        [tableEvidence("低幅值筛查", ["低幅值采样帧", "帧分母", "低幅值率"],
          [[frameCount ? Math.round(silenceFraction * frameCount) : "—", frameCount ?? "—", percentage(silenceFraction)]]),
          ...(lowest.length ? [rmsTable] : [])], segments.length ? [graph] : []));
    }
    return { metrics: metrics([["时长", duration], ["采样率", rate], ["声道", channels ?? "—"], ["低幅值率", percentage(silenceFraction)]]), issues };
  }

  function analyzeVideo({ info = {} }, scan) {
    const resolution = sizeOf(info);
    const duration = durationOf(info);
    const frames = (scan?.frames ?? []).filter(frame => Number.isFinite(frame?.time) && Number.isFinite(frame.luminance));
    const issues = [issue("视频时长与分辨率", "info", "视频时长 " + duration + "，分辨率 " + resolution + " 像素。",
      ["时长和画面尺寸来自浏览器读取的媒体元数据。"],
      ["裁剪或导出图片时保留原始时间戳，便于把样本与标签对应。"],
      [tableEvidence("视频元数据", ["时长", "画面分辨率"], [[duration, resolution]])])];
    if (!frames.length) {
      issues.push(issue("待抽帧检查", "info", "需要扫描取样帧，才能检查接近全黑的画面。",
        ["抽样会沿视频时长均匀取点，并对缩小后的画面计算平均亮度。"],
        ["扫描后复看候选时间点附近的视频，区分片头片尾、遮挡和采集问题。"]));
    } else {
      const black = ({ luminance, black }) => black ?? luminance < .08;
      const blackFrames = frames.filter(black);
      const displayed = frames.length <= maxEvidenceRows ? frames : [
        ...blackFrames.slice(0, maxEvidenceRows),
        ...frames.filter(frame => !black(frame)).slice(0, Math.max(0, maxEvidenceRows - blackFrames.length)),
      ].sort((first, second) => first.time - second.time);
      issues.push(issue("近黑帧筛查", blackFrames.length ? "warning" : "info",
        countOf(blackFrames.length, frames.length) + " 个抽样帧的画面平均亮度低于 0.08。",
        ["亮度按缩小后的整帧画面计算，范围为 0 至 1。近黑比例以实际抽到的帧为分母。",
          "均匀抽样可定位复看时点，持续时间和短瞬态需通过原视频或更密的抽帧复核。"],
        ["对照逐帧时点回放原视频，区分正常转场、镜头遮挡和采集错误。"],
        [tableEvidence("逐帧亮度" + (frames.length > maxEvidenceRows ? "（优先列出近黑帧，至多 " + maxEvidenceRows + " 帧）" : ""),
          ["时间（秒）", "平均亮度", "筛查"], displayed.map(frame => [frame.time, frame.luminance, black(frame) ? "近黑" : "—"]))],
        [{ title: "抽样帧平均亮度", type: "line", labels: frames.map(frame => display(frame.time) + " s"),
          values: frames.map(frame => frame.luminance), unit: "亮度" }]));
    }
    return { metrics: metrics([["时长", duration], ["分辨率", resolution], ["已抽帧", frames.length || "待扫描"]]),
      issues, needsScan: !frames.length };
  }

  function analyzeCorpus({ corpus: { profile, repairs, summaryOnly } }) {
    const { rows, textRows, domains, lengthBins, preview, signals, domainSources = {} } = profile;
    const missingText = rows - textRows;
    const examples = preview.filter(record => record.length === null).slice(0, maxEvidenceRows);
    const biggestDomains = [...domains].sort((first, second) => second.rows - first.rows).slice(0, maxEvidenceRows);
    const textTables = [tableEvidence("各域正文覆盖（按域记录量，最多 " + maxEvidenceRows + " 项）",
      ["来源域", "记录数", "有正文", "无正文字段", "正文覆盖率"],
      biggestDomains.map(domain => [domain.domain, domain.rows, domain.textRows,
        domain.rows - domain.textRows, percentage(domain.textRows / domain.rows)]))];
    if (examples.length) textTables.push(tableEvidence("无正文字段实例（来自保留的预览）",
      ["JSONL 行号", "来源域"], examples.map(({ line, domain }) => [line, domain])));
    const textPlot = bar("有正文字段的记录按字符数分布", lengthBins.map(bin => bin.label), lengthBins.map(bin => bin.count), "条");
    const issues = [issue("语料正文覆盖", missingText === rows && rows ? "high" : missingText ? "warning" : "info",
      countOf(textRows, rows) + " 条扫描记录具有字符串正文。",
      [
        "扫描检查正文所在的 text 或 content 字段，空字符串计入有正文字段。长度统计按 Unicode 码点计数。",
        "记录覆盖率以扫描总数为分母。JSONL 位置示例来自前 " + integer.format(preview.length) + " 条保留的预览记录。",
      ],
      ["按缺失集中来源域核对字段映射。需要有效正文的任务可以同时筛查空字符串和过短内容。"],
      textTables, textRows ? [textPlot] : [])];

    if (biggestDomains.length) {
      const largest = biggestDomains[0];
      const sourceLabels = [["metadata", "显式来源域字段"], ["path", "记录路径"], ["filename", "源文件名"], ["unknown", "未识别来源"]];
      issues.push(issue("来源域构成", domainSources.unknown ? "warning" : "info",
        "共 " + integer.format(domains.length) + " 个来源域，记录最多的域占 " + percentage(largest.rows / rows) + "。",
        ["来源域优先取显式字段，其次从记录路径及源文件名推断。",
          "分域占比以扫描总记录数为分母，默认展示记录数最多的域。"],
        ["检查推断及未识别的来源域，必要时补充来源元数据，再按来源域比较正文长度与质量分布。"],
        [
          tableEvidence("来源域记录分布（最多 " + maxEvidenceRows + " 项）", ["来源域", "记录数", "占全部记录", "正文平均字符数"],
            biggestDomains.map(domain => [domain.domain, domain.rows, percentage(domain.rows / rows), domain.meanChars ?? "—"])),
          tableEvidence("来源域判定依据", ["依据", "记录数"],
            sourceLabels.map(([key, label]) => [label, domainSources[key] ?? "—"])),
        ]));
    }

    if (signals.length || repairs) {
      const selected = [...signals].sort((first, second) => first.count - second.count).slice(0, maxEvidenceRows);
      const incomplete = signals.filter(signal => signal.count < rows).length;
      const findings = ["有效值仅统计原始字段及数组分量中的有限数值，各分量均以扫描总记录数为分母。"];
      if (repairs) findings.push("读入时将 " + integer.format(repairs) + " 个非有限数值记为缺失。");
      issues.push(issue("质量信号覆盖", incomplete || repairs ? "warning" : "info",
        signals.length ? countOf(incomplete, signals.length) + " 个信号字段或分量存在无有效值的记录。"
          : "读入过程中识别到 " + integer.format(repairs) + " 个非有限数值。",
        findings,
        ["依据字段定义核对信号覆盖最低的分量，应用阈值前先按来源域对比有效数。"],
        selected.length ? [tableEvidence("信号有效值（按覆盖率从低到高，最多 " + maxEvidenceRows + " 项）",
          ["质量信号", "有效记录", "无有效值", "有效记录占比"],
          selected.map(signal => [signal.field, signal.count, rows - signal.count, percentage(signal.count / rows)]))] : []));
    }
    return {
      metrics: metrics([["扫描记录", rows], ["有正文记录", countOf(textRows, rows)], ["来源域", domains.length], ["信号字段或分量", signals.length]]),
      issues, notes: summaryOnly ? ["已通过流式扫描检查整个源文件。语料工作台可以从源文件重新读取记录。"] : [],
    };
  }

  function tableOutlierIssue(table, columns, timeIndex) {
    const candidates = columns.filter(column => column.type === "number" && column.index !== timeIndex && column.outliers > 0)
      .sort((first, second) => second.outliers - first.outliers);
    if (!candidates.length) return null;
    const selected = candidates.slice(0, 6);
    const names = selected.map(column => column.name);
    const data = { columns: names, rows: table.rows.map(row => selected.map(column => row[column.index])) };
    const marked = Tabular.runTable(data, { operation: "outliers", method: "mark", columns: names.map((_, index) => index) });
    const supported = marked.evidence.tables[0].rows.map(([name, low, high, outliers], index) =>
      [name, table.rows.length - selected[index].missing, low, high, outliers]).filter(row => row[4]);
    if (!supported.length) return null;

    const examples = [];
    for (const [rowIndex, row] of marked.table.rows.entries()) {
      for (const [index, name] of names.entries()) {
        if (row[names.length + index]) examples.push([name, rowIndex + 1, row[index]]);
        if (examples.length >= maxEvidenceRows) break;
      }
      if (examples.length >= maxEvidenceRows) break;
    }
    return issue("数值 IQR 外点", "warning",
      "复核的 " + selected.length + " 个字段中有 " + supported.length + " 个出现 IQR 外点。",
      [
        "按剖面中的外点数量选取最多 6 个非时标数值字段，分别以 Q1 − 1.5 × IQR 和 Q3 + 1.5 × IQR 为界。",
        "有效数以有限数值为准，外点数按字段计。数据行号从 1 起，表头单独计。",
      ],
      ["根据字段的业务范围与采集环境回看原始行，再决定保留、标记或修正。"],
      [
        tableEvidence("IQR 筛查边界", ["字段", "有效数", "下界", "上界", "外点数"], supported),
        tableEvidence("外点记录位置（最多 " + maxEvidenceRows + " 项）", ["字段", "原始数据行号", "原始值"], examples),
      ]);
  }

  function analyzeTable(asset) {
    const { table } = asset;
    const { profile, timeIndex } = Diagnostics.tableFields(asset);
    const { rowCount, columnCount, missingCells, duplicateRows } = profile;
    const issues = [];
    const columns = profile.columns.map((column, index) => ({ ...column, index }));
    const nonvarying = columns.filter(column => rowCount - column.missing > 0 && (column.type === "number"
      ? column.min === column.max : column.unique === 1));
    if (nonvarying.length) {
      const types = { number: "数值", time: "时间", text: "文本" };
      issues.push(issue("常量字段", "info", countOf(nonvarying.length, columnCount) + " 个字段的有效观测取同一个值。",
        ["按已读值比较，数值字段比较解析后的值。有效观测数与缺失数均按当前字段类型计算。"],
        ["核对这些字段是否为固定批次标签或筛选条件。若原本应变化，检查采集或导入流程。"],
        [tableEvidence("常量字段明细（前 " + maxEvidenceRows + " 项）", ["字段", "推断类型", "有效观测数", "缺失数"],
          nonvarying.slice(0, maxEvidenceRows).map(column => [column.name, types[column.type] ?? column.type, rowCount - column.missing, column.missing]))]));
    }
    const outlierIssue = tableOutlierIssue(table, columns, timeIndex);
    if (outlierIssue) issues.unshift(outlierIssue);
    return { metrics: metrics([["数据行", rowCount], ["字段", columnCount], ["缺失单元格", missingCells], ["完全重复行", duplicateRows]]), issues };
  }

  function groupAssets(assets, keyOf) {
    const groups = new Map();
    for (const asset of assets) {
      const key = keyOf(asset);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(asset);
    }
    return groups;
  }

  function fileObservation(asset) {
    const { info = {}, type, table, corpus } = asset;
    if (corpus) {
      const { rows, textRows } = corpus.profile;
      return [integer.format(rows) + " 条扫描记录", countOf(textRows, rows) + " 条有正文"];
    }
    if (type === "table") return [
      table ? integer.format(table.rows.length) + " 行" : "—",
      table ? integer.format(table.columns.length) + " 个字段" : "—",
    ];
    if (type === "text") return [Number.isFinite(info.nonEmptyCount) ? integer.format(info.nonEmptyCount) + " 个非空行" : "—",
      Number.isFinite(info.characterCount) ? integer.format(info.characterCount) + " 个字符" : "—"];
    if (type === "image") return [sizeOf(info), Number.isFinite(info.luminance) ? "抽样亮度 " + display(info.luminance) : "—"];
    if (type === "audio") return [durationOf(info), positive(info.sampleRate) ? integer.format(info.sampleRate) + " Hz" : "—"];
    if (type === "video") return [durationOf(info), sizeOf(info)];
    return ["—", "—"];
  }

  function fileInventory(assets) {
    const groups = groupAssets(assets, asset => asset.corpus ? "corpus" : asset.type);
    const observations = assets.map(asset => [asset.sourcePath || asset.name || "—",
      typeNames[asset.corpus ? "corpus" : asset.type] ?? "其他", ...fileObservation(asset)]);
    return issue("所选文件构成", "info",
      "已选 " + integer.format(assets.length) + " 项文件或工作表，涵盖 " + integer.format(groups.size) + " 种类型。",
      ["文件构成按所选文件或工作表计数，文件概况使用各自导入时取得的记录数、尺寸或时长。"],
      ["按文件类型与主指标比较规格，打开相应文件核对细节。"],
      [
        tableEvidence("按类型计数", ["类型", "文件或工作表数"], [...groups].map(([type, members]) => [typeNames[type] ?? "其他", members.length])),
        tableEvidence("文件概况（前 " + maxEvidenceRows + " 项）", ["文件或工作表", "类型", "主指标", "补充指标"], observations.slice(0, maxEvidenceRows)),
      ]);
  }

  const modeTypes = Object.keys(modalNames);
  const manifestName = /(?:^|[\/_.\s-])(?:manifest|samples|pairs)(?=[\/_.\s-]|$)|清单|配对|训练样本/i;

  function manifestFields(asset) {
    if (asset.type !== "table" || asset.corpus || !asset.table) return [];
    const { path, caption, features, id } = Multimodal.describeFields(asset.table);
    const hasIndex = (index) => Number.isInteger(index) && index >= 0;
    const declared = modeTypes.filter(type => hasIndex(path[type]) || hasIndex(caption[type]) || features[type].length);
    return manifestName.test(asset.name || asset.sourcePath || "") || modeTypes.filter(type => hasIndex(path[type])).length > 1 ||
      (id >= 0 && declared.length > 1) ? declared : [];
  }

  function directoryOf(asset) {
    const path = String(asset.sourcePath || asset.name || "").replaceAll("\\", "/");
    return path.slice(0, Math.max(0, path.lastIndexOf("/")));
  }

  function pairingIssue(scopes, manifest) {
    const coverage = new Map();
    const missingExamples = [], matchedExamples = [];
    let total = 0, coObserved = 0, unresolved = 0, ambiguous = 0, duplicate = 0, unused = 0;
    for (const { source, result, expected } of scopes) {
      total += result.samples.length;
      unresolved += result.unresolved;
      ambiguous += result.ambiguous;
      duplicate += result.duplicate;
      unused += result.unused;
      for (const type of expected) {
        if (!coverage.has(type)) coverage.set(type, { present: 0, total: 0 });
        coverage.get(type).total += result.samples.length;
      }
      for (const sample of result.samples) {
        const present = expected.filter(type => sample.modal[type].present);
        for (const type of present) coverage.get(type).present++;
        const matched = present.length >= 2;
        if (matched) coObserved++;
        const target = matched ? matchedExamples : missingExamples;
        if (target.length < maxEvidenceRows) {
          target.push([source, manifest ? sample.index + 1 : "—", Multimodal.redact(sample.key),
            present.map(type => modalNames[type]).join("、") || "—"]);
        }
      }
    }
    const findings = manifest ? [
      "分母为配对清单的数据行，包含重复键。媒体路径解析到唯一文件或表内存在模态内容时计为有观测。",
      "共现指同一行存在至少两种观测。模态覆盖的分母取声明或关联该模态的各清单行数。",
    ] : [
      "只在同一导入批次和目录内按文件名主干生成候选键，可识别 image、text、audio 等固定模态后缀。",
      "共现指同一候选键至少有两种唯一匹配的模态。真实配对需要样本标识、路径或时标佐证。",
    ];
    findings.push("未解析引用 " + integer.format(unresolved) + " 个，重复键 " + integer.format(duplicate) + " 个，歧义匹配 " +
      integer.format(ambiguous) + " 处，未关联媒体 " + integer.format(unused) + " 项。");
    const dataRows = modeTypes.filter(type => coverage.has(type)).map(type => {
      const stats = coverage.get(type);
      return [modalNames[type], stats.present, stats.total, stats.total - stats.present, percentage(stats.present / stats.total)];
    });
    const rows = [...matchedExamples.slice(0, Math.ceil(maxEvidenceRows / 2)), ...missingExamples].slice(0, maxEvidenceRows);
    const evidence = issue(manifest ? "配对清单覆盖" : "同名配对候选",
      ambiguous || duplicate || unresolved || (manifest && coObserved < total) ? "warning" : "info",
      countOf(coObserved, total) + (manifest ? " 条清单行" : " 个文件名候选键") + "有至少两种模态共现。",
      findings,
      [manifest ? "复查未解析路径和重复样本键，补齐业务所需的模态后再评估时间对齐。"
        : "用带样本编号和模态文件路径的清单确认候选，再按需要生成缺失掩码。"],
      [
        tableEvidence("模态观测覆盖", ["模态", "有观测", "覆盖分母", "无观测", "有观测占比"], dataRows),
        ...(rows.length ? [tableEvidence("共现实例（最多 " + maxEvidenceRows + " 项）",
          ["来源", "清单数据行号", "样本键", "观测到的模态"], rows)] : []),
      ]);
    return { evidence, count: countOf(coObserved, total) };
  }

  function analyzeMultimodal({ assets = [] }) {
    const entries = [["所选文件或工作表", assets.length], ["数据类型", new Set(assets.map(asset => asset.corpus ? "corpus" : asset.type)).size]];
    const issues = assets.length ? [fileInventory(assets)] : [];
    const mixed = new Set(assets.map(asset => asset.type)).size > 1;
    if (!mixed) return { metrics: metrics(entries), issues };

    const manifestScopes = [], filenameScopes = [], competing = [];
    const filenameTypes = new Set();
    for (const [index, batch] of [...groupAssets(assets, asset => asset.batchId || "").values()].entries()) {
      const name = batch[0].batchName || "导入批次 " + (index + 1);
      const media = batch.filter(asset => Object.hasOwn(modalNames, asset.type));
      const candidates = batch.map(asset => ({ asset, fields: manifestFields(asset) })).filter(candidate => candidate.fields.length);
      if (candidates.length > 1) {
        competing.push([name, candidates.length]);
      } else if (candidates.length === 1) {
        const { asset, fields } = candidates[0];
        const result = Multimodal.associate({ assets: [asset, ...media], table: asset.table });
        const expected = modeTypes.filter(type => fields.includes(type) || result.samples.some(sample => sample.modal[type].present));
        manifestScopes.push({ source: asset.name || name, result, expected });
      } else {
        for (const member of media) filenameTypes.add(member.type);
        for (const [directory, members] of groupAssets(media, directoryOf)) {
          const source = name + (directory ? " · " + directory : "");
          filenameScopes.push({ source, result: Multimodal.associate({ assets: members }, { pair: "filename" }) });
        }
      }
    }
    if (manifestScopes.length) {
      const { evidence, count } = pairingIssue(manifestScopes, true);
      issues.push(evidence);
      entries.push(["清单行共现", count]);
    }
    if (filenameTypes.size > 1) {
      const expected = modeTypes.filter(type => filenameTypes.has(type));
      const { evidence, count } = pairingIssue(filenameScopes.map(scope => ({ ...scope, expected })), false);
      issues.push(evidence);
      entries.push(["同名候选共现", count]);
    }
    if (competing.length) {
      issues.push(issue("待确认配对清单", "warning", "有 " + integer.format(competing.length) + " 个批次含有多份候选清单。",
        ["表中批次需要先确定清单与媒体文件的对应关系，才能统计清单覆盖。"],
        ["在多模态工作台指定配对口径，并核对编号或路径字段。"],
        [tableEvidence("包含多份候选清单的批次", ["批次", "候选清单"], competing.slice(0, maxEvidenceRows))]));
    } else if (issues.length === 1) {
      issues.push(issue("待确认配对依据", "info", "所选文件暂缺可检查的跨模态关联。",
        ["可使用带模态字段的配对清单，或对两种以上媒体类型检查文件名候选键。"],
        ["为同一样本提供可追踪的编号和文件路径，在多模态工作台核对配对。"]));
    }
    return { metrics: metrics(entries), issues };
  }

  function analyze(asset, scan = asset?.scan) {
    if (asset?.corpus?.profile) return analyzeCorpus(asset);
    if (asset?.type === "table" && asset.table) return analyzeTable(asset);
    if (asset?.type === "text") return analyzeText(asset);
    if (asset?.type === "image") return analyzeImage(asset);
    if (asset?.type === "audio") return analyzeAudio(asset);
    if (asset?.type === "video") return analyzeVideo(asset, scan);
    if (asset?.type === "multimodal") return analyzeMultimodal(asset);
    return { metrics: [], issues: [] };
  }

  const api = { analyze };
  if (commonJS) module.exports = api;
  else root.DataBeautyDiagnosticFindings = api;
})(globalThis);
