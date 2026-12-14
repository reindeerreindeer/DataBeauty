(function exposeReportAnalysis(root) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const Core = commonJS ? require("./core.js") : root.DataBeautyCore;
  const multimodal = () => commonJS ? require("./dataset-multimodal.js") : root.DataBeautyMultimodalWorkbench;
  const names = { signal: "数值信号", text: "文本", image: "图像", audio: "音频", video: "视频" };
  const labels = { block: "暂缓相关操作", review: "优先核验", info: "使用边界" };
  const order = { block: 0, review: 1, info: 2 };
  const decimal = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 6 });
  const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
  const format = value => Number.isFinite(value) ? decimal.format(value) : "—";
  const count = value => Number.isFinite(value) ? value.toLocaleString("zh-CN") : "—";
  const rate = value => !Number.isFinite(value) ? "—" : value > 0 && value < .0001 ? "<0.01%" :
    value > .9999 && value < 1 ? ">99.99%" : percent.format(value);
  const fraction = (n, total) => total > 0 && Number.isFinite(n)
    ? count(n) + " / " + count(total) + "（" + rate(n / total) + "）" : "—";
  const signed = value => (!Number.isFinite(value) ? "—" : (value > 0 ? "+" : value < 0 ? "−" : "") + format(Math.abs(value)));
  const pp = value => Number.isFinite(value) ? signed(100 * value) + " 个百分点" : "—";
  const table = (caption, headers, rows) => ({ caption, headers, rows });
  const bars = (title, labels, values, unit) => ({ title, type: "bar", labels, values, unit });
  const byLevel = (a, b) => order[a.level] - order[b.level];

  function assess(data, level, title, evidence, impact, possible, action, check) {
    (data.assessments ??= []).push({ level, label: labels[level], title, evidence, impact, possible, action, check });
  }

  function overview(sections) {
    const counts = { block: 0, review: 0, info: 0 };
    const items = [];
    for (const [index, section] of sections.entries()) {
      for (const [position, item] of (section.assessments ?? []).entries()) {
        counts[item.level]++;
        items.push({ level: item.level, label: item.label, heading: section.heading + (section.stepId ? " · " + section.stepId : ""), title: item.title, evidence: item.evidence,
          ...(item.action ? { action: item.action } : {}), target: "db-check-" + index + "-" + position });
      }
    }
    const seen = new Set();
    for (const item of items) {
      const key = item.level + "\n" + item.heading;
      item.repeat = seen.has(key);
      seen.add(key);
    }
    return { counts, total: items.length, items: items.sort((a, b) => byLevel(a, b) || Number(a.repeat) - Number(b.repeat)).slice(0, 6),
      summary: Object.keys(counts).map(level => labels[level] + " " + count(counts[level]) + " 项").join(" · "),
      note: items.length ? "按所选诊断发现汇总。暂缓仅针对列出的操作。优先核验表示命中筛查规则，原因仍需验证。" +
        (items.length > 6 ? "先列 6 项，同一优先级优先展示不同章节的首项，其余见各章。" : "") :
        "所选小节没有可汇总的判断。可在对应章节勾选「诊断发现」查看核验依据。" };
  }

  function comparison(data, before, after) {
    const first = before.rowCount, last = after.rowCount;
    const totals = [first * before.columnCount, last * after.columnCount];
    const raw = (title, a, b) => [title, count(a), count(b), (b > a ? "+" : b < a ? "−" : "") + count(Math.abs(b - a))];
    const shares = (title, a, b, totalA, totalB) => [title, fraction(a, totalA), fraction(b, totalB),
      totalA && totalB ? pp(b / totalB - a / totalA) : "—"];
    data.tables.push(table("处理前后对照", ["指标", "来源表", "结果表", "变化（后减前）"], [
      raw("记录数", first, last), raw("字段数", before.columnCount, after.columnCount),
      raw("缺失单元格数", before.missingCells, after.missingCells),
      shares("缺失单元格率", before.missingCells, after.missingCells, ...totals),
      raw("完全重复行数", before.duplicateRows, after.duplicateRows),
      shares("完全重复行率", before.duplicateRows, after.duplicateRows, first, last),
    ]));
    const shapeChanged = first !== last || before.columns.length !== after.columns.length ||
      before.columns.some((field, i) => field.name !== after.columns[i]?.name || field.type !== after.columns[i]?.type);
    const prior = new Map(before.columns.map(field => [field.name, field]));
    const shared = after.columns.filter(field => prior.get(field.name)?.type === field.type);
    const changed = shared.map(field => shares(field.name, prior.get(field.name).missing, field.missing, first, last))
      .filter(row => row[1] !== row[2]);
    if (changed.length) data.tables.push(table("同名同类型字段的缺失变化（按列序，最多 12 项）",
      ["字段", "来源表", "结果表", "变化"], changed.slice(0, 12)));
    data.plots.push(bars("处理前后记录数", ["来源表", "结果表"], [first, last], "行"));
    assess(data, !last ? "block" : shapeChanged ? "review" : "info", "核对处理后的样本范围",
      "结果与来源行数比为 " + fraction(last, first) + "。缺失单元格从 " + count(before.missingCells) + " 变为 " + count(after.missingCells) + "。",
      shapeChanged ? "行数或字段口径已变化。总缺失率下降也可能伴随样本流失，无法直接解释为填补成功。" :
        "汇总差异可衡量覆盖变化，无法证明补入值接近真实值。",
      shapeChanged ? "删行、聚合、扩增、生成标记列或字段类型变化都可能改变分母。" : "插补、格式转换或重新编码可能改变缺失标记。",
      "按相同样本键回查增减记录，对关键组分别比较处理前后的覆盖率。要评估插补误差，可在有真值的记录上遮蔽后重算。",
      "记录数变化与处理日志一致，关键组仍有样本，并能追溯原始缺失位置。");
  }

  function timeChecks(data, stats) {
    if (!stats) return;
    const { name, total, numeric, calendar, missing, invalid, times, unit, badRows } = stats;
    const good = numeric + calendar;
    if (numeric && calendar || good < 2) {
      assess(data, "block", "暂缓比较「" + name + "」的时间间隔",
        (numeric && calendar ? "混用 " + count(numeric) + " 个数值时标与 " + count(calendar) + " 个日期时标。" : "") +
        "可解析 " + fraction(good, total) + "，缺失 " + count(missing) + "，无法解析 " + count(invalid) + "。",
        "当前无法建立可比较的连续时间轴。", "相对秒数与日历日期可能采用不同起点，或有时间记录在导入时丢失。",
        "核对原文件的时区、起点和单位，将时间统一到同一基准后重新导入。", "至少有两个不同的有效时点，且时区、单位和起点可追溯。");
      return;
    }
    if (!times) {
      data.paragraphs.push("当前时间覆盖按全表计数。为控制内存，未对超过 20,000 行的时间轴排序或推断采样间隙。");
      return;
    }
    let reversed = 0;
    for (let i = 1; i < times.length; i++) reversed += Number(times[i] < times[i - 1]);
    const unique = [...new Set(times)].sort((a, b) => a - b);
    const differences = unique.slice(1).map((time, i) => ({ start: unique[i], end: time, length: time - unique[i] }));
    differences.sort((a, b) => a.length - b.length);
    const n = differences.length;
    const typical = n ? differences[Math.floor((n - 1) / 2)].length / 2 + differences[Math.floor(n / 2)].length / 2 : 0;
    const gaps = differences.filter(gap => gap.length > typical * 1.5);
    const duration = length => Number.isFinite(length) ? format(length) + " 秒" : "—";
    const point = time => calendar ? new Date(Math.round(time * 1000)).toISOString() : duration(time);
    data.tables.push(table("时序完整性", ["检查", "结果"], [
      ["可解析时标", fraction(good, total)], ["缺失或无法解析", fraction(total - good, total)],
      ["重复时标（首次以外）", fraction(good - unique.length, good)], ["相邻有效记录逆序", fraction(reversed, good - 1)],
      ["相邻不同时点的间隔中位数", n ? duration(typical) : "—"], ["超长间隔", fraction(gaps.length, n)],
      ["最长间隔", duration(differences.at(-1)?.length)],
      ...(badRows.length ? [["无效或缺失的数据行号（前 8 行）", badRows.join("、")]] : []),
    ]));
    if (gaps.length) data.tables.push(table("超长间隔定位（最久的 5 段）", ["起点", "终点", "间隔", "中位间隔倍数"],
      gaps.slice(-5).reverse().map(gap => [point(gap.start), point(gap.end), duration(gap.length), format(gap.length / typical)])));
    data.paragraphs.push("「" + name + "」" + (calendar ? "按 UTC 对齐。" : "数值按" + unit + "解释，时间间隔统一换算为秒。") +
      "逆序按原始有效行顺序计数。间隔取全表去重、排序后的相邻时点，超过中位间隔的 1.5 倍记为超长。");
    const problem = missing || invalid || reversed || gaps.length || good !== unique.length;
    assess(data, !n ? "block" : problem ? "review" : "info", "确认「" + name + "」是否支持连续分析",
      "有效时标 " + fraction(good, total) + "，不同时间点 " + count(unique.length) + " 个，逆序 " + reversed +
      " 处。" + (n ? "超长间隔 " + fraction(gaps.length, n) + "，最长 " + duration(differences.at(-1).length) + "。" : ""),
      !n ? "只有一个有效时点，无法估算采样周期。" : "按行直接插值或切分可能连接不同设备的观测，或使用本应在未来才可见的记录。",
      "多设备交错、按事件采样、计划停机及时间单位不一致都可能影响间隔。",
      "按设备和实际时区拆分，核对重复时点与缺口两端，再用时序缺口验证比较同一批遮蔽点上的误差。",
      "每条序列的时间单位明确、重复时标有处置规则。在线预测只使用当时可见的历史记录。");
  }

  function rowCoverage(data, asset) {
    const { columns } = asset.profile;
    const { rows } = asset.table;
    const n = rows.length;
    if (!asset.profile.missingCells || !n) return;
    const isMissing = (commonJS ? require("./diagnostics.js") : root.DataBeautyDiagnostics).isMissing;
    const patterns = new Map();
    const numeric = columns.flatMap((c, i) => c.type === "number" ? [i] : []);
    let complete = 0, joint = 0, usable = 0;
    const retained = [];
    rows.forEach((row, index) => {
      const gaps = [];
      let numericGap = false;
      columns.forEach((c, i) => {
        if (c.missing && isMissing(row[i], c.type)) {
          gaps.push(i);
          if (c.type === "number") numericGap = true;
        }
      });
      if (!numericGap) usable++;
      if (!gaps.length) { complete++; retained.push(index); return; }
      if (gaps.length > 1) joint++;
      const key = gaps.join(",");
      if (!patterns.has(key)) patterns.set(key, { gaps, n: 0, examples: [] });
      const pattern = patterns.get(key);
      pattern.n++;
      if (pattern.examples.length < 4) pattern.examples.push(index + 1);
    });
    const ranked = [...patterns.values()].sort((a, b) => b.n - a.n);
    if (!ranked.length) return;
    data.tables.push(table("同一行内的缺失组合（互斥，最多 8 种）",
      ["缺失字段", "行数", "占全表", "原始行号示例"], ranked.slice(0, 8).map(({ gaps, n: lost, examples }) =>
        [gaps.slice(0, 8).map(i => columns[i].name).join("、") + (gaps.length > 8 ? " 等 " + gaps.length + " 列" : ""),
          lost, rate(lost / n), examples.join("、")])));
    const keep = [["全部行", n], ...(numeric.length && numeric.length < columns.length ? [["数值列完整", usable]] : []), ["所有列完整", complete]];
    data.plots.push(bars("不同完整性要求下保留的行数", keep.map(t => t[0]), keep.map(t => t[1]), "行"));
    const shifts = [];
    if (complete >= 2) for (const i of numeric) {
      const observed = rows.map(row => Core.toNumber(row[i])).filter(Number.isFinite);
      if (observed.length <= complete) continue;
      const scale = observed.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
      const before = observed.reduce((s, v) => s + v / scale, 0) / observed.length;
      const after = retained.reduce((s, j) => s + Core.toNumber(rows[j][i]) / scale, 0) / complete;
      const sd = Math.sqrt(observed.reduce((s, v) => s + (v / scale - before) ** 2, 0) / observed.length);
      if (sd > 0 && Number.isFinite((after - before) / sd)) {
        shifts.push([columns[i].name, observed.length, before * scale, complete, after * scale, (after - before) / sd]);
      }
    }
    shifts.sort((a, b) => Math.abs(b[5]) - Math.abs(a[5]));
    if (shifts.length) data.tables.push(table("如果只保留完整行，哪些均值改变最多（前 8 项）",
      ["数值字段", "原有效行", "原均值", "保留行", "保留后均值", "变化 / 原总体标准差"],
      shifts.slice(0, 8).map(([name, a, b, c, d, e]) => [name, a, format(b), c, format(d), signed(e)])));
    const top = shifts[0];
    assess(data, !complete ? "block" : complete < n * .85 || Math.abs(top?.[5] ?? 0) >= .2 ? "review" : "info",
      "删除所有含缺失值的行会损失多少样本",
      "完整行 " + fraction(complete, n) + "，至少两列同时缺失 " + fraction(joint, n) + "。" +
      (numeric.length ? "若只要求 " + numeric.length + " 个数值字段完整，可用 " + fraction(usable, n) + " 行。" : ""),
      "按全表删行会排除 " + count(n - complete) + " 行。" + (top ? "「" + top[0] + "」均值将从 " + format(top[2]) +
      " 变为 " + format(top[4]) + "，偏移 " + signed(top[5]) + " 个原总体标准差。" : ""),
      "非必填字段、不同采集流程或同批次漏记都可能影响完整行的构成。该比较只模拟删行的结果。",
      "只把任务必需字段设为必填。先检查最常见缺失组合的原始行，再比较保留标记、分组插补与删除。",
      "对照各组保留率和关键字段均值。保留率低于 85% 或均值偏移达到 0.2 个标准差时优先复核，这两项是筛查线。");
  }

  function compareFills(data, asset, options) {
    const { columns } = asset.profile;
    const candidates = columns.map((field, index) => ({ ...field, index }))
      .filter(c => c.type === "number" && c.missing && c.name !== options.temporal?.name && asset.table.rows.length - c.missing >= 10)
      .sort((a, b) => b.missing - a.missing);
    const field = candidates[0];
    if (!field) return;
    const engine = commonJS ? require("./dataset-tabular.js") : root.DataBeautyTabularWorkbench;
    const group = options.grouping;
    const index = group?.mode === "category" && columns[group.groupIndex] && group.groupIndex !== field.index ? group.groupIndex : -1;
    let study = engine.imputationStudy(asset.table.rows, field.index, index);
    const grouped = Boolean(index >= 0 && study);
    if (!study && index >= 0) study = engine.imputationStudy(asset.table.rows, field.index);
    if (!study) return;
    const { scores, n, training } = study;
    const ranked = scores.toSorted((a, b) => a.mae - b.mae);
    const title = "「" + field.name + "」插补模拟";
    data.tables.push(table(title + " · 使用相同留出行", ["方法", "拟合行", "核验行", "平均绝对误差", "平均偏差（估计减实测）"],
      scores.map(s => [s.name, training, n, format(s.mae), signed(s.bias)])));
    data.plots.push(bars(title + " · 平均绝对误差", scores.map(s => s.name), scores.map(s => s.mae), "原单位"));
    assess(data, "info", title + "能说明什么",
      (grouped ? "按「" + columns[index].name + "」分组，组内" : "全表") + "按行序每 5 个有效值遮蔽第 5 个，共 " +
      count(n) + " 个。各方法仅使用其余观测拟合。" + ranked.map(s => s.name + "误差 " + format(s.mae)).join("，") + "。",
      (n < 10 ? "核验行数少，结果可能不稳定。" : "") + "这里的平均绝对误差与原字段同单位，不代表 " + count(field.missing) + " 个真实缺失值的误差。",
      "真实缺失可能集中在特定群体或时段，按行序遮蔽也可能与采集周期重合。",
      "在实际训练集再次比较相同方法并保留缺失标记。时序预测需按时间留出，只用过去观测拟合。",
      "在独立留出集比较绝对误差与平均偏差，并检查误差最大的组。此模拟不修改原表。");
  }

  function locationCoverage(data, asset) {
    const geo = commonJS ? require("./geo-china.js") : root.DataBeautyGeoChina;
    const { rows, columns } = asset.table;
    const { city, province, cityHits, provinceHits } = geo.detectFields(columns.map((c, i) => [i, c]), rows.slice(0, 250));
    if (city < 0 && province < 0) return;
    const byCity = city >= 0 && (province < 0 || cityHits >= provinceHits);
    const issueNames = { missing: "地名空白", ambiguous: "同名待区分", unmatched: "未识别或省市不符" };
    const issues = [], totals = new Map(), counts = { matched: 0, missing: 0, ambiguous: 0, unmatched: 0 };
    rows.forEach((row, i) => {
      const match = byCity ? geo.resolveCity(row[city], row[province]) : geo.resolveProvince(row[province]);
      counts[match.status]++;
      if (match.status === "matched") {
        const name = match.city?.provinceName ?? match.provinceName;
        totals.set(name, (totals.get(name) ?? 0) + 1);
      } else if (issues.length < 10) issues.push([i + 1, issueNames[match.status]]);
    });
    const summary = [...totals].sort((a, b) => b[1] - a[1]);
    if (summary.length) {
      data.tables.push(table("地图覆盖 · 按记录数汇总", ["省级区域", "行数", "占已匹配行", "占全表"],
        summary.map(([name, n]) => [name, n, rate(n / counts.matched), rate(n / rows.length)])));
      data.plots.push(bars("地区分布 · 前 10 个省级区域", summary.slice(0, 10).map(r => r[0]), summary.slice(0, 10).map(r => r[1]), "行"));
    }
    if (issues.length) data.tables.push(table("地名待核验（前 10 行）", ["原始行号", "原因"], issues));
    assess(data, issues.length ? "review" : "info", "中国省域地图能覆盖多少记录",
      "按「" + columns[byCity ? city : province] + "」匹配 " + fraction(counts.matched, rows.length) + " 行，覆盖 " + totals.size +
      " 个省级区域。空白 " + counts.missing + " 行，同名 " + counts.ambiguous + " 行，未识别或省市不符 " + counts.unmatched + " 行。",
      summary.length ? "「" + summary[0][0] + "」记录最多，占已匹配行的 " + rate(summary[0][1] / counts.matched) + "。未匹配记录不参与省域着色。" :
        "暂时无法据此列绘制中国省域图。没有匹配记录的区域不能按零值解读。",
      "地名别称、同名地区、境外样本或行政层级混用都会影响匹配。按记录计数会受到重复采集影响。",
      "在表格预处理运行「地名标准化」，核查同名城市及省份。境外数据可选择经纬度或国家名称。",
      "各地区行数之和应等于成功匹配数。使用其他指标着色时，另核对该指标的有效行数。");
  }

  function tabular(data, asset, options) {
    const indexed = asset.type === "indexed-table";
    const profile = indexed ? asset.indexed.summary : asset.profile;
    const { rowCount: n, columns, columnCount, duplicateRows, missingCells } = profile;
    if (options.before) comparison(data, options.before, profile);
    if (asset.corpus?.summaryOnly) {
      data.paragraphs.push("此处仅检查分域汇总表的行列，语料原始记录的覆盖情况见可选的语料全量诊断。");
    }
    const formatted = columns.filter(field => field.groupedNumbers > 0);
    if (formatted.length) {
      data.paragraphs.push("字段统计识别符合千分位分组规则的数字。原始文本保持不变，百分号和其他单位仍需按字段含义明确换算。");
      data.tables.push(table("千分位数字识别", ["字段", "千分位数字 / 全部行", "推断类型"],
        formatted.map(field => [field.name, fraction(field.groupedNumbers, n), field.type === "number" ? "数值" : "需核对混合格式"])));
    }
    if (!n) {
      assess(data, "block", "当前表无法估计分布", "导入 " + count(columnCount) + " 个字段，0 条数据行。",
        "缺失率与重复率均没有可用分母。", "可能只读到表头，或筛选后未保留记录。",
        "核对工作表、分隔符和筛选条件，重新读取含数据行的版本。", "导入行数与来源记录数相符。");
      return;
    }
    const grouped = data.tables.find(item => item.caption === "分组缺失筛查")?.rows[0];
    if (grouped) {
      const [, field, group, local, overall, gap] = grouped;
      const [lost, total] = local.split("（")[0].replace(/,/g, "").split(" / ").map(Number);
      const none = lost === total;
      assess(data, none ? "block" : "review", none ? "「" + field + "」无法在组内估算填充值" : "「" + field + "」缺失集中于特定分组",
        "「" + group + "」缺失 " + local + "，全表 " + overall + "，高 " + gap + " 个百分点。",
        none ? "这组没有有效观测。组内中位数无法估计，按此字段删行会移除整组。" : "仅看全表会低估该组的缺失，删行可能改变样本构成。",
        "分组采集规则、设备覆盖、字段映射或本组不适用都可能造成差异。",
        "回查该组原始行与字段定义，再在「缺失处理试验」比较保留标记、组内插补和删行。",
        "记录各方案保留的组内行数与残余缺失。没有组内观测时，单列该组并记录替代依据。");
    }
    const missing = columns.filter(c => c.missing).sort((a, b) => b.missing - a.missing);
    if (missing.length) {
      const top = missing[0], empty = missing.filter(c => c.missing === n);
      const idx = columns.indexOf(top);
      const rows = [];
      if (!indexed && !options.lean) {
        const isMissing = (commonJS ? require("./diagnostics.js") : root.DataBeautyDiagnostics).isMissing;
        for (let i = 0; i < n && rows.length < 8; i++) if (isMissing(asset.table.rows[i][idx], top.type)) rows.push(i + 1);
      }
      const blocked = empty.length > 0;
      assess(data, blocked ? "block" : top.missing / n >= .15 ? "review" : "info",
        blocked ? count(empty.length) + " 列没有可用观测" : "核对「" + top.name + "」的缺失范围",
        "「" + top.name + "」缺失 " + fraction(top.missing, n) + "，全表缺失单元格 " + fraction(missingCells, n * columnCount) + "。" +
        (rows.length ? "数据行号示例为 " + rows.join("、") + "。" : ""),
        blocked ? "全空字段无法从当前数据估算分布或填充值。" : "若按此字段排除缺失记录，仍可保留 " + fraction(n - top.missing, n) + " 行。",
        "原始未采集、不适用、合并未匹配和字段解析规则都可能产生空值。",
        indexed ? "在索引大表按该字段分桶，对照排除行数和分页原值，先区分空白与格式错误。" :
          "比对原文件与导入规则，分组检查覆盖。若用于建模，仅在训练集拟合填充值，并保留缺失标记。",
        blocked ? "补充可验证的观测，或从依赖该列的计算中明确排除该列。" : "报告填补数量及剩余缺失，并在有真值的遮蔽样本上另行验证误差。");
    }
    if (duplicateRows > 0) assess(data, "review", "核对完全重复记录",
      "首次出现以外有 " + fraction(duplicateRows, n) + " 行完全相同，按全行去重将保留 " + count(n - duplicateRows) + " 行。",
      "重复事件可能放大频次，跨训练和评估集重复会高估泛化能力。", "重复导入、设备重传或真实重复事件都可能产生相同行。",
      "先核对事件编号和时间，再对确认重传的记录保留正本。", "核对移除数，确认独立事件和关键分组没有误删。");
    const unusual = columns.filter(c => c.outliers && c.name !== options.temporal?.name).sort((a, b) => b.outliers - a.outliers)[0];
    if (unusual) assess(data, "review", "复查「" + unusual.name + "」的极端值",
      "四分位距筛查命中 " + fraction(unusual.outliers, n - unusual.missing) + " 个有效数值。中位数为 " + format(unusual.median) +
      "，范围为 " + format(unusual.min) + " 至 " + format(unusual.max) + "。",
      "均值和方差可能受极端值影响。", "单位混用、真实长尾及录入错误都可能超过上下四分位数外 1.5 倍四分位距的筛查线。",
      "按字段单位和业务范围复查极值，并比较保留原值与稳健缩放两种方案。", "每次截尾均有可追溯的依据，独立留出集同时报告尾部表现。");
    timeChecks(data, options.temporal);
    if (!indexed && !options.lean && asset.table?.rows?.length) {
      rowCoverage(data, asset);
      compareFills(data, asset, options);
      locationCoverage(data, asset);
    }
    if (indexed || options.lean) {
      data.paragraphs.push(indexed ? "采用完整文件的索引摘要，不从预览页推断全表。索引未计算全行重复、四分位数或跨表配对。" :
        "使用导入时的全表字段统计。为控制运算量，本节未展开相关矩阵和标签频数。");
      const ranked = [...columns].sort((a, b) => b.missing - a.missing).slice(0, 12);
      if (ranked.length) data.plots.push(bars("全表字段缺失率（最多 12 列）", ranked.map(c => c.name), ranked.map(c => c.missing / n * 100), "%"));
      const bins = asset.indexed?.lastBins;
      if (bins) {
        const largest = bins.buckets.reduce((max, bin) => Math.max(max, bin.rows), 0);
        assess(data, !bins.included ? "block" : bins.excluded ? "review" : "info", "核对「" + bins.axisName + "」分桶覆盖",
          "排除 " + fraction(bins.excluded, n) + " 行，最大桶占纳入记录的 " + fraction(largest, bins.included) + "。",
          "分桶描述可转换的轴值。排除行可能改变整体分布。", "缺失、时间单位或数字格式都可能影响可转换性。",
          "核对轴字段、单位和有效范围，改变桶数后检查集中区间是否稳定。", "桶内行数合计与排除行数之和等于完整文件行数。");
        if (bins.buckets.length) {
          const stride = Math.ceil(bins.buckets.length / 16);
          const labels = [], values = [];
          for (let i = 0; i < bins.buckets.length; i += stride) {
            const part = bins.buckets.slice(i, i + stride);
            labels.push("桶 " + (i + 1) + (part.length > 1 ? "–" + (i + part.length) : ""));
            values.push(part.reduce((sum, b) => sum + b.rows, 0));
          }
          data.plots.push(bars(bins.axisName + " · 分桶记录数（按原桶顺序" + (stride > 1 ? "相邻合并" : "") + "）", labels, values, "行"));
        }
      }
    }
    if (!data.assessments?.length) assess(data, "info", "先明确一行代表什么",
      count(n) + " 行、" + count(columnCount) + " 列，缺失单元格 " + fraction(missingCells, n * columnCount) + "。",
      "字段有值仍可能存在标识重复、单位不一致或业务取值错误。", "占位值或复用编码可能通过完整性检查。",
      "从业务字典选取主键和取值范围，用规则校验检查冲突。", "记录键的预期粒度、允许范围与例外处理规则。");
  }

  function media(data, asset, { scan, lean }) {
    const { info = {}, type } = asset;
    if (type === "text") {
      const { lineCount, nonEmptyCount: nonempty, duplicateLines: repeats, lines = [], cues = [] } = info;
      if (nonempty === 0) assess(data, "block", "没有可分析的正文行", "读到 " + count(lineCount) + " 个行位置，非空行 0 个。",
        "无法统计有效词频或建立文本样本。", "文件可能只含分隔符或读取编码有误。", "在原文件中查找首个非空段并核对编码。", "重新导入后至少有一行可与源文核对。");
      const errors = [], sampled = lean ? Math.min(lines.length, 5000) : lines.length;
      const rawLines = new Set(), normalized = new Map(), collisions = [];
      let variantCount = 0;
      let replacements = 0, long = 0;
      for (let i = 0; i < sampled; i++) {
        const line = lines[i];
        const raw = line.trim();
        if (raw && !rawLines.has(raw)) {
          rawLines.add(raw);
          const key = raw.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
          if (!normalized.has(key)) normalized.set(key, i + 1);
          else {
            variantCount++;
            if (collisions.length < 10) collisions.push([normalized.get(key), i + 1, raw.length]);
          }
        }
        let found = 0;
        for (let k = line.indexOf("\ufffd"); k >= 0; k = line.indexOf("\ufffd", k + 1)) found++;
        replacements += found;
        if (found && errors.length < 8) errors.push([i + 1, found]);
        if (line.length >= 400 && [...line.trim().slice(0, 800)].length >= 400) long++;
      }
      const scope = sampled < lines.length ? "前 " + count(sampled) + " 行" : "已读取的 " + count(sampled) + " 行";
      if (variantCount) {
        data.tables.push(table("文本标准化后相同的原始行（前 10 对）", ["首次出现行", "候选行", "候选行长度（UTF-16 单元）"], collisions));
        assess(data, "review", "统一写法后会合并哪些文本",
          scope + "中，去除首尾空白后有 " + count(rawLines.size) + " 种非空写法。统一全半角等兼容字符、转小写并合并连续空白后，另有 " +
          fraction(variantCount, rawLines.size) + " 种写法与其他行相同。",
          "按统一后的文本去重会降低相同表述的重复计数，也可能合并含义不同的标识。",
          "大小写、全半角或连续空格会造成差异。型号与代码中的这些差异可能有意义。",
          "对照表中原始行号，先排除区分大小写的编号和代码，再选择标准化规则。",
          "保留统一前的文本与行号，复查合并样本，并按同一来源分隔训练和验证数据。");
      }
      if (lean) data.paragraphs.push("文本总行数和重复数来自导入统计。行长和替换字符检查仅覆盖" + scope + "。");
      if (errors.length) {
        data.tables.push(table("替换字符位置（前 8 处）", ["原始行号", "替换字符数"], errors));
        assess(data, "review", "核对解码是否保留原文", scope + "中含 " + count(replacements) + " 个 U+FFFD，首次位于第 " + errors[0][0] + " 行。",
          "替换字符可能改变分词、检索和关键实体。", "源文可能已有该字符，或读取文件时出现无效字节。",
          "先在原文件核对列出的行，再按来源编码重新读取。", "复查相同行号，确认丢失文字已恢复或有明确保留依据。");
      }
      if (repeats > 0) assess(data, "review", "区分重复正文和固定标记", "重复非空行 " + fraction(repeats, nonempty) + "，去首尾空白后有 " + count(nonempty - repeats) + " 个不同文本行。",
        "相同片段反复计入会改变词频，也可能跨越训练与验证集。", "页眉、字幕时码、固定格式和真实复述都可能出现重复。",
        "先分离标记、时码和正文，再按原始文档分组去重。", "同源片段只落在一个数据划分中，必要的复述仍可追溯。");
      if (long) assess(data, "review", "确认长行切分口径", scope + "中 " + count(long) + " 行达到 400 个字符。",
        "固定截断可能损失段尾信息。", "换行符丢失或原文段落较长都可能产生长行。",
        "对照段落边界，用实际模型的词元预算切分并记录源行号。", "分块能回链到原段，关键信息在切分后仍可检索。");
      if (/\.(vtt|srt)$/i.test(asset.name) || cues.length) {
        const valid = cues.filter(cue => Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end > cue.start);
        let end = -Infinity, overlaps = 0, covered = 0;
        for (const cue of valid.sort((a, b) => a.start - b.start)) {
          if (cue.start < end) overlaps++;
          covered += Math.max(0, cue.end - Math.max(cue.start, end));
          end = Math.max(end, cue.end);
        }
        assess(data, !valid.length ? "block" : overlaps ? "review" : "info", "核对字幕时码",
          "有效字幕 " + count(valid.length) + " 段，去除重叠后覆盖 " + format(covered) + " 秒，开始时已有字幕的片段 " + fraction(overlaps, valid.length) + "。",
          "字幕覆盖时长只计算已解析片段，无法证明与说话声同步。", "多人同时发言、时码格式不符或字幕偏移都需要对照原片判断。",
          "回放首尾和交叠片段，核对起止时码、语言与说话人。", "需要的字幕段均可解析，复看片段落在业务允许的时间偏差内。");
      }
      if (!data.assessments?.length) assess(data, "info", "确认文本样本的粒度", "非空行 " + fraction(nonempty, lineCount) + "，重复非空行 " + fraction(repeats, nonempty) + "。",
        "行数不能直接作为独立样本数。", "标题、换行与段落分隔可能把同一文档拆成多行。", "抽查文件开头、中间和结尾的段落边界，记录分块来源。", "训练与评估按原始文档分开。");
    }
    if (type === "image") {
      const { width, height, luminance: light, transparentFraction: alpha } = info;
      const scale = Math.min(1, 128 / Math.max(width, height));
      const pixels = Math.max(1, Math.round(width * scale)) * Math.max(1, Math.round(height * scale));
      const empty = alpha === 1 && light === null;
      const dark = Number.isFinite(light) && light <= .18;
      const bright = Number.isFinite(light) && light >= .88;
      const bins = info.luminanceBins;
      if (bins?.length === 10 && bins.every(Number.isFinite)) {
        const low = bins[0], high = bins[9];
        data.tables.push(table("亮度分布 · 按缩放像素的不透明度加权", ["亮度区间", "权重占比"],
          [["低于 0.1", rate(low)], ["0.1 至不足 0.9", rate(Math.max(0, 1 - low - high))], ["0.9 及以上", rate(high)]]));
        if (low >= .2 && high >= .2) assess(data, "review", "同时检查阴影和高光",
          "低亮度与高亮度区域的权重占比分别为 " + rate(low) + " 和 " + rate(high) + "，两端均达到 20% 筛查线。",
          "平均亮度可能居中，继续全图拉伸对比度仍可能抹掉细节。", "背光、黑白图或纯色背景都可能形成这一分布。",
          "先查看主体边缘，再对照不增强和局部增强的版本。", "以原图复核纹理，比较增强前后两端占比。");
      }
      const warn = dark || bright || alpha > .05;
      assess(data, empty ? "block" : warn ? "review" : "info", empty ? "抽样画面没有可见像素" : dark ? "核对暗部细节" : bright ? "核对高光细节" : alpha > .05 ? "检查透明背景" : "确认主体与背景可辨",
        "缩放抽样 " + count(pixels) + " 像素，按不透明度加权的平均亮度为 " + format(light) + "，透明或半透明像素占 " + rate(alpha) + "。",
        empty ? "当前无法计算主体亮度，依赖可见内容的提取应暂缓。" : "全图均值可能掩盖局部细节。透明和半透明像素超过 5% 时需核查背景处理。",
        empty ? "导出图层隐藏或透明通道设置可能遮住主体。" : "主体占比、拍摄光线与背景色都可能影响亮度。",
        "在明暗两种背景上查看原图和缩放图，核对透明通道与主体边缘。", "实际输入尺寸下仍看得清主体，裁切和标注位置一致。");
    }
    if (type === "audio") {
      const { buffer, clippedFraction: clip, silenceFraction: quiet, envelope = [] } = info;
      const frameShare = value => buffer?.length && Number.isFinite(value) ? fraction(Math.round(value * buffer.length), buffer.length) : rate(value);
      if (clip >= .001) assess(data, "review", "回听接近满量程的录音",
        "近削波采样帧 " + frameShare(clip) + "，达到 0.1% 筛查线。", "若波峰已被截断，后续降低音量无法恢复原始细节。",
        "可能是输入增益偏高，也可能有短促的正常强音。", "对照原始录音回听峰值并查看波形是否平顶，保留未处理版本。",
        "复核失真片段的可懂度，记录受影响范围和替代录音来源。");
      if (quiet >= .2 || !data.assessments?.length) assess(data, quiet === 1 ? "block" : quiet >= .2 ? "review" : "info", "区分轻声、停顿和无信号",
        "低幅值采样帧 " + frameShare(quiet) + "，近削波采样帧 " + frameShare(clip) + "。分母按解码时点计，同一帧包含全部声道。",
        "低幅值帧达到 20% 时优先复听。按阈值直接删除可能截断轻声。", "正常停顿、远距离收音和输入中断均可能呈低幅值。",
        "先试听低能量窗口及其前后段，再调整静音阈值。", "切分后轻声与词尾仍在，保留区间能映射到原录音。");
      if (envelope.length && info.duration > 0) {
        const time = idx => buffer?.length && info.sampleRate > 0
          ? Math.floor(idx * buffer.length / envelope.length) / info.sampleRate : idx * info.duration / envelope.length;
        const quietRuns = [];
        let start = -1;
        for (let i = 0; i <= envelope.length; i++) {
          if (i < envelope.length && Number.isFinite(envelope[i]) && envelope[i] <= .01) {
            if (start < 0) start = i;
          } else if (start >= 0) {
            quietRuns.push([time(start), time(i), time(i) - time(start)]);
            start = -1;
          }
        }
        if (quietRuns.length) {
          quietRuns.sort((a,b) => b[2] - a[2]);
          data.tables.push(table("连续低能量片段 · 窗口 RMS ≤ 0.01，按时长列前 5 段", ["起点（秒）", "终点（秒）", "估计时长（秒）"],
            quietRuns.slice(0, 5).map(row => row.map(format))));
          data.findings.push("在 " + count(envelope.length) + " 个能量窗口中检测到 " + quietRuns.length + " 段连续低能量区间。最长一段从 " +
            format(quietRuns[0][0]) + " 秒到 " + format(quietRuns[0][1]) + " 秒。边界精度受窗口宽度限制，低能量不等于无人声。");
        }
        data.tables.push(table("低能量窗口（跨声道 RMS 最低的 5 段）", ["开始（秒）", "结束（秒）", "均方根幅度"],
          Array.from(envelope, (value, i) => [time(i), time(i + 1), value]).sort((a, b) => a[2] - b[2]).slice(0, 5).map(row => row.map(format))));
      }
    }
    if (type === "video") {
      const frames = scan?.frames ?? [], black = frames.filter(frame => frame.black);
      const samples = frames.filter(f => Number.isFinite(f.time) && Number.isFinite(f.luminance)).sort((a,b) => a.time - b.time);
      const jumps = samples.slice(1).flatMap((f, i) => f.time > samples[i].time ?
        [[samples[i].time, f.time, f.luminance - samples[i].luminance]] : []);
      if (jumps.length) {
        const widest = jumps.reduce((a,b) => a[1]-a[0] >= b[1]-b[0] ? a : b);
        data.tables.push(table("相邻抽帧亮度变化 · 按绝对差列前 5 段", ["起点（秒）", "终点（秒）", "亮度变化（后减前）"],
          jumps.sort((a,b) => Math.abs(b[2]) - Math.abs(a[2])).slice(0, 5).map(([a,b,delta]) => [format(a), format(b), signed(delta)])));
        data.findings.push("相邻有效抽帧的最大间隔为 " + format(widest[1] - widest[0]) + " 秒。建议在 " + format(jumps[0][0]) +
          " 至 " + format(jumps[0][1]) + " 秒加密抽帧，核查最大的亮度变化。亮度变化本身无法证明发生切镜。");
      }
      assess(data, !frames.length ? "block" : black.length ? "review" : "info", frames.length ? "确认近黑候选时间点" : "暂缓判断画面亮度",
        frames.length ? "平均亮度低于 0.08 的抽样帧 " + fraction(black.length, frames.length) + "。" +
          (black.length ? "优先复看 " + black.slice(0, 5).map(frame => format(frame.time) + " 秒").join("、") + "。" : "") :
          "未取得可用抽样帧，近黑比例无法计算。",
        "抽样帧占比不能换算为黑屏时长，短暂异常也可能落在采样点之间。", frames.length ? "淡入淡出、夜景或遮挡都可能产生近黑画面。" : "浏览器解码或跳转到采样点可能未成功。",
        frames.length ? "在原片复看候选时点及其前后镜头，对短镜头加密抽帧。" : "检查本地文件能否播放并重新抽帧。",
        "留存候选时码、复看结果和处置理由，按实际抽样数重新计算比例。");
    }
  }

  function identifierCoverage(data, sources) {
    const candidates = sources.filter(item => item.type === "table" && !item.corpus && !item.derivedFrom);
    if (candidates.length < 2) return false;
    const fields = new Map();
    for (const asset of candidates) for (const [index, column] of asset.table.columns.entries()) {
      const key = column.trim().toLowerCase();
      if (!/^(?:(?:sample|pair|record|event)[_ -]?)?id$|^(?:样本|记录|事件)?(?:编号|id)$/.test(key)) continue;
      if (!fields.has(key)) fields.set(key, new Map());
      const group = fields.get(key);
      group.set(asset.id, group.has(asset.id) ? null : { asset, index });
    }
    const shared = [...fields].filter(([, group]) => [...group.values()].filter(Boolean).length > 1);
    if (shared.length !== 1) return false;
    const [key, group] = shared[0];
    const members = [...group.values()].filter(Boolean).slice(0, 6);
    if (members.reduce((sum, entry) => sum + entry.asset.table.rows.length, 0) > 50000) return false;
    const inventory = members.map(({ asset, index }) => {
      const keys = new Set();
      let empty = 0, repeated = 0;
      for (const row of asset.table.rows) {
        const value = String(row[index] ?? "").trim();
        if (!value) empty++;
        else if (keys.has(value)) repeated++;
        else keys.add(value);
      }
      return { name: asset.name, keys, empty, repeated };
    });
    const [left, ...others] = inventory;
    const rows = others.map(right => {
      let common = 0;
      for (const value of right.keys) if (left.keys.has(value)) common++;
      return [left.name, right.name, left.keys.size, right.keys.size, common, left.keys.size - common, right.keys.size - common];
    });
    data.tables.push(table("跨表样本键覆盖", ["参照表", "对照表", "参照键数", "对照键数", "交集", "仅参照", "仅对照"], rows),
      table("候选键质量 · " + key, ["数据表", "不同非空键", "空键行", "重复键行（首次以外）"],
        inventory.map(row => [row.name, row.keys.size, row.empty, row.repeated])));
    const repeats = inventory.reduce((sum, row) => sum + row.repeated, 0), empty = inventory.reduce((sum, row) => sum + row.empty, 0);
    const blocked = repeats || empty || rows.some(row => !row[4]);
    assess(data, blocked ? "block" : "review", "确认「" + key + "」能否用于一对一关联",
      "以「" + left.name + "」为参照，与「" + others[0].name + "」的键交集占参照键 " + fraction(rows[0][4], left.keys.size) +
      "。所比较的 " + inventory.length + " 张表有重复键行 " + repeats + "、空键行 " + empty + "。",
      "仅比较同名字段去掉首尾空白后的不同非空值。重复键可能使连接结果扩行，交集也不能证明记录描述同一实体。",
      "同一对象可能有多次观测，或编号在各表中独立分配。", "核对编号定义、前导零、分组和记录时间。必要时选用复合键。",
      "预期一对一时键唯一且非空，连接前后行数与单侧未匹配数可以核对。");
    data.paragraphs.push("按导入顺序比较同批次最多 6 张具有同一候选键的表。保留大小写和前导零，未执行连接。");
    return true;
  }

  function pairCoverage(data, assets) {
    const mm = multimodal(), modes = Object.keys(names);
    if (!mm) return false;
    const files = assets.filter(asset => names[asset.type]).map(({ id, name, type, sourcePath, info }) =>
      ({ id, name, type, sourcePath, info: { duration: info?.duration } }));
    const possible = assets.filter(a => a.type === "table" && !a.corpus && !a.derivedFrom &&
      a.table.columns.some(name => /^(audio|image|img|text|video|caption|transcript|signal|sensor|series|音频|声音|图像|图片|视频|文本|字幕|信号|时序)/i.test(name)));
    if (possible.reduce((sum, a) => sum + a.table.rows.length * Math.max(1, a.table.columns.length), 0) > 80000 ||
      possible.some(a => a.table.rows.length > 4000) || files.length > 2000) {
      data.paragraphs.push("本批次超出报告的自动配对范围（候选表合计 80,000 个单元格、每表 4,000 行、媒体 2,000 项），未估算样本共现。");
      return false;
    }
    const candidates = possible.flatMap(asset => {
      const fields = mm.describeFields(asset.table);
      const expected = modes.filter(type => fields.declared?.[type] || fields.path[type] >= 0 || fields.caption[type] >= 0 || fields.features[type].length);
      return expected.length >= 2 || expected.length && (files.length || /manifest|配对|清单/i.test(asset.name))
        ? [{ asset, expected }] : [];
    });
    if (candidates.length > 1) {
      assess(data, "block", "先指定配对清单", "本批次发现 " + candidates.length + " 份候选清单，未合并计算模态覆盖。",
        "不同清单可能重复引用同一对象，分母无法确定。", "可能同时导入了两个版本或不同数据集。",
        "分别选择所属清单与媒体文件，按样本编号和相对路径核对。", "每个样本只在预期清单出现，重复引用有明确用途。");
      return true;
    }
    const manifest = candidates[0], types = new Set(files.map(f => f.type));
    if (!manifest && types.size < 2) return false;
    const groups = new Map();
    if (!manifest) for (const file of files) {
      const path = String(file.sourcePath || file.name || "").replaceAll("\\", "/");
      const dir = path.slice(0, path.lastIndexOf("/") + 1);
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(file);
    }
    const results = manifest ? [mm.associate({ assets: [manifest.asset, ...files], table: manifest.asset.table })] :
      [...groups.values()].map(members => mm.associate({ assets: members }, { pair: "filename" }));
    const samples = results.flatMap(result => result.samples);
    const expected = modes.filter(type => manifest ? manifest.expected.includes(type) || samples.some(s => s.modal[type].present) : types.has(type));
    const rowCount = samples.length;
    if (!rowCount || !expected.length) return false;
    const sum = field => results.reduce((n, result) => n + result[field], 0);
    const missingKey = samples.filter(s => s.missingKey).length;
    const emptyId = manifest && results[0].fields.id < 0;
    const observed = expected.map(type => samples.reduce((n, sample) => n + Number(sample.modal[type].present), 0));
    const patterns = new Map(), differences = [], fileUses = new Map();
    let complete = 0, co = 0;
    for (const sample of samples) {
      for (const mode of expected) {
        const file = sample.modal[mode].asset;
        if (file) fileUses.set(file, (fileUses.get(file) ?? 0) + 1);
      }
      const absent = expected.filter(type => !sample.modal[type].present);
      const pattern = absent.map(type => names[type]).join("、") || "均有观测";
      patterns.set(pattern, (patterns.get(pattern) ?? 0) + 1);
      if (!absent.length) complete++;
      if (expected.length - absent.length >= 2) co++;
      const audio = sample.modal.audio.asset?.info?.duration, video = sample.modal.video.asset?.info?.duration;
      if (Number.isFinite(audio) && Number.isFinite(video) && audio > 0 && video > 0) differences.push(Math.abs(audio - video));
    }
    data.tables.push(table("模态观测覆盖", ["模态", "有观测", "分母", "无观测", "覆盖率"],
      expected.map((type, i) => [names[type], observed[i], rowCount, rowCount - observed[i], rate(observed[i] / rowCount)])),
      table("缺失组合", ["缺失模态", "数量", "占比"], [...patterns].sort((a, b) => b[1] - a[1]).map(([pattern, n]) => [pattern, n, rate(n / rowCount)])));
    data.plots.push(bars("模态观测覆盖（分母 " + count(rowCount) + (manifest ? " 行" : " 个候选键") + "）", expected.map(type => names[type]), observed.map(value => 100 * value / rowCount), "%"));
    const reused = [...fileUses.values()].filter(n => n > 1).length;
    const weak = sum("unresolved") || sum("duplicate") || sum("ambiguous") || missingKey || emptyId || !complete;
    const basis = manifest ? "清单行" : "文件名候选键";
    data.paragraphs.push((manifest ? "依据「" + manifest.asset.name + "」逐行计算，含重复键。唯一关联的文件、非空描述或至少一个有效数值均计为观测。" :
      "仅在同批次、同目录内按文件名主干及标准模态后缀生成候选。每个键的同类文件须唯一。") +
      "缺失组合以本次识别的模态为准。共现不代表特征完整、内容匹配或时间同步。");
    assess(data, weak ? "block" : !manifest || complete < rowCount || reused ? "review" : "info",
      manifest ? "核对配对清单的有效覆盖" : "确认文件名候选对应同一样本",
      fraction(complete, rowCount) + " 个" + basis + "具备所列全部模态，至少两种模态共现 " + fraction(co, rowCount) +
      "。未解析引用 " + sum("unresolved") + " 个，歧义匹配 " + sum("ambiguous") + " 处，重复键 " + sum("duplicate") +
      " 个，" + (emptyId ? "未指定样本键" : "空键 " + missingKey + " 行") + "，复用文件 " + reused + " 个，未关联文件 " + sum("unused") + " 个。",
      "仅用齐全样本时最多保留 " + count(complete) + " 个" + basis + "。" +
        (reused ? "多行复用同一文件，行数不能作为独立样本数。同源记录应在同一数据划分内。" :
          weak || !manifest ? "唯一性或配对依据未核实前，暂缓逐样本融合。" : "可继续检查内容对应关系和时间同步。"),
      "缺少上传文件、引用路径不符、同时存在多个版本或该模态本来未采集，都会降低覆盖。",
      "核对样本编号、相对路径和时间戳，隔离重复键与歧义引用。将实际缺失与未解析文件分开标记。",
      "拟用于融合的配对均可唯一追溯，按观测组合分别报告保留数量和留出表现。");
    if (differences.length) {
      const max = Math.max(...differences);
      data.tables.push(table("同键音视频时长差", ["可比数 / 全部", "平均绝对差", "最大绝对差"], [[fraction(differences.length, rowCount),
        format(differences.reduce((sum, d) => sum + d, 0) / differences.length) + " 秒", format(max) + " 秒"]]));
      assess(data, max ? "review" : "info", "核实音视频的起止位置",
        "同键且两侧时长可读的配对 " + fraction(differences.length, rowCount) + "，最大绝对时长差为 " + format(max) + " 秒。",
        "时长差不能确定起点偏移或时钟漂移。", "裁剪、片头片尾、静音或起始录制时间不同都可能影响时长。",
        "以共同事件为锚点，在开始、中段、结束分别核对偏移。", "三个锚点都落在任务容差内，并记录对齐规则。");
    }
    return true;
  }

  function screenMedia(asset) {
    const info = asset.info ?? {}, flags = [];
    let checked = false, blocked = false;
    if (asset.type === "image") {
      checked = Number.isFinite(info.luminance) || Number.isFinite(info.transparentFraction);
      if (info.transparentFraction === 1 && info.luminance === null) {
        blocked = true;
        flags.push("抽样像素全透明");
      } else {
        if (Number.isFinite(info.luminance) && (info.luminance <= .18 || info.luminance >= .88)) flags.push("亮度 " + format(info.luminance));
        if (info.transparentFraction > .05) flags.push("非全不透明像素 " + rate(info.transparentFraction));
      }
    } else if (asset.type === "audio") {
      checked = Number.isFinite(info.clippedFraction) || Number.isFinite(info.silenceFraction);
      if (info.clippedFraction >= .001) flags.push("近削波帧 " + rate(info.clippedFraction));
      if (info.silenceFraction >= .2) flags.push("低幅值帧 " + rate(info.silenceFraction));
      blocked = info.silenceFraction === 1;
    } else if (asset.type === "text") {
      checked = Number.isFinite(info.nonEmptyCount);
      if (info.nonEmptyCount === 0) { flags.push("非空行 0"); blocked = true; }
      if (info.duplicateLines > 0) flags.push("重复非空行 " + fraction(info.duplicateLines, info.nonEmptyCount));
      if (checked && /\.(srt|vtt)$/i.test(asset.name) && !info.cues?.length) flags.push("未读到有效字幕时码");
    } else if (asset.type === "video") {
      const frames = (asset.scan?.frames ?? []).filter(f => Number.isFinite(f?.time) && Number.isFinite(f.luminance));
      const dark = frames.filter(f => f.luminance < .08);
      checked = frames.length > 0;
      if (dark.length) flags.push("近黑抽样帧 " + fraction(dark.length, frames.length) + "，首个 " + format(dark[0].time) + " 秒");
    }
    return { checked, blocked, flags };
  }

  function mediaSummary(data, files) {
    const groups = new Map(), risks = [];
    let tested = 0;
    for (const [index, asset] of files.entries()) {
      if (!groups.has(asset.type)) groups.set(asset.type, { count: 0, tested: 0, flagged: 0 });
      const group = groups.get(asset.type);
      const { checked, blocked, flags } = screenMedia(asset);
      group.count++;
      if (checked) { group.tested++; tested++; }
      if (checked && flags.length) {
        group.flagged++;
        const filename = multimodal()?.redact?.(asset.name) ?? asset.name;
        risks.push({ blocked, row: [index + 1, filename, names[asset.type], flags.join("，")] });
      }
    }
    risks.sort((a, b) => Number(b.blocked) - Number(a.blocked));
    const rows = [...groups].map(([type, stats]) => [names[type], stats.count, stats.tested, stats.flagged,
      stats.count - stats.tested, stats.tested ? rate(stats.flagged / stats.tested) : "—"]);
    const note = "合并本批次 " + count(files.length) + " 个媒体文件。至少一项指标可核验的文件为 " + fraction(tested, files.length) +
      "，需复核 " + count(risks.length) + " 个，未核验 " + count(files.length - tested) + " 个。";
    const criteria = {
      image: "图像按抽样亮度 ≤ 0.18 或 ≥ 0.88、非全不透明像素超过 5% 筛查",
      audio: "音频按近削波帧 ≥ 0.1% 或低幅值帧 ≥ 20% 筛查",
      text: "文本检查空白、重复非空行及字幕时码缺失",
      video: "视频只检查已取得的有效抽样帧，亮度低于 0.08 记近黑，未抽帧的文件单列为未核验",
    };
    (data.findings ??= []).unshift(note);
    data.paragraphs.push([...groups.keys()].map(type => criteria[type]).join("。") +
      "。每个文件最多记一次。序号按所选批次内媒体的导入顺序计，未核验不代表通过。");
    const tables = [table("媒体筛查汇总", ["类型", "文件数", "已核验", "需复核", "未核验", "占已核验"], rows)];
    if (risks.length) tables.push(table("需复核的媒体文件" + (risks.length > 20 ? "（共 " + count(risks.length) + " 个，优先列出 20 个）" : ""),
      ["序号", "文件", "类型", "触发依据"], risks.slice(0, 20).map(x => x.row)));
    data.tables.unshift(...tables);
    if (risks.length || tested < files.length) {
      assess(data, risks[0]?.blocked ? "block" : "review", risks.length ? "复查批次中的异常文件" : "补齐尚未核验的媒体指标",
        note, "筛查结果按文件计数，不能直接作为样本缺失率。未取得证据的文件不能视为通过。",
        "采集条件、文件用途和转码设置均会影响指标，缺少视频抽样也会限制判断。",
        "按风险清单抽查原件。需要逐文件图表或视频抽帧时，取消合并或单独选择待核验文件。",
        "逐类记录已复看、需替换和保留的数量。未核验的文件单列说明。");
      data.plots.push(bars("需复核的媒体文件数", rows.map(row => row[0]), rows.map(row => row[3]), "个"));
    }
  }

  function cross(data, sources, allowMatch = true) {
    const specs = [];
    for (const type of ["audio", "video", "image", "text"]) {
      const group = sources.filter(a => a.type === type);
      if (group.length < 2) continue;
      const values = new Map();
      let valid = 0;
      for (const { info = {} } of group) {
        const spec = type === "audio" ? info.sampleRate > 0 && info.channels > 0 && count(info.sampleRate) + " Hz / " + info.channels + " 声道" :
          type === "text" ? (info.lineCount != null && (info.cues?.length ? "有字幕时码" : "无已解析时码")) :
          info.width > 0 && info.height > 0 && info.width + " × " + info.height;
        if (!spec) continue;
        values.set(spec, (values.get(spec) ?? 0) + 1);
        valid++;
      }
      const largest = [...values].sort((a, b) => b[1] - a[1])[0];
      const durations = group.map(a => a.info?.duration).filter(t => t > 0 && Number.isFinite(t));
      specs.push([names[type], fraction(valid, group.length), values.size, largest?.[0] ?? "—", largest ? fraction(largest[1], valid) : "—"]);
      if (values.size > 1 || valid < group.length) assess(data, "review", "核对" + names[type] + "输入规格",
        "规格可读 " + fraction(valid, group.length) + "，共 " + count(values.size) + " 种。" +
        (largest ? "最常见规格为 " + largest[0] + "，占比 " + fraction(largest[1], valid) + "。" : ""),
        "统一处理参数可能改变部分文件的可用内容。", "不同采集设备、导出版本或文件用途可能具有不同规格。",
        type === "audio" ? "按采样率与声道分组，转换后抽听原始与输出录音。" :
          type === "text" ? "分开核验纯文本和带时码文件，再按段落或时间片统一样本粒度。" : "按宽高比分组对比留边和裁切，检查标注坐标。",
        "分组统计转换成功数，并逐组复核样例。");
      if (durations.length > 1) data.tables.push(table(names[type] + "时长范围", ["有效时长数 / 文件数", "最短（秒）", "最长（秒）", "均值（秒）"], [[
        fraction(durations.length, group.length), format(Math.min(...durations)), format(Math.max(...durations)),
        format(durations.reduce((a, b) => a + b, 0) / durations.length) ]]));
    }
    if (specs.length) data.tables.push(table("同类文件规格一致性", ["类型", "规格可读 / 文件数", "规格数", "最常见规格", "占可读文件"], specs));
    const keyed = allowMatch && identifierCoverage(data, sources);
    const paired = allowMatch && pairCoverage(data, sources);
    if (!paired && !keyed && sources.length > 1 && (new Set(sources.map(a => a.type)).size > 1 || sources.every(a => a.type === "table" || a.type === "indexed-table"))) {
      assess(data, "info", "跨源关联依据待确认", "已选 " + count(sources.length) + " 项。" +
        (allowMatch ? "当前未取得可安全汇总的跨源配对。" : "文件来自不同批次，未跨批次猜测配对。"),
        "可比较各文件的规模与规格，无法据此计算逐样本缺失率或同步性。",
        "文件可能采用不同的样本粒度、编号体系、目录结构或时间基准。",
        "如需关联，提供唯一编号和相对路径清单，或明确跨表匹配字段、分组、时钟与容差。",
        "核对空键、重复键、未匹配记录及匹配后的样本数，保留有歧义的记录单独复查。");
    }
    if (!data.paragraphs.length) data.paragraphs.push("本批次含 " + count(sources.length) + " 项数据。规格按文件计数，样本覆盖需独立核验。");
    return data;
  }

  function source(data, asset, options) {
    if (asset.type === "indexed-table" || asset.type === "table") {
      tabular(data, asset, options);
      if (options.solo && asset.type === "table" && !options.lean) pairCoverage(data, [asset]);
    } else media(data, asset, options);
    return data;
  }

  function alignment(data, tracks, live, span, overlap) {
    if (!tracks.length) return data;
    const valid = live.length >= 2 && span > 0;
    const width = live.map(track => track.end - track.start);
    if (valid && live.length > 2) {
      const pairs = [];
      for (let a = 0; a < live.length; a++) for (let b = a + 1; b < live.length; b++) {
        const left = live[a], right = live[b];
        const seconds = Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start));
        const short = Math.min(width[a], width[b]);
        pairs.push([left.name ?? names[left.type] ?? "轨道 " + (a + 1), right.name ?? names[right.type] ?? "轨道 " + (b + 1),
          seconds, short > 0 ? seconds / short : null]);
      }
      data.tables.push(table("两两轨道重叠 · 按时长从短到长", ["轨道 A", "轨道 B", "交集（秒）", "占较短轨道"],
        pairs.sort((a,b) => a[2] - b[2]).map(([a,b,s,r]) => [a,b,format(s),rate(r)])));
    }
    if (live.length) data.tables.push(table("各轨道的共同可用时段", ["轨道", "轨道跨度（秒）", "共同重叠占本轨道"],
      live.map((track, index) => [track.name ?? names[track.type] ?? "时序", format(width[index]),
        valid && width[index] > 0 ? rate(overlap / width[index]) : "—"])));
    assess(data, !valid || !overlap ? "block" : overlap < span || live.length !== tracks.length ? "review" : "info",
      valid && overlap ? "确认可用于同步分析的时段" : "暂缓同步窗口分析",
      "可用轨道 " + fraction(live.length, tracks.length) + "。" + (valid ? "共同重叠 " + format(overlap) + " 秒，占首尾总跨度 " + rate(overlap / span) + "。" : "缺少两条可比较的有效时间范围。"),
      "重叠按可用轨道区间交集计算，未扣除中途断采、字幕空档或静音。", "设备起点、手动偏移、轨道遮蔽与截取范围都会改变交集。",
      "在共同事件处检查开始、中段和结束偏差，剔除没有有效观测的窗口。", "记录校准依据、时间容差、剔除窗口数及最终可用时长。");
    return data;
  }

  function experiment(data, result, titles) {
    const base = result.methods.find(method => method.id === "baseline");
    const candidates = result.methods.filter(m => ["completion", "distilled"].includes(m.id) &&
      base?.n === result.testCount && m.n === base.n && m.n > 0 && Number.isFinite(m.macroF1) && Number.isFinite(base.macroF1));
    if (candidates.length) {
      data.tables.push(table("同一留出集上的变化", ["方法", "共同留出数", "准确率变化", "宏平均 F1 变化"],
        candidates.map(m => [titles[m.id], count(m.n), Number.isFinite(m.accuracy) && Number.isFinite(base.accuracy) ?
          pp(m.accuracy - base.accuracy) : "—", pp(m.macroF1 - base.macroF1)])));
      data.plots = [bars("同一留出集的宏平均 F1（不含教师子集）", [base, ...candidates].map(m => titles[m.id]),
        [base, ...candidates].map(m => 100 * m.macroF1), "%")];
    }
    const audit = result.audit;
    if (audit?.counts) {
      const c = audit.counts;
      data.tables.push(table("信息可用时点核验", ["检查内容", "结果"], [
        ["核验状态", audit.status === "checked" ? "已核对声明时点" : "时点信息不全"], ["较晚的特征值", count(c.lateFeatureValues)],
        ["可用时点无效的特征值", count(c.invalidFeatureAvailability)], ["受影响的记录行", count(c.unavailableFeatureRows)],
        ["训练标签晚于截止", count(c.lateTrainLabels)], ["隔离训练行", count(c.isolatedTrainRows)], ["已剔除字段", count(audit.excludedColumns?.length)],
      ]));
      if (audit.excludedColumns?.length) data.tables.push(table("未进入训练的字段", ["字段", "原因"], audit.excludedColumns.map(c => [
        c.name, c.reason === "time-metadata" ? "时点元数据" : "训练期没有可用值"])));
      if (audit.warnings?.length) data.findings = [...audit.warnings];
    }
    const boundary = audit?.status !== "checked";
    assess(data, !candidates.length ? "block" : boundary ? "review" : "info", candidates.length ? "区分留出表现与未来效果" : "暂缓比较方法增益",
      candidates.length ? "同一批 " + count(result.testCount) + " 条主模态留出记录，相对基线的宏平均 F1 变化为" +
        candidates.map(m => "「" + titles[m.id] + "」" + pp(m.macroF1 - base.macroF1)).join("、") + "。" :
        "主模态留出 " + count(result.testCount) + " 条，当前没有可与基线在同组记录上比较的有效宏平均 F1。",
      "完整模态教师使用配对子集，不参与以上增益比较。" + (boundary ? "缺少完整的可用时点核验，结果只供探索。" : "时点核验以配置的字段和声明为限。"),
      "样本构成、类别比例与模拟遮蔽方式可能影响观察到的差异。", "核对预测时点、训练标签截止和特征实际可得时间，固定同一留出集复验。",
      "在未参与选型的新时段复算，列明每类支持数和不同缺失组合的表现。");
    return data;
  }

  function evidence(item) {
    const data = { ...item, plots: [...(item.plots ?? [])], tables: [...(item.tables ?? [])], assessments: [...(item.assessments ?? [])] };
    const find = caption => data.tables.find(t => t.caption === caption);
    const distributions = data.tables.find(t => t.headers?.[1] === "原有效数" && t.headers?.[2] === "现有效数");
    if (distributions?.rows.length) {
      const top = distributions.rows.reduce((a, b) => b[2] - b[1] > a[2] - a[1] ? b : a);
      const tags = ["插补前", "插补后"];
      data.plots.push(bars("「" + top[0] + "」插补前后有效数", tags, top.slice(1, 3), "个"));
      if (top.slice(5, 7).every(Number.isFinite) && top.length >= 7) {
        data.plots.push(bars("「" + top[0] + "」总体标准差（各自有效值）", tags, top.slice(5, 7), "原量纲"));
      }
    }
    const timeStats = new Map(data.tables.find(t => t.headers?.[0] === "指标" && t.headers?.[1] === "实际值")?.rows ?? []);
    const imputation = data.tables.find(t => t.headers?.[0] === "处理步骤")?.rows.find(row => row[0] === "缺失处理");
    if (imputation && timeStats.has("处理后仍缺失")) {
      const remaining = timeStats.get("处理后仍缺失"), imputed = timeStats.get("已插补读数"), total = imputation[2];
      const skipped = timeStats.get("因插补上限保留缺失");
      assess(data, remaining && remaining === total ? "block" : remaining || imputed ? "review" : "info",
        "核对处理后的读数来源", "插补 " + count(imputed) + " 点，处理后仍缺失 " + fraction(remaining, total) +
        "，其中 " + count(skipped) + " 点因跨度上限保留缺失。",
        "拟合或评估时须区分原始观测、填充值和残留缺口。",
        "首尾缺少支撑点、长间隙或所选填补规则都可能留下空值。",
        "检查缺口前后的观测和跨度上限，用已观测的相似片段做遮蔽验证。", "保留填补标志，核对输出点数与剩余缺失。在线预测时排除依赖未来读数的修复。");
      data.plots.push(bars("缺失处理结果（点数）", ["已插补", "剩余缺失"], [imputed, remaining], "点"));
    }
    const edits = data.tables.find(t => t.headers?.[1] === "变更数" && t.headers?.[3] === "转为空值")?.rows;
    if (edits?.length && !data.assessments.length) {
      const ranked = [...edits].sort((a, b) => b[3] - a[3] || b[1] - a[1]);
      const [name, changed, filled, emptied, examples] = ranked[0];
      assess(data, emptied || filled ? "review" : "info", "回查本步的字段变更",
        "「" + name + "」变更 " + count(changed) + " 个单元格，其中 " + count(emptied) + " 个转为空值，补入有效值 " +
        count(filled) + " 个。" + (changed ? "本步输入行号示例为 " + examples + "。" : ""),
        emptied ? "转换后丢失的值可能影响后续统计与样本覆盖。" : "变更数包括类型变化。补入的值不能当作新的实测记录。",
        emptied ? "含单位、混用小数点和无效格式均可能导致转换失败。" : "类型转换、数值缩放或填补规则都可能改变字段。",
        "对照本步输入与输出逐行复查，优先追踪转为空值的字段，再确认填补依据。",
        "新增空值均有解释，填补可回溯到原始缺失位置。此处只汇总证据表所列的字段。");
      if (ranked.some(row => row[1] > 0)) {
        const top = ranked.sort((a, b) => b[1] - a[1]).slice(0, 12);
        data.plots.push(bars("本步变更单元格数（所列字段中最多 12 项）", top.map(r => r[0]), top.map(r => r[1]), "个"));
      }
    }
    const trial = find("三种处理试验")?.rows;
    if (trial?.length === 3 && trial.every(row => Number.isFinite(row[1]) && Number.isFinite(row[2]))) {
      const [keep, fill, drop] = trial;
      const lost = find("分组影响")?.rows.filter(row => row[4] === 0).length ?? 0;
      assess(data, lost || !drop[1] ? "block" : fill[2] || drop[1] < keep[1] ? "review" : "info", lost ? "暂缓按缺失删行" : "比较填补覆盖与样本流失",
        "组内插补后仍缺失 " + fraction(fill[2], fill[1]) + "，删行后保留 " + fraction(drop[1], keep[1]) + "。" +
        (lost ? "分组明细中 " + lost + " 组没有保留任何记录。" : ""),
        "删行可机械地消除该列缺失，但会改变训练人口。真实缺失没有已知真值，覆盖率无法衡量填补精度。",
        "组内没有观测或记录未归组时，组内估计可能无法填补。", "先保留缺失标记，按组比较留存数。再用已观测样本做遮蔽试验。",
        "关键组未被整组移除，分别报告各组剩余缺失与共同可评分点的误差。");
      data.plots.push(bars("处理试验 · 各方案保留行数", trial.map(row => row[0]), trial.map(row => row[1]), "行"));
    }
    const gaps = find("时序缺口回顾性评估")?.rows;
    if (gaps?.length === 2) {
      const n = gaps[0][2];
      assess(data, n ? "info" : "block", n ? "限定插补验证的适用范围" : "暂无共同可评分点",
        "共同可评分 " + fraction(n, gaps[0][1]) + " 个遮蔽点。" + (n ? gaps.map(row => row[0] + " MAE " + row[3]).join("，") + "。" : ""),
        "线性插值依赖右侧观测，不能直接用于实时预测。", "模拟遮蔽窗口与真实断采的持续时间和发生条件可能不同。",
        "按实际缺口长度与设备分层，再用独立时段测试。", "相同遮蔽点、原量纲计算误差，区分回顾性修复与在线场景。");
    }
    const pairs = data.tables.find(t => t.headers?.includes("可配对率") && t.headers?.includes("特征完整"));
    const low = pairs?.rows.filter(r => r[1] > 0).sort((a, b) => a[2] / a[1] - b[2] / b[1])[0];
    if (low) assess(data, !low[2] ? "block" : low[2] < low[1] ? "review" : "info", "复查可配对率最低的模态组合",
      low[0] + " 的共现行中可配对 " + fraction(low[2], low[1]) + "，特征完整 " + count(low[4]) + " 行。",
      "只有双侧特征齐备、通过配对规则的样本才可进入相应比较。", "重复编号、复用文件、引用未解析或时间超差均可能减少可配对行数。",
      "先按隔离原因定位原始记录，再核对路径和时间容差。", "分开报告共现、可配对和实际参与评估的数量，隔离原因允许重叠。");
    const pairing = data.plots.find(p => p.title === "来源表配对情况" && p.values?.length === 3);
    if (pairing) {
      const [complete, incomplete, unmatched] = pairing.values;
      assess(data, !complete ? "block" : unmatched || incomplete ? "review" : "info", "核对来源表的可用配对",
        "双侧特征完整 " + fraction(complete, complete + incomplete + unmatched) + "，已配但缺值 " + count(incomplete) + " 行，未配对 " + count(unmatched) + " 行。",
        "匹配到目标行仍可能缺少特征。预测任务还需审核目标实际可得时间。", "空键、时间超差、候选歧义或一条目标已被占用均可能阻止配对。",
        "对照待复核记录检查样本键和分组。预测时确认两侧时钟，排除未来信息。", "每条保留配对都能按行号追溯，复用的目标记录在同一数据划分内。");
    }
    return data;
  }

  const api = { source, cross, mediaSummary, alignment, experiment, evidence, overview, byLevel, labels };
  if (commonJS) module.exports = api;
  else root.DataBeautyReportAnalysis = api;
})(globalThis);
