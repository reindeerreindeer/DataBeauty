(function exposeDatasetWorkbench(global) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const Core = commonJS ? require("./core.js") : global.DataBeautyCore;
  const Geography = commonJS ? require("./geo-china.js") : global.DataBeautyGeoChina;
  const toNumber = Core.toNumber;
  const collator = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 5 });
  const scaleMethods = [
    ["none", "保留量纲"], ["zscore", "Z-score 标准化"],
    ["minmax", "Min–max 归一化"], ["robust", "稳健缩放"],
  ];
  const aggregationMethods = [
    ["mean", "均值"], ["median", "中位数"], ["sum", "求和"], ["min", "最小值"],
    ["max", "最大值"], ["first", "首个有效值"], ["last", "最后有效值"],
  ];
  const outlierMethods = [
    ["mark", "添加异常标记"], ["clip", "缩尾至边界"],
    ["mask", "设为缺失"], ["drop", "删除异常所在行"],
  ];
  const balanceMethods = [
    ["under", "随机欠采样"], ["over", "随机过采样"],
    ["weights", "逆频率权重"], ["smote", "SMOTE"],
  ];
  const validationActions = [["mark", "添加违规标记"], ["audit", "只核查"], ["drop", "移除违规行"]];
  const timeImputationMethods = [
    ["none", "保留缺失"], ["linear", "线性插值"], ["forward", "前向填充"], ["median", "中位数填充"], ["drop", "删除缺失点"],
  ];
  const gapFillMethods = new Set(["linear", "forward", "median"]);

  function optionLabel(choices, value) {
    return choices.find(([key]) => key === value)?.[1];
  }

  function normalizeTable(table) {
    if (!Array.isArray(table?.columns) || !Array.isArray(table?.rows)) {
      throw new Error("需要含有表头和数据行的表格。");
    }
    if (table.rows.every(row => Array.isArray(row) && row.length === table.columns.length)) return table;
    return { columns: table.columns, rows: table.rows.map(row => Array.isArray(row)
      ? table.columns.map((_, index) => row[index] ?? null)
      : table.columns.map(column => row && Object.hasOwn(row, column) ? row[column] : null)) };
  }

  function chosenFields(table, columns, minimum = 1, maximum = Infinity) {
    const indices = [...new Set(columns ?? [])];
    if (indices.length < minimum) throw new Error("请选择至少 " + minimum + " 个字段。");
    if (indices.length > maximum) throw new Error("此操作一次最多可选 " + maximum + " 个字段。");
    if (indices.some(index => !Number.isInteger(index) || index < 0 || index >= table.columns.length)) {
      throw new Error("请选择有效字段。");
    }
    return indices;
  }

  function positiveInteger(value, minimum, maximum, label) {
    const result = Number(value);
    if (!Number.isInteger(result) || result < minimum || result > maximum) {
      throw new Error(label + "应在 " + minimum + " 至 " + maximum + " 之间取整数。");
    }
    return result;
  }

  function blank(value) {
    return value == null || (typeof value === "string" && !value.trim());
  }

  function display(value) {
    if (value == null) return "—";
    if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
    const magnitude = Math.abs(value);
    return (magnitude > 0 && magnitude < 0.00001) || magnitude >= 100000000
      ? value.toExponential(3) : collator.format(value);
  }

  function numericValues(rows, index) {
    return rows.map(row => toNumber(row[index])).filter(value => value !== null);
  }

  function sorted(values) {
    return values.slice().sort((left, right) => left - right);
  }

  function interpolate(start, end, t) {
    return start * (1 - t) + end * t;
  }

  function quantile(ordered, fraction) {
    if (!ordered.length) return null;
    const position = fraction * (ordered.length - 1);
    const index = Math.floor(position);
    return interpolate(ordered[index], ordered[Math.ceil(position)], position - index);
  }

  function magnitude(values, fallback = 1) {
    return values.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0) || fallback;
  }

  function average(values) {
    if (!values.length) return null;
    const unit = magnitude(values);
    const mean = values.reduce((sum, value) => sum + value / unit, 0) / values.length;
    return Math.max(-1, Math.min(1, mean)) * unit;
  }

  function deviation(values) {
    if (!values.length) return null;
    const unit = magnitude(values);
    const scaled = values.map(value => value / unit);
    const mean = average(scaled);
    const variance = scaled.reduce((sum, value) => sum + (value - mean) ** 2, 0) / scaled.length;
    return Math.min(1, Math.sqrt(variance)) * unit;
  }

  function counts(values) {
    const result = new Map();
    for (const value of values) {
      if (blank(value)) continue;
      const key = String(value);
      result.set(key, (result.get(key) ?? 0) + 1);
    }
    return result;
  }

  function uniqueColumn(used, base) {
    let name = base;
    let suffix = 2;
    while (used.has(name)) name = base + " (" + suffix++ + ")";
    used.add(name);
    return name;
  }

  function editFields(table, transforms) {
    return { columns: table.columns.slice(), rows: table.rows.map(row => table.columns.map((_, index) =>
      transforms.has(index) ? transforms.get(index)(row[index]) : row[index])) };
  }

  function report(title, findings, suggestions = [], tables = [], plots = []) {
    return { title, findings, suggestions, tables, plots };
  }

  function detail(headers, rows, title) {
    return title ? { title, headers, rows } : { headers, rows };
  }

  function extra(name, columns, rows) {
    return { name, table: { columns, rows } };
  }

  function bar(title, labels, values) {
    return { title, type: "bar", labels, values };
  }

  function line(title, x, series, axisLabel = "相对时间（秒）") {
    const labels = x.map(display);
    return { title, type: "line", x, labels, values: series[0].values, series, axisLabel };
  }

  function coerce(table, { columns, method = "strict" }) {
    const fields = chosenFields(table, columns);
    const details = [];
    const transforms = new Map();
    for (const index of fields) {
      let converted = 0;
      let invalid = 0;
      const convert = value => {
        if (blank(value)) return null;
        let text = String(value).trim();
        let divisor = 1;
        if (method === "formatted") {
          text = text.normalize("NFKC");
          if (text.endsWith("%")) {
            text = text.slice(0, -1).trim();
            divisor = 100;
          }
        }
        const number = toNumber(text);
        if (number === null) invalid++;
        else converted++;
        return number === null ? null : number / divisor;
      };
      transforms.set(index, convert);
      details.push(() => [table.columns[index], converted, invalid]);
    }
    const output = editFields(table, transforms);
    const rule = method === "formatted" ? "识别十进制、千分位及百分数。百分数转换成小数。" : "识别十进制数和规范的逗号千分位。";
    return { table: output, evidence: report("数值类型转换", [rule, "空白或转换失败的值写为空。"], [],
      [detail(["字段", "转换为数值", "转换失败"], details.map(row => row()))]) };
  }

  function dedupe(table) {
    const seen = new Set();
    const rows = table.rows.filter(row => {
      const key = JSON.stringify(table.columns.map((_, index) => String(row[index] ?? "")));
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { table: { columns: table.columns.slice(), rows }, evidence: report("删除重复行", [
      "比较同一行的全部字段，保留首次出现的记录。",
      "移除 " + (table.rows.length - rows.length) + " 条重复记录。",
    ]) };
  }

  function validate(table, { columns, method = "required", action = "mark", minimum, maximum, allowedValues = "" }) {
    const fields = chosenFields(table, columns);
    const rule = optionLabel(methods.validate, method);
    if (!rule) throw new Error("请选择有效的校验规则。");
    if (!optionLabel(validationActions, action)) throw new Error("请选择违规行的处理方式。");
    const low = toNumber(minimum);
    const high = toNumber(maximum);
    let allowed;
    if (method === "range") {
      if ((!blank(minimum) && low === null) || (!blank(maximum) && high === null)) throw new Error("范围边界需要是有效数值。");
      if (low === null && high === null) throw new Error("请填写数值下限或上限。");
      if (low !== null && high !== null && low > high) throw new Error("数值下限不能高于上限。");
    } else if (method === "allowed") {
      if (typeof allowedValues !== "string") throw new Error("请每行填写一个允许值。");
      allowed = new Set(allowedValues.split(/\r?\n/).map(value => value.trim()).filter(Boolean));
      if (!allowed.size) throw new Error("请填写至少一个允许值。");
    }
    const seen = fields.map(() => new Map());
    const fieldCounts = fields.map(() => 0);
    const violations = [];
    const invalidRows = [];
    const marked = table.rows.map((row, position) => {
      const rowNumber = position + 1;
      let invalid = false;
      fields.forEach((index, field) => {
        const value = row[index];
        let reason;
        if (blank(value)) {
          if (method === "required") reason = "缺少必填值";
        } else if (method === "range") {
          const number = toNumber(value);
          if (number === null) reason = "无法识别为数值";
          else if (low !== null && number < low) reason = "低于下限 " + display(low);
          else if (high !== null && number > high) reason = "高于上限 " + display(high);
        } else if (method === "allowed" && !allowed.has(String(value).trim())) {
          reason = "超出允许值列表";
        } else if (method === "unique") {
          const key = String(value).trim();
          const previous = seen[field].get(key);
          if (previous) reason = "重复出现，首次见于第 " + previous + " 行";
          else seen[field].set(key, rowNumber);
        }
        if (!reason) return;
        invalid = true;
        fieldCounts[field]++;
        violations.push([rowNumber, table.columns[index], value, reason]);
      });
      if (invalid) invalidRows.push([rowNumber, ...row]);
      return invalid;
    });
    const used = new Set(table.columns);
    const output = { columns: table.columns.slice(), rows: table.rows };
    if (action === "drop") output.rows = table.rows.filter((_, index) => !marked[index]);
    if (action === "mark") {
      output.columns.push(uniqueColumn(used, "规则违规"));
      output.rows = table.rows.map((row, index) => [...row, Number(marked[index])]);
    }
    const extras = [
      extra("规则违规明细", ["输入行号", "字段", "原始值", "违规原因"], violations),
      extra("违规原始记录", [uniqueColumn(new Set(table.columns), "输入行号"), ...table.columns], invalidRows),
    ];
    const notes = [rule + "检查命中 " + invalidRows.length + " 行、" + violations.length + " 个单元格。" +
      "处理方式为「" + optionLabel(validationActions, action) + "」。",
    "证据行号从本次输入的第一条数据记录起算。"];
    if (method !== "required") notes.push("空值由必填检查处理。当前规则只检查非空值。");
    return { table: output, extras, evidence: report("业务规则校验", notes, [], [
      detail(["字段", "违规单元格"], fields.map((index, field) => [table.columns[index], fieldCounts[field]])),
      ...extras.map(item => detail(item.table.columns, item.table.rows, item.name)),
    ]) };
  }

  function standardizeLocations(table, { cityIndex = -1, provinceIndex = -1 }) {
    const fields = [cityIndex, provinceIndex].filter(i => i !== -1);
    if (!fields.length || cityIndex === provinceIndex) throw new Error("请至少选择一列地名。城市和省份应使用不同字段。");
    chosenFields(table, fields);
    const used = new Set(table.columns);
    const labels = ["标准省份", ...(cityIndex >= 0 ? ["标准城市", "代表点经度", "代表点纬度"] : []), "地名核验"];
    const columns = [...table.columns, ...labels.map(label => uniqueColumn(used, label))];
    const reasons = { matched: "已匹配", unmatched: "未识别或省市不符", ambiguous: "同名待区分", missing: "地名空白" };
    const issues = [], totals = new Map();
    const rows = table.rows.map((row, i) => {
      const match = cityIndex >= 0 ? Geography.resolveCity(row[cityIndex], row[provinceIndex]) : Geography.resolveProvince(row[provinceIndex]);
      const { city, status } = match;
      totals.set(status, (totals.get(status) ?? 0) + 1);
      if (status !== "matched" && issues.length < 50) issues.push([i + 1, row[provinceIndex] ?? "", row[cityIndex] ?? "", reasons[status]]);
      return [...row, city?.provinceName ?? match.provinceName ?? null,
        ...(cityIndex >= 0 ? [city?.name ?? null, city?.lon ?? null, city?.lat ?? null] : []), reasons[status]];
    });
    const matched = totals.get("matched") ?? 0;
    const messages = ["识别 " + matched + " / " + rows.length + " 行，原始地名和行序均保留。未匹配行的标准字段保持为空。"];
    if (cityIndex >= 0) messages.push("坐标是城市代表点，仅用于城市级展示。未提供具体地址坐标。");
    const breakdown = [...totals].map(([status, n]) => [reasons[status], n]);
    const evidence = report("地名标准化", messages, [issues.length ? "按「地名核验」筛选，补充同名城市的省份，核查地名与省份是否一致。" :
      "保存到工作区后，使用标准省份分组，或选择城市代表点绘制散点图。"],
      [detail(["核验结果", "行数"], breakdown, "地名覆盖"), ...(issues.length ? [detail(["输入行号", "省份", "城市", "原因"], issues, "待核查地名（前 50 行）")] : [])],
      [bar("地名匹配结果", breakdown.map(d => d[0]), breakdown.map(d => d[1]))]);
    return { table: { columns, rows }, evidence };
  }

  const groupKey = value => String(value ?? "").trim();

  // Each fifth observed value is hidden before fitting either estimator.
  // Both use exactly the same holdout, never the actual missing cells.
  function imputationStudy(rows, index, groupIndex = -1, minimum = 3) {
    const groups = new Map(), all = [], held = [];
    for (const row of rows) {
      const n = toNumber(row[index]);
      if (n === null) continue;
      const key = groupIndex < 0 ? "*" : groupKey(row[groupIndex]);
      if (!key) { all.push(n); continue; }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(n);
    }
    for (const [key, values] of groups) {
      const train = [];
      const eligible = values.length - Math.floor(values.length / 5) >= minimum;
      values.forEach((n, i) => {
        if (eligible && (i + 1) % 5 === 0) held.push([key, n]);
        else { all.push(n); train.push(n); }
      });
      groups.set(key, { mean: average(train), median: quantile(sorted(train), .5) });
    }
    if (!held.length) return null;
    const estimates = { mean: average(all), median: quantile(sorted(all), .5) };
    const scores = [];
    for (const grouped of groupIndex < 0 ? [false] : [false, true]) {
      for (const method of ["mean", "median"]) {
        const errors = held.map(([key, n]) => (grouped ? groups.get(key) : estimates)[method] - n);
        if (!errors.every(Number.isFinite)) return null;
        scores.push({ name: (grouped ? "组内" : "全表") + (method === "mean" ? "均值" : "中位数"),
          mae: average(errors.map(Math.abs)), bias: average(errors) });
      }
    }
    return { n: held.length, training: all.length, scores };
  }

  function groupedImpute(table, fields, method, indicators, groupIndex, minGroup) {
    chosenFields(table, [groupIndex]);
    if (fields.includes(groupIndex)) throw new Error("分组字段也被选为填补目标。请在处理字段中取消勾选「" + table.columns[groupIndex] + "」。");
    const minimum = positiveInteger(minGroup, 1, 1000000, "每组最少有效观测");
    const rows = table.rows.map(row => row.slice()), columns = table.columns.slice();
    const keys = table.rows.map(row => groupKey(row[groupIndex]));
    const used = new Set(columns), totals = [], gaps = [], checks = [];
    const profile = method === "mode" ? Core.profileTable(table) : null;
    for (const index of fields) {
      const numeric = method !== "mode" || profile.columns[index].type === "number";
      const read = value => numeric ? toNumber(value) : blank(value) ? null : value;
      const groups = new Map();
      for (const [i, key] of keys.entries()) {
        if (!groups.has(key)) groups.set(key, { values: [], missing: 0, fit: null });
        const bucket = groups.get(key);
        const value = read(table.rows[i][index]);
        if (numeric && value === null && !Core.isProfileMissing(table.rows[i][index], "number")) {
          throw new Error("第 " + (i + 1) + " 行「" + table.columns[index] + "」含非数值内容。请先核对原值，统一格式后再分组插补。");
        }
        if (value === null) bucket.missing++;
        else bucket.values.push(value);
      }
      let filled = 0, missing = 0;
      for (const [key, b] of groups) {
        if (!b.missing) continue;
        missing += b.missing;
        if (key && b.values.length >= minimum) {
          if (method === "mode") {
            const top = [...counts(b.values)].sort((a, b) => b[1] - a[1])[0][0];
            b.fit = numeric ? toNumber(top) : top;
          } else b.fit = method === "mean" ? average(b.values) : quantile(sorted(b.values), .5);
          filled += b.missing;
        }
        if (gaps.length < 50) gaps.push([table.columns[index], key || "（分组空白）", b.values.length, b.missing, b.fit, b.fit === null ? b.missing : 0]);
      }
      totals.push([table.columns[index], missing, filled, missing - filled]);
      if (indicators) columns.push(uniqueColumn(used, table.columns[index] + "__缺失"));
      for (const [i, row] of rows.entries()) {
        const lost = read(row[index]) === null;
        if (lost) row[index] = groups.get(keys[i]).fit ?? row[index];
        if (indicators) row.push(Number(lost));
      }
      if (method !== "mode" && missing && !checks.length) {
        const study = imputationStudy(table.rows, index, groupIndex, minimum);
        if (study) for (const score of study.scores) checks.push([table.columns[index], score.name, study.n, score.mae, score.bias]);
      }
    }
    const evidence = report("分组插补", ["按「" + table.columns[groupIndex] + "」分组，每组至少需要 " + minimum +
      " 个有效值。分组为空或证据不足时保留原值，不跨组填补。"],
      ["对比各组剩余缺失数。用于预测时先划分训练集，避免使用未来信息和目标标签。"],
      [detail(["字段", "待填补", "已填补", "仍缺失"], totals, "分组插补覆盖"),
        detail(["字段", "分组", "有效观测", "待填补", "填充值", "仍缺失"], gaps, "缺失组明细（前 50 组）")]);
    if (checks.length) {
      evidence.findings.push("从各组按原行序每 5 个有效值遮蔽第 5 个，剩余观测达到门槛才纳入。各方案使用相同留出行，偏差为估计值减去实测值。误差仅作比较，不能代表真实缺失值。");
      evidence.tables.push(detail(["字段", "方法", "验证行数", "平均绝对误差", "平均偏差"], checks, "插补试验 · 首个可验证字段"));
      evidence.plots.push(bar(checks[0][0] + " · 同一留出集的平均绝对误差", checks.map(c => c[1]), checks.map(c => c[3])));
    }
    return { table: { columns, rows }, evidence };
  }

  function impute(table, { columns, method = "median", value = "", indicators = false, groupIndex = -1, minGroup = 3 }) {
    const fields = chosenFields(table, columns);
    if (groupIndex !== -1 && ["mean", "median", "mode"].includes(method)) {
      return groupedImpute(table, fields, method, indicators, groupIndex, minGroup);
    }
    const numeric = method === "mean" || method === "median";
    const profile = numeric ? null : Core.profileTable(table);
    const useNumber = index => numeric || profile.columns[index].type === "number";
    const tests = new Map(fields.map(index => [index, useNumber(index) ? value => toNumber(value) === null : blank]));
    if (method === "drop") {
      const rows = table.rows.filter(row => fields.every(index => !tests.get(index)(row[index])));
      return { table: { columns: table.columns.slice(), rows }, evidence: report("删除缺失行", [
        "所选字段中任一字段缺失即移除该行。",
        "移除 " + (table.rows.length - rows.length) + " 条记录。",
      ]) };
    }
    if (method === "constant" && blank(value)) throw new Error("请输入填充常量。");
    const transforms = new Map();
    const details = [];
    for (const index of fields) {
      const values = numeric ? numericValues(table.rows, index) : null;
      let replacement;
      if (method === "median") replacement = quantile(sorted(values), 0.5);
      if (method === "mean") replacement = average(values);
      if (method === "mode") {
        const numberMode = useNumber(index);
        const population = numberMode ? numericValues(table.rows, index) : table.rows.map(row => row[index]);
        const ordered = [...counts(population)].sort((a, b) => b[1] - a[1]);
        replacement = numberMode ? toNumber(ordered[0]?.[0]) : ordered[0]?.[0] ?? null;
      }
      if (method === "constant") {
        replacement = profile.columns[index].type === "number" ? toNumber(value) : value;
        if (replacement === null) throw new Error("字段「" + table.columns[index] + "」需要数值常量。");
      }
      let missing = 0;
      transforms.set(index, current => {
        if (!tests.get(index)(current)) return current;
        missing++;
        return replacement ?? current ?? null;
      });
      details.push(() => [table.columns[index], replacement, missing, replacement == null ? 0 : missing]);
    }
    const output = editFields(table, transforms);
    const notes = ["按字段从当前输入估计填充值。缺少可用观测的字段保留缺失。"];
    if (indicators) {
      const used = new Set(table.columns);
      for (const index of fields) {
        output.columns.push(uniqueColumn(used, table.columns[index] + "__缺失"));
        output.rows.forEach((row, rowIndex) => row.push(Number(tests.get(index)(table.rows[rowIndex][index]))));
      }
      notes.push("缺失标记保留填充前的判定，1 表示原值被判为缺失。");
    }
    return { table: output, evidence: report("缺失值填充", notes,
      [], [detail(["字段", "填充值", "处理前缺失", "已填补"], details.map(row => row()))]) };
  }

  function scale(table, { columns, method = "zscore" }) {
    const fields = chosenFields(table, columns);
    const fits = fields.map(index => Core.prepareSeries(table, { valueIndex: index, scaling: method }));
    const output = { columns: table.columns.slice(), rows: table.rows.map(row => row.slice()) };
    fields.forEach((index, offset) => fits[offset].points.forEach(point => { output.rows[point.row][index] = point.value; }));
    const title = scaleMethods.find(([name]) => name === method)?.[1] ?? "数值缩放";
    return { table: output, evidence: report(title, ["按各字段的有效数值拟合位置和尺度，缺失值保持为空。"],
      ["训练与评估分开时，请用训练数据拟合缩放参数。"],
      [detail(["字段", "有效数值", "中心", "尺度"], fits.map((data, offset) => [
        table.columns[fields[offset]], data.points.length - data.missingCount, data.fit.center, data.fit.scale,
      ]))]) };
  }

  function encode(table, { columns, method = "onehot" }) {
    const fields = chosenFields(table, columns);
    const groups = new Map(fields.map(index => [index, counts(table.rows.map(row => row[index]))]));
    const used = new Set(table.columns);
    const headers = [];
    const projections = [];
    const mapping = [];
    table.columns.forEach((column, index) => {
      const categories = groups.get(index);
      if (!categories || !categories.size) {
        headers.push(column);
        projections.push(row => row[index]);
        return;
      }
      if (method === "onehot") {
        if (categories.size > 64) throw new Error("字段「" + column + "」超过 64 个类别，请改用频数编码。");
        for (const [value, count] of categories) {
          const name = uniqueColumn(used, column + " · " + value);
          headers.push(name);
          projections.push(row => !blank(row[index]) && String(row[index]) === value ? 1 : 0);
          mapping.push([column, value, name, count]);
        }
      } else {
        const code = new Map();
        for (const [value, count] of categories) {
          const encoded = method === "frequency" ? count : code.size;
          code.set(value, encoded);
          mapping.push([column, value, encoded, count]);
        }
        headers.push(column);
        projections.push(row => blank(row[index]) ? null : code.get(String(row[index])));
      }
    });
    if (method === "onehot" && headers.length * table.rows.length > 6000000) {
      throw new Error("独热编码的结果体积较大，请减少所选字段或使用频数编码。");
    }
    const labels = {
      onehot: "独热编码将各类别展开为 0/1 字段。空白类别对应全 0。",
      ordinal: "按照类别首次出现的先后从 0 编号。编号仅用于识别类别。",
      frequency: "将类别值替换成它在当前输入中的出现次数。",
    };
    const mapTable = extra("类别映射", ["源字段", "类别", "编码或结果字段", "出现次数"], mapping);
    return { table: { columns: headers, rows: table.rows.map(row => projections.map(project => project(row))) },
      extras: [mapTable], evidence: report("类别编码", [labels[method]], [],
        [detail(mapTable.table.columns, mapping)]) };
  }

  function iqrLimits(values, factor) {
    if (!values.length) return null;
    const unit = magnitude(values);
    const ordered = sorted(values.map(value => value / unit));
    const q1 = quantile(ordered, 0.25);
    const q3 = quantile(ordered, 0.75);
    const margin = factor * (q3 - q1);
    return [Math.max(-Number.MAX_VALUE, (q1 - margin) * unit), Math.min(Number.MAX_VALUE, (q3 + margin) * unit)];
  }

  function outlierFactor(value) {
    const number = toNumber(value);
    if (number === null || number <= 0 || number > 100) throw new Error("IQR 倍数需大于 0 且不超过 100。");
    return number;
  }

  function beyond(value, limits) {
    return limits !== null && value !== null && (value < limits[0] || value > limits[1]);
  }

  function madLimits(values, multiplier) {
    if (!values.length) return null;
    const unit = magnitude(values);
    const observations = values.map(v => v / unit);
    const center = quantile(sorted(observations), .5);
    const mad = quantile(sorted(observations.map(v => Math.abs(v - center))), .5);
    if (!mad) return null;
    const margin = multiplier * 1.4826 * mad;
    return [Math.max(-Number.MAX_VALUE, (center - margin) * unit), Math.min(Number.MAX_VALUE, (center + margin) * unit)];
  }

  function outliers(table, { columns, method = "mark", rule = "iqr", factor = rule === "mad" ? 3 : 1.5 }) {
    const fields = chosenFields(table, columns);
    if (!["iqr", "mad"].includes(rule)) throw new Error("请在四分位距和中位绝对偏差中选择一种异常判定规则。");
    if (rule === "mad" && !(toNumber(factor) > 0 && toNumber(factor) <= 100)) throw new Error("MAD 倍数应大于 0 且不超过 100。");
    const multiplier = outlierFactor(factor);
    const estimate = rule === "mad" ? madLimits : iqrLimits;
    const stats = fields.map(index => ({ index, limits: estimate(numericValues(table.rows, index), multiplier), count: 0 }));
    const headers = table.columns.slice();
    const used = new Set(headers);
    if (method === "mark") headers.push(...fields.map(index => uniqueColumn(used, table.columns[index] + " · 异常")));
    const rows = [];
    for (const row of table.rows) {
      const copy = row.slice();
      let flagged = false;
      for (const stat of stats) {
        const value = toNumber(row[stat.index]);
        const unusual = beyond(value, stat.limits);
        if (method === "mark") copy.push(rule === "mad" && (!stat.limits || value === null) ? null : Number(unusual));
        if (!unusual) continue;
        flagged = true;
        stat.count++;
        if (method === "mask") copy[stat.index] = null;
        if (method === "clip") copy[stat.index] = Math.max(stat.limits[0], Math.min(stat.limits[1], value));
      }
      if (method !== "drop" || !flagged) rows.push(copy);
    }
    const name = outlierMethods.find(([key]) => key === method)?.[1] ?? "异常检测";
    const limit = rule === "mad" ? "中位数 ± " + multiplier + " × 1.4826 × MAD" :
      "Q1 − " + multiplier + " × IQR 和 Q3 + " + multiplier + " × IQR";
    const skipped = stats.filter(stat => !stat.limits).map(stat => table.columns[stat.index]);
    return { table: { columns: headers, rows }, evidence: report(rule.toUpperCase() + " 异常值处理", [
      "以 " + limit + " 为边界，越界时执行「" + name + "」。",
      ...(skipped.length ? ["未判定「" + skipped.join("、") + "」，缺少有效值" + (rule === "mad" ? "或 MAD 为零" : "") + "。"] : []),
    ], ["复查上下界附近的样本，再决定是否替换或移除。"], [detail(["字段", "下界", "上界", "异常数"], stats.map(stat => [
      table.columns[stat.index], stat.limits?.[0] ?? null, stat.limits?.[1] ?? null, stat.count,
    ]))]) };
  }

  function paired(rows, xIndex, yIndex) {
    const x = [];
    const y = [];
    for (const row of rows) {
      const left = toNumber(row[xIndex]);
      const right = toNumber(row[yIndex]);
      if (left !== null && right !== null) {
        x.push(left);
        y.push(right);
      }
    }
    return [x, y];
  }

  function ranks(values) {
    const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
    const result = new Array(values.length);
    for (let start = 0; start < order.length;) {
      let end = start + 1;
      while (end < order.length && order[end].value === order[start].value) end++;
      const rank = (start + end + 1) / 2;
      for (let index = start; index < end; index++) result[order[index].index] = rank;
      start = end;
    }
    return result;
  }

  function pearson(x, y) {
    if (x.length < 2) return null;
    const xUnit = magnitude(x);
    const yUnit = magnitude(y);
    const xMean = average(x) / xUnit;
    const yMean = average(y) / yUnit;
    let varianceX = 0;
    let varianceY = 0;
    let covariance = 0;
    let variedX = false;
    let variedY = false;
    for (let index = 0; index < x.length; index++) {
      const dx = x[index] / xUnit - xMean;
      const dy = y[index] / yUnit - yMean;
      varianceX += dx * dx;
      varianceY += dy * dy;
      covariance += dx * dy;
      variedX ||= x[index] !== x[0];
      variedY ||= y[index] !== y[0];
    }
    if (!variedX || !variedY || !varianceX || !varianceY) return null;
    return Math.max(-1, Math.min(1, covariance / Math.sqrt(varianceX) / Math.sqrt(varianceY)));
  }

  function correlation(table, { columns, method = "pearson" }) {
    const fields = chosenFields(table, columns, 2, 24);
    const names = fields.map(index => table.columns[index]);
    const matrix = fields.map(() => fields.map(() => null));
    const sampleCounts = fields.map(() => fields.map(() => 0));
    fields.forEach((x, row) => {
      for (let col = 0; col <= row; col++) {
        const [left, right] = paired(table.rows, x, fields[col]);
        const value = method === "spearman" ? pearson(ranks(left), ranks(right)) : pearson(left, right);
        matrix[row][col] = matrix[col][row] = value;
        sampleCounts[row][col] = sampleCounts[col][row] = left.length;
      }
    });
    const title = method === "spearman" ? "Spearman 秩相关" : "Pearson 相关";
    const headers = [uniqueColumn(new Set(names), "字段"), ...names];
    const rows = matrix.map((row, index) => [names[index], ...row]);
    const countTable = extra("配对有效样本数", headers, sampleCounts.map((row, index) => [names[index], ...row]));
    return { table: { columns: headers, rows }, extras: [countTable], evidence: report(title + "矩阵", [
      "按列对使用双方均有效的样本。常量字段或有效配对不足时留空。",
      method === "spearman" ? "并列值使用平均名次。" : "系数衡量两个数值字段的线性关联。",
    ], [], [detail(countTable.table.columns, countTable.table.rows)], [
      { title, type: "heatmap", labels: names, matrix },
    ]) };
  }

  function randomStream(seed) {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state + 0.5) / 4294967296;
    };
  }

  function smoteRows(table, groups, features, target, targetCount, k, random) {
    const vectors = new Map();
    const valid = [...groups.values()].flat();
    for (const index of valid) {
      const vector = features.map(field => toNumber(table.rows[index][field]));
      if (vector.includes(null)) throw new Error("SMOTE 需要所选特征都有有效数值，请先转换类型并补全缺失。");
      vectors.set(index, vector);
    }
    const units = features.map((_, index) => magnitude(valid.map(row => vectors.get(row)[index])));
    const fits = features.map((_, index) => {
      const values = valid.map(row => vectors.get(row)[index] / units[index]);
      return { center: average(values), scale: deviation(values) || 1 };
    });
    const distances = new Map(valid.map(row => [row, vectors.get(row).map((value, index) =>
      (value / units[index] - fits[index].center) / fits[index].scale)]));
    const output = [];
    for (const [label, group] of groups) {
      if (group.length === targetCount) continue;
      if (group.length < 2) throw new Error("类别「" + label + "」至少需要 2 条有效记录才能做 SMOTE。");
      const width = Math.min(k, group.length - 1);
      const nearby = new Map();
      for (let added = group.length; added < targetCount; added++) {
        const source = group[Math.floor(random() * group.length)];
        let neighbors = nearby.get(source);
        if (!neighbors) {
          const vector = distances.get(source);
          neighbors = group.filter(row => row !== source).map(row => {
            const other = distances.get(row);
            const d = vector.reduce((sum, value, index) => sum + (value - other[index]) ** 2, 0);
            return { row, d };
          }).sort((a, b) => a.d - b.d || a.row - b.row).slice(0, width);
          nearby.set(source, neighbors);
        }
        const neighbor = neighbors[Math.floor(random() * neighbors.length)].row;
        const values = vectors.get(source);
        const other = vectors.get(neighbor);
        const fraction = random();
        const row = table.columns.map(() => null);
        row[target] = table.rows[source][target];
        features.forEach((field, index) => { row[field] = interpolate(values[index], other[index], fraction); });
        output.push(row);
      }
    }
    return output;
  }

  function balance(table, { target, method = "weights", columns, neighbors = 5, seed = 2026 }) {
    chosenFields(table, [target]);
    const groups = new Map();
    table.rows.forEach((row, index) => {
      if (blank(row[target])) return;
      const label = String(row[target]);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(index);
    });
    if (groups.size < 2) throw new Error("所选标签至少需要两个非空类别。");
    const groupSizes = [...groups.values()].map(group => group.length);
    const total = groupSizes.reduce((sum, count) => sum + count, 0);
    const min = groupSizes.reduce((result, count) => Math.min(result, count), Infinity);
    const max = groupSizes.reduce((result, count) => Math.max(result, count), 0);
    const weight = label => total / (groups.size * groups.get(label).length);
    const goal = method === "under" ? min : max;
    if ((method === "over" || method === "smote") && goal * groups.size > 150000) {
      throw new Error("重采样后将超过 150,000 行，请使用类别权重或欠采样。");
    }
    const headers = table.columns.slice();
    const used = new Set(headers);
    const random = randomStream(positiveInteger(seed, 0, 4294967295, "随机种子"));
    let rows;
    if (method === "weights") {
      headers.push(uniqueColumn(used, "类别权重"));
      rows = table.rows.map(row => [...row, blank(row[target]) ? null : weight(String(row[target]))]);
    } else if (method === "under") {
      const kept = new Set();
      for (const group of groups.values()) {
        const order = group.slice();
        for (let index = 0; index < goal; index++) {
          const pick = index + Math.floor(random() * (order.length - index));
          [order[index], order[pick]] = [order[pick], order[index]];
          kept.add(order[index]);
        }
      }
      rows = table.rows.filter((_, index) => kept.has(index));
    } else {
      headers.push(uniqueColumn(used, "重采样标记"));
      rows = table.rows.filter(row => !blank(row[target])).map(row => [...row, "原始"]);
      if (method === "over") {
        for (const group of groups.values()) {
          for (let index = group.length; index < goal; index++) {
            rows.push([...table.rows[group[Math.floor(random() * group.length)]], "重复"]);
          }
        }
      } else {
        const features = chosenFields(table, (columns ?? []).filter(index => index !== target), 1, 24);
        const k = positiveInteger(neighbors, 1, 30, "近邻数");
        const comparisons = groupSizes.reduce((sum, size) =>
          sum + Math.min(goal - size, size) * size * features.length, 0);
        if (comparisons > 5000000) throw new Error("此数据的近邻计算量较大，请减少所选特征或改用类别权重。");
        for (const row of smoteRows(table, groups, features, target, goal, k, random)) rows.push([...row, "合成"]);
      }
    }
    const labels = [...groups.keys()];
    const after = groupSizes.map(size => method === "weights" ? size : goal);
    const title = balanceMethods.find(([name]) => name === method)?.[1] ?? "类别平衡";
    const notes = {
      under: "从各类别抽取到最小类别样本数，保留入选记录的原始顺序。",
      over: "在各类别内有放回抽样，补至最大类别样本数。",
      weights: "权重为有效样本数 ÷（类别数 × 该类别样本数），有效样本的平均权重为 1。",
      smote: "采用标准差缩放后的数值特征寻找同类近邻，沿两样本连线插值。合成记录的其他字段留空。",
    };
    return { table: { columns: headers, rows }, evidence: report(title, [
      notes[method], "共有 " + (table.rows.length - total) + " 条空标签记录。" +
        (method === "weights" ? "保留这些记录并将权重置空。" : "从重采样输入中排除这些记录。"),
    ], ["分类评估中，在划分数据后仅对训练集重采样或计算权重。"],
    [detail(["类别", "处理前", "处理后", "类别权重"], labels.map((label, index) => [
      label, groupSizes[index], after[index], method === "weights" ? weight(label) : null,
    ]))], [
      bar("类别频数 · 处理前", labels, groupSizes),
      bar("类别频数 · 处理后", labels, after),
    ]) };
  }

  function discretize(table, { columns, method = "width", bins = 5 }) {
    const fields = chosenFields(table, columns);
    const binCount = positiveInteger(bins, 2, 100, "分箱数");
    const transforms = new Map();
    const summarize = [];
    for (const index of fields) {
      const data = sorted(numericValues(table.rows, index));
      if (!data.length) {
        transforms.set(index, () => null);
        continue;
      }
      const minimum = data[0];
      const maximum = data[data.length - 1];
      const cuts = [];
      for (let part = 1; part < binCount; part++) {
        const cut = method === "frequency" ? quantile(data, part / binCount) : interpolate(minimum, maximum, part / binCount);
        if (cut < maximum && cut !== cuts.at(-1)) cuts.push(cut);
      }
      const populations = new Array(cuts.length + 1).fill(0);
      transforms.set(index, raw => {
        const value = toNumber(raw);
        if (value === null) return null;
        const cut = cuts.findIndex(edge => value <= edge);
        const bin = cut === -1 ? cuts.length : cut;
        populations[bin]++;
        return "箱 " + (bin + 1);
      });
      summarize.push(() => populations.map((count, bin) => [
        table.columns[index], "箱 " + (bin + 1), bin ? cuts[bin - 1] : minimum, cuts[bin] ?? maximum, count,
      ]));
    }
    const output = editFields(table, transforms);
    const rows = summarize.flatMap(summary => summary());
    const thresholds = extra("分箱边界", ["字段", "箱", "下界", "上界", "行数"], rows);
    return { table: output, extras: [thresholds], evidence: report(method === "width" ? "等宽分箱" : "等频分箱", [
      method === "width" ? "在各字段有效数值的最小值和最大值之间等距切分。" :
        "按样本分位点切分，重合边界合并，同值观测落入同一箱。",
      "每箱包含上界，首箱也包含下界。空白及无法转为数值的观测写为空。",
    ], [], [detail(thresholds.table.columns, rows)]) };
  }

  function eigenvectors(matrix) {
    const size = matrix.length;
    const vectors = matrix.map((row, index) => row.map((_, col) => Number(index === col)));
    const tolerance = Math.max(...matrix.map((row, index) => Math.abs(row[index]))) * 1e-13;
    for (let sweep = 0; sweep < 50; sweep++) {
      let changed = false;
      for (let p = 0; p < size - 1; p++) {
        for (let q = p + 1; q < size; q++) {
          const cross = matrix[p][q];
          if (Math.abs(cross) <= tolerance) continue;
          changed = true;
          const a = matrix[p][p];
          const b = matrix[q][q];
          const angle = 0.5 * Math.atan2(2 * cross, b - a);
          const s = Math.sin(angle);
          const c = Math.cos(angle);
          matrix[p][p] = c * c * a - 2 * s * c * cross + s * s * b;
          matrix[q][q] = s * s * a + 2 * s * c * cross + c * c * b;
          matrix[p][q] = matrix[q][p] = 0;
          for (let row = 0; row < size; row++) {
            if (row !== p && row !== q) {
              const left = matrix[row][p];
              const right = matrix[row][q];
              matrix[row][p] = matrix[p][row] = c * left - s * right;
              matrix[row][q] = matrix[q][row] = s * left + c * right;
            }
            const vp = vectors[row][p];
            const vq = vectors[row][q];
            vectors[row][p] = c * vp - s * vq;
            vectors[row][q] = s * vp + c * vq;
          }
        }
      }
      if (!changed) break;
    }
    return matrix.map((row, index) => {
      const vector = vectors.map(target => target[index]);
      const anchor = vector.reduce((max, value) => Math.abs(value) > Math.abs(max) + 1e-15 ? value : max, 0);
      return { variance: Math.max(0, row[index]), vector: anchor < 0 ? vector.map(value => -value) : vector };
    }).sort((left, right) => right.variance - left.variance);
  }

  function pca(table, { columns, components = 2, standardized = true }) {
    const fields = chosenFields(table, columns, 2, 24);
    const selected = new Set(fields);
    const count = positiveInteger(components, 1, fields.length, "主成分数");
    const data = table.rows.map(row => {
      const vector = fields.map(index => toNumber(row[index]));
      return vector.includes(null) ? null : vector;
    });
    const complete = data.filter(Boolean);
    if (complete.length < 2) throw new Error("主成分分析至少需要 2 行所选字段均有效的数值。");
    const vectors = fields.map((_, index) => complete.map(row => row[index]));
    const sizes = vectors.map(vector => magnitude(vector, 0));
    const commonUnit = Math.max(...sizes) || 1;
    const fits = vectors.map((vector, index) => {
      const unit = standardized ? sizes[index] || 1 : commonUnit;
      const scaled = vector.map(value => value / unit);
      return { unit, center: average(scaled), scale: standardized ? deviation(scaled) || 1 : 1 };
    });
    const center = vector => vector.map((value, index) => {
      const fit = fits[index];
      return (value / fit.unit - fit.center) / fit.scale;
    });
    const cov = fields.map(() => fields.map(() => 0));
    for (const row of complete) {
      const vector = center(row);
      for (let x = 0; x < fields.length; x++) {
        for (let y = 0; y <= x; y++) cov[x][y] += vector[x] * vector[y] / (complete.length - 1);
      }
    }
    for (let x = 0; x < fields.length; x++) {
      for (let y = 0; y < x; y++) cov[y][x] = cov[x][y];
    }
    const allComponents = eigenvectors(cov);
    const total = allComponents.reduce((sum, component) => sum + component.variance, 0);
    if (!total) throw new Error("所选字段的完整观测没有可解释方差。");
    const others = table.columns.map((_, index) => index).filter(index => !selected.has(index));
    const names = others.map(index => table.columns[index]);
    const used = new Set(names);
    const pc = allComponents.slice(0, count);
    const labels = pc.map((_, index) => uniqueColumn(used, "PC" + (index + 1)));
    const headers = [...names, ...labels];
    const rows = table.rows.map((row, input) => {
      const values = data[input] === null ? null : center(data[input]);
      return [...others.map(index => row[index]), ...pc.map(component => {
        if (values === null) return null;
        const unit = standardized ? 1 : commonUnit;
        const score = component.vector.reduce((sum, loading, index) => sum + loading * values[index], 0) * unit;
        if (!Number.isFinite(score)) throw new Error("主成分分数超出可表示的数值范围，请先缩放。");
        return score;
      })];
    });
    const percentage = pc.map(component => 100 * component.variance / total);
    let cumulative = 0;
    const variance = extra("主成分方差贡献", ["主成分", "解释方差（%）", "累计（%）"],
      labels.map((label, index) => [label, percentage[index], cumulative += percentage[index]]));
    const loadings = extra("主成分系数", ["字段", ...labels], fields.map((field, index) =>
      [table.columns[field], ...pc.map(component => component.vector[index])]));
    return { table: { columns: headers, rows }, extras: [variance, loadings], evidence: report("主成分分析（PCA）", [
      "基于 " + complete.length + " 行完整样本拟合" + (standardized ? "标准化后的" : "原量纲的") + "协方差矩阵。",
      "保留 " + count + " 个主成分，累计解释方差 " + display(cumulative) + "%。缺失行保留，主成分分数留空。",
    ], [], [detail(variance.table.columns, variance.table.rows), detail(loadings.table.columns, loadings.table.rows)],
    [bar("解释方差（%）", labels, percentage)]) };
  }

  function correlationRatio(rows, index, target) {
    const groups = new Map();
    for (const row of rows) {
      const value = toNumber(row[index]);
      if (value === null || blank(row[target])) continue;
      const label = String(row[target]);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(value);
    }
    const joined = [...groups.values()].flat();
    if (groups.size < 2 || joined.every(value => value === joined[0])) return null;
    const unit = magnitude(joined);
    const overall = average(joined) / unit;
    const total = joined.reduce((sum, value) => sum + (value / unit - overall) ** 2, 0);
    const between = [...groups.values()].reduce((sum, group) =>
      sum + group.length * (average(group) / unit - overall) ** 2, 0);
    return total > 0 ? Math.max(0, Math.min(1, between / total)) : null;
  }

  function select(table, { columns, method = "variance", target, keep = 3, threshold = 0.9 }) {
    const useTarget = method === "pearson" || method === "anova";
    if (useTarget) chosenFields(table, [target]);
    const fields = chosenFields(table, useTarget ? (columns ?? []).filter(index => index !== target) : columns,
      1, method === "redundancy" ? 24 : Infinity);
    const fieldSet = new Set(fields);
    const scoreField = index => {
      if (method === "pearson") {
        const value = pearson(...paired(table.rows, index, target));
        return value === null ? null : Math.abs(value);
      }
      if (method === "anova") return correlationRatio(table.rows, index, target);
      return deviation(numericValues(table.rows, index));
    };
    const ranking = fields.map(index => ({ index, score: scoreField(index) })).sort((left, right) =>
      (right.score ?? -1) - (left.score ?? -1) || left.index - right.index);
    const valid = ranking.filter(item => item.score !== null);
    if (!valid.length) throw new Error("所选字段中没有足够的有效数据用于计算特征评分。");
    const retained = new Set();
    if (method === "redundancy") {
      const limit = toNumber(threshold);
      if (limit === null || limit <= 0 || limit > 1) throw new Error("相关阈值需大于 0 且不超过 1。");
      for (const candidate of valid) {
        const duplicate = [...retained].some(index => {
          const association = pearson(...paired(table.rows, candidate.index, index));
          return association !== null && Math.abs(association) >= limit;
        });
        if (!duplicate) retained.add(candidate.index);
      }
    } else {
      const maximum = positiveInteger(keep, 1, fields.length, "保留字段数");
      valid.slice(0, maximum).forEach(item => retained.add(item.index));
    }
    const indices = table.columns.map((_, index) => index).filter(index => !fieldSet.has(index) || retained.has(index));
    const label = {
      variance: "按字段标准差从大到小排序。评分与字段量纲有关。",
      pearson: "按各候选字段与数值目标的 Pearson 相关绝对值排序。",
      anova: "按类别目标解释的方差比例 η² 排序。使用字段和标签均有效的样本。",
      redundancy: "优先保留标准差较大的字段，剔除与已保留字段的绝对 Pearson 相关达到 " + threshold + " 的候选字段。",
    };
    const scores = extra("特征评分", ["候选字段", method === "variance" || method === "redundancy" ? "标准差" : "评分", "保留"],
      ranking.map(item => [table.columns[item.index], item.score, retained.has(item.index) ? "是" : "否"]));
    return { table: { columns: indices.map(index => table.columns[index]), rows: table.rows.map(row => indices.map(index => row[index])) },
      extras: [scores], evidence: report("特征选择", [label[method], "在 " + fields.length + " 个候选字段中保留 " + retained.size + " 个。"],
        useTarget ? ["使用标签的特征选择应在训练数据上拟合。"] : [],
        [detail(scores.table.columns, scores.table.rows)]) };
  }

  const tableOperations = Object.freeze({
    coerce, dedupe, validate, impute, scale, encode, outliers, correlation, balance, discretize, pca, select, geography: standardizeLocations,
  });

  const operationHelp = {
    geography: "选城市或省份列，生成标准地名和核验状态。城市同名时，请同时选省份列。城市坐标仅代表所在城市。",
    coerce: "先确认计量单位。转换失败的非空值会变为空值，请根据变更清单核对原始写法。",
    validate: "先用「只核查」定位不符合规则的行。必填检查关注空白，唯一性可用于核对业务主键。",
    impute: "中位数对极端值较稳健，众数适合类别。保留缺失标记可区分实测和填补。用于预测时，只用训练样本估计填充值。",
    dedupe: "逐字段比较整行内容，只保留首次出现。相同订单号的两次不同结算仍会保留。",
    scale: "不同单位的特征参与距离计算前可统一尺度。极端值较多时可试稳健缩放。请在训练集确定缩放参数。",
    encode: "无序类别可先试独热编码。整数编码会引入顺序，高基数列可能产生大量新字段。",
    outliers: "按四分位距筛选极端值。先添加标记，核对异常是记录错误还是真实峰值，再决定是否缩尾。",
    correlation: "至少选两个数值字段。Pearson 检查线性关系，Spearman 检查单调关系。相关性无法证明因果关系。",
    balance: "先分出测试集，仅调整训练集。对照原始类别占比、少数类召回率和误报，避免只看准确率。",
    discretize: "等宽分箱便于解释绝对范围，等频分箱使每组样本量更接近。分箱后会损失箱内差异。",
    pca: "主成分是原特征的线性组合。先处理量纲差异，再检查累计解释方差和各字段载荷。",
    select: "先移除事后才知道的字段。排序和筛选应在训练集完成，再在独立样本检查效果。"
  };

  function changeAudit(input, output, config, evidence) {
    const common = input.columns.every((name, i) => output.columns[i] === name);
    const sameRows = input.rows.length === output.rows.length;
    const positional = common && sameRows && ["coerce", "impute", "scale", "validate", "outliers", "discretize", "geography"].includes(config.operation);
    const audit = { positional, changedRows: 0, changedCells: 0, examples: [],
      added: common ? output.columns.length - input.columns.length : 0,
      removedRows: Math.max(0, input.rows.length - output.rows.length) };
    if (!positional) {
      evidence.findings.push("此操作可能改变行的对应关系或输出字段结构。只对照输入与输出规模，不按相同行号推断单元格变化。");
      return audit;
    }
    const fields = [...new Set(config.columns ?? [])].map(index => ({ index, count: 0, empty: 0, present: 0, examples: [] }));
    const numeric = config.operation === "impute" && ["median", "mean"].includes(config.method ?? "median");
    for (let i = 0; i < input.rows.length; i++) {
      let changed = false;
      for (const field of fields) {
        const before = input.rows[i][field.index], after = output.rows[i][field.index];
        if (before === after || (blank(before) && blank(after))) continue;
        const wasMissing = config.operation === "impute" || blank(before);
        const nowMissing = blank(after);
        if (wasMissing && !nowMissing) field.present++;
        if (!wasMissing && nowMissing) field.empty++;
        field.count++;
        audit.changedCells++;
        changed = true;
        if (field.examples.length < 5) field.examples.push(i + 1);
        if (audit.examples.length < 12) audit.examples.push([i + 1, input.columns[field.index], before, after,
          wasMissing ? "补入有效值" : nowMissing ? "转为空值" : String(before) === String(after) ? "类型转换" : "值改变"]);
      }
      if (changed) audit.changedRows++;
    }
    const summary = "本次输入中 " + audit.changedRows + " / " + input.rows.length + " 行发生变化，原有字段共改动 " +
      audit.changedCells + " 个单元格（含类型转换），新增 " + audit.added + " 列。";
    evidence.findings.push(summary);
    if (fields.length) evidence.tables.push(detail(["字段", "变更数", "补入有效值", "转为空值", "本次输入行号（前 5 条）"],
      fields.map(field => [input.columns[field.index], field.count, field.present, field.empty, field.examples.join("、") || "—"]),
      "变更核对 · 行号从 1 开始，不含表头"));
    const lost = fields.reduce((sum, f) => sum + f.empty, 0);
    if (lost) evidence.suggestions.push("有 " + lost + " 个非空值在本步转为空值。请按所列输入行号核对格式和范围，确认可接受后再用于下一步。");
    if (numeric && audit.changedRows) {
      const distributions = fields.filter(f => f.present).map(({ index }) => {
        const before = numericValues(input.rows, index), after = numericValues(output.rows, index);
        return [input.columns[index], before.length, after.length, average(before), average(after), deviation(before), deviation(after)];
      });
      if (distributions.length) {
        evidence.tables.push(detail(["字段", "原有效数", "现有效数", "原均值", "现均值", "原标准差", "现标准差"],
          distributions, "插补前后分布复核 · 仅统计有效数值，标准差按总体计算"));
        const largest = distributions.reduce((a, b) => (b[2] - b[1] > a[2] - a[1] ? b : a));
        evidence.assessments = [{ level: "review", title: "核对插补对分布的影响",
          evidence: "「" + largest[0] + "」有效数从 " + largest[1] + " 增至 " + largest[2] + "，均值从 " +
            display(largest[3]) + " 变为 " + display(largest[4]) + "，总体标准差从 " + display(largest[5]) + " 变为 " + display(largest[6]) + "。",
          impact: "插补能增加可计算的记录数，但估计值没有独立的实测信息。分布变窄可能低估波动。",
          possible: "集中填入同一个" + (config.method === "mean" ? "均值" : "中位数") + "会改变数值的重复频率和分布。",
          action: "保留原值与缺失标记，按采集批次比较插补比例。建模时应只用训练数据估计填充值。",
          check: "遮蔽一批已知值，在同一组可评分样本上比较均值和中位数的绝对误差，按组检查偏差。" }];
      }
    } else if (config.operation === "impute" && audit.changedRows) {
      evidence.suggestions.push("插补值来自本次配置，不能当作新增实测。可暂时遮蔽一组已知值，用绝对误差或类别命中率复核。");
    }
    return audit;
  }

  function runTable(raw, config = {}) {
    const table = normalizeTable(raw);
    if (!Object.hasOwn(tableOperations, config.operation)) throw new Error("请选择处理操作。");
    if (config.method && methods[config.operation] && !methods[config.operation].some(([method]) => method === config.method)) {
      throw new Error("请选择有效的处理方法。");
    }
    const result = tableOperations[config.operation](table, config);
    result.evidence.findings.unshift("输入 " + table.rows.length + " 行 × " + table.columns.length +
      " 列，输出 " + result.table.rows.length + " 行 × " + result.table.columns.length + " 列。");
    const audit = changeAudit(table, result.table, config, result.evidence);
    return { extras: [], ...result, config, audit };
  }

  function timeAggregate(group, method) {
    const known = group.filter(event => event.raw !== null);
    const values = known.map(event => event.raw);
    const representative = method === "last" ? (known.at(-1) ?? group.at(-1)) : (known[0] ?? group[0]);
    let value = representative?.raw ?? null;
    if (values.length) {
      if (method === "min") value = values.reduce((a, b) => Math.min(a, b), Infinity);
      if (method === "max") value = values.reduce((a, b) => Math.max(a, b), -Infinity);
      if (method === "sum") value = average(values) * values.length;
      if (method === "mean") value = average(values);
      if (method === "median") value = quantile(sorted(values), 0.5);
    }
    if (value !== null && !Number.isFinite(value)) throw new Error("读数求和超出可表示的数值范围。");
    return {
      raw: value,
      row: representative?.row ?? null,
      count: group.reduce((total, event) => total + event.count, 0),
    };
  }

  function timeGaps(times, timeOrigin, multiplier) {
    const steps = times.slice(1).map((time, index) => time - times[index]);
    const typical = quantile(sorted(steps), 0.5);
    const tolerance = Math.max((typical ?? 0) * 0.001, Math.abs(timeOrigin ?? 0) * 4 * Number.EPSILON);
    const gaps = [];
    let irregular = 0;
    steps.forEach((step, index) => {
      if (Math.abs(step - typical) > tolerance) irregular++;
      if (step > typical * multiplier + tolerance) gaps.push([times[index], times[index + 1], step]);
    });
    return { typical, irregular, gaps };
  }

  function resample(events, interval, method, timeOrigin, anchor, previewOnly) {
    if (!interval || !events.length) return events;
    const floatingTolerance = Math.max(0, 4 * Number.EPSILON * Math.abs(timeOrigin));
    if (interval <= floatingTolerance) throw new Error("采样间隔小于源时间的数值精度，请使用更大的间隔。");
    const gridIndex = time => {
      const ratio = time / interval;
      const rounded = Math.round(ratio);
      const tolerance = Math.max(8 * Number.EPSILON * Math.abs(ratio), floatingTolerance / interval);
      return Math.abs(ratio - rounded) <= tolerance ? rounded : Math.floor(ratio);
    };
    const offset = anchor === "zero" ? timeOrigin - gridIndex(timeOrigin) * interval : 0;
    const slot = time => Math.max(0, gridIndex(time + offset));
    const length = 1 + slot(events.at(-1).time);
    if (length > 100000) throw new Error("此间隔将产生超过 100,000 个对齐点，请增大采样间隔。");
    if (previewOnly && length > 20000) throw new Error("重采样后点数较多，将在运行时计算推荐方式和依据。");
    const bins = new Map();
    for (const event of events) {
      const index = slot(event.time);
      if (!bins.has(index)) bins.set(index, []);
      bins.get(index).push(event);
    }
    return Array.from({ length }, (_, index) => ({
      time: index * interval - offset,
      ...timeAggregate(bins.get(index) ?? [], method),
    }));
  }

  function summarizeWindows(points, size, step) {
    const windowCount = Math.max(0, Math.floor((points.length - size) / step) + 1);
    if (windowCount * size > 12000000) throw new Error("窗口计算量较大，请增大滑动步长或减少窗口点数。");
    const windows = [];
    for (let start = 0; start + size <= points.length; start += step) {
      const end = start + size - 1;
      const readings = [];
      for (let index = start; index <= end; index++) {
        if (points[index].value !== null) readings.push(points[index].value);
      }
      const stats = readings.length ? [
        average(readings), deviation(readings),
        readings.reduce((found, value) => Math.min(found, value), Infinity),
        readings.reduce((found, value) => Math.max(found, value), -Infinity),
      ] : [null, null, null, null];
      windows.push([points[start].time, points[end].time, readings.length, ...stats, readings.length / size]);
    }
    return extra("滑动窗口特征", ["窗口起点（相对秒）", "窗口终点（相对秒）", "有效点数", "均值", "标准差", "最小值", "最大值", "有效比例"], windows);
  }

  function boundedTimeFills(table, method, maximum, timeOrigin) {
    const { points } = Core.prepareSeries(table, { timeIndex: 0, valueIndex: 1, imputation: method });
    const skipped = [];
    const tolerance = 4 * Number.EPSILON * Math.abs(timeOrigin ?? 0);
    for (let start = 0; start < points.length;) {
      if (points[start].raw !== null) {
        start++;
        continue;
      }
      let end = start + 1;
      while (end < points.length && points[end].raw === null) end++;
      const from = table.rows[Math.max(0, start - 1)][0];
      const to = table.rows[Math.min(end, points.length - 1)][0];
      const span = to - from;
      if (span - maximum > Math.max(tolerance, 4 * Number.EPSILON * span)) {
        let count = 0;
        for (let index = start; index < end; index++) {
          if (points[index].filled === null) continue;
          points[index].filled = null;
          count++;
        }
        if (count) skipped.push([from, to, span, count]);
      }
      start = end;
    }
    return { table: { columns: table.columns, rows: points.map(point => [table.rows[point.row][0], point.filled]) }, skipped };
  }

  const decompositionComponents = [
    ["trend", "趋势项", "#245f89"], ["seasonal", "季节项", "#233d68"], ["residual", "残差项", "#2c43a8"],
  ];
  const decompositionNames = { additive: "加性分解", multiplicative: "乘性分解" };
  function decompositionFormula(method) {
    return method === "multiplicative" ?
      "处理值 = 趋势项 × 季节因子 × 残差因子。两项因子以 1 为基准，1.2 表示高出 20%。" :
      "处理值 = 趋势项 + 季节项 + 残差项。季节项和残差项以 0 为基准，与处理值单位相同。";
  }

  function describeDecomposition(info) {
    const recommendation = info.recommended ? "推荐" + decompositionNames[info.recommended] + "。" : "";
    if (info.error) return recommendation + info.error;
    const manual = info.requested !== "auto" ? "手动选择" + decompositionNames[info.method] + "。" : "";
    return recommendation + manual + info.reason;
  }

  function decompositionGuidance(error, count, period, skipped) {
    if (count < 2 * period) {
      return "分解至少需要两个完整周期。当前输出 " + display(count) + " 点，所选周期需至少 " +
        display(2 * period) + " 点。请减小周期点数或增加观测。";
    }
    if (error.includes("缺失值")) {
      if (skipped) return "序列仍有缺失读数。插补上限保留了 " + display(skipped) + " 个超限缺失点，详见「超限缺口」。";
      return "序列仍有缺失读数。可用「线性插值」补齐内部缺失，或用「中位数填充」补齐序列两端的缺失。";
    }
    if (error.includes("采样间隔不一致")) {
      return error + "请设置「重采样间隔」并聚合重复时间。若删除了某些点，请改为标记异常或填充缺失。";
    }
    return error;
  }

  function runTimeSeries(table, {
    timeIndex = -1, valueIndex, timeUnit = "s", duplicates = "mean", aggregation = "mean", interval = 0, anchor = "first",
    imputation = "none", maxGap = 0, scaling = "none", anomaly = "mark", anomalyFactor = 1.5, gapFactor = 2,
    windowSize = 0, windowStep = 1, period = 0, decomposition = Number(period) === 0 ? "none" : "additive",
  } = {}, sourcePositions, previewOnly = false) {
    if (timeIndex !== -1 && timeIndex === valueIndex) throw new Error("时间字段和读数字段需要分别选择。");
    const tick = toNumber(interval);
    const gapMultiplier = toNumber(gapFactor);
    const gapLimit = toNumber(maxGap);
    const window = positiveInteger(windowSize, 0, 100000, "窗口点数");
    const step = window ? positiveInteger(windowStep, 1, 100000, "滑动步长") : 1;
    if (!["none", "auto", "additive", "multiplicative"].includes(decomposition)) throw new Error("请选择有效的时序分解模式。");
    const seasonalPeriod = decomposition !== "none" ? positiveInteger(period, 2, 50000, "季节周期") : 0;
    if (tick === null || tick < 0) throw new Error("重采样间隔需要是非负数。");
    if (gapMultiplier === null || gapMultiplier <= 1) throw new Error("时间间隙倍数需大于 1。");
    if (gapLimit === null || gapLimit < 0) throw new Error("最大插补跨度需要是非负秒数。");
    if (anchor !== "first" && anchor !== "zero") throw new Error("请选择重采样对齐原点。");
    if ((duplicates !== "keep" && !aggregationMethods.some(([method]) => method === duplicates)) ||
        !aggregationMethods.some(([method]) => method === aggregation)) throw new Error("请选择有效的时间聚合方法。");
    if (anomaly !== "none" && !outlierMethods.some(([method]) => method === anomaly)) throw new Error("请选择异常值处理方法。");

    const original = Core.prepareSeries(table, { timeIndex, valueIndex, timeUnit });
    const timestampGroups = new Map();
    for (const { time, raw: reading, row } of original.points) {
      if (!timestampGroups.has(time)) timestampGroups.set(time, []);
      timestampGroups.get(time).push({ time, raw: reading, row, count: 1 });
    }
    const axis = [...timestampGroups.keys()];
    const gaps = timeGaps(axis, original.timeOrigin, gapMultiplier);
    const duplicateCount = original.points.length - axis.length;
    const events = [];
    for (const [time, group] of timestampGroups) {
      if (duplicates === "keep") events.push(...group);
      else events.push({ time, ...timeAggregate(group, duplicates) });
    }
    const aligned = resample(events, tick, aggregation, original.timeOrigin, anchor, previewOnly);
    const gapsInserted = aligned.filter(event => !event.count).length;
    const missingAligned = aligned.filter(event => event.raw === null).length;
    const cutoff = anomaly === "none" ? null :
      iqrLimits(aligned.map(event => event.raw).filter(value => value !== null), outlierFactor(anomalyFactor));
    const flagged = aligned.map(event => beyond(event.raw, cutoff));
    const outlierCount = flagged.filter(Boolean).length;
    const anomalyAdjusted = aligned.map((event, index) => {
      let value = event.raw;
      if (flagged[index] && anomaly === "mask") value = null;
      if (flagged[index] && anomaly === "clip") value = Math.max(cutoff[0], Math.min(cutoff[1], value));
      return { ...event, value, abnormal: flagged[index] };
    }).filter(event => !(anomaly === "drop" && event.abnormal));
    const input = imputation === "drop" ? anomalyAdjusted.filter(event => event.value !== null) : anomalyAdjusted;
    const staged = { columns: ["time", "value"], rows: input.map(event => [event.time, event.value]) };
    const fills = gapLimit > 0 && gapFillMethods.has(imputation)
      ? boundedTimeFills(staged, imputation, gapLimit, original.timeOrigin) : null;
    const prepared = Core.prepareSeries(fills?.table ?? staged, {
      valueIndex: 1, timeIndex: 0, imputation: fills || imputation === "drop" ? "none" : imputation,
      scaling, period: seasonalPeriod, decomposition,
    });
    const skipped = fills?.skipped.reduce((sum, row) => sum + row[3], 0) ?? 0;
    const decompositionError = prepared.decompositionError
      ? decompositionGuidance(prepared.decompositionError, prepared.points.length, seasonalPeriod, skipped) : null;
    const info = seasonalPeriod ? { ...prepared.decomposition, error: decompositionError } : null;
    if (previewOnly) return info;
    // Core anchors each invocation at its first observation. Restore the original axis after dropping leading records.
    const points = prepared.points.map(point => ({ ...point, time: input[point.row].time,
      imputed: fills ? input[point.row].value === null && point.filled !== null : point.imputed }));
    const imputedCount = points.filter(point => point.imputed).length;
    const remaining = points.filter(point => point.value === null).length;
    const used = new Set(table.columns);
    const readingName = table.columns[valueIndex];
    const headers = ["相对时间（秒）", readingName + " · 聚合后", readingName + " · 处理值",
      "源记录数", "异常标记", "已插补", "绝对时间（秒）", "源记录行号"]
      .map(name => uniqueColumn(used, name));
    const decomposed = seasonalPeriod > 0 && !decompositionError;
    const methodLabel = decompositionNames[info?.method];
    const components = info?.method === "multiplicative" ? decompositionComponents.map(([field, name, color]) =>
      [field, field === "trend" ? name : name.replace("项", "因子"), color]) : decompositionComponents;
    if (decomposed) headers.push(...components.map(([, name]) => uniqueColumn(used, name)), uniqueColumn(used, "分解方式"));
    headers.push(...table.columns);
    const rows = points.map(point => {
      const event = input[point.row];
      const source = event.row === null ? null : table.rows[event.row];
      const row = [
        point.time, event.raw, point.value, event.count, Number(event.abnormal), Number(point.imputed),
        original.timeOrigin + point.time, event.row === null ? null : (sourcePositions?.[event.row] ?? event.row) + 1,
      ];
      if (decomposed) row.push(point.trend, point.seasonal, point.residual, methodLabel);
      row.push(...table.columns.map((_, index) => source?.[index] ?? null));
      return row;
    });

    const extras = [];
    const metrics = [
      ["无效时间行", original.invalidTime], ["重复时间行", duplicateCount],
      ["不同时间点", axis.length], ["相邻间隔中位数（秒）", gaps.typical],
      ["偏离典型间隔的段数", gaps.irregular], ["超过间隙阈值的段数", gaps.gaps.length],
      ["空重采样区间", gapsInserted], ["聚合后无有效读数", missingAligned],
      ["检测到异常读数", outlierCount], ["已插补读数", imputedCount],
      ["因插补上限保留缺失", skipped], ["处理后仍缺失", remaining],
    ];
    const notes = [
      "按时间升序处理。输入 " + table.rows.length + " 行，输出 " + rows.length + " 个时间点。",
      "相对时间以首个有效时刻为零点。" + (timeIndex === -1 ? "未选时间字段，按原始行序等步长记录。" : ""),
    ];
    if (tick) notes.push("以 " + display(tick) + " 秒为采样间隔，从" +
      (anchor === "zero" ? "绝对时间 0 秒的整数倍网格" : "首个有效时间") + "对齐，按左闭右开的区间聚合。空区间保留供缺失处理。");
    if (duplicates !== "keep" && duplicateCount) notes.push("重复时间按" +
      aggregationMethods.find(([value]) => value === duplicates)?.[1] + "合并。其他原字段取代表行。");
    if (cutoff) notes.push("读数 IQR 边界为 " + display(cutoff[0]) + " 至 " + display(cutoff[1]) + "。");
    if (decompositionError) notes.push("时序分解未执行。" + describeDecomposition(info));
    if (decomposed) notes.push("按 " + display(seasonalPeriod) + " 点对处理后读数做" +
      methodLabel.replace("分解", "季节分解") + "。" + describeDecomposition(info),
      decompositionFormula(info.method) + "两端因移动平均窗口不完整，趋势与残差留空。");
    const windows = window ? summarizeWindows(points, window, step) : null;
    if (windows) {
      extras.push(windows);
      notes.push("计算了 " + windows.table.rows.length + " 个完整滑动窗口，每窗 " + window + " 点，步长 " + step + " 点。");
    }
    if (gaps.gaps.length) extras.push(extra("采样间隙", ["起点（相对秒）", "终点（相对秒）", "间隔（秒）"], gaps.gaps));
    if (skipped) extras.push(extra("超限缺口", ["起点（相对秒）", "终点（相对秒）", "跨度（秒）", "保留缺失点数"], fills.skipped));
    const times = points.map(point => point.time);
    const series = [line("处理前后读数", times, [
      { label: "处理后", color: "#233d68", values: points.map(point => point.value) },
      { label: "对齐后原读数", color: "#246691", values: points.map(point => input[point.row].raw) },
    ])];
    if (scaling !== "none" || points.length !== aligned.length) {
      const changedUnits = scaling !== "none";
      series.splice(0, 1,
        line(changedUnits ? "处理后读数（缩放量纲）" : "处理后读数", times, [
          { label: "处理后", color: "#233d68", values: points.map(point => point.value) },
        ]),
        line(changedUnits ? "对齐后原读数（原量纲）" : "对齐后原读数", aligned.map(event => event.time), [
          { label: "对齐后原读数", color: "#246691", values: aligned.map(event => event.raw) },
        ]));
    }
    if (scaling !== "none") {
      metrics.push(["缩放中心", prepared.fit.center], ["缩放尺度", prepared.fit.scale]);
    }
    const decompositionPlots = decomposed ? components.map(([field, label, color]) => line(label, times, [
      { label, color, values: points.map(point => point[field]) },
    ], timeIndex < 0 ? "原始行序（从 0 起）" : "相对时间（秒）")) : [];

    const suggestions = [];
    if (gaps.gaps.length) suggestions.push("原始相邻间隔超过中位数的 " + gapMultiplier + " 倍。检查对应间隙的采样或记录状况。");
    if (imputation === "linear" || imputation === "median" || scaling !== "none") {
      suggestions.push("用于预测时，应按时间划分后在训练段拟合处理参数。线性插值会使用间隙右侧的观测。");
    }
    const stageRows = [
      ["解析与排序", table.rows.length, original.points.length, "排除无效时间 " + original.invalidTime + " 行",
        (timeIndex === -1 ? "原始行序" : table.columns[timeIndex] + " · " + (timeUnit === "ms" ? "毫秒" : "秒")) + " · " + readingName],
      ["采样间隔", original.points.length, original.points.length, "识别 " + gaps.gaps.length + " 处采样间隙",
        "中位间隔 " + display(gaps.typical) + " 秒 · 阈值 " + display(gapMultiplier) + " 倍"],
      ["重复时间", original.points.length, events.length, "发现 " + duplicateCount + " 条重复时间记录",
        duplicates === "keep" ? "保留原记录" : optionLabel(aggregationMethods, duplicates) + "聚合"],
      ["重采样", events.length, aligned.length, tick ? "生成 " + gapsInserted + " 个空区间" : "保留原采样时刻", tick ?
        display(tick) + " 秒 · " + optionLabel(aggregationMethods, aggregation) + "聚合 · " +
        (anchor === "zero" ? "绝对时间零点对齐" : "首点对齐") : null],
      ["异常处理", aligned.length, anomalyAdjusted.length, anomaly === "none" ? "关闭检测" : "识别 " + outlierCount + " 个异常点",
        anomaly === "none" ? null : "IQR × " + display(anomalyFactor) + " · " + optionLabel(outlierMethods, anomaly)],
      ["缺失处理", anomalyAdjusted.length, input.length, "插补 " + imputedCount + " 点，超限保留 " + skipped + " 点，仍缺失 " + remaining + " 点",
        optionLabel(timeImputationMethods, imputation) + (fills ? " · 最大跨度 " + display(gapLimit) + " 秒" : "")],
      ["数值缩放", points.length, points.length, scaling === "none" ? "保留量纲" : "按处理后读数拟合", optionLabel(scaleMethods, scaling)],
      ["时序分解", points.length, points.length, seasonalPeriod ? (decomposed ? "已完成" + methodLabel : decompositionError) : "关闭",
        seasonalPeriod ? (decomposition === "auto" ? "自动推荐" : "手动" + decompositionNames[decomposition]) +
          " · 周期 " + display(seasonalPeriod) + " 点" : null],
    ];
    if (windows) stageRows.push(["滑动窗口", points.length, windows.table.rows.length,
      "输出完整窗口", "每窗 " + window + " 点 · 步长 " + step + " 点"]);
    const stages = detail(["处理步骤", "输入记录数", "输出记录数", "执行结果", "参数"], stageRows, "时序处理步骤");
    return {
      table: { columns: headers, rows },
      extras,
      stages,
      timeStats: { invalidTime: original.invalidTime, duplicateCount, aligned: aligned.length, imputedCount, skipped, remaining },
      decomposition: info ? { ...info, plots: decompositionPlots } : null,
      config: { timeIndex, valueIndex, timeUnit, duplicates, aggregation, interval: tick, anchor, imputation, maxGap: gapLimit, scaling,
        anomaly, anomalyFactor, gapFactor: gapMultiplier, windowSize: window, windowStep: step, decomposition, period: seasonalPeriod },
      evidence: report("时序数据预处理", notes, suggestions,
        [detail(["指标", "实际值"], metrics), stages, ...extras.map(item => detail(item.table.columns, item.table.rows, item.name))],
        [...series, ...decompositionPlots]),
    };
  }

  function partitionTimeGroups(table, groupIndex) {
    const groups = new Map();
    let invalid = 0;
    table.rows.forEach((row, index) => {
      if (blank(row[groupIndex])) {
        invalid++;
        return;
      }
      const label = String(row[groupIndex]).trim();
      if (!groups.has(label)) groups.set(label, { label, table: { columns: table.columns, rows: [] }, positions: [] });
      const group = groups.get(label);
      group.table.rows.push(row);
      group.positions.push(index);
    });
    return { groups: [...groups.values()], invalid };
  }

  function runTime(raw, config = {}) {
    const table = normalizeTable(raw);
    const { groupIndex = -1 } = config;
    if (groupIndex === -1) return runTimeSeries(table, config);
    if (!Number.isInteger(groupIndex) || groupIndex < 0 || groupIndex >= table.columns.length ||
        groupIndex === config.timeIndex || groupIndex === config.valueIndex) {
      throw new Error("请选择区别于时间和读数字段的有效分组字段。");
    }
    const { groups, invalid } = partitionTimeGroups(table, groupIndex);
    if (!groups.length) throw new Error("分组字段没有有效分组值。");
    let alignedCount = 0;
    const parts = groups.map(group => {
      let result;
      try {
        result = runTimeSeries(group.table, config, group.positions);
      } catch (error) {
        throw new Error("分组「" + group.label + "」：" + error.message);
      }
      alignedCount += result.timeStats.aligned;
      if (result.config.interval && alignedCount > 100000) throw new Error("各组重采样将产生超过 100,000 个对齐点，请增大采样间隔。");
      return { label: group.label, result };
    });
    const first = parts[0].result;
    // Keep offsets and dimensionless factors in separate columns when groups use different models.
    const widest = [...new Set(parts.flatMap(({ result }) =>
      result.table.columns.slice(0, -table.columns.length))), ...table.columns];
    const groupingColumn = uniqueColumn(new Set(widest), "序列分组");
    const rows = [];
    const extrasByName = new Map();
    const stageRows = [];
    const statusRows = [];
    let decompositionFailures = 0;
    const groupPlots = [];
    for (const { label, result } of parts) {
      const { table: output, timeStats, decomposition } = result;
      const metricsCount = output.columns.length - table.columns.length;
      const indices = widest.slice(0, -table.columns.length).map(name => output.columns.indexOf(name));
      for (const row of output.rows) rows.push([label, ...indices.map(i => i < 0 ? null : row[i]), ...row.slice(metricsCount)]);
      for (const item of result.extras) {
        if (!extrasByName.has(item.name)) extrasByName.set(item.name, extra(item.name, [groupingColumn, ...item.table.columns], []));
        for (const row of item.table.rows) extrasByName.get(item.name).table.rows.push([label, ...row]);
      }
      for (const row of result.stages.rows) stageRows.push([label, ...row]);
      if (decomposition?.error) decompositionFailures++;
      statusRows.push([label, result.stages.rows[0][1], output.rows.length, timeStats.invalidTime, timeStats.duplicateCount,
        timeStats.imputedCount, timeStats.skipped, timeStats.remaining,
        decomposition?.error ?? (decomposition ? decompositionNames[decomposition.method] : "关闭")]);
      groupPlots.push({ label, plots: result.evidence.plots, decomposition });
    }
    const extras = [...extrasByName.values()];
    const stages = detail([groupingColumn, ...first.stages.headers], stageRows, first.stages.title);
    const summary = detail([groupingColumn, "输入记录", "输出记录", "无效时间", "重复时间", "已插补", "超限保留", "剩余缺失", "季节分解"],
      statusRows, "分组处理统计");
    const notes = ["按「" + table.columns[groupIndex] + "」分别处理 " + parts.length + " 个序列。输入 " + table.rows.length +
      " 行，输出 " + rows.length + " 个时间点。",
    first.config.timeIndex === -1 ? "按组内原始行序等步长记录。" : "各组以自己的首个有效时刻为相对时间零点。"];
    if (invalid) notes.push("排除分组值为空的 " + invalid + " 行。");
    const methods = [...new Set(groupPlots.map(group => group.decomposition?.method).filter(Boolean))];
    const decomposition = first.decomposition ? { requested: first.config.decomposition,
      method: methods.length > 1 ? "mixed" : methods[0] ?? null, error: decompositionFailures ?
      decompositionFailures + " 个分组未完成分解，原因见「分组处理统计」。" : null } : null;
    const choices = [];
    if (decomposition) {
      notes.push(...methods.map(method => decompositionNames[method] + " · " + decompositionFormula(method)));
      choices.push(detail([groupingColumn, "实际分解", "推荐与依据"], groupPlots.map(({ label, decomposition: info }) =>
        [label, decompositionNames[info.method] || "未执行", describeDecomposition(info)]), "各组分解选择"));
    }
    const suggestions = [...new Set(parts.flatMap(({ result }) => result.evidence.suggestions))];
    return {
      table: { columns: [groupingColumn, ...widest], rows }, extras, stages, groupPlots, decomposition,
      config: { ...first.config, groupIndex },
      evidence: report("时序数据预处理", notes, suggestions,
        [summary, ...choices, stages, ...extras.map(item => detail(item.table.columns, item.table.rows, item.name))],
        (methods.length ? methods.map(method => groupPlots.find(g => g.decomposition.method === method)) : [groupPlots[0]])
          .flatMap(group => group.plots.map(plot => ({ ...plot, title: group.label + " · " + plot.title })))),
    };
  }

  const operations = [
    ["coerce", "数值类型转换"], ["validate", "业务规则校验"], ["impute", "缺失值处理"],
    ["dedupe", "删除重复行"], ["geography", "地名标准化"], ["scale", "归一化与标准化"],
    ["encode", "类别编码"], ["outliers", "异常值处理"], ["correlation", "相关性矩阵"], ["balance", "类别不平衡"],
    ["discretize", "离散化分箱"], ["pca", "PCA 降维"], ["select", "特征选择"],
  ];
  const methods = {
    coerce: [["strict", "十进制数与千分位"], ["formatted", "同时换算百分数与全角数字"]],
    validate: [["required", "必填"], ["range", "数值范围"], ["allowed", "允许值列表"], ["unique", "唯一性"]],
    impute: [["median", "中位数"], ["mean", "均值"], ["mode", "众数"], ["constant", "指定常量"], ["drop", "删除缺失行"]],
    scale: scaleMethods.slice(1),
    encode: [["onehot", "独热编码"], ["ordinal", "整数编码"], ["frequency", "频数编码"]],
    outliers: outlierMethods,
    correlation: [["pearson", "Pearson 线性相关"], ["spearman", "Spearman 秩相关"]],
    balance: balanceMethods,
    discretize: [["width", "等宽分箱"], ["frequency", "等频分箱"]],
    select: [["variance", "标准差排序"], ["pearson", "数值目标相关"], ["anova", "类别目标方差解释率"], ["redundancy", "相关冗余筛除"]],
  };
  const fieldTypes = { number: "数值", text: "文本", time: "日期时间" };

  function makeElement(document, tag, className, content) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content !== undefined) element.textContent = content;
    return element;
  }

  function makeButton(document, label, style = "secondary", type = "button") {
    const button = makeElement(document, "button", "button " + style + " small", label);
    button.type = type;
    return button;
  }

  function setOptions(select, choices, previous) {
    const document = select.ownerDocument;
    select.replaceChildren(...choices.map(([value, label]) => {
      const option = makeElement(document, "option", null, label);
      option.value = String(value);
      return option;
    }));
    if (previous != null && choices.some(([value]) => String(value) === String(previous))) select.value = String(previous);
  }

  function histogram(values) {
    const unit = magnitude(values);
    const limits = values.reduce(([low, high], value) => [Math.min(low, value), Math.max(high, value)], [Infinity, -Infinity]);
    const [low, high] = limits;
    if (low === high) return { labels: [display(low)], values: [values.length] };
    const size = Math.min(10, Math.max(3, Math.ceil(Math.log2(values.length) + 1)));
    const start = low / unit;
    const span = high / unit - start;
    if (!span) return { labels: [display(low) + "–" + display(high)], values: [values.length] };
    const labels = Array.from({ length: size }, (_, index) =>
      display(interpolate(low, high, index / size)) + " 至 " + display(interpolate(low, high, (index + 1) / size)));
    const frequencies = new Array(size).fill(0);
    for (const value of values) {
      const index = Math.max(0, Math.min(size - 1, Math.floor(((value / unit - start) / span) * size)));
      frequencies[index]++;
    }
    return { labels, values: frequencies };
  }

  function fieldPlot(table, profile, index) {
    const field = profile.columns[index];
    if (!field) return null;
    if (field.type === "number") {
      const values = numericValues(table.rows, index);
      if (!values.length) return null;
      const bins = histogram(values);
      return bar(field.name + " · 数值分布（行数）", bins.labels, bins.values);
    }
    const frequencies = [...counts(table.rows.map(row => row[index]))].sort((a, b) => b[1] - a[1]);
    const shown = frequencies.slice(0, 8);
    if (frequencies.length > shown.length) shown.push(["其余 " + (frequencies.length - shown.length) + " 个值",
      frequencies.slice(shown.length).reduce((sum, entry) => sum + entry[1], 0)]);
    if (field.missing) shown.push(["缺失", field.missing]);
    return shown.length ? bar(field.name + " · 频数（行数）", shown.map(entry => entry[0]), shown.map(entry => entry[1])) : null;
  }

  function renderGrid(document, title, headers, rows, pageSize = 8) {
    const region = makeElement(document, "div", "dbt-grid");
    const wrapper = makeElement(document, "div", "table-scroll dbt-grid-scroll");
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", title);
    wrapper.tabIndex = 0;
    const table = makeElement(document, "table", "data-table");
    const head = makeElement(document, "thead");
    const labels = makeElement(document, "tr");
    for (const label of headers) {
      const cell = makeElement(document, "th", null, label);
      cell.title = String(label);
      cell.scope = "col";
      labels.append(cell);
    }
    head.append(labels);
    const body = makeElement(document, "tbody");
    table.setAttribute("aria-label", title);
    table.append(head, body);
    wrapper.append(table);
    region.append(wrapper);

    const pagination = makeElement(document, "div", "dbt-page");
    const counter = makeElement(document, "small", "muted");
    counter.setAttribute("aria-live", "polite");
    const previous = makeButton(document, "上一页");
    const next = makeButton(document, "下一页");
    previous.setAttribute("aria-label", title + "上一页");
    next.setAttribute("aria-label", title + "下一页");
    let start = 0;
    function update() {
      const visible = rows.slice(start, start + pageSize);
      body.replaceChildren(...visible.map(row => {
        const record = makeElement(document, "tr");
        for (let index = 0; index < headers.length; index++) {
          const value = row[index];
          const cell = makeElement(document, "td", null, display(value));
          if (value != null) cell.title = String(value);
          record.append(cell);
        }
        return record;
      }));
      previous.disabled = start === 0;
      next.disabled = start + pageSize >= rows.length;
      counter.textContent = rows.length
        ? "显示 " + display(start + 1) + "–" + display(start + visible.length) + " 行，共 " + display(rows.length) + " 行"
        : "0 行";
    }
    previous.addEventListener("click", () => { start = Math.max(0, start - pageSize); update(); });
    next.addEventListener("click", () => { start += pageSize; update(); });
    pagination.append(counter);
    if (rows.length > pageSize) pagination.append(previous, next);
    region.append(pagination);
    update();
    return region;
  }

  function renderBar(document, plot) {
    const list = makeElement(document, "ul", "dbt-bars");
    const items = plot.labels.slice(0, 14).map((label, index) => [label, plot.values[index]]);
    const peak = magnitude(plot.values.filter(Number.isFinite));
    for (const [label, value] of items) {
      const item = makeElement(document, "li");
      const text = makeElement(document, "span", "dbt-bar-label", label);
      text.title = String(label);
      const track = makeElement(document, "span", "dbt-bar-track");
      track.setAttribute("aria-hidden", "true");
      const fill = makeElement(document, "span", "dbt-bar-fill");
      fill.style.width = (Number.isFinite(value) ? Math.abs(value) / peak * 100 : 0) + "%";
      track.append(fill);
      item.append(text, track, makeElement(document, "strong", "dbt-bar-value", display(value)));
      list.append(item);
    }
    if (plot.labels.length > items.length) {
      const note = makeElement(document, "li", "dbt-bar-note", "图中显示前 " + items.length + " 项，完整数值见结果表。");
      list.append(note);
    }
    return list;
  }

  function renderHeatmap(document, plot) {
    const wrapper = makeElement(document, "div", "table-scroll dbt-heatmap");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", plot.title);
    const table = makeElement(document, "table", "data-table");
    const head = makeElement(document, "thead");
    const header = makeElement(document, "tr");
    header.append(makeElement(document, "th", null, "字段"));
    for (const label of plot.labels) {
      const cell = makeElement(document, "th", null, label);
      cell.scope = "col";
      header.append(cell);
    }
    head.append(header);
    const body = makeElement(document, "tbody");
    plot.matrix.forEach((values, row) => {
      const element = makeElement(document, "tr");
      const label = makeElement(document, "th", null, plot.labels[row]);
      label.scope = "row";
      element.append(label);
      values.forEach((value, col) => {
        const cell = makeElement(document, "td", null, Number.isFinite(value) ? value.toFixed(2) : "—");
        cell.title = plot.labels[row] + " × " + plot.labels[col] + " · " + (value ?? "不可计算");
        if (Number.isFinite(value)) {
          const strong = Math.abs(value);
          cell.style.backgroundColor = "hsl(" + (value < 0 ? 12 : 152) + " 53% " + (97 - strong * 64) + "%)";
          if (strong > 0.66) cell.style.color = "#fff";
        }
        element.append(cell);
      });
      body.append(element);
    });
    table.append(head, body);
    wrapper.append(table);
    return wrapper;
  }

  function renderLine(document, plot) {
    const container = makeElement(document, "div", "dbt-line-chart");
    const known = plot.series.flatMap(series => series.values.filter(Number.isFinite));
    if (!known.length) {
      container.append(makeElement(document, "p", "muted", "所选读数字段暂无可绘制的数值。"));
      return container;
    }
    const chart = makeElement(document, "canvas");
    const width = chart.width = 680;
    const height = chart.height = 242;
    const area = { left: 83, right: width - 24, top: 16, bottom: height - 46 };
    chart.setAttribute("aria-label", plot.title + "，用方向键查看各点");
    chart.tabIndex = 0;
    container.append(chart);
    const ctx = chart.getContext("2d");
    const time = plot.x;
    const left = time[0];
    const right = time.at(-1);
    const unit = magnitude(known);
    let low = Infinity;
    let high = -Infinity;
    for (const value of known) {
      const scaled = value / unit;
      low = Math.min(low, scaled);
      high = Math.max(high, scaled);
    }
    // Roundoff in a flat trace should not become a chart-scale signal.
    if (high - low <= 16 * Number.EPSILON) {
      low -= 0.05;
      high += 0.05;
    }
    const x = time => left === right ? (area.left + area.right) / 2 :
      area.left + (time - left) / (right - left) * (area.right - area.left);
    const y = value => area.bottom - (value / unit - low) / (high - low) * (area.bottom - area.top);
    ctx.font = "14px 'Segoe UI', 'Microsoft YaHei', sans-serif";
    ctx.lineWidth = 1;
    for (let index = 0; index <= 4; index++) {
      const fraction = index / 4;
      const lineY = area.bottom - fraction * (area.bottom - area.top);
      const lineX = area.left + fraction * (area.right - area.left);
      const value = interpolate(low, high, fraction) * unit;
      ctx.strokeStyle = "#dbdfe5";
      ctx.beginPath();
      ctx.moveTo(area.left, lineY);
      ctx.lineTo(area.right, lineY);
      ctx.moveTo(lineX, area.top);
      ctx.lineTo(lineX, area.bottom);
      ctx.stroke();
      ctx.fillStyle = "#4b5564";
      ctx.textAlign = "right";
      ctx.fillText(Number.isFinite(value) ? display(value) : "", area.left - 8, lineY + 5);
      if (left !== right) {
        ctx.textAlign = index === 4 ? "right" : index === 0 ? "left" : "center";
        ctx.fillText(display(interpolate(left, right, fraction)), lineX, area.bottom + 18);
      }
    }
    ctx.textAlign = "center";
    ctx.fillText(plot.axisLabel, (area.left + area.right) / 2, height - 5);
    const legend = makeElement(document, "div", "dbt-legend");
    for (const thisSeries of plot.series) {
      ctx.strokeStyle = ctx.fillStyle = thisSeries.color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      let connect = false;
      thisSeries.values.forEach((value, index) => {
        if (!Number.isFinite(value)) { connect = false; return; }
        if (connect) ctx.lineTo(x(time[index]), y(value));
        else ctx.moveTo(x(time[index]), y(value));
        connect = true;
      });
      ctx.stroke();
      thisSeries.values.forEach((value, index) => {
        if (!Number.isFinite(value)) return;
        if (time.length > 45 && (Number.isFinite(thisSeries.values[index - 1]) || Number.isFinite(thisSeries.values[index + 1]))) return;
        ctx.beginPath();
        ctx.arc(x(time[index]), y(value), time.length > 150 ? 1.8 : 2.6, 0, 2 * Math.PI);
        ctx.fill();
      });
      const key = makeElement(document, "span", null, thisSeries.label);
      key.style.setProperty("--dbt-series", thisSeries.color);
      legend.append(key);
    }
    const reading = makeElement(document, "output", "dbt-readout");
    let inspected = 0;
    function inspect(index, announce = false) {
      inspected = index;
      reading.setAttribute("aria-live", announce ? "polite" : "off");
      reading.textContent = display(time[index]) + " · " + plot.series.map(series =>
        series.label + " " + display(series.values[index])).join(" · ");
    }
    chart.addEventListener("pointermove", event => {
      const rect = chart.getBoundingClientRect();
      const projected = (((event.clientX - rect.left) * width / rect.width) - area.left) / (area.right - area.left);
      const sample = interpolate(left, right, Math.max(0, Math.min(1, projected)));
      let lo = 0;
      let hi = time.length - 1;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (time[mid] < sample) lo = mid + 1;
        else hi = mid;
      }
      const closest = lo > 0 && Math.abs(time[lo - 1] - sample) < Math.abs(time[lo] - sample) ? lo - 1 : lo;
      inspect(closest);
    });
    chart.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      inspect(Math.min(time.length - 1, Math.max(0, inspected + direction)), true);
    });
    inspect(0);
    container.append(legend, reading);
    return container;
  }

  function chartCard(document, plot) {
    const figure = makeElement(document, "figure", "dbt-chart");
    figure.append(makeElement(document, "figcaption", null, plot.title));
    const render = { bar: renderBar, heatmap: renderHeatmap, line: renderLine }[plot.type];
    if (render) figure.append(render(document, plot));
    return figure;
  }

  function summaryRows(profile) {
    return profile.columns.map(field => [
      field.name, fieldTypes[field.type], field.missing, field.unique,
      field.min, field.median, field.max, field.type === "number" ? field.outliers : null,
    ]);
  }

  function spreadsheetSafe(value) {
    const text = String(value ?? "");
    return toNumber(text) === null && /^[=+@-]/.test(text.normalize("NFKC").trimStart()) ? "'" + text : text;
  }

  function csvBlob(table) {
    const headers = table.columns.map(spreadsheetSafe);
    const rows = table.rows.map(row => row.map(spreadsheetSafe));
    return new Blob(["\uFEFF", Core.stringifyCsv(headers, rows)], { type: "text/csv;charset=utf-8" });
  }

  function jsonBlob(value) {
    return new Blob([JSON.stringify(value, null, 2)], { type: "application/json;charset=utf-8" });
  }

  function records(table) {
    return table.rows.map(row => Object.fromEntries(table.columns.map((header, index) => [header, row[index] ?? null])));
  }

  function fileName(name) {
    return name.replace(/[\\/:*?"<>|\x00-\x1F]/g, "-").replace(/[. ]+$/, "").slice(0, 120) || "DataBeauty";
  }

  function retainEvidence(evidence, name) {
    return { ...evidence, title: name + " · " + evidence.title,
      tables: evidence.tables.map(table => ({ ...table, rows: table.rows.slice(0, 50) })),
      plots: evidence.plots.map(plot => {
        if (plot.type !== "line" || plot.labels.length <= 160) return plot;
        const select = Array.from({ length: 160 }, (_, index) => Math.round(index * (plot.labels.length - 1) / 159));
        const sampled = values => select.map(index => values[index]);
        return { ...plot, labels: sampled(plot.labels), values: sampled(plot.values), x: sampled(plot.x),
          series: plot.series.map(series => ({ ...series, values: sampled(series.values) })) };
      }),
    };
  }

  function mount(host, { family, download, downloadZip, saveTable, onDiagnostic, onRecord }) {
    const document = host.ownerDocument;
    const isTime = family === "time";
    const root = makeElement(document, "div", "dbt-workbench");
    const overview = makeElement(document, "section", "dbt-section");
    overview.setAttribute("aria-label", "原始数据概况");
    const overviewHeader = makeElement(document, "div", "dbt-header");
    const overviewReport = makeButton(document, "将原始概况加入报告", "ghost");
    overviewReport.hidden = typeof onDiagnostic !== "function";
    overviewHeader.append(makeElement(document, "h3", null, "原始数据概况"), overviewReport);
    const metrics = makeElement(document, "dl", "dbt-metrics");
    const sourceLayout = makeElement(document, "div", "dbt-source-layout");
    const sourcePreview = makeElement(document, "div", "dbt-card dbt-source-preview");
    const sourceChart = makeElement(document, "div", "dbt-card dbt-source-chart");
    const sourcePlot = makeElement(document, "div");
    const chartPicker = makeElement(document, "select");
    const chartLabel = makeElement(document, "label", "field dbt-chart-picker");
    chartLabel.append(makeElement(document, "span", null, isTime ? "查看分组读数" : "查看字段分布"), chartPicker);
    const quality = makeElement(document, "details", "dbt-details");
    const qualityBody = makeElement(document, "div");
    quality.append(makeElement(document, "summary", null, "完整字段质量"), qualityBody);
    sourceChart.append(chartLabel, sourcePlot);
    chartLabel.hidden = isTime;
    sourceLayout.append(sourcePreview, sourceChart);
    overview.append(overviewHeader, metrics, sourceLayout, quality);

    const processing = makeElement(document, "section", "dbt-section dbt-processing");
    processing.setAttribute("aria-label", isTime ? "时序预处理" : "表格预处理");
    const form = makeElement(document, "form", "dbt-form");
    const selectors = makeElement(document, "div", "dbt-controls dbt-selectors");
    const methodNote = makeElement(document, "p", "workflow-method");
    methodNote.setAttribute("aria-live", "polite");
    if (isTime) methodNote.textContent = "先按设备等字段分组，再确认时钟单位与重复时刻。重采样后先看各组缺口，再决定插补、窗口和分解周期。";
    const userControls = makeElement(document, "div", "dbt-controls");
    const decompositionControls = isTime ? makeElement(document, "fieldset", "dbt-fieldset dbt-decomposition-controls") : null;
    const windowControls = isTime ? makeElement(document, "fieldset", "dbt-fieldset dbt-time-stage-controls") : null;
    const formActions = makeElement(document, "div", "dbt-actionbar");
    const execute = makeButton(document, isTime ? "运行时序处理" : "运行处理", "primary", "submit");
    const status = makeElement(document, "p", "dbt-status");
    status.setAttribute("role", "status");
    const scope = makeElement(document, "p", "dbt-scope muted");
    scope.dataset.runScope = "";
    scope.setAttribute("aria-live", "polite");
    formActions.append(execute, status);
    form.append(selectors, methodNote, userControls);
    if (isTime) form.append(decompositionControls, windowControls);
    form.append(scope, formActions);
    const resultHost = makeElement(document, "div", "dbt-result");
    processing.append(makeElement(document, "h3", null, isTime ? "时序预处理" : "表格预处理与分析"), form, resultHost);
    root.append(overview, processing);
    host.replaceChildren(root);
    root.hidden = true;

    let dataset = null;
    let source = null;
    let sourceEvidence = null;
    let result = null;
    let batchResults = null;
    let controls = Object.create(null);
    let recommendationTimer;
    const profiles = new WeakMap();

    function profile(table) {
      if (!profiles.has(table)) profiles.set(table, Core.profileTable(table));
      return profiles.get(table);
    }

    function field(parent, label, spec) {
      const wrapper = makeElement(document, "label", "field");
      const input = makeElement(document, spec.options ? "select" : spec.type === "textarea" ? "textarea" : "input");
      wrapper.append(makeElement(document, "span", null, label), input);
      if (spec.options) setOptions(input, spec.options, spec.value);
      else if (spec.type === "textarea") {
        input.rows = 3;
        input.value = spec.value ?? "";
      }
      else {
        input.type = spec.type ?? "number";
        if (input.type === "checkbox") {
          wrapper.classList.add("dbt-toggle");
          input.checked = Boolean(spec.value);
        } else {
          input.value = spec.value ?? "";
          if (input.type === "number") {
            input.required = spec.required ?? true;
            if (spec.min !== null) input.min = spec.min ?? "0";
            input.step = spec.step ?? "1";
            if (spec.max != null) input.max = spec.max;
          }
        }
      }
      if (spec.hint) wrapper.append(makeElement(document, "small", "muted", spec.hint));
      parent.append(wrapper);
      return input;
    }

    const operation = isTime ? null : field(selectors, "自选预处理操作（" + operations.length + " 种）", { options: operations, value: "impute" });
    const sourceChoice = isTime ? null : field(selectors, "处理输入", { options: [["source", "原始数据"]] });
    const stepToggle = isTime ? null : makeButton(document, "加入已选步骤");
    const stepHint = isTime ? null : makeElement(document, "p", "dbt-step-hint muted");
    if (operation) {
      operation.name = "operation";
      selectors.classList.add("dbt-operation-picker");
      stepToggle.dataset.tableStep = "";
      stepToggle.hidden = true;
      selectors.append(stepToggle, stepHint);
      const sections = [
        ["核查与清洗", ["validate", "coerce", "dedupe", "impute", "outliers", "geography"]],
        ["变换与建模准备", ["scale", "encode", "discretize", "balance"]],
        ["关系分析与降维", ["correlation", "select", "pca"]],
      ];
      const options = new Map([...operation.options].map(item => [item.value, item]));
      for (const [label, keys] of sections) {
        const group = document.createElement("optgroup");
        group.label = label;
        group.append(...keys.map(key => options.get(key)));
        operation.append(group);
      }
      operation.value = "impute";
    }
    if (sourceChoice) sourceChoice.name = "input";

    function control(name, label, spec, parent = userControls) {
      const input = field(parent, label, spec);
      input.name = name;
      controls[name] = input;
      return input;
    }

    function message(text, error = false) {
      status.textContent = text;
      status.classList.toggle("is-error", error);
    }

    function sourcePlotForTime() {
      const config = readTimeSettings();
      let table = source;
      let groupLabel = "";
      let ignoredGroups = 0;
      chartLabel.hidden = config.groupIndex < 0;
      if (!chartLabel.hidden) {
        const { groups, invalid } = partitionTimeGroups(source, config.groupIndex);
        chartLabel.hidden = !groups.length;
        if (!groups.length) throw new Error("分组字段没有有效分组值。");
        setOptions(chartPicker, groups.map(({ label }, index) => [index, label]), chartPicker.value);
        const group = groups[Number(chartPicker.value)];
        table = group.table;
        groupLabel = group.label + " · ";
        ignoredGroups = invalid;
      }
      const data = Core.prepareSeries(table, {
        timeIndex: config.timeIndex, valueIndex: config.valueIndex, timeUnit: config.timeUnit,
      });
      const times = data.points.map(point => point.time);
      const distinct = [...new Set(times)];
      const diagnostics = timeGaps(distinct, data.timeOrigin, toNumber(config.gapFactor) ?? 2);
      return {
        plot: line(groupLabel + table.columns[config.valueIndex] + " · 原始时序", times, [
          { label: "原始读数", color: "#246691", values: data.points.map(point => point.raw) },
        ], config.timeIndex === -1 ? "原始行序（从 0 起）" : "相对时间（秒）"),
        detail: [
          ["原始读数缺失", data.missingCount], ["无效时间", data.invalidTime],
          ["重复时间", times.length - distinct.length], ["相邻间隔中位数", diagnostics.typical],
          ["偏离典型间隔的段数", diagnostics.irregular], ["超过间隙阈值的段数", diagnostics.gaps.length],
          ...(ignoredGroups ? [["分组值为空的行", ignoredGroups]] : []),
        ],
      };
    }

    function paintSourcePlot() {
      const stats = profile(source);
      const chart = [];
      const metricsTable = detail(["指标", "值"], [
        ["行数", stats.rowCount], ["字段数", stats.columnCount], ["缺失单元格", stats.missingCells], ["重复行", stats.duplicateRows],
      ]);
      const tables = [metricsTable, detail(qualityHeaders, summaryRows(stats))];
      sourcePlot.replaceChildren();
      try {
        if (isTime) {
          const data = sourcePlotForTime();
          chart.push(data.plot);
          tables.push(detail(["时序指标", "值"], data.detail));
          sourcePlot.append(chartCard(document, data.plot), makeElement(document, "p", "dbt-chart-meta",
            data.detail.filter(([key]) => key !== "相邻间隔中位数").map(([key, count]) => key + " " + display(count)).join(" · ")));
        } else {
          const plot = fieldPlot(source, stats, Number(chartPicker.value));
          if (plot) {
            chart.push(plot);
            sourcePlot.append(chartCard(document, plot));
          }
        }
        if (!chart.length) sourcePlot.append(makeElement(document, "p", "muted dbt-chart-meta", "所选字段暂无可绘制的数据。"));
      } catch (error) {
        sourcePlot.append(makeElement(document, "p", "is-error dbt-chart-meta", error.message));
      }
      const findings = ["原始数据有 " + display(stats.rowCount) + " 行、" + display(stats.columnCount) +
        " 列、" + display(stats.missingCells) + " 个缺失单元格和 " + display(stats.duplicateRows) + " 条重复行。"];
      sourceEvidence = report("原始数据概况", findings, [], tables, chart);
    }

    const qualityHeaders = ["字段", "推断类型", "缺失数", "不同值", "最小值", "中位数", "最大值", "IQR 异常数"];

    function renderOverview() {
      const stats = profile(source);
      metrics.replaceChildren(...[
        ["记录行", stats.rowCount], ["字段", stats.columnCount], ["缺失单元格", stats.missingCells], ["重复行", stats.duplicateRows],
      ].map(([label, value]) => {
        const tile = makeElement(document, "div");
        tile.append(makeElement(document, "dt", null, label), makeElement(document, "dd", null, display(value)));
        return tile;
      }));
      sourcePreview.replaceChildren(makeElement(document, "h4", null, "原始记录"),
        renderGrid(document, "原始记录", source.columns, source.rows));
      qualityBody.replaceChildren(renderGrid(document, "字段质量", qualityHeaders, summaryRows(stats), 8));
      if (!isTime) {
        setOptions(chartPicker, source.columns.map((name, index) => [index, name]), initialReading(stats));
        chartPicker.disabled = !source.columns.length;
      }
      paintSourcePlot();
    }

    function sendEvidence(evidence) {
      if (!evidence || !dataset || typeof onDiagnostic !== "function") return;
      onDiagnostic(retainEvidence(evidence, dataset.name));
      message("已加入诊断报告。");
    }

    function currentInput() {
      return sourceChoice?.value === "previous" && result ? result.table : source;
    }

    function previewScope() {
      const table = currentInput();
      if (!table) return;
      const parts = [sourceChoice?.value === "previous" ? "接续第 " + result.history.length + " 步" :
        sourceChoice?.disabled ? "按原始数据预估" : "原始数据",
        display(table.rows.length) + " 行"];
      if (isTime) {
        const cfg = readTimeSettings();
        const name = table.columns[cfg.valueIndex], column = profile(table).columns[cfg.valueIndex];
        if (column) parts.push("「" + name + "」缺失 " + display(column.missing) + " 行");
        if (cfg.groupIndex >= 0) parts.push("按「" + table.columns[cfg.groupIndex] + "」分别处理");
        if (cfg.interval > 0) parts.push("每 " + display(cfg.interval) + " 秒汇总一次");
        if (cfg.decomposition !== "none" && cfg.period >= 2) parts.push("分解至少需 " + display(2 * cfg.period) + " 个等间隔点" +
          (cfg.interval > 0 ? "，每周期 " + display(cfg.period * cfg.interval) + " 秒" : ""));
        previewDecomposition(table, cfg);
        if (cfg.windowSize > 0) parts.push("窗口 " + cfg.windowSize + " 点，步长 " + cfg.windowStep + " 点");
      } else {
        const cfg = readTableSettings();
        if (cfg.operation === "geography") {
          const sample = table.rows.slice(0, 200);
          const ok = sample.filter(row => (cfg.cityIndex >= 0 ? Geography.resolveCity(row[cfg.cityIndex], row[cfg.provinceIndex]) :
            Geography.resolveProvince(row[cfg.provinceIndex])).status === "matched").length;
          parts.push("前 " + sample.length + " 行匹配 " + ok + " 行", "运行后核对未匹配清单");
        } else if (cfg.columns.length) {
          parts.push("已选 " + cfg.columns.length + " 列");
          if (cfg.operation === "impute") {
            const info = profile(table);
            const checks = cfg.columns.map(i => ({ i, numeric: ["median", "mean"].includes(cfg.method) || info.columns[i].type === "number" }));
            let cells = 0, rows = 0;
            for (const row of table.rows) {
              const before = cells;
              for (const { i, numeric } of checks) if (numeric ? toNumber(row[i]) === null : blank(row[i])) cells++;
              if (before !== cells) rows++;
            }
            parts.push("待处理 " + display(cells) + " 个值，涉及 " + display(rows) + " 行");
            if (cfg.method === "drop") parts.push("删除后保留 " + display(table.rows.length - rows) + " 行");
            else if (cfg.groupIndex >= 0) parts.push("仅在同组内填补，组内观测不足时保留缺失");
            if (["mean", "median"].includes(cfg.method)) parts.push("无法解析的数值按缺失计");
          }
        } else if (userControls.querySelector("[name=fields]")) parts.push("请勾选处理字段");
        else if (cfg.operation === "dedupe") parts.push("预计删除 " + display(profile(table).duplicateRows) + " 条完全重复记录");
      }
      scope.textContent = parts.join(" · ");
    }
    form.addEventListener("change", previewScope);
    if (isTime) form.addEventListener("input", event => {
      if (event.target.type === "number") previewScope();
    });

    function allFields(table) {
      return table.columns.map((name, index) => [index, name]);
    }

    function initialReading(stats, timeIndex = -1) {
      const first = stats.columns.findIndex((column, index) => index !== timeIndex && column.type === "number");
      return first >= 0 ? first : stats.columns.findIndex((_, index) => index !== timeIndex);
    }

    function checkboxFields(table, stats, selected, heading, maxDefault) {
      const box = makeElement(document, "fieldset", "dbt-fieldset");
      box.append(makeElement(document, "legend", null, heading));
      const grid = makeElement(document, "div", "dbt-checklist");
      const inputs = table.columns.map((column, index) => {
        const wrapper = makeElement(document, "label");
        const input = makeElement(document, "input");
        input.type = "checkbox";
        input.name = "fields";
        input.value = String(index);
        input.checked = selected.includes(index);
        wrapper.title = column;
        wrapper.append(input, makeElement(document, "span", null, column),
          makeElement(document, "small", "muted", fieldTypes[stats.columns[index].type]));
        grid.append(wrapper);
        return input;
      });
      const tools = makeElement(document, "div", "dbt-field-tools");
      const pick = makeButton(document, "选择数值字段", "ghost");
      pick.disabled = !stats.columns.some(column => column.type === "number");
      pick.addEventListener("click", () => {
        const numeric = stats.columns.map((column, index) => column.type === "number" ? index : -1)
          .filter(index => index >= 0).slice(0, maxDefault);
        inputs.forEach((input, index) => { input.checked = numeric.includes(index); });
        previewScope();
      });
      const clear = makeButton(document, "清空选择", "ghost");
      clear.addEventListener("click", () => {
        inputs.forEach(input => { input.checked = false; });
        previewScope();
      });
      tools.append(pick, clear);
      box.append(grid, tools);
      userControls.append(box);
    }

    function readTableSettings() {
      const config = {
        operation: operation.value,
        columns: [...userControls.querySelectorAll("input[name=fields]:checked")].map(input => Number(input.value)),
      };
      for (const [name, control] of Object.entries(controls)) {
        config[name] = control.type === "checkbox" ? control.checked :
          control.type === "number" || ["target", "groupIndex", "cityIndex", "provinceIndex"].includes(name) ?
            (control.value === "" ? null : Number(control.value)) : control.value;
      }
      return config;
    }

    function renderTableSettings(remember = false) {
      form.classList.toggle("dbt-previous-input", sourceChoice.value === "previous");
      const previous = remember ? readTableSettings() : {};
      controls = Object.create(null);
      userControls.replaceChildren();
      const table = currentInput();
      const op = operation.value;
      methodNote.textContent = operationHelp[op] || "";
      if (!table) return;
      const stats = profile(table);
      const columns = allFields(table);
      const numeric = stats.columns.map((column, index) => column.type === "number" ? index : -1).filter(index => index >= 0);
      const nominal = stats.columns.map((column, index) => column.type === "text" ? index : -1).filter(index => index >= 0);
      if (methods[op]) {
        const method = control("method", op === "validate" ? "校验规则" : "方法", { options: methods[op], value: previous.method });
        if (op === "impute" || op === "select" || op === "balance" || op === "validate") {
          method.addEventListener("change", () => renderTableSettings(true));
        }
      }
      const method = controls.method?.value;
      if (op === "geography") {
        const guessed = Geography.detectFields(columns, table.rows.slice(0, 200));
        control("cityIndex", "城市字段", { options: [[-1, "仅核对省份"], ...columns], value: guessed.city });
        control("provinceIndex", "省份字段", { options: [[-1, "不限定省份"], ...columns], value: guessed.province });
        previewScope();
        return;
      }
      if (op === "dedupe") {
        userControls.append(makeElement(document, "p", "muted", "比较整行的全部字段，保留首次出现的记录。"));
        previewScope();
        return;
      }
      const useTarget = op === "balance" || (op === "select" && (method === "pearson" || method === "anova"));
      if (useTarget) {
        const candidate = stats.columns.findIndex(column => /标签|label|class|target|^y$/i.test(column.name));
        const choice = candidate >= 0 ? candidate : (method === "pearson" ? (numeric.at(-1) ?? columns.length - 1) :
          (nominal.at(-1) ?? columns.length - 1));
        control("target", op === "balance" ? "标签字段" : "目标字段", {
          options: columns, value: previous.target ?? choice,
        });
      }
      const matrix = op === "correlation" || op === "pca" || op === "select" || method === "smote";
      let preferred = op === "encode" || method === "mode" ? nominal : numeric;
      if (op === "validate" && method !== "range") preferred = columns.map(([index]) => index);
      if (useTarget) preferred = preferred.filter(index => index !== Number(controls.target.value));
      if (!preferred.length && !matrix) preferred = columns.map(([index]) => index);
      const chosen = preferred.slice(0, matrix ? 12 : 1);
      if (op === "pca") {
        control("components", "主成分数", { value: previous.components ?? Math.max(1, Math.min(2, chosen.length)), min: 1, max: 24 });
        control("standardized", "对特征做 Z-score 标准化", { type: "checkbox", value: previous.standardized ?? true });
      }
      if (op === "impute" && method === "constant") {
        control("value", "填充常量", { value: previous.value ?? "", type: "text" });
      }
      if (op === "impute" && method !== "drop") {
        if (["mean", "median", "mode"].includes(method)) {
          const group = control("groupIndex", "填补范围", { options: [[-1, "使用全表"], ...columns.map(([i, name]) => [i, "按 " + name + " 分组"])],
            value: previous.groupIndex ?? -1 });
          group.addEventListener("change", () => renderTableSettings(true));
          if (Number(group.value) >= 0) {
            control("minGroup", "每组最少有效观测", { value: previous.minGroup ?? 3, min: 1, max: 1000000, hint: "未达门槛时保留缺失" });
            methodNote.textContent = "每组单独估计填充值。分组列和填补列须不同。数值插补会对有足够观测的组做遮蔽试验，比较全表与组内的估计误差。";
          }
        }
        control("indicators", "保留填充前的缺失标记", { value: previous.indicators ?? false, type: "checkbox" });
      }
      if (op === "validate") {
        control("action", "违规行处理", { options: validationActions, value: previous.action });
        if (method === "range") {
          const bound = { min: null, required: false, step: "any" };
          control("minimum", "数值下限（含）", { ...bound, value: previous.minimum });
          control("maximum", "数值上限（含）", { ...bound, value: previous.maximum, hint: "至少填写一个边界" });
        }
        if (method === "allowed") {
          control("allowedValues", "允许值", { value: previous.allowedValues, type: "textarea", hint: "每行一个值，区分大小写" });
        }
      }
      if (op === "outliers") {
        const rule = control("rule", "判定依据", { options: [["iqr", "四分位距 IQR"], ["mad", "中位绝对偏差 MAD"]], value: previous.rule });
        const factor = control("factor", "阈值倍数", { value: previous.factor ?? 1.5, min: 0.01, max: 100, step: "any" });
        rule.addEventListener("change", () => {
          factor.value = rule.value === "mad" ? "3" : "1.5";
          methodNote.textContent = rule.value === "mad" ?
            "使用中位数和绝对偏差估计范围。MAD 为零或没有有效值时跳过该字段，标记留空。建议先添加标记再检查原值。" : operationHelp.outliers;
        });
      }
      if (op === "discretize") {
        control("bins", "分箱数", { value: previous.bins ?? 5, min: 2, max: 100 });
      }
      if (op === "balance" && method !== "weights") {
        control("seed", "随机种子", { value: previous.seed ?? 2026, min: 0, max: 4294967295 });
        if (method === "smote") control("neighbors", "同类近邻数", { value: previous.neighbors ?? 5, min: 1, max: 30 });
      }
      if (op === "select") {
        if (method === "redundancy") control("threshold", "绝对相关阈值", {
          value: previous.threshold ?? 0.9, min: 0.01, max: 1, step: "any",
        });
        else control("keep", "保留字段数", { value: previous.keep ?? Math.max(1, Math.min(3, chosen.length)), min: 1 });
      }
      if (op !== "balance" || method === "smote") {
        const remembered = previous.columns?.filter(index => table.columns[index] != null);
        const active = remembered?.length ? remembered : chosen;
        const heading = op === "select" ? "候选特征" : method === "smote" ? "插值用数值特征" :
          op === "validate" ? "校验字段" : "处理字段";
        checkboxFields(table, stats, active, heading, matrix ? 24 : Infinity);
      }
      previewScope();
    }

    function initialTime(stats) {
      const typed = stats.columns.findIndex(column => column.type === "time");
      if (typed >= 0) return typed;
      return stats.columns.findIndex(column => /时间|时刻|日期|^(?:t|date|time|timestamp|datetime)(?:$|[_ -]|(?:ms|s)$)/i.test(column.name));
    }

    function timeUnit(index) {
      const column = source.columns[index] ?? "";
      return /毫秒|(?:^|[^a-z0-9])ms(?:$|[^a-z0-9])|(?:timestamp|time|date)ms$|millis(?:econds?)?$/i.test(column) ? "ms" : "s";
    }

    function readTimeSettings() {
      const settings = Object.fromEntries(Object.entries(controls).map(([name, input]) => [
        name, input.type === "number" || ["timeIndex", "valueIndex", "groupIndex"].includes(name) ? Number(input.value) : input.value,
      ]));
      if (settings.decomposition === "auto" && !controls.period.value) settings.decomposition = "none";
      return settings;
    }

    function previewDecomposition(table, settings) {
      clearTimeout(recommendationTimer);
      const note = decompositionControls.querySelector("[data-decomposition-recommendation]");
      note.hidden = controls.decomposition.value === "none";
      if (note.hidden) return;
      if (!settings.period) {
        note.textContent = controls.decomposition.value === "auto" ?
          "填写季节周期后，将根据处理后的读数推荐分解方式。留空时跳过分解。" : "请填写一个周期包含的采样点数。";
        return;
      }
      const deferred = "数据量较大，将在运行时逐组计算推荐方式和依据。";
      if (table.rows.length > 20000) {
        note.textContent = deferred;
        return;
      }
      note.textContent = "正在比较分解方式…";
      recommendationTimer = setTimeout(() => {
        if (!note.isConnected) return;
        try {
          const groups = settings.groupIndex < 0 ? [{ table }] : partitionTimeGroups(table, settings.groupIndex).groups;
          if (!groups.length) throw new Error("分组字段没有有效分组值。");
          const lines = groups.slice(0, 3).map(group => {
            const info = runTimeSeries(group.table, settings, group.positions, true);
            return (group.label ? group.label + " · " : "") + describeDecomposition(info);
          });
          if (groups.length > 3) lines.push("预览前 3 组，运行后可核对全部 " + groups.length + " 组。");
          note.textContent = lines.join("\n");
        } catch (error) {
          note.textContent = error.message;
        }
      }, 180);
    }

    function timeStageFields(section, title) {
      const fields = makeElement(document, "div", "dbt-controls");
      section.replaceChildren(makeElement(document, "legend", null, title), fields);
      return fields;
    }

    function renderTimeSettings() {
      controls = Object.create(null);
      selectors.replaceChildren();
      const alignment = makeElement(document, "fieldset", "dbt-fieldset dbt-time-stage-controls");
      const readings = makeElement(document, "fieldset", "dbt-fieldset dbt-time-stage-controls");
      userControls.replaceChildren(alignment, readings);
      const alignmentFields = timeStageFields(alignment, "时间轴与重采样");
      const readingFields = timeStageFields(readings, "异常、缺失与缩放");
      const columns = allFields(source);
      const stats = profile(source);
      const timeIndex = initialTime(stats);
      const demoKey = dataset.assets?.[0]?.demoKey;
      const stationDemo = demoKey === "time";
      const demoPeriod = stationDemo ? 48 : demoKey === "signal" ? 32 : "";
      const indexControl = control("timeIndex", "时间字段", { options: [[-1, "按原始行序"], ...columns], value: timeIndex }, selectors);
      const valueControl = control("valueIndex", "读数字段", { options: columns, value: initialReading(stats, timeIndex) }, selectors);
      const units = control("timeUnit", "数字时间单位", { options: [["s", "秒"], ["ms", "毫秒"]], value: timeUnit(timeIndex) }, selectors);
      const group = control("groupIndex", "分组字段", { options: [[-1, "单一序列"]], hint: "各组分别对齐和处理" }, selectors);
      const gaps = control("gapFactor", "采样间隙判定倍数", { value: 2, min: 1.01, step: "any", hint: "与中位间隔比较" }, alignmentFields);
      control("duplicates", "重复时间", { options: [...aggregationMethods, ["keep", "保留重复时间"]] }, alignmentFields);
      const interval = control("interval", "重采样间隔（秒）", { value: stationDemo ? 1800 : 0, step: "any", hint: "填 0 保留采样时刻" }, alignmentFields);
      const aggregate = control("aggregation", "重采样区间聚合", { options: aggregationMethods }, alignmentFields);
      const anchor = control("anchor", "重采样对齐原点", {
        options: [["first", "首个有效时刻"], ["zero", "绝对时间 0 秒"]], value: stationDemo ? "zero" : "first",
      }, alignmentFields);
      const anomaly = control("anomaly", "IQR 异常读数", { options: [...outlierMethods, ["none", "关闭检测"]] }, readingFields);
      const factor = control("anomalyFactor", "异常 IQR 倍数", { value: 1.5, min: 0.01, max: 100, step: "any" }, readingFields);
      const imputation = control("imputation", "缺失读数", { value: stationDemo ? "linear" : "none", options: timeImputationMethods }, readingFields);
      const maxGap = control("maxGap", "最大插补跨度（秒）", { value: 0, step: "any",
        hint: "按缺失段边界的时距判断，超限保留整段。填 0 取消上限。" }, readingFields);
      control("scaling", "数值缩放", { options: scaleMethods }, readingFields);

      const options = timeStageFields(decompositionControls, "时序分解");
      const mode = control("decomposition", "分解模式", {
        options: [["auto", "自动推荐"], ["additive", "加性分解"], ["multiplicative", "乘性分解"], ["none", "关闭"]], value: "auto",
      }, options);
      const period = control("period", "季节周期（点）", { value: demoPeriod, min: 2, max: 50000 }, options);
      const guidance = stationDemo
        ? "示例预设 30 分钟重采样与线性插值，日周期为 48 点。"
        : demoKey === "signal" ? "振动示例每秒采样 32 次，预设 32 点周期。"
        : "按一个周期包含的采样点数填写。每 30 分钟采样的日周期为 48 点。";
      const recommendation = makeElement(document, "p", "dbt-recommendation");
      recommendation.dataset.decompositionRecommendation = "";
      recommendation.setAttribute("role", "status");
      decompositionControls.append(makeElement(document, "p", "dbt-decomposition-guide",
        guidance + "分解需等间隔、无缺失，至少两个完整周期。波动幅度固定时用加性，随水平成比例变化且读数均为正时可用乘性。"), recommendation);
      const windowFields = timeStageFields(windowControls, "滑动窗口特征");
      const window = control("windowSize", "窗口点数", { value: 0, max: 100000, hint: "填 0 停用滑动窗口" }, windowFields);
      const step = control("windowStep", "窗口步长（点）", { value: 1, min: 1, max: 100000 }, windowFields);

      function updateControls() {
        aggregate.disabled = Number(interval.value) <= 0;
        anchor.disabled = aggregate.disabled;
        factor.disabled = anomaly.value === "none";
        maxGap.disabled = !gapFillMethods.has(imputation.value);
        step.disabled = Number(window.value) <= 0;
        period.disabled = mode.value === "none";
        period.required = mode.value !== "auto" && !period.disabled;
      }
      function updateFields() {
        const index = Number(indexControl.value);
        units.disabled = index < 0;
        if (Number(valueControl.value) === index) valueControl.value = String(initialReading(stats, index));
        setOptions(group, [[-1, "单一序列"], ...columns.filter(([field]) => field !== index && field !== Number(valueControl.value))], group.value);
      }
      function refreshFields() {
        updateFields();
        paintSourcePlot();
      }
      indexControl.addEventListener("change", () => {
        units.value = timeUnit(Number(indexControl.value));
        refreshFields();
      });
      valueControl.addEventListener("change", refreshFields);
      for (const input of [units, gaps, group]) input.addEventListener("change", paintSourcePlot);
      for (const input of [mode, anomaly, imputation]) input.addEventListener("change", updateControls);
      for (const input of [interval, window]) input.addEventListener("input", updateControls);
      updateFields();
      const demoGroup = stationDemo ? source.columns.indexOf("站点") : -1;
      if (demoGroup >= 0 && partitionTimeGroups(source, demoGroup).groups.length > 1) group.value = String(demoGroup);
      updateControls();
      previewScope();
    }

    function previewBlock(title, table) {
      const card = makeElement(document, "div", "dbt-card");
      card.append(makeElement(document, "h4", null, title), renderGrid(document, title, table.columns, table.rows));
      return card;
    }

    function configurationSummary(input, config) {
      const settings = [];
      if (config.columns.length) settings.push("字段 " + config.columns.map(index => input.columns[index]).join("、"));
      for (const [name, control] of Object.entries(controls)) {
        if (control.disabled || config[name] == null || config[name] === "") continue;
        const label = control.labels[0].querySelector("span").textContent;
        let value = config[name];
        if (control.tagName === "SELECT") value = control.selectedOptions[0].textContent;
        if (control.tagName === "TEXTAREA") value = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join("、");
        if (control.type === "checkbox") value = value ? "是" : "否";
        settings.push(label + " " + value);
      }
      return settings.join(" · ");
    }

    function evidenceDetails(table, name = table.title, open = false) {
      const details = makeElement(document, "details", "dbt-details");
      details.open = open;
      details.append(makeElement(document, "summary", null, name),
        renderGrid(document, name, table.headers, table.rows, 10));
      return details;
    }

    function comparisonPlots(current) {
      const block = makeElement(document, "div", "dbt-section");
      const charts = makeElement(document, "div", "dbt-section");
      const picker = current.groupPlots?.length > 1 ? field(block, "查看处理后分组", {
        options: current.groupPlots.map(({ label }, index) => [index, label]),
      }) : null;
      if (picker) {
        picker.name = "resultGroup";
        picker.parentElement.classList.add("dbt-group-picker");
      }
      block.append(charts);
      function paint() {
        charts.replaceChildren();
        const group = current.groupPlots?.[Number(picker?.value ?? 0)];
        const plots = group?.plots ?? current.evidence.plots;
        const info = (group ?? current).decomposition;
        const componentPlots = info?.plots ?? [];
        const overview = plots.slice(0, plots.length - componentPlots.length);
        if (overview.length) {
          const grid = makeElement(document, "div", "dbt-result-plots");
          grid.append(...overview.map(plot => chartCard(document, plot)));
          charts.append(grid);
        }
        if (componentPlots.length) {
          const section = makeElement(document, "section", "dbt-section dbt-decomposition-output");
          const title = "时序分解结果";
          section.setAttribute("aria-label", title);
          const grid = makeElement(document, "div", "dbt-result-plots");
          grid.append(...componentPlots.map(plot => chartCard(document, plot)));
          section.append(makeElement(document, "h4", null, title + " · " + decompositionNames[info.method]),
            makeElement(document, "p", "dbt-recommendation", describeDecomposition(info)),
            makeElement(document, "p", "dbt-decomposition-guide", decompositionFormula(info.method)), grid);
          charts.append(section);
        } else if (info?.error) {
          charts.append(makeElement(document, "p", "dbt-recommendation", "未执行时序分解。" + describeDecomposition(info)));
        }
      }
      picker?.addEventListener("change", paint);
      paint();
      return block;
    }

    function renderResult() {
      resultHost.replaceChildren();
      const current = result;
      const evidence = result.evidence;
      const head = makeElement(document, "div", "dbt-header");
      const title = makeElement(document, "h3", null, evidence.title);
      const toolbar = makeElement(document, "div", "dbt-actionbar dbt-exports");
      const label = evidence.title.replace(/[（(].*$/, "");
      const choices = [{ name: "处理结果", table: result.table }, ...result.extras];
      const output = choices.length === 1 ? null : field(toolbar, "输出表", {
        options: choices.map((item, index) => [index, item.name]),
      });
      if (output) output.name = "output";
      const selectOutput = () => choices[Number(output?.value || 0)];
      const base = fileName(dataset.name.replace(/\.[^.]*$/, "") + " · " + label);
      const exportName = item => base + (item === choices[0] ? "" : " · " + fileName(item.name));

      function action(text, callback, style) {
        const button = makeButton(document, text, style);
        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            await callback();
          } catch (error) {
            if (result === current) message(error.message, true);
          } finally {
            button.disabled = false;
          }
        });
        toolbar.append(button);
      }

      if (typeof download === "function") {
        action("下载 CSV", () => {
          const item = selectOutput();
          download(csvBlob(item.table), exportName(item) + ".csv");
        });
        action("下载 JSON", () => {
          const item = selectOutput();
          download(jsonBlob(records(item.table)), exportName(item) + ".json");
        });
      }
      if (typeof downloadZip === "function") {
        action("下载结果 ZIP", () => {
          const items = choices.map(item => ({ path: fileName(item.name) + ".csv", blob: csvBlob(item.table) }));
          items.push({ path: "处理结果.json", blob: jsonBlob(records(result.table)) }, { path: "处理参数.json", blob: jsonBlob({
            source: dataset.name, steps: result.history, stages: result.stages, findings: evidence.findings,
          }) });
          return downloadZip(base + ".zip", items);
        });
      }
      if (typeof saveTable === "function") {
        action("保存为工作区数据集", async () => {
          const item = selectOutput();
          const project = result.stepId ? { step: result.stepId, output: choices.indexOf(item) } : undefined;
          await saveTable(exportName(item), item.table, project);
          if (result === current) message("已保存到工作区，可以继续处理或在数据大屏使用。");
        }, "primary");
      }
      if (!isTime && result.table.rows.length && result.table.columns.length) {
        action("用结果继续处理", () => {
          resetRecipes();
          sourceChoice.value = "previous";
          if (current.config.operation === "coerce") operation.value = "impute";
          renderTableSettings();
          if (current.config.operation === "coerce") {
            for (const box of form.querySelectorAll('input[name="fields"]')) box.checked = current.config.columns.includes(Number(box.value));
            if (controls.indicators) controls.indicators.checked = true;
          }
          previewScope();
          message("已选用上一轮输出。请核对本步操作与字段，再运行。");
          operation.focus({ preventScroll: true });
          processing.scrollIntoView({ block: "start" });
        }, "secondary");
      }
      if (typeof onDiagnostic === "function") action("将结果加入报告", () => sendEvidence(resultEvidence()), "ghost");

      const notes = makeElement(document, "ul", "dbt-findings");
      for (const finding of evidence.findings) notes.append(makeElement(document, "li", null, finding));
      for (const suggestion of evidence.suggestions) notes.append(makeElement(document, "li", "muted", suggestion));

      const previews = makeElement(document, "div", "dbt-comparison");
      const after = makeElement(document, "div");
      const updatePreview = () => {
        const item = selectOutput();
        after.replaceChildren(previewBlock(item === choices[0] ? "处理后" : item.name, item.table));
      };
      updatePreview();
      output?.addEventListener("change", updatePreview);
      previews.append(previewBlock("处理前", result.input), after);

      head.append(title);
      resultHost.append(head, notes);
      if (batchResults) {
        global.DataBeautyPresets.resultPicker(resultHost, batchResults, batchResults.indexOf(current), index => {
          result = batchResults[index];
          if (sourceChoice.value === "previous") renderTableSettings();
          renderResult();
        });
      }
      for (const assessment of evidence.assessments || []) {
        const review = makeElement(document, "div", "workflow-method");
        review.append(makeElement(document, "strong", null, assessment.title),
          makeElement(document, "p", null, assessment.evidence + assessment.impact),
          makeElement(document, "p", null, "复核方法 · " + assessment.check));
        resultHost.append(review);
      }
      if (result.audit?.examples.length) {
        const examples = result.audit.examples.map(([row, field, before, after, change]) =>
          [row, field, blank(before) ? "（空白）" : before, blank(after) ? "（空白）" : after, change]);
        const audit = detail(["输入行号", "字段", "处理前", "处理后", "变化"], examples,
          "核对变更样本 · " + (result.history.length > 1 ? "上一轮输出行号" : "原始数据行号") + "（前 12 个变更）");
        const check = evidenceDetails(audit, audit.title, true);
        check.dataset.changeAudit = "";
        resultHost.append(check);
      }
      if (result.stages) resultHost.append(evidenceDetails(result.stages, result.stages.title, true));
      if (!isTime) {
        const history = detail(["步骤", "输入", "参数", "输出"], result.history.map((step, index) => [
          (index + 1) + " · " + step.title,
          (index ? "上一轮结果" : "原始数据") + " · " + display(step.rows) + " 行 × " + display(step.columns.length) + " 列",
          step.summary,
          display(step.outputRows) + " 行 × " + display(step.outputColumns) + " 列",
        ]), "已执行的表格步骤");
        resultHost.append(evidenceDetails(history, history.title, true));
      }
      if (evidence.plots.length) resultHost.append(comparisonPlots(result));
      resultHost.append(toolbar, previews);
      const evidenceTitles = evidence.tables.length === result.extras.length ?
        result.extras.map(extra => extra.name) : evidence.tables.map((_, index) => index === 0 ? "处理统计" :
          (result.extras[index - 1]?.name ?? "统计表 " + (index + 1)));
      evidence.tables.forEach((table, index) => {
        if (table !== result.stages) resultHost.append(evidenceDetails(table, table.title ?? evidenceTitles[index]));
      });
    }

    function resultEvidence(current = result) {
      const evidence = { ...current.evidence, stepId: current.stepId };
      if (!isTime) evidence.tables = [detail(["步序", "操作", "本步输入", "所用参数", "输出行数"],
        current.history.map((step, i) => [i + 1, step.title, i ? "上步输出" : "原始数据", step.summary, step.outputRows]),
        "本次处理路径 · 数值变更以最后一步的输入为基准"), ...evidence.tables];
      return evidence;
    }

    overviewReport.addEventListener("click", () => sendEvidence(sourceEvidence));
    chartPicker.addEventListener("change", paintSourcePlot);
    function resetRecipes() {
      processing.querySelector("[data-recipes]")?.dispatchEvent(new Event("reset-recipes"));
    }
    function chooseOperation(toggle) {
      const recipes = processing.querySelector("[data-recipes]");
      if (!recipes || (!toggle && !recipes.hasAttribute("data-has-steps"))) return false;
      recipes.dispatchEvent(new CustomEvent("table-operation", { detail: {
        operation: operation.value, name: operation.selectedOptions[0].textContent, toggle,
      } }));
      return true;
    }
    stepToggle?.addEventListener("click", () => chooseOperation(true));
    operation?.addEventListener("change", () => {
      if (!chooseOperation(false)) renderTableSettings();
    });
    sourceChoice?.addEventListener("change", () => {
      resetRecipes();
      renderTableSettings();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      const batch = processing.querySelector("[data-recipes][data-batch] [data-recipe-run]");
      if (batch) batch.click();
      else run();
    });
    function recordResult(next, input, previous, summary) {
      const stepId = onRecord?.({ kind: isTime ? "time" : "table", title: next.evidence.title, previous: previous?.stepId,
        settings: next.config, outputTable: next.table, inputTable: previous ? input : null });
      const step = { settings: next.config, title: next.evidence.title, columns: input.columns, rows: input.rows.length,
        outputRows: next.table.rows.length, outputColumns: next.table.columns.length };
      if (!isTime) step.summary = summary;
      return { ...next, input, stepId, history: [...(previous?.history || []), step] };
    }

    function run() {
      const input = currentInput();
      if (!input) return;
      try {
        const config = isTime ? readTimeSettings() : readTableSettings();
        const next = isTime ? runTime(input, config) : runTable(input, config);
        const previous = sourceChoice?.value === "previous" ? result : null;
        result = recordResult(next, input, previous, isTime ? undefined : configurationSummary(input, next.config));
        batchResults = null;
        if (sourceChoice) {
          setOptions(sourceChoice, [["source", "原始数据"], ["previous", "上一轮处理结果"]], sourceChoice.value);
          if (sourceChoice.value === "previous") renderTableSettings();
        }
        renderResult();
        const output = "输出 " + display(result.table.rows.length) + " 行 × " + display(result.table.columns.length) + " 列。";
        if (next.decomposition?.error) {
          const warning = output + (next.groupPlots ? "" : "时序分解未执行。") + next.decomposition.error;
          message(warning, true);
          return { warning };
        }
        message("已完成。" + output);
        return true;
      } catch (error) {
        message(error.message, true);
        return false;
      }
    }

    return {
      reviewInput() { return isTime ? readTimeSettings() : {}; },
      setBatchMode(enabled, count) {
        if (isTime) return;
        execute.textContent = enabled ? "运行已选步骤" : "运行处理";
        sourceChoice.disabled = enabled;
        stepToggle.hidden = false;
        stepToggle.textContent = count ? "移除当前步骤" : "加入已选步骤";
        stepHint.textContent = count ?
          "从下拉框选择新操作即可加入步骤。选择已加入的操作可继续调参。" :
          "可直接运行单项。想组合多步，先将当前操作加入已选步骤，再选择其他操作。";
        if (!enabled) sourceChoice.options[0].textContent = "原始数据";
      },
      readPreset(selectedOperation) {
        const settings = readTableSettings();
        // A change event has already switched the picker, but the controls still
        // describe the outgoing step until configure() builds the incoming form.
        if (selectedOperation) settings.operation = selectedOperation;
        return { settings, summary: configurationSummary(source, settings), invalid: !form.checkValidity() };
      },
      applyPreset(plan, { editing = false, previousStep, previousPlan } = {}) {
        if (!source?.columns.length) throw new Error("请先选择有字段的数据表。");
        if (isTime) {
          const settings = { gapFactor: 2, duplicates: "mean", interval: 0, aggregation: "mean", anchor: "first",
            anomaly: "mark", anomalyFactor: 1.5, imputation: "none", maxGap: 0, scaling: "none",
            decomposition: "none", period: "", windowSize: 0, windowStep: 1, ...plan };
          for (const [name, value] of Object.entries(settings)) {
            if (!previousPlan || previousPlan[name] !== plan[name]) controls[name].value = String(value);
          }
          controls.interval.dispatchEvent(new Event("input"));
          previewScope();
          message("已保留当前时间、读数、单位和分组设置。");
        } else {
          this.configure(plan, true);
          if (editing) {
            sourceChoice.options[0].textContent = previousStep ? "「" + previousStep + "」的输出" : "原始数据";
            message("");
          }
        }
      },
      runPreset() { return form.reportValidity() && run(); },
      runBatch({ batch, chainLength }) {
        // Compute first. A failing step must not publish a partial run or overwrite earlier output.
        let input = source;
        const results = batch.map(({ name, settings, invalid }, index) => {
          if (invalid) throw new Error("请检查「" + name + "」中未填或超出范围的参数。");
          const { column, ...config } = settings;
          config.columns ??= Number.isInteger(column) ? [column] : [];
          if (config.operation === "validate") config.action ??= "audit";
          try {
            const next = runTable(input, config);
            if (index < chainLength) input = next.table;
            return next;
          } catch (error) { throw new Error("「" + name + "」未完成。" + error.message); }
        });
        let previous = null;
        batchResults = results.map((next, index) => {
          const { name, summary } = batch[index];
          const item = recordResult(next, previous?.table ?? source, previous, summary);
          item.name = name;
          if (index < chainLength) previous = item;
          onDiagnostic?.(retainEvidence(resultEvidence(item), dataset.name));
          return item;
        });
        result = batchResults.at(-1);
        setOptions(sourceChoice, [["source", sourceChoice.options[0].textContent], ["previous", "上一轮处理结果"]], "source");
        renderResult();
        message("已完成 " + batch.length + " 项，可逐项查看或下载结果。");
        return true;
      },
      getReportEvidence() {
        if (!result || !dataset) return null;
        return retainEvidence(resultEvidence(), dataset.name);
      },
      configure(plan, fromPreset = false) {
        if (isTime || !source || !plan || !Object.hasOwn(tableOperations, plan.operation)) return;
        if (!fromPreset) resetRecipes();
        sourceChoice.value = "source";
        operation.value = plan.operation;
        renderTableSettings();
        if (plan.method && controls.method) {
          controls.method.value = plan.method;
          renderTableSettings(true);
        }
        if (Number.isInteger(plan.groupIndex) && controls.groupIndex) {
          controls.groupIndex.value = String(plan.groupIndex);
          renderTableSettings(true);
          if (controls.minGroup) controls.minGroup.value = String(plan.minGroup);
        }
        if (controls.target && Number.isInteger(plan.target)) controls.target.value = String(plan.target);
        const chosen = plan.columns ?? (Number.isInteger(plan.column) ? [plan.column] : null);
        if (chosen) {
          for (const box of form.querySelectorAll('input[name="fields"]')) box.checked = chosen.includes(Number(box.value));
        }
        if (controls.indicators) controls.indicators.checked = plan.indicators ?? true;
        if (controls.action) controls.action.value = plan.action ?? "audit";
        if (controls.rule && plan.rule) {
          controls.rule.value = plan.rule;
          controls.rule.dispatchEvent(new Event("change"));
        }
        for (const [name, input] of Object.entries(controls)) {
          if (!Object.hasOwn(plan, name)) continue;
          if (input.type === "checkbox") input.checked = Boolean(plan[name]);
          else input.value = plan[name] ?? "";
        }
        previewScope();
        message("已带入原始数据和建议参数，尚未执行。请核对后点击「运行处理」。");
      },
      setDataset(next) {
        clearTimeout(recommendationTimer);
        dataset = next;
        source = next?.table ? normalizeTable(next.table) : null;
        result = null;
        batchResults = null;
        sourceEvidence = null;
        resultHost.replaceChildren();
        chartPicker.replaceChildren();
        message("");
        root.hidden = !next;
        overview.hidden = !source;
        processing.hidden = !source;
        if (!source) return;
        execute.disabled = !source.columns.length;
        if (isTime) renderTimeSettings();
        else {
          stepToggle.hidden = true;
          stepHint.textContent = "";
          sourceChoice.disabled = false;
          execute.textContent = "运行处理";
          operation.value = "impute";
          setOptions(sourceChoice, [["source", "原始数据"]]);
          renderTableSettings();
        }
        quality.open = false;
        renderOverview();
      },
    };
  }

  const api = { runTable, runTime, imputationStudy, mount };
  if (commonJS) module.exports = api;
  else global.DataBeautyTabularWorkbench = api;
})(globalThis);
