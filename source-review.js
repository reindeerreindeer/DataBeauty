(function exposeSourceReview(root) {
  "use strict";
  const core = root.DataBeautyCore || require("./core.js");
  const presets = root.DataBeautyPresets || require("./workbench-presets.js");
  const labels = { table: "表格", time: "时序", text: "文本", image: "图像", audio: "音频", video: "视频", multimodal: "多模态" };
  const num = n => Number.isFinite(n) ? Number(n.toPrecision(6)).toLocaleString("zh-CN", { maximumFractionDigits: 7 }) : "—";
  const pct = (n, total = 1) => {
    if (!Number.isFinite(n) || !(total > 0)) return "—";
    const value = 100 * n / total;
    return value > 0 && value < .05 ? "<0.05%" : value > 99.95 && value < 100 ? ">99.95%" : value.toFixed(1) + "%";
  };
  const fraction = (n, total) => n + " / " + total + (total ? "（" + pct(n, total) + "）" : "");
  const grid = (caption, headers, rows) => ({ caption, headers, rows });
  const bars = (title, labels, values, unit) => ({ type: "bar", title, labels, values, unit });
  const rank = map => Array.from(map).sort((a, b) => b[1] - a[1]);
  const inc = (map, k) => map.set(k, (map.get(k) || 0) + 1);
  const mid = a => a.length ? (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2 : null;
  function assess(out, level, title, evidence, impact, possible, action, check) {
    out.assessments.push({ level, title, evidence, impact, possible, action, check });
  }

  function tableAudit(out, dataset) {
    const { table, assets } = dataset;
    const profile = assets[0].profile ?? core.profileTable(table);
    const { columns, rowCount } = profile;
    const indices = columns.map((_, i) => i);
    const incomplete = indices.filter(i => columns[i].missing).sort((i, j) => columns[j].missing - columns[i].missing);
    const missing = (row, i) => core.isProfileMissing(row[i], columns[i].type);
    const relevant = incomplete.slice(0, 12);
    const patterns = new Map();
    const samples = new Map();
    const numbers = indices.filter(i => presets.isMeasure(columns[i])).slice(0, 8);
    const focus = incomplete[0];
    const cut = Math.min(rowCount, 100000);
    const metrics = numbers.map(i => ({ i, observed: 0, total: 0, kept: 0, keptTotal: 0 }));
    for (let index = 0; index < cut; index++) {
      const row = table.rows[index];
      const absent = relevant.filter(i => missing(row, i));
      const mask = absent.join(",");
      inc(patterns, mask);
      if (!samples.has(mask)) samples.set(mask, []);
      if (samples.get(mask).length < 5) samples.get(mask).push(index + 1);
      for (const m of metrics) {
        const value = core.toNumber(row[m.i]);
        if (value == null) continue;
        m.observed++;
        m.total += value;
        if (!absent.length) { m.kept++; m.keptTotal += value; }
      }
    }
    out.paragraphs.push("按缺失数从高到低检查最多 12 列。比较均值时跳过疑似编号和时标，取前 8 个数值字段。本节逐行核对" +
      (cut === rowCount ? "全部 " : "前 ") + num(cut) + " 行，数据行从 1 起，不含表头。");
    const complete = patterns.get("") || 0;
    const rows = rank(patterns).slice(0, 12).map(([mask, n]) => [
      mask ? mask.split(",").map(i => columns[i].name).join("、") : "所查列均完整", n, pct(n, cut), samples.get(mask).join("、")
    ]);
    if (rows.length) {
      out.tables.push(grid("缺失组合与原始行号（最多 12 种）", ["同时缺失的字段", "行数", "占核对行数", "示例行"], rows));
      out.plots.push(bars("所查字段的完整性", ["完整行", "含缺失的行"], [complete, cut - complete], "行"));
    }
    if (metrics.length) out.tables.push(grid("完整行筛选对数值分布的影响估计", ["字段", "原有效数", "筛选后有效数", "原均值", "筛选后均值", "均值差"],
      metrics.map(m => {
        const before = m.total / m.observed, after = m.keptTotal / m.kept;
        return [columns[m.i].name, m.observed, m.kept, num(before), num(after), num(after - before)];
      })));
    const shifts = metrics.filter(m => m.kept > 0 && m.kept < m.observed).map(m => {
      const before = m.total / m.observed, after = m.keptTotal / m.kept;
      return { ...m, before, after };
    });
    if (shifts.length) {
      const first = shifts[0];
      out.findings.push("以「" + columns[first.i].name + "」为例，只保留完整行会额外排除 " + (first.observed - first.kept) +
        " 个原本可用的数值，均值从 " + num(first.before) + " 变为 " + num(first.after) + "。该变化仅反映样本构成差异。");
    }
    if (cut) assess(out, !complete ? "block" : complete < cut ? "review" : "info", "评估只保留完整记录的代价",
      "若要求所查字段全部有值，可保留 " + fraction(complete, cut) + " 行。" +
      (focus != null ? "全表中「" + columns[focus].name + "」缺失 " + columns[focus].missing + " 行。" : ""),
      complete < cut ? "整行删除还会同时丢弃其他字段上的有效观测，均值可能随样本构成改变。" : "所查列没有缺失，仍需核对重复记录和业务口径。",
      "缺失可能集中在某个采集批次，也可能表示该字段不适用。这里只做计数与假设比较，未删除行。",
      "按必需字段界定可用样本，参照缺失组合回查原表，再比较标记、插补和删行。",
      "记录保留数、各组占比以及关键字段均值变化，确认差异能够解释。");
  }

  function timeAudit(out, dataset, input) {
    const { table } = dataset;
    const { timeIndex: t, valueIndex: v, groupIndex: g, timeUnit } = input;
    if (t < 0 || !Number.isInteger(t) || v < 0 || t === v || !Number.isInteger(v)) {
      out.findings.push("尚未指定独立的时间列和读数列。按行序无法判断真实采样频率。");
      tableAudit(out, dataset);
      return;
    }
    const diagnostics = root.DataBeautyDiagnostics || require("./diagnostics.js");
    const cut = Math.min(100000, table.rows.length);
    const axis = diagnostics.timeAxis({ rows: table.rows.slice(0, cut) }, t, timeUnit);
    const groups = new Map();
    let invalid = 0, missing = 0, ungrouped = 0;
    const gaps = [];
    const rows = [];
    for (let i = 0; i < cut; i++) {
      const row = table.rows[i];
      const key = g >= 0 ? String(row[g] ?? "").trim() : "all";
      if (!key) { ungrouped++; continue; }
      const time = axis.times[i];
      if (!Number.isFinite(time)) { invalid++; continue; }
      if (!groups.has(key)) groups.set(key, []);
      if (core.toNumber(row[v]) == null) missing++;
      groups.get(key).push({ time, row: i + 1 });
    }
    let repeated = 0, backward = 0, lost = 0, detected = 0, irregular = 0, tested = 0;
    for (const points of groups.values()) {
      const ordinal = rows.length + 1;
      let back = 0;
      for (let i = 1; i < points.length; i++) if (points[i].time < points[i - 1].time) back++;
      backward += back;
      points.sort((a, b) => a.time - b.time);
      const differences = [];
      for (let i = 1; i < points.length; i++) {
        const d = points[i].time - points[i - 1].time;
        if (d > 0) differences.push(d);
      }
      const repeats = points.length - 1 - differences.length;
      repeated += repeats;
      const period = axis.mixed || differences.length < 3 ? null : mid(differences.sort((a, b) => a - b));
      let extra = 0;
      if (period > 0) {
        tested++;
        for (let i = 1; i < points.length; i++) {
          const seconds = points[i].time - points[i - 1].time;
          const ratio = seconds / period;
          if (ratio < 1.5) continue;
          const count = Math.abs(ratio - Math.round(ratio)) < .05 && Number.isSafeInteger(Math.round(ratio)) ? Math.round(ratio) - 1 : null;
          if (count == null) irregular++;
          else extra += count;
          detected++;
          if (gaps.length < 20) gaps.push([ordinal, points[i-1].row, points[i].row, num(seconds), count ?? "不规则间隔"]);
        }
      }
      lost += extra;
      rows.push([ordinal, points[0].row, points.length, repeats, back, num(period), period ? extra : "—"]);
    }
    out.paragraphs.push("时间字段「" + table.columns[t] + "」，读数「" + table.columns[v] + "」，" +
      (g >= 0 ? "按「" + table.columns[g] + "」分组，组号按首次出现编号" : "按单条序列统计") + "。检查前 " + num(cut) +
      " 行，分组为空跳过 " + ungrouped + " 行。数字时间按" + (timeUnit === "ms" ? "毫秒" : "秒") + "读取。");
    out.paragraphs.push("组内至少有 3 段正间隔才估计中位间隔。间隔达到中位数的 1.5 倍，且与整数倍的差小于 0.05 个周期时才估计缺口。未生成新时刻或填入读数。");
    out.tables.push(grid("采样规则与时间顺序", ["组号", "最早时刻所在行", "有效时标行", "重复时标", "原序倒退", "中位间隔（秒）", "估计缺失点数"], rows.slice(0, 100)));
    if (rows.length > 100) out.paragraphs.push("共 " + rows.length + " 组，表中列出前 100 组。");
    if (gaps.length) out.tables.push(grid("采样间隙定位（最多 20 处）", ["组号", "前行", "后行", "跨度（秒）", "估计缺失点数"], gaps));
    out.plots.push(bars("原始记录的时序核查（各项可重叠）", ["无效时标", "重复时标", "原序倒退", "缺读数"], [invalid, repeated, backward, missing], "次"));
    assess(out, axis.mixed || !groups.size ? "block" : missing + detected + repeated + invalid + backward ? "review" : "info",
      "区分缺失读数和缺失时刻", "有效时标中有 " + missing + " 个不可用读数，" + repeated + " 个重复时标。" +
      (tested ? tested + " 组可估计间隔，发现 " + detected + " 处长间隔，其中 " + irregular + " 处不规则，其余估计缺 " + lost + " 个采样点。" :
        axis.mixed ? "存在数字和日历两种时标，未推算缺口。" : "有效间隔不足，未推算缺口。"),
      "只统计空单元格会漏掉整段未记录的时刻。上述估计不等于实际可插补数。",
      "设备离线、时钟重置或按事件触发采样都可能产生间隙。",
      "先核对设备、单位与原始行号，再决定重采样间隔和允许插补的最大跨度。",
      "对照重采样前后点数，分开记录实测、插补与保留缺失的时刻。");
  }

  function textAudit(out, { records = [], column, mode, unreadable = 0 }) {
    const scope = { lines: "每行", sentences: "每句", paragraphs: "每段", document: "每份文档" };
    const seen = new Map(), normalized = new Set(), lengths = [], problems = [];
    const buckets = [0, 0, 0, 0, 0];
    let empty = 0, repeats = 0, replacements = 0, contacts = 0, changed = 0;
    const limit = Math.min(records.length, 100000);
    for (let i = 0; i < limit; i++) {
      const raw = String(records[i].text ?? "");
      const key = raw.normalize("NFKC").trim().replace(/\s+/gu, " ");
      const length = Array.from(raw).length;
      const reasons = [];
      if (!key) { empty++; reasons.push("空白"); }
      else {
        lengths.push(length);
        if (seen.has(raw)) { repeats++; reasons.push("与第 " + seen.get(raw) + " 条完全相同"); }
        else seen.set(raw, i + 1);
        normalized.add(key);
        if (raw !== key) changed++;
      }
      if (raw.includes("\uFFFD")) { replacements++; reasons.push("解码替代符"); }
      if (/(?:\b1[3-9]\d{9}\b|\S+@\S+\.\S+)/u.test(raw)) { contacts++; reasons.push("疑似联系方式"); }
      buckets[!key ? 0 : length <= 20 ? 1 : length <= 80 ? 2 : length <= 256 ? 3 : 4]++;
      if (reasons.length && problems.length < 15) problems.push([i + 1, records[i].row, length, reasons.join("、")]);
    }
    lengths.sort((a, b) => a - b);
    out.paragraphs.push((column ? "当前正文列「" + column + "」" : "以" + (scope[mode] ?? "每行") + "为一条记录") +
      "。共 " + records.length + " 条，检查前 " + limit + " 条，未读取或没有该列的来源 " + unreadable +
      " 个。字符按 Unicode 码点计数，以下清单仅列记录位置。");
    out.tables.push(grid("文本完整性与重复核对", ["指标", "数量", "判断口径"], [
      ["空白", empty, "去除首尾空白后没有内容"], ["完全重复", repeats, "非空原文完全相同，保留首次计数"],
      ["形式可规范", changed, "NFKC、去首尾及合并空白后有变化"], ["规范后新增相同记录", seen.size - normalized.size, "仅比较写法，未删除记录"],
      ["含解码替代符", replacements, "含 U+FFFD"], ["疑似联系方式", contacts, "手机号或邮箱格式初筛"]
    ]));
    if (problems.length) out.tables.push(grid("原文复查位置（前 15 条）", ["合并序号", "来源内序号", "原字符数", "线索"], problems));
    out.plots.push(bars("原始记录长度（字符）", ["空白", "1–20", "21–80", "81–256", "超过 256"], buckets, "条"));
    assess(out, !lengths.length ? "block" : repeats + empty + contacts + replacements ? "review" : "info",
      "确认分词前的有效记录范围", "非空记录 " + fraction(lengths.length, limit) + "，原文长度中位数 " + num(mid(lengths)) +
      "，完全重复 " + repeats + " 条。按规范写法比较，还会多出 " + (seen.size - normalized.size) + " 条相同记录。",
      "重复反馈会放大词频，长文本分块会改变词元与样本的计数单位。",
      "统一模板、重复导入或不同人提交相同意见都可能造成重复。",
      "先确认解码和正文边界，回查来源内序号。需要隐私保护时先掩码，再比较按出现次数与按记录覆盖数生成的词云。",
      "分别记录非空数、去重后数量与分块数，核对高频词的原句。");
  }

  function imageAudit(out, assets) {
    const rows = [], directions = [0, 0, 0], low = [];
    let worst = 0, worstId = 0, dim = 0;
    for (const [i, asset] of assets.entries()) {
      const { width: w, height: h, luminance, transparentFraction } = asset.info ?? {};
      if (!(w > 0 && h > 0)) continue;
      const pad = 1 - Math.min(w, h) / Math.max(w, h);
      if (pad > worst) { worst = pad; worstId = i + 1; }
      if (pad >= .4) low.push(i + 1);
      if (Number.isFinite(luminance) && (luminance < .15 || luminance > .85)) dim++;
      directions[w > h ? 0 : w < h ? 1 : 2]++;
      rows.push([i + 1, w + " × " + h, pct(luminance), pct(transparentFraction), pct(pad), w < 256 && h < 256 ? "需放大" : "无需放大"]);
    }
    out.tables.push(grid("统一至 256 × 256 的几何影响估算", ["文件序号", "原尺寸", "平均亮度", "非全不透明像素", "预计补边", "缩放"], rows));
    out.plots.push(bars("原图画幅方向", ["横向", "纵向", "正方形"], directions, "张"));
    assess(out, !rows.length ? "block" : low.length || dim ? "review" : "info", "先检查补边和亮度范围",
      "可读尺寸 " + fraction(rows.length, assets.length) + "。等比放入正方形时，预计补边至少 40% 的有 " + low.length +
      " 张。" + (worstId ? "第 " + worstId + " 张补边最多，约 " + pct(worst) + "。" : "") +
      "平均亮度低于 15% 或高于 85% 的有 " + dim + " 张。",
      "补边面积会影响张量背景比例，拉伸可能淹没浅色文字。",
      "横竖画幅混合或原始透明图层会改变有效内容范围。估算按原始长宽比计算，未渲染或重采样。",
      "先检查补边比例最高的样本，再比较等比缩放和裁剪。对亮度极端的图片检查细节。", "原图关键区域可见，处理时分开统计原有透明像素和新增空白。");
  }

  function audioAudit(out, assets) {
    const rows = [], rates = new Map();
    let duration = 0, clipped = 0, quiet = 0, measured = 0, windows = 0;
    for (const [i, asset] of assets.entries()) {
      const { sampleRate, channels, duration: sec, peak, clippedFraction, silenceFraction, envelope } = asset.info ?? {};
      if (sampleRate > 0) inc(rates, sampleRate + " Hz");
      if (sec > 0) duration += sec;
      if (clippedFraction > 0) clipped++;
      const values = envelope?.filter(Number.isFinite) ?? [];
      const levels = values.filter(rms => rms < 10 ** (-35 / 20)).length;
      windows += values.length;
      if (values.length && levels / values.length >= .5) quiet++;
      measured += Number(values.length > 0);
      rows.push([i + 1, num(sec), num(sampleRate), channels ?? "—", num(peak), pct(clippedFraction), pct(silenceFraction), pct(levels, values.length)]);
    }
    out.tables.push(grid("单段录音电平与低能量窗口", ["文件序号", "秒", "采样率", "声道", "峰值", "近满幅", "低电平采样", "低能量窗"], rows));
    if (rates.size) out.plots.push(bars("解码采样率分布", [...rates.keys()], [...rates.values()], "段"));
    out.paragraphs.push("按每段录音原有的 RMS 包络检查 " + windows + " 个窗口，低能量窗指 RMS 低于 −35 dBFS。各段窗口宽度可能不同，比例不能直接当作静音时长。");
    assess(out, !measured ? "block" : quiet || clipped || rates.size > 1 ? "review" : "info", "核对电平和可比时长",
      "已知总时长 " + num(duration) + " 秒，" + clipped + " 段有近满幅采样。" + measured + " 段有能量包络，其中 " + quiet + " 段至少一半窗口处于低能量。",
      "统一峰值会改变固定阈值下的活动占比，近满幅样本可能已经失真。",
      "录音增益、背景噪声和设备差异都可能影响结果，近满幅不等于已发生削波。",
      "先回听近满幅和低电平片段，再在相同帧长与阈值下比较重采样前后结果。", "核对输出时长、削波风险和活动段边界，避免删除轻声。");
  }

  async function videoAudit(out, assets, options) {
    const rows = [], dark = [], sampled = [];
    let seen = 0, frames = 0, black = 0;
    for (const [index, asset] of assets.entries()) {
      if (options.cancelled?.()) return;
      let scan = asset.scan;
      if (!scan?.frames?.length && index < 8 && options.scanVideo) {
        try { scan = await options.scanVideo(asset); } catch { /* Metadata is still usable. */ }
      }
      const f = scan?.frames ?? [];
      const candidates = f.filter(frame => frame.black);
      if (f.length) {
        seen++; frames += f.length; black += candidates.length;
        if (sampled.length < 12) { sampled.push("文件 " + (index + 1)); dark.push(candidates.length); }
      }
      const { width, height, duration } = asset.info ?? {};
      rows.push([index + 1, width && height ? width + " × " + height : "—", num(duration), f.length,
        f.length ? candidates.length : "未抽帧", candidates.slice(0, 5).map(x => num(x.time)).join("、") || "—"]);
    }
    out.tables.push(grid("黑帧候选与回放位置", ["文件序号", "画幅", "秒", "抽查帧数", "黑帧候选", "前 5 个位置（秒）"], rows));
    if (sampled.length) out.plots.push(bars("抽查画面中的黑帧候选（前 12 段）", sampled, dark, "帧"));
    out.paragraphs.push("本节复用已抽取的帧，最多主动抽查前 8 段。抽帧不能覆盖所有镜头，未抽查的文件不计入画面统计。");
    assess(out, black || seen < assets.length ? "review" : "info", "区分亮度异常与正常转场",
      "抽查 " + fraction(seen, assets.length) + " 段视频，黑帧候选 " + fraction(black, frames) + " 帧。",
      "按固定间隔取帧可能略过短镜头，也可能刚好取到转场。",
      "黑场可能是故意留白、渐变或采集异常。候选帧占比不代表整段时长占比。",
      "按表中时间回放前后画面，再按镜头抽取中点帧，与均匀抽帧比较。", "核对切点数量、代表帧内容和时间戳，确认短镜头未被漏掉。");
  }

  function multimodalAudit(out, dataset, input) {
    const mm = root.DataBeautyMultimodalWorkbench || require("./dataset-multimodal.js");
    const study = root.DataBeautyMultimodalStudy || require("./multimodal-study.js");
    const name = k => mm.names[k];
    if (input.a === input.b || !Number.isFinite(input.tolerance) || input.tolerance < 0 || !Number.isFinite(input.offsets?.[input.b])) {
      out.findings.push("配对条件无效。请在多模态工作台选择不同的来源和目标，确认时间容差和偏移后重新诊断。");
      return;
    }
    const cov = study.rawCoverage(dataset, input);
    const pair = cov.selected;
    const main = name(input.a) + "与" + name(input.b);
    out.paragraphs.push("按" + (input.pair === "filename" || !dataset.table ? "同名文件" : "清单行") +
      "核对 " + cov.total + " 个样本。目标偏移 " + num(input.offsets[input.b]) + " 秒，容差 " + num(cov.tolerance) +
      " 秒。排除重复键、引用异常与时标冲突" + (input.pairQuality === "require-time" ? "，同时要求两侧时标齐全。" : "。时标缺失时不能确认同步。") +
      "本章只核对观测和配对，不训练模型、不合成缺失向量。");
    out.tables.push(grid("各模态原始覆盖", ["模态", "已观测", "未观测", "特征向量可用"], cov.modalities.map(m =>
      [name(m.type), m.observed, cov.total - m.observed, m.complete])),
      grid("缺失模态组合", ["缺失的模态", "样本数", "占全部样本"], cov.patterns.map(p =>
        [p.missing.map(name).join("、") || "全部观测", p.count, pct(p.count, cov.total)])),
      grid("两两配对质量", ["模态组合", "共同出现", "通过核验", "通过率", "两路向量齐全"], cov.pairs.map(p =>
        [name(p.a) + "与" + name(p.b), p.co, p.usable, pct(p.usable, p.co), p.vectors])));
    if (pair.reviews.length) out.tables.push(grid("配对复核清单（前 20 条）", ["样本序号", "双路均存在", "原因"],
      pair.reviews.slice(0, 20).map(r => [r.row, r.both ? "是" : "否", r.reasons.join("、")])));
    out.plots.push(bars(main + "的配对范围", ["全部样本", "共同出现", "通过核验", "向量齐全"], [cov.total, pair.co, pair.usable, pair.vectors], "条"));
    assess(out, !pair.usable ? "block" : pair.usable < cov.total ? "review" : "info", "核对" + main + "的分析分母",
      "两路同时出现 " + fraction(pair.co, cov.total) + "，其中通过核验 " + fraction(pair.usable, pair.co) +
      "，可用于特征比较的有 " + pair.vectors + " 对。发现 " + cov.unresolved + " 个未解析引用，" + cov.sensitive + " 个样本需复核隐私。",
      "只看两路齐全的样本可能改变样本构成，文件存在也不能证明语义配对正确。",
      "漏采、重复键、路径变化与时钟偏移均可能缩小可用范围。",
      "先按序号回查引用和时间戳，再运行错配检索。仅在向量空间一致时使用直接余弦比较。",
      "对照缺失组合和人工复核记录，补偿实验单独报告留出误差与真实观测数。");
  }

  function indexAudit(out, asset) {
    const { columns, rowCount } = asset.indexed.summary;
    const top = columns.slice().sort((a,b) => b.missing - a.missing).slice(0, 12);
    out.tables.push(grid("全量扫描的字段可用率（按缺失数取前 12 列）", ["字段", "非空比例", "数值有效行", "日期有效行"],
      top.map(c => [c.name, pct(rowCount - c.missing, rowCount), c.numericCount, c.dateCount])));
    out.plots.push(bars("全量缺失分布", top.map(c => c.name), top.map(c => c.missing), "格"));
    out.findings.push("依据 " + num(rowCount) + " 行全量索引核对 " + columns.length + " 个字段，不以当前分页估计总体。");
    out.suggestions.push("先核对数值或日期字段的有效行数，再用全量分桶检查分布，复查被排除的记录。");
  }

  async function analyze(context, options = {}) {
    const { dataset, input = {} } = context;
    const { family, assets } = dataset;
    const out = { paragraphs: ["本章只分析所选来源，未执行预处理。以下预设是后续可选方案。"],
      findings: [], assessments: [], plots: [], tables: [], suggestions: [] };
    if (assets[0]?.indexed) indexAudit(out, assets[0]);
    else switch (family) {
      case "table": tableAudit(out, dataset); break;
      case "time": timeAudit(out, dataset, input); break;
      case "text": textAudit(out, input); break;
      case "image": imageAudit(out, assets); break;
      case "audio": audioAudit(out, assets); break;
      case "video": await videoAudit(out, assets, options); break;
      case "multimodal": multimodalAudit(out, dataset, input); break;
    }
    const plans = presets.recommendations(dataset);
    if (plans.length && options.includeAdvice !== false) {
      out.tables.push(grid("推荐预设与复核方法（尚未执行）", ["方案", "参数与范围", "核对结果"], plans.map(p => [p.name, p.summary, p.check])));
      out.suggestions.push("在「" + labels[family] + "」工作台可先尝试「" + plans[0].name + "」。" + plans[0].check);
    }
    return out;
  }

  root.DataBeautySourceReview = { analyze, labels };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautySourceReview;
})(globalThis);
