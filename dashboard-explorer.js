(function exposeExplorer(root) {
  "use strict";

  const Core = root.DataBeautyCore || (typeof require === "function" ? require("./core.js") : null);
  const palette = ["#225ebd", "#40afde", "#193d7e", "#789ade", "#0879a7", "#a0c8ff", "#395898"];
  const charts = {
    bar: "柱状图", line: "折线图", time: "时序折线 · 可播放", scatter: "散点图", bubble: "气泡图", pie: "环形图",
    hist: "直方图", box: "箱线图", heatmap: "分组热力图", corr: "相关性热力图", radar: "雷达图",
    map: "地理散点图", geoheat: "地理热力图 · 省域或点位", region: "世界分级图 · 国家或地区"
  };
  const sums = { count: "行数", sum: "求和", mean: "均值", median: "中位数", min: "最小值", max: "最大值" };
  const mapCharts = new Set(["map", "geoheat", "region"]);
  const earthMap = "databeauty-earth", chinaMap = "databeauty-china", chinaProvinceMap = "databeauty-china-provinces";
  const regionAliases = new Map([
    ["People's Republic of China", ["中国", "China", "PRC"]],
    ["United States of America", ["United States", "USA", "US"]],
    ["United Kingdom", ["UK"]],
    ["South Korea", ["韩国", "Republic of Korea"]],
    ["North Korea", ["朝鲜", "DPRK"]],
    ["Czech Republic", ["Czechia"]],
  ]);
  const pointLimit = 50000;
  const playbackDurationMs = 12000;
  const provinceColors = ["#99d8ff", "#57b0f3", "#2784e3", "#1957ba", "#102f82"];
  const noDataColor = "#f9fcff";
  const numberFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });
  const scientificFormatter = new Intl.NumberFormat("zh-CN", { notation: "scientific", maximumSignificantDigits: 5 });
  const html = (value) => String(value ?? "").replace(/[&<>"']/g, (symbol) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[symbol]);
  const number = (value) => Core.toNumber(value);
  const format = (value) => value === null ? "—" : typeof value === "number" ? numberFormatter.format(value) : value;
  const cellText = (value) => String(value ?? "").trim();
  const validField = (index) => Number.isInteger(index) && index >= 0;
  let explorerCount = 0;

  function rowFilter({ category, time }) {
    const categoryValue = cellText(category?.value);
    const useCategory = validField(category?.field) && categoryValue !== "";
    const start = cellText(time?.start), end = cellText(time?.end);
    const useTime = validField(time?.field) && (start !== "" || end !== "");
    if (!useCategory && !useTime) return null;
    const calendar = time?.mode === "calendar";
    const readTime = calendar ? (value) => Core.toTime(value, time.unit === "ms" ? "ms" : "s") : number;
    const bound = (value, fallback) => {
      if (!value) return fallback;
      const parsed = calendar && number(value) !== null ? null : readTime(value);
      if (parsed === null) throw new Error(calendar ? "时间筛选需填写有效的日期或日期时间，例如 2026-11-03。" : "时间筛选需填写数值时间。");
      return parsed;
    };
    const from = useTime ? bound(start, -Infinity) : -Infinity;
    const throughDay = useTime && calendar && /^\d{4}-\d{2}-\d{2}$/.test(end);
    const to = useTime ? bound(end, Infinity) + (throughDay ? 86400 : 0) : Infinity;
    if (from > to || (throughDay && from === to)) throw new Error("时间筛选的起点不能晚于终点。");
    return (row) => {
      if (useCategory && cellText(row[category.field]) !== categoryValue) return false;
      if (!useTime) return true;
      const value = readTime(row[time.field]);
      return value !== null && value >= from && (throughDay ? value < to : value <= to);
    };
  }

  function selectRows(rows, request, filters = {}) {
    const match = rowFilter(filters);
    const expression = request.trim().normalize("NFKC").replace(/\s*([-–—至])\s*/g, "$1");
    if (!expression && !match) return rows.map((row, index) => ({ row, index: index + 1 }));
    const chosen = [];
    function collect(start, end) {
      for (let index = start; index <= end; index++) {
        const row = rows[index - 1];
        if (!match || match(row)) chosen.push({ row, index });
      }
    }
    if (!expression) {
      collect(1, rows.length);
      return chosen;
    }
    const intervals = expression.split(/[，,、；;\s]+/).filter(Boolean).map((part) => {
      const match = /^(\d+)(?:[-–—至](\d+))?$/.exec(part);
      if (!match) throw new Error("行号格式应类似 1-20,24,29-35。");
      const start = Number(match[1]), end = Number(match[2] || match[1]);
      if (start < 1 || end < start || end > rows.length) throw new Error("行号须介于 1 和 " + rows.length + " 之间，区间按从小到大填写。");
      return [start, end];
    }).sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const range of intervals) {
      if (merged.length && range[0] <= merged.at(-1)[1] + 1) merged.at(-1)[1] = Math.max(merged.at(-1)[1], range[1]);
      else merged.push([...range]);
    }
    for (const [start, end] of merged) collect(start, end);
    return chosen;
  }

  function quantile(sorted, share) {
    if (!sorted.length) return null;
    const position = share * (sorted.length - 1);
    const lower = Math.floor(position);
    return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower);
  }

  function aggregate(values, method) {
    if (method === "count") return values.length;
    const available = values.filter((value) => value !== null && Number.isFinite(value));
    if (!available.length) return null;
    if (method === "median") return quantile(available.toSorted((a, b) => a - b), .5);
    if (method === "min") return available.reduce((a, b) => Math.min(a, b));
    if (method === "max") return available.reduce((a, b) => Math.max(a, b));
    const sum = available.reduce((a, b) => a + b, 0);
    const value = method === "sum" ? sum : sum / available.length;
    return Number.isFinite(value) ? value : null;
  }

  function group(rows, field) {
    const groups = new Map();
    for (const item of rows) {
      const value = field < 0 ? item.index : item.row[field];
      const key = String(value ?? "").trim() || "（空值）";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return groups;
  }

  function pearson(rows, left, right) {
    let n = 0, meanA = 0, meanB = 0, totalA = 0, totalB = 0, together = 0;
    for (const { row } of rows) {
      const a = number(row[left]), b = number(row[right]);
      if (a === null || b === null) continue;
      n++;
      const da = a - meanA, db = b - meanB;
      meanA += da / n;
      meanB += db / n;
      totalA += da * (a - meanA);
      totalB += db * (b - meanB);
      together += da * (b - meanB);
    }
    const r = together / Math.sqrt(totalA * totalB);
    return { r: n >= 3 && Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : null, n };
  }

  function timelineRows(rows, timeColumn, valueColumn, unit) {
    return rows.flatMap(({ row, index }) => {
      const time = Core.toTime(row[timeColumn], unit);
      const value = number(row[valueColumn]);
      return time === null || !Number.isFinite(time * 1000) || Math.abs(time) > 8640000000000 ? [] : [[time * 1000, value, index]];
    }).sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  }

  function timelineMode(rows, data, config, name) {
    const iso = rows.some(({ row }) => number(row[config.x]) === null && Core.toTime(row[config.x], config.unit) !== null);
    if (config.timeMode === "relative" && iso) throw new Error("相对时间轴需要数值时间。日期时间请使用 UTC 日期轴。");
    if (config.timeMode === "calendar" || iso) return "calendar";
    if (config.timeMode === "relative" || /相对|持续|时长|elapsed|relative/i.test(name)) return "relative";
    const epochLike = Math.abs(data[Math.floor(data.length / 2)][0]) >= 31536000000;
    return epochLike || /绝对|纪元|epoch|unix/i.test(name) ? "calendar" : "relative";
  }

  function timeLabel(milliseconds, mode) {
    if (mode === "relative") return format(milliseconds / 1000) + " 秒";
    return new Date(milliseconds).toISOString().replace("T", " ").replace(/(?:\.000)?Z$/, " UTC");
  }

  function numericTimeUnit(name) {
    return /毫秒|(?:^|[^a-z0-9])ms(?:$|[^a-z0-9])|(?:timestamp|time|date)ms$|millis(?:econds?)?$/i.test(name ?? "") ? "ms" : "s";
  }

  function geographicFields(choices, examples = []) {
    const nameOf = (name) => name.normalize("NFKC").trim().replace(/\s*\(.*\)$/, "").replace(/[_ -](?:deg(?:rees)?|度)$/i, "");
    const find = (pattern) => choices.find(([, name]) => pattern.test(nameOf(name)))?.[0] ?? -1;
    return {
      lon: find(/^(lon|lng|longitude|经度)$/i), lat: find(/^(lat|latitude|纬度)$/i),
      ...chinaGeography().detectFields(choices, examples.map(item => item.row)),
      country: find(/^(?:国家(?:名称)?|国家和地区|国家\/地区|country(?:[_ -]?name)?)$/i),
      category: find(/国家|城市|地区|city|country/i)
    };
  }

  function describeFields(rows, columns, selected) {
    const examples = sample(rows, 250);
    return selected.map((index) => {
      const values = examples.map(({ row }) => row[index]).filter((value) => !/^(?:|na|n\/a|nan|null|—)$/i.test(String(value ?? "").trim()));
      const name = columns[index];
      const numeric = values.length > 0 && values.filter((value) => number(value) !== null).length >= values.length * .8;
      const timeName = /^(?:time|timestamp|datetime|date|epoch|unix|时间|时间戳|时刻|日期|日期时间|相对时间)(?:[_ -]?(?:ms|s|sec|utc|seconds?|milliseconds?|毫秒|秒))?$/i.test(name);
      const time = values.length > 0 && (timeName || !numeric) &&
        values.filter((value) => Core.toTime(value, numericTimeUnit(name)) !== null).length >= values.length * .8;
      return { index, name, numeric, time, distinct: new Set(values.map((value) => String(value).trim())).size };
    });
  }

  function recommendChart(rows, columns, { selected = columns.map((_, index) => index), row = -1, column = -1, value = -1 } = {}) {
    const fields = describeFields(rows, columns, selected);
    const at = (index) => fields.find((field) => field.index === index);
    const categorical = (field) => field && !field.time && !field.numeric && field.distinct > 0;
    const measure = (field) => field?.numeric && !field.time;
    const first = at(row);
    const second = at(column);
    const pickedValue = at(value);
    const dimensions = [first, second].filter(Boolean);
    const locations = geographicFields(fields.map(({ index, name }) => [index, name]), sample(rows, 250));
    const geoIndexes = [locations.lon, locations.lat, locations.city, locations.province, locations.country];
    const usesLocation = dimensions.every(({ index }) => geoIndexes.includes(index));
    const metrics = fields.filter(measure);
    const ordinary = metrics.filter(({ name, index }) => !geoIndexes.includes(index) && !/^(?:index|id|序号|编号)$/i.test(name));
    const numerics = ordinary.length ? ordinary : metrics;
    const metric = measure(pickedValue) ? pickedValue : numerics.find((field) => !dimensions.includes(field));
    const groupBy = dimensions.find(categorical) || (!dimensions.length && !pickedValue ? fields.find((field) => categorical(field) && field.distinct <= 70) : null);
    const describe = (field) => "「" + field.name + "」";
    const config = { selected, method: metric ? "mean" : "count", y: metric?.index ?? -1 };

    if (usesLocation) {
      const examples = sample(rows, 250);
      const { lon, lat, city, province, category, country, cityHits, provinceHits } = locations;
      const explicit = dimensions.map(field => field.index);
      const weight = measure(pickedValue) ? value : -1;
      if (country >= 0 && (explicit.includes(country) || (!explicit.length && !cityHits && !provinceHits))) {
        return { ...config, type: "region", category: country, weight, method: weight < 0 ? "count" : "sum",
          reason: "按国家或地区汇总。可在数值栏选择指标，查看各地合计。" };
      }
      if (!explicit.includes(lon) && !explicit.includes(lat) && (cityHits || provinceHits)) {
        const byProvince = provinceHits && (explicit.includes(province) || (!explicit.includes(city) && provinceHits > cityHits));
        const field = byProvince ? province : city;
        return { ...config, type: "geoheat", locationMode: byProvince ? "province" : "city", city, province, weight,
          method: weight < 0 ? "count" : "sum", reason: "按「" + columns[field] + "」归入省级区域，" +
          (weight < 0 ? "颜色表示记录数。选择数值可比较各地指标。" : "颜色表示「" + columns[weight] + "」的省内合计。") };
      }
      if (lon >= 0 && lat >= 0 && geographicRows(examples, lon, lat, -1, -1).length) {
        return { ...config, type: "map", locationMode: "coordinates", lon, lat, category, weight: pickedValue?.numeric ? value : -1,
          reason: "识别到有效的经度和纬度字段，按坐标绘制位置。" };
      }
    }

    if (categorical(first) && categorical(second) && row !== column) {
      return { ...config, type: "heatmap", x: column, z: row,
        reason: describe(first) + "与" + describe(second) + "组成两个类别维度，比较交叉汇总。" };
    }
    const time = dimensions.find((field) => field.time) || (!dimensions.length && !pickedValue ? fields.find((field) => field.time) : null);
    const timeValue = measure(pickedValue) ? pickedValue : dimensions.find(measure) || metric;
    if (time && timeValue) {
      return { ...config, type: "time", x: time.index, y: timeValue.index, unit: numericTimeUnit(time.name),
        reason: "「" + timeValue.name + "」可沿" + describe(time) + "播放。" };
    }
    if (groupBy) {
      const y = measure(pickedValue) ? pickedValue : dimensions.find(measure) || metric;
      return { ...config, type: "bar", x: groupBy.index, y: y?.index ?? -1, method: y ? "mean" : "count", topGroups: 50,
        reason: describe(groupBy) + (y ? "适合比较各组的" + describe(y) + "。" : "适合比较各组的记录数。") };
    }
    const x = measure(second) ? second : measure(first) ? first : numerics[0];
    const y = measure(first) && first !== x ? first : measure(pickedValue) && pickedValue !== x ? pickedValue : numerics.find((field) => field !== x);
    if (x && y && !(pickedValue && !dimensions.length)) {
      const size = measure(pickedValue) && pickedValue !== x && pickedValue !== y ? pickedValue : null;
      return { ...config, type: size ? "bubble" : "scatter", x: x.index, y: y.index, z: size?.index ?? -1,
        reason: size ? "两个轴展示数值关系，气泡面积表示" + describe(size) + "。" : describe(x) + "与" + describe(y) + "可用于比较数值关系。" };
    }
    const distribution = measure(pickedValue) ? pickedValue : x;
    if (distribution) {
      return { ...config, type: "hist", y: distribution.index, reason: "查看" + describe(distribution) + "的数值分布。" };
    }
    return { ...config, type: "bar", x: (first || second || fields[0])?.index ?? -1, method: "count", topGroups: 50, reason: "按可用类别统计记录数。" };
  }

  function timeIndexAt(data, moment) {
    let lower = 0, upper = data.length;
    while (lower < upper) {
      const middle = (lower + upper) >>> 1;
      if (data[middle][0] <= moment) lower = middle + 1;
      else upper = middle;
    }
    return Math.max(0, lower - 1);
  }

  function geographicRows(rows, lon, lat, weight, category) {
    return rows.flatMap(({ row, index }) => {
      const x = number(row[lon]), y = number(row[lat]), value = weight >= 0 ? number(row[weight]) : 1;
      if (x === null || y === null || value === null || x < -180 || x > 180 || y < -90 || y > 90) return [];
      return [[x, y, value, (category >= 0 ? String(row[category] ?? "") : "") || "行 " + index, index]];
    });
  }

  function sample(values, maximum = pointLimit) {
    if (values.length <= maximum) return values;
    return Array.from({ length: maximum }, (_, index) => values[Math.round(index * (values.length - 1) / (maximum - 1))]);
  }

  function timelineEnvelope(data) {
    if (data.length <= pointLimit) return data;
    const width = Math.ceil((data.length - 2) / Math.floor((pointLimit - 2) / 3));
    const result = [data[0]];
    for (let i = 1; i < data.length - 1; i += width) {
      let low = -1, high = -1, missing = -1;
      for (let j = i; j < Math.min(data.length - 1, i + width); j++) {
        const value = data[j][1];
        if (value === null) { if (missing < 0) missing = j; continue; }
        if (low < 0 || value < data[low][1]) low = j;
        if (high < 0 || value >= data[high][1]) high = j;
      }
      const picked = [...new Set([low, high, missing])].filter(j => j >= 0).sort((a, b) => a - b);
      for (const j of picked) result.push(data[j]);
    }
    result.push(data.at(-1));
    return result;
  }

  function baseMap(map) {
    return { map, roam: true, scaleLimit: { min: .7, max: 25 }, itemStyle: { areaColor: "#e4f0fd", borderColor: "#87aed5", borderWidth: .65 }, emphasis: { disabled: true } };
  }

  function mapLegend() {
    return { left: "center", bottom: 13, orient: "horizontal", calculable: true, inRange: { color: provinceColors }, textStyle: { color: "#234876" } };
  }

  function usesChinaGeography(config) {
    return (config.type === "map" && config.locationMode === "city") ||
      (config.type === "geoheat" && ["city", "province"].includes(config.locationMode));
  }

  function usesProvinceFill(config) {
    return config.type === "geoheat" && (config.locationMode === "province" ||
      (config.locationMode === "city" && config.heatStyle !== "points"));
  }

  function chinaGeography() {
    return root.DataBeautyGeoChina || (typeof require === "function" ? require("./geo-china.js") : null);
  }

  function provinceMethod(weight, method) {
    return weight < 0 ? "count" : Object.hasOwn(sums, method) ? method : "sum";
  }

  function validLegendDomain(domain) {
    return Array.isArray(domain) && domain.length === 2 && domain.every(Number.isFinite) && domain[0] <= domain[1];
  }

  function legendNumber(value) {
    if (value && (Math.abs(value) < 0.001 || Math.abs(value) >= 1e9)) return scientificFormatter.format(value);
    return format(value);
  }

  function legendLabels(edges) {
    const formatted = edges.map(legendNumber);
    return new Set(formatted).size === edges.length ? formatted : edges.map(String);
  }

  function provinceLegend([min, max], locked, count) {
    const finalColor = provinceColors.length - 1;
    const colorAt = (index, last) => provinceColors[Math.round(index * finalColor / last)];
    let pieces;
    if (min === max) {
      pieces = [{ value: min, color: provinceColors[3], label: legendNumber(min) }];
    } else if (count && [min, max].every(Number.isSafeInteger) && max - min < provinceColors.length) {
      pieces = Array.from({ length: max - min + 1 }, (_, index) => {
        const value = min + index;
        return { value, label: legendNumber(value), color: colorAt(index, max - min) };
      });
    } else {
      const inner = [];
      for (let i = 1; i < provinceColors.length; i++) {
        const fraction = i / provinceColors.length;
        const edge = min * (1 - fraction) + max * fraction;
        if (edge > (inner.at(-1) ?? min) && edge < max) inner.push(edge);
      }
      const edges = [min, ...inner, max];
      const labels = legendLabels(edges);
      if (!inner.length) {
        pieces = edges.map((value, index) => ({ value, label: labels[index], color: colorAt(index, 1) }));
      } else {
        pieces = edges.slice(0, -1).map((low, index) => {
          const last = index === edges.length - 2;
          return { gte: low, [last ? "lte" : "lt"]: edges[index + 1], color: colorAt(index, edges.length - 2),
            label: labels[index] + "–" + labels[index + 1] };
        });
      }
    }
    if (!locked) return pieces;
    const [lower, upper = lower] = legendLabels(min === max ? [min] : [min, max]);
    return [{ lt: min, color: "#bdeaff", label: "< " + lower }, ...pieces,
      { gt: max, color: "#09194d", label: "> " + upper }];
  }

  function colorFor(pieces, value) {
    return pieces.find(p => p.value !== undefined ? value === p.value :
      (p.lt === undefined || value < p.lt) && (p.gt === undefined || value > p.gt) &&
      (p.gte === undefined || value >= p.gte) && (p.lte === undefined || value <= p.lte))?.color ?? noDataColor;
  }

  function mapError(message, issues) {
    return Object.assign(new Error(message), { issues });
  }

  function provinceChoropleth(rows, { locationMode, city = -1, province = -1, weight = -1, method, legendMode, legendDomain }, columns) {
    const byCity = locationMode === "city";
    if (byCity && (city < 0 || city >= columns.length)) throw new Error("请选择城市列。");
    if (!byCity && (province < 0 || province >= columns.length)) throw new Error("请选择省份列。");
    if (byCity && city === province) throw new Error("请分别选择城市和省份字段。");
    const China = chinaGeography();
    const totals = new Map();
    const diagnostics = { matched: 0, missing: 0, unmatched: 0, ambiguous: 0, invalidWeight: 0 };
    const aggregation = provinceMethod(weight, method);
    const measureLabel = aggregation === "count" ? "记录数（条）" : columns[weight];
    const metric = aggregation === "count" ? measureLabel : measureLabel + " · " + sums[aggregation];
    const resolve = (row) => byCity ? China.resolveCity(row[city], row[province]) : China.resolveProvince(row[province]);
    const provinceName = (match) => byCity ? match.city?.provinceName : match.provinceName;
    const measure = (row) => aggregation === "count" ? 1 : number(row[weight]);
    const summarize = ({ values, invalid }) => ({
      value: aggregate(values, aggregation), matched: values.length + invalid, records: values.length, invalid
    });
    function tally(groups, name, value) {
      if (!groups.has(name)) groups.set(name, { values: [], invalid: 0 });
      const total = groups.get(name);
      if (value === null) total.invalid++;
      else total.values.push(value);
    }

    const issues = [];
    for (const { row, index } of rows) {
      const match = resolve(row);
      diagnostics[match.status]++;
      const value = measure(row);
      if (issues.length < 20 && (match.status !== "matched" || value === null)) {
        const reason = { missing: "地名空白", unmatched: "未识别或省市不符", ambiguous: "同名城市，请补充省份", matched: "指标缺失或非数值" };
        issues.push([index, cellText(row[province]), cellText(row[city]), reason[match.status]]);
      }
      if (match.status !== "matched") continue;
      if (value === null) diagnostics.invalidWeight++;
      tally(totals, provinceName(match), value);
    }

    const { matched, missing, unmatched, ambiguous, invalidWeight } = diagnostics;
    const summary = ["匹配 " + matched + " / " + rows.length + " 行", missing && "地名空白 " + missing,
      unmatched && "未识别 " + unmatched, ambiguous && "同名待区分 " + ambiguous,
      invalidWeight && "数值无效 " + invalidWeight].filter(Boolean).join(" · ");
    const data = [...totals].flatMap(([name, { values }]) => values.length ?
      [{ name, value: aggregate(values, aggregation), records: values.length }] : []);
    if (!data.length) throw mapError(summary + (matched ? "。先将数值切回记录数，再核对指标格式。" : "。检查位置来源和地名列，或先在表格中运行「地名标准化」。"), issues);
    if (data.some((entry) => !Number.isFinite(entry.value))) throw new Error(summary + "。省域汇总超出数值范围。");

    const limits = data.map(({ value }) => value);
    const locked = legendMode === "lock";
    const domain = locked && validLegendDomain(legendDomain) ? legendDomain : [Math.min(...limits), Math.max(...limits)];
    const pieces = provinceLegend(domain, locked, aggregation === "count");
    function provinceDetails(name) {
      const total = totals.get(name);
      if (!total) return null;
      const cities = new Map(), preview = [];
      for (const { row, index } of rows) {
        const match = resolve(row);
        if (provinceName(match) !== name) continue;
        const rawCity = cellText(row[city]);
        const cityMatch = byCity ? match : rawCity ? China.resolveCity(rawCity, row[province]) : null;
        const label = cityMatch?.city?.name || (rawCity ? rawCity + "（未识别）" : "城市未提供");
        const value = measure(row);
        tally(cities, label, value);
        if (value !== null && preview.length < 100) preview.push({ index, name: label, value });
      }
      const ranked = [...cities].map(([name, city]) => ({ name, ...summarize(city) })).sort((a, b) => b.records - a.records);
      return { name, metric, measureLabel, ...summarize(total), cities: ranked, preview };
    }
    const attribution = city >= 0 ? "GeoNames CC BY 4.0 · Natural Earth 1:10m" : "Natural Earth 1:10m";
    const legendLayout = { orient: "horizontal", left: "center", bottom: 14, itemWidth: 18, itemHeight: 11, itemGap: 10 };
    const mapLayout = { layoutCenter: ["50%", "48%"], layoutSize: "116%" };
    return { option: {
      backgroundColor: "#edf5ff",
      tooltip: { trigger: "item", confine: true, formatter: ({ name, value, data: details }) => html(name) +
        (Number.isFinite(value) ? "<br>" + html(metric) + " " + legendNumber(value) + "<br>有效记录 " + (details?.records ?? 0) + " 条" : "<br>暂无数据") },
      visualMap: { type: "piecewise", seriesIndex: 0, pieces, ...legendLayout,
        selectedMode: false, textStyle: { color: "#345777", fontSize: 11 } },
      series: [{
        type: "map", map: chinaProvinceMap, name: metric, data, roam: true, aspectScale: 0.82,
        ...mapLayout,
        scaleLimit: { min: .75, max: 14 },
        itemStyle: { areaColor: noDataColor, borderColor: "#98bce1", borderWidth: .85 },
        label: { show: true, formatter: p => Number.isFinite(p.value) ? p.name.replace(/(?:省|市|特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区)$/, "") : "",
          fontSize: 11, fontWeight: 600, color: "#132f54", textBorderColor: "#fff", textBorderWidth: 2.5 },
        labelLayout: { hideOverlap: true },
        emphasis: { label: { show: true, formatter: "{b}", color: "#183953" }, itemStyle: { areaColor: "#bfe9ff", borderColor: "#1a519c", borderWidth: 1.5 } },
      }],
      graphic: [{ type: "rect", left: 13, top: 13, silent: true, shape: { width: 13, height: 10, r: 2 }, style: { fill: noDataColor, stroke: "#98bce1" } },
        { type: "text", left: 32, top: 12, silent: true, style: { text: "无有效数据", fill: "#365879", fontSize: 11 } },
        { type: "text", right: 10, top: 12, silent: true,
        style: { text: attribution, fill: "#526b85", fontSize: 10 } }],
      media: [
        { query: { maxWidth: 700 }, option: { visualMap: legendLayout, series: [{ ...mapLayout, layoutSize: "94%" }] } },
        { query: { maxWidth: locked ? 640 : 480 }, option: {
          visualMap: { orient: "vertical", left: 12, bottom: 8, itemWidth: 12, itemHeight: 8, itemGap: 3 },
          series: [{ layoutCenter: ["50%", "41%"], layoutSize: "94%", label: { show: false } }],
        } },
        { option: { visualMap: legendLayout, series: [mapLayout] } },
      ],
    }, stats: summary + " · " + data.length + " 个省级区域 · " + metric, diagnostics,
    legendDomain: domain, provinceNames: [...totals.keys()], provinceDetails, metric, issues,
    ranked: data.toSorted((a, b) => b.value - a.value).map(item => ({ ...item, color: colorFor(pieces, item.value) })) };
  }

  function cityCoordinates(rows, { city: cityField, province = -1, weight = -1, type }, columns) {
    if (!Number.isInteger(cityField) || cityField < 0 || cityField >= columns.length) throw new Error("请选择城市列。");
    if (cityField === province) throw new Error("请分别选择城市和省份字段。");
    const China = chinaGeography();
    const isHeat = type === "geoheat";
    const totals = new Map();
    const points = [];
    const diagnostics = { matched: 0, missing: 0, unmatched: 0, ambiguous: 0, invalidWeight: 0 };

    function point(city, value) {
      const name = city.name === city.provinceName ? city.name : city.name + " · " + city.provinceName;
      return { name, value: [city.lon, city.lat, value] };
    }

    for (const { row } of rows) {
      const result = China.resolveCity(row[cityField], row[province]);
      diagnostics[result.status]++;
      if (result.status !== "matched") continue;
      const value = weight < 0 ? 1 : number(row[weight]);
      if (value === null || (isHeat && value < 0)) {
        diagnostics.invalidWeight++;
        continue;
      }
      if (isHeat) totals.set(result.city, (totals.get(result.city) ?? 0) + value);
      else points.push(point(result.city, value));
    }

    const { matched, missing, unmatched, ambiguous, invalidWeight } = diagnostics;
    const summary = [
      "匹配 " + matched + " / " + rows.length + " 行",
      missing && "城市空白 " + missing, unmatched && "未识别 " + unmatched,
      ambiguous && "同名待区分 " + ambiguous, invalidWeight && "权重无效 " + invalidWeight,
    ].filter(Boolean).join(" · ");
    const displayed = isHeat ? Array.from(totals, ([city, value]) => point(city, value)) : sample(points);
    if (!displayed.length) {
      throw new Error(summary + (ambiguous ? "。可选用省份列区分同名城市。" : "。请选择有效的城市和权重字段。"));
    }
    const maximum = displayed.reduce((max, { value }) => Math.max(max, Math.abs(value[2])), 0);
    if (!Number.isFinite(maximum)) throw new Error(summary + "。城市热力权重求和超出数值范围。");
    if (isHeat && !maximum) throw new Error(summary + "。热力权重全为 0。请改用记录数或选择其他权重。");

    const geo = { ...baseMap(chinaMap), boundingCoords: [[72, 54.5], [136, 15]], aspectScale: 0.82 };
    const series = isHeat
      ? { type: "heatmap", coordinateSystem: "geo", name: weight < 0 ? "按城市计数" : columns[weight], pointSize: 18, blurSize: 29,
        minOpacity: 0.28, maxOpacity: 0.93, data: displayed }
      : { type: "scatter", coordinateSystem: "geo", name: "城市代表点", data: displayed,
        symbolSize: (value) => weight < 0 ? 12 : 7 + 22 * Math.sqrt(Math.abs(value[2]) / Math.max(maximum, 1)), itemStyle: { color: "#3553d6", opacity: .78 } };
    const graphic = [{ type: "text", right: 10, top: 6, silent: true,
      style: { text: "GeoNames CC BY 4.0 · Natural Earth 1:10m", fill: "#52657d", fontSize: 10 } }];
    return { option: { geo, graphic, ...(isHeat ? { visualMap: { ...mapLegend(), dimension: 2, min: 0, max: maximum } } : {}), series: [series],
      tooltip: { trigger: "item", formatter: ({ name, value }) => html(name) + "<br>经度 " + format(value[0]) +
        " · 纬度 " + format(value[1]) + "<br>" + (isHeat ? "热力权重 " : "权重 ") + format(value[2]) } },
    stats: summary + " · 绘制 " + displayed.length + (isHeat ? " 个城市代表点（按城市合计权重）" : " 条记录的城市代表点"), diagnostics };
  }

  function coordinates(rows, config, columns, world) {
    const mapOptions = baseMap(earthMap);
    const legend = mapLegend();
    if (config.type === "region") {
      const aliases = new Map();
      const names = new Map();
      const aliasKey = (value) => String(value ?? "").normalize("NFKC").trim().toLowerCase();
      for (const feature of world?.features || []) {
        const { name, name_zh: zh } = feature.properties;
        names.set(name, regionAliases.get(name)?.find((alias) => /[\u3400-\u9fff]/.test(alias)) || zh || name);
        for (const alias of [name, zh, ...(regionAliases.get(name) ?? [])]) {
          if (alias) aliases.set(aliasKey(alias), name);
        }
      }
      const regions = new Map();
      let matched = 0;
      for (const item of rows) {
        const name = aliases.get(aliasKey(item.row[config.category]));
        if (!name) continue;
        if (!regions.has(name)) regions.set(name, []);
        regions.get(name).push(config.weight < 0 ? 1 : number(item.row[config.weight]));
        matched++;
      }
      if (!matched) throw new Error("地区未匹配。选择国家或地区的标准中文或英文名称列。");
      const data = [...regions].map(([name, values]) => ({ name, value: aggregate(values, config.method) })).filter(item => item.value !== null);
      const usable = data.map((item) => item.value);
      if (!usable.length) throw new Error("已匹配的地区没有可汇总数值。");
      return { option: { visualMap: { ...legend, type: "piecewise", calculable: false, selectedMode: false,
        pieces: provinceLegend([Math.min(...usable), Math.max(...usable)], false, config.method === "count") },
        tooltip: { confine: true, formatter: ({ name, value }) => html(names.get(name) ?? name) + " · " +
          (Number.isFinite(value) ? format(value) : "暂无汇总") },
        series: [{ ...mapOptions, itemStyle: { ...mapOptions.itemStyle, areaColor: noDataColor }, type: "map", name: sums[config.method], data,
          emphasis: { label: { show: true, formatter: ({ name }) => names.get(name) ?? name }, itemStyle: { areaColor: "#bfe9ff" } } }] },
      stats: "匹配 " + matched + " / " + rows.length + " 行，覆盖 " + data.length + " 个地区 · Natural Earth 1:110m" };
    }
    if (!Number.isInteger(config.lon) || !Number.isInteger(config.lat) || config.lon < 0 || config.lat < 0 || config.lon === config.lat) {
      throw new Error("请分别选择经度和纬度字段。");
    }
    const points = geographicRows(rows, config.lon, config.lat, config.weight, config.category);
    const isHeat = config.type === "geoheat";
    const eligible = points.filter((point) => !isHeat || point[2] >= 0);
    if (!eligible.length) throw new Error("需要有效经纬度。经度范围 −180 至 180，纬度 −90 至 90，热力权重须非负。");
    if (isHeat && eligible.every((point) => point[2] === 0)) throw new Error("热力权重全为 0。请改用记录数或选择其他权重。");

    const displayed = sample(eligible);
    const west = eligible.reduce((value, point) => Math.min(value, point[0]), 180);
    const east = eligible.reduce((value, point) => Math.max(value, point[0]), -180);
    const south = eligible.reduce((value, point) => Math.min(value, point[1]), 90);
    const north = eligible.reduce((value, point) => Math.max(value, point[1]), -90);
    if (east - west < 100 && north - south < 70) {
      mapOptions.boundingCoords = [[Math.max(-180, west - 12), Math.min(89, north + 10)], [Math.min(180, east + 12), Math.max(-89, south - 10)]];
    }
    const maximum = Math.max(1, displayed.reduce((max, point) => Math.max(max, Math.abs(point[2])), 0));
    const series = isHeat
      ? { type: "heatmap", coordinateSystem: "geo", name: config.weight < 0 ? "记录密度" : columns[config.weight],
        pointSize: 20, blurSize: 25, minOpacity: .32, maxOpacity: .96, data: displayed.map((point) => point.slice(0, 3)) }
      : { type: "scatter", coordinateSystem: "geo", name: "坐标点", data: displayed.map((point) => ({ name: point[3], value: point.slice(0, 3) })),
        symbolSize: (value) => config.weight < 0 ? 12 : 7 + 22 * Math.sqrt(Math.abs(value[2]) / maximum), itemStyle: { color: "#3553d6", opacity: .78 } };
    return { option: { geo: mapOptions, ...(isHeat ? { visualMap: { ...legend, dimension: 2, min: 0, max: maximum } } : {}), series: [series],
      tooltip: { trigger: "item", formatter: ({ name, value }) => html(name || "位置") + "<br>经度 " + format(value[0]) +
        " · 纬度 " + format(value[1]) + "<br>权重 " + format(value[2]) } },
    stats: "可用 " + eligible.length + " / " + rows.length + " 行，绘制 " + displayed.length + " 个坐标" +
      (isHeat ? " · 热力权重为" + (config.weight < 0 ? "每条 1" : "「" + columns[config.weight] + "」") : "") + " · Natural Earth 1:110m" };
  }

  function buildChart(rows, config, columns, world) {
    const { type, x, y, z, method, selected } = config;
    const barAxes = (labels, name = "") => ({
      xAxis: { type: "category", data: labels, axisLabel: { hideOverlap: true, width: 110, overflow: "truncate", rotate: labels.length > 7 ? 28 : 0 } },
      yAxis: { type: "value", name, splitLine: { lineStyle: { color: "#dfebf8", type: "dashed" } } }
    });
    if (!rows.length) throw new Error("请先选择包含记录的范围。");
    if (usesProvinceFill(config)) return provinceChoropleth(rows, config, columns);
    if (usesChinaGeography(config)) return cityCoordinates(rows, config, columns);
    if (mapCharts.has(type)) return coordinates(rows, config, columns, world);
    if (["bar", "line", "pie"].includes(type)) {
      const grouped = [...group(rows, x)];
      const groups = config.topGroups && grouped.length > config.topGroups
        ? grouped.toSorted((left, right) => right[1].length - left[1].length).slice(0, config.topGroups) : grouped;
      if (groups.length > 200) throw new Error("类别超过 200 个。请选择更小的行范围或换用分组列。");
      const labels = groups.map(([label]) => label);
      const summarize = (items) => aggregate(items.map((item) => number(item.row[y])), method);
      const stats = rows.length + " 行 → " + grouped.length + " 个分组 · " + sums[method] +
        (groups.length < grouped.length ? " · 按记录数显示前 " + groups.length + " 组" : "");
      if (type === "pie") {
        const values = groups.map(([, items]) => summarize(items));
        if (values.some((value) => value !== null && value < 0) || !values.some((value) => value > 0)) throw new Error("环形图需要非负汇总且至少一个分组为正。");
        const slices = labels.flatMap((name, i) => values[i] === null ? [] : [{ name, value: values[i] }]).sort((a, b) => b.value - a.value);
        const hidden = slices.length > 9 ? slices.splice(8) : [];
        if (hidden.length) slices.push({ name: "其余 " + hidden.length + " 组", value: aggregate(hidden.map(s => s.value), "sum") });
        return { option: { legend: { type: "scroll", bottom: 5 }, tooltip: { formatter: p => html(p.name) + " · " + format(p.value) + "（" + p.percent + "%）" },
          series: [{ type: "pie", radius: ["38%", "65%"], center: ["50%", "46%"], data: slices,
            itemStyle: { borderWidth: 2, borderColor: "#fff", borderRadius: 4 }, minShowLabelAngle: 9,
            label: { formatter: "{b}  {d}%", width: 100, overflow: "truncate" } }] },
          stats: stats + (hidden.length ? " · 保留前 8 组，其余合并" : "") + " · 占比按各组汇总值之和计算" };
      }
      const nested = Number.isInteger(z) && z >= 0 && z !== x ? groups.map(([, items]) => group(items, z)) : null;
      const seriesLabels = nested ? [...new Set(nested.flatMap((cell) => [...cell.keys()]))] : [method === "count" ? "记录数" : columns[y]];
      if (seriesLabels.length > 30) throw new Error("列字段类别超过 30 个。请选择其他列字段或较小的行范围。");
      const series = seriesLabels.map((name) => ({ type, name,
        data: nested ? nested.map((cell) => cell.has(name) ? summarize(cell.get(name)) : null) : groups.map(([, items]) => summarize(items)),
        symbolSize: 6, showSymbol: labels.length < 45, lineStyle: { width: 2.5 }, barMaxWidth: 60,
        emphasis: { focus: "series" }, itemStyle: { borderRadius: 4 },
        label: { show: !nested && labels.length <= 10, position: "top", color: "#234876", formatter: p => format(p.value) } }));
      if (!series.some((item) => item.data.some((value) => value !== null))) throw new Error("选定字段没有可汇总的数值。");
      return { option: { ...barAxes(labels, method === "count" ? "行数" : columns[y]), tooltip: { trigger: "axis" },
        ...(nested ? { legend: { type: "scroll" } } : {}), ...(labels.length > 18 ? {
          grid: { left: 25, right: 24, top: 58, bottom: 65, containLabel: true },
          dataZoom: [{ type: "inside", endValue: 17 }, { type: "slider", height: 20, bottom: 10, endValue: 17 }]
        } : {}), series }, stats };
    }
    if (type === "time") {
      const data = timelineRows(rows, x, y, config.unit);
      if (!data.length || !data.some((point) => point[1] !== null)) throw new Error("需要可解析的时间和至少一个有效数值。");
      const mode = timelineMode(rows, data, config, columns[x]);
      const measure = data.map((point) => point[1]).filter((value) => value !== null);
      const [lo, hi] = measure.reduce(([a, b], value) => [Math.min(a, value), Math.max(b, value)], [Infinity, -Infinity]);
      const pad = (hi - lo) * .09 || Math.max(.5, Math.abs(hi) * .1);
      const min = data[0][0], max = data.at(-1)[0];
      const plotted = timelineEnvelope(data);
      const axis = {
        type: mode === "calendar" ? "time" : "value", name: mode === "calendar" ? "时间（UTC）" : "相对时间（秒）",
        min: min === max ? min - 1000 : min, max: min === max ? max + 1000 : max,
        nameLocation: "middle", nameGap: 24,
        axisLabel: { hideOverlap: true, ...(mode === "relative" ? { formatter: (value) => format(value / 1000) } : {}) },
      };
      return { option: { useUTC: mode === "calendar", xAxis: axis,
        yAxis: { type: "value", name: columns[y], min: lo - pad, max: hi + pad },
        tooltip: { trigger: "axis", confine: true, formatter: (params) => {
          const items = params.flatMap(({ dataIndex }) => {
            const point = plotted[dataIndex];
            return point ? [html(timeLabel(point[0], mode)) + " · 原表第 " + point[2] + " 行<br>" +
              html(columns[y]) + " " + format(point[1])] : [];
          });
          return items.join("<br>");
        } },
        grid: { left: 36, right: 26, top: 45, bottom: 47, containLabel: true },
        series: [{ id: "timeline", type: "line", name: columns[y], data: plotted.map((point) => point.slice(0, 2)), showSymbol: plotted.length < 28,
          areaStyle: { opacity: .1 }, lineStyle: { width: 2 }, connectNulls: false }] },
      playback: plotted, timeMode: mode, stats: data.length + " / " + rows.length + " 行含有效时间 · " + measure.length +
        " 个数值 · 绘制 " + plotted.length + " 个时间点" + (plotted.length < data.length ? "（保留各段极值与缺口）" : "") +
        (plotted.length > 1 ? " · 1× 播放约 12 秒" : "") };
    }
    if (type === "scatter" || type === "bubble") {
      const data = rows.flatMap(({ row, index }) => {
        const a = number(row[x]), b = number(row[y]), size = type === "bubble" ? number(row[z]) : 1;
        return a === null || b === null || size === null || size < 0 ? [] : [[a, b, size, index]];
      });
      if (!data.length) throw new Error("找不到同时具备所选数值的行。气泡面积字段须非负。");
      const current = sample(data), maximum = data.reduce((max, point) => Math.max(max, point[2]), 1);
      const pair = pearson(data.map(point => ({ row: point })), 0, 1);
      return { option: { xAxis: { type: "value", name: columns[x], nameLocation: "middle", nameGap: 30, scale: true }, yAxis: { type: "value", name: columns[y], scale: true },
        grid: { left: 20, right: 22, top: 46, bottom: 50, containLabel: true }, dataZoom: [{ type: "inside", filterMode: "none" }],
        tooltip: { formatter: ({ value }) => "行 " + value[3] + "<br>" + html(columns[x]) + " " + format(value[0]) +
          "<br>" + html(columns[y]) + " " + format(value[1]) + (type === "bubble" ? "<br>" + html(columns[z]) + " " + format(value[2]) : "") },
        series: [{ type: "scatter", data: current, symbolSize: (value) => type === "bubble" ? Math.max(2, 34 * Math.sqrt(value[2] / maximum)) : 8,
          itemStyle: { color: type === "bubble" ? "#237ee0" : palette[0], opacity: .65, borderColor: "#fff", borderWidth: .6 } }] },
      stats: "可用 " + data.length + " / " + rows.length + " 行，绘制 " + current.length + " 点" +
        (pair.r === null ? "" : " · 全部有效行的 Pearson r = " + format(pair.r)) + (type === "bubble" ? " · 面积表示「" + columns[z] + "」" : "") };
    }
    if (type === "hist" || type === "box") {
      const usable = rows.filter((item) => number(item.row[y]) !== null);
      if (!usable.length) throw new Error("选定字段没有可用数值。");
      if (type === "hist") {
        const values = usable.map((item) => number(item.row[y]));
        const [low, high] = values.reduce(([a, b], value) => [Math.min(a, value), Math.max(b, value)], [Infinity, -Infinity]);
        const n = low === high ? 1 : Math.min(30, Math.ceil(Math.log2(values.length) + 1));
        const step = n === 1 ? 1 : (high - low) / n;
        if (!Number.isFinite(step)) throw new Error("数值跨度超出可绘图区间。");
        const bins = Array(n).fill(0);
        for (const value of values) bins[Math.min(n - 1, Math.floor((value - low) / step))]++;
        const labels = bins.map((_, i) => n === 1 ? String(format(low)) : "[" + format(low + i * step) + ", " +
          format(i === n - 1 ? high : low + (i + 1) * step) + (i === n - 1 ? "]" : ")"));
        return { option: { ...barAxes(labels, "频数"), series: [{ type: "bar", data: bins, barCategoryGap: "1%" }] },
          stats: "有效数值 " + values.length + " 个 · " + n + " 个等宽箱" };
      }
      const groups = x < 0 ? [["全部", usable]] : [...group(usable, x)];
      if (groups.length > 100) throw new Error("箱线图最多同时展示 100 类，请缩小范围。");
      const outliers = [];
      const boxes = groups.map(([, items], index) => {
        const values = items.map((item) => number(item.row[y])).sort((a, b) => a - b);
        const q1 = quantile(values, .25), q3 = quantile(values, .75);
        const limit = 1.5 * (q3 - q1);
        const inside = values.filter((value) => value >= q1 - limit && value <= q3 + limit);
        for (const value of values) if (value < q1 - limit || value > q3 + limit) outliers.push([index, value]);
        return [inside[0], q1, quantile(values, .5), q3, inside.at(-1)];
      });
      return { option: { ...barAxes(groups.map(([key]) => key), columns[y]), tooltip: { trigger: "item" },
        series: [{ type: "boxplot", name: columns[y], data: boxes, itemStyle: { color: "#cfe8ff", borderColor: "#24569f" } },
          { type: "scatter", name: "1.5×IQR 外点", data: sample(outliers), symbolSize: 7, itemStyle: { color: "#176bbf" } }] },
      stats: usable.length + " 个有效值 · " + groups.length + " 组 · " + outliers.length + " 个箱线外点" };
    }
    if (type === "corr" || type === "heatmap") {
      let xLabels, yLabels, points, stats, min, max;
      if (type === "corr") {
        const numerics = selected.filter((index) => rows.some((item) => number(item.row[index]) !== null));
        if (numerics.length < 2 || numerics.length > 22) throw new Error("请选择 2–22 个具有有效数据的数值列。");
        xLabels = yLabels = numerics.map((index) => columns[index]);
        points = numerics.flatMap((left, j) => numerics.flatMap((right, i) => {
          const { r, n } = pearson(rows, left, right);
          return r === null ? [] : [[i, j, r, n]];
        }));
        [min, max] = [-1, 1];
        stats = "Pearson 相关系数 · 逐对剔除缺失 · 悬停查阅配对行数";
      } else {
        xLabels = [...group(rows, x).keys()];
        yLabels = [...group(rows, z).keys()];
        if (xLabels.length > 70 || yLabels.length > 70) throw new Error("热力图各轴最多展示 70 类。");
        const yLookup = new Map(yLabels.map((label, index) => [label, index]));
        points = [...group(rows, x)].flatMap(([, items], i) => [...group(items, z)].flatMap(([key, subset]) => {
          const value = aggregate(subset.map((item) => number(item.row[y])), method);
          const n = method === "count" ? subset.length : subset.filter(item => number(item.row[y]) !== null).length;
          return value === null ? [] : [[i, yLookup.get(key), value, n]];
        }));
        min = Math.min(...points.map((point) => point[2]));
        max = Math.max(...points.map((point) => point[2]));
        if (min === max) { min -= .5; max += .5; }
        stats = rows.length + " 行 · " + points.length + " 个可用交叉分组 · " + sums[method];
      }
      if (!points.length) throw new Error("没有满足统计条件的格子。请选择有效数值列和记录范围。");
      return { option: {
        grid: { left: 35, right: 35, top: 25, bottom: 63, containLabel: true },
        xAxis: { type: "category", data: xLabels, axisLabel: { hideOverlap: true, rotate: xLabels.length > 6 ? 35 : 0 } },
        yAxis: { type: "category", data: yLabels, axisLabel: { hideOverlap: true } },
        visualMap: { dimension: 2, min, max, orient: "horizontal", left: "center", bottom: 8,
          inRange: { color: type === "corr" ? ["#087883", "#edf6ff", "#153b9d"] : provinceColors } },
        tooltip: { formatter: ({ value }) => html(xLabels[value[0]]) + " × " + html(yLabels[value[1]]) + "<br>数值 " + format(value[2]) + " · n = " + value[3] },
        series: [{ type: "heatmap", data: points, itemStyle: { borderWidth: 1, borderColor: "#fff" },
          label: { show: points.length <= 48 && xLabels.length < 10, color: "#102e52", textBorderColor: "#fff", textBorderWidth: 2,
            formatter: ({ value }) => String(format(Number(value[2].toPrecision(3)))) } }]
      }, stats };
    }
    const numerics = selected.filter((index) => index !== x && rows.some((item) => number(item.row[index]) !== null));
    if (numerics.length < 3 || numerics.length > 12) throw new Error("除分组字段外，请在可用字段中勾选 3–12 个数值指标。");
    const groups = x < 0 ? [["全部", rows]] : [...group(rows, x)];
    if (groups.length > 12) throw new Error("雷达图最多展示 12 组，请缩小范围或切换分组列。");
    const raw = groups.map(([key, items]) => ({ name: key, values: numerics.map((index) => aggregate(items.map((item) => number(item.row[index])), "mean")) }));
    const ready = raw.filter((item) => item.values.every((value) => value !== null));
    if (!ready.length) throw new Error("各组都至少缺少一个雷达轴的有效数值。");
    const ranges = numerics.map((index) => rows.reduce(([lo, hi], { row }) => {
      const num = number(row[index]);
      return num === null ? [lo, hi] : [Math.min(lo, num), Math.max(hi, num)];
    }, [Infinity, -Infinity]));
    return { option: { legend: { bottom: 5, type: "scroll" }, radar: { indicator: numerics.map((index) => ({ name: columns[index], min: 0, max: 100 })), radius: "58%",
      splitArea: { areaStyle: { color: ["#fff", "#eff6ff"] } }, axisName: { color: "#234876", width: 78, overflow: "truncate" } },
      tooltip: { formatter: ({ dataIndex, name }) => html(name) + ready[dataIndex].values.map((value, i) => "<br>" + html(columns[numerics[i]]) + " " + format(value)).join("") },
      series: [{ type: "radar", data: ready.map(({ name, values }) => ({ name, value: values.map((value, i) => {
        const [lo, hi] = ranges[i];
        return hi === lo ? 50 : 100 * (value - lo) / (hi - lo);
      }) })), areaStyle: { opacity: .08 } }] },
    stats: "各组均值按所选行中各指标的范围缩放到 0–100，常量列记 50 · " + ready.length + " / " + groups.length + " 组有效" };
  }

  function mount(host) {
    const categoryListId = "explorer-category-values-" + ++explorerCount;
    const timeHintId = "explorer-time-hint-" + explorerCount;
    host.innerHTML = [
      '<section class="panel explorer"><header class="explorer-head"><h3>探索数据</h3>',
      '<button type="button" class="button secondary small" data-plot-fullscreen>全屏展示</button></header>',
      '<p class="explorer-empty empty-note">导入数据表，或用示例订单体验图表和地图。</p>',
      '<div class="explorer-body" hidden><div class="explorer-controls">',
      '<label class="field"><span>数据源</span><select data-plot-source></select></label>',
      '<label class="field"><span>图表类型</span><select data-plot-type></select></label>',
      '<label class="field"><span>行号范围</span><input type="text" data-plot-rows placeholder="全部，例如 1-20,24"></label>',
      '<div class="actions"><button type="button" class="button primary small" data-plot-redraw>绘制图表</button>',
      '<button type="button" class="button ghost small" data-plot-png>下载图表 PNG</button></div></div>',
      '<details class="explorer-filter-panel" data-plot-filters><summary>按类别与时间筛选</summary><div class="explorer-filter-body">',
      '<fieldset class="explorer-filter-group"><legend>类别</legend><div class="explorer-filter-grid">',
      '<label class="field"><span>类别字段</span><select data-plot-category-field></select></label>',
      '<label class="field" data-plot-category-control hidden><span>类别值（精确匹配）</span>',
      '<input type="text" data-plot-category-value placeholder="全部类别" list="' + categoryListId + '"></label>',
      '<datalist id="' + categoryListId + '" data-plot-category-values></datalist></div></fieldset>',
      '<fieldset class="explorer-filter-group"><legend>时间</legend><div class="explorer-filter-grid">',
      '<label class="field"><span>时间筛选字段</span><select data-plot-time-field></select></label>',
      '<label class="field" data-plot-time-control hidden><span>时间含义</span><select data-plot-time-mode>',
      '<option value="numeric">数值时间（字段原单位）</option><option value="calendar">UTC 日期时间</option></select></label>',
      '<label class="field" data-plot-time-unit-control hidden><span>时间戳单位</span><select data-plot-time-unit>',
      '<option value="s">秒</option><option value="ms">毫秒</option></select></label>',
      ...[["start", "起点"], ["end", "终点"]].map(([key, label]) => '<label class="field" data-plot-time-control hidden><span>' + label +
        '（可留空）</span><input type="text" data-plot-time-' + key + ' aria-describedby="' + timeHintId + '"></label>'),
      '</div><p class="explorer-tip" id="' + timeHintId + '" data-plot-time-hint hidden></p></fieldset>',
      '<div class="actions"><button type="button" class="button ghost small" data-plot-clear-filters>清除筛选</button></div></div></details>',
      '<fieldset class="explorer-columns"><legend>可用字段</legend><div class="explorer-field-actions actions">',
      '<p class="explorer-tip">拖动或选择字段。行、列决定分组，数值决定比较的指标。留空时自动推荐。</p>',
      '<button type="button" class="button ghost small" data-column-select="all">全选</button>',
      '<button type="button" class="button ghost small" data-column-select="none">清空</button></div>',
      '<div class="explorer-column-choices" data-plot-columns></div></fieldset>',
      '<div class="explorer-shelves" role="group" aria-label="字段组合">',
      ...[["row", "行字段"], ["column", "列字段"], ["value", "数值"]].map(([role, label]) =>
        '<label class="field explorer-shelf" data-plot-shelf="' + role + '"><span>' + label + '</span><select data-plot-role="' + role + '"></select></label>'),
      '</div><p class="explorer-recommendation" data-plot-recommendation role="status" hidden></p>',
      '<div class="explorer-fields"></div>',
      '<div class="explorer-province-controls" data-plot-province-controls hidden>',
      '<label class="field"><span>省域色阶</span><select data-plot-legend-mode><option value="follow">跟随筛选</option>',
      '<option value="lock">锁定当前色阶</option></select></label><p class="explorer-tip" data-plot-legend-summary></p></div>',
      '<p class="explorer-tip" data-plot-status aria-live="polite"></p>',
      '<div class="plot-layout"><div class="explorer-plot" role="img" aria-label="当前配置生成的数据图表"></div>',
      '<aside class="plot-ranking" data-plot-ranking hidden></aside></div>',
      '<details class="plot-issues" data-plot-issues hidden><summary></summary><div class="table-scroll"></div></details>',
      '<section class="explorer-province-drill" data-plot-province-drill aria-label="省内城市与记录" hidden>',
      '<label class="field"><span>省内城市与记录</span><select data-plot-province></select></label>',
      '<div data-plot-province-detail hidden></div></section>',
      '<div class="actions" data-plot-playback hidden><button type="button" class="button primary small" data-plot-play>播放</button>',
      '<label class="field"><span>播放进度</span><input type="range" min="0" value="0" data-plot-position></label>',
      '<label class="field"><span>播放倍速</span><select data-plot-rate><option value=".5">0.5×</option><option value="1" selected>1×</option>',
      '<option value="2">2×</option><option value="4">4×</option></select></label><output data-plot-clock></output></div>',
      '<details><summary>查看所选记录</summary><p class="explorer-tip" data-plot-preview-label></p>',
      '<div class="table-scroll" data-plot-preview tabindex="0" aria-label="所选行列预览"></div></details>',
      '</div></section>'
    ].join("");
    const find = (selector) => host.querySelector(selector);
    const panel = find(".explorer"), body = find(".explorer-body"), source = find("[data-plot-source]"), type = find("[data-plot-type]");
    const inputs = find(".explorer-fields"), rowsInput = find("[data-plot-rows]"), fields = find("[data-plot-columns]");
    const chartNode = find(".explorer-plot"), status = find("[data-plot-status]"), png = find("[data-plot-png]"), fullscreen = find("[data-plot-fullscreen]");
    const advice = find("[data-plot-recommendation]");
    const shelves = [...host.querySelectorAll("[data-plot-shelf]")];
    const filterPanel = find("[data-plot-filters]"), categoryField = find("[data-plot-category-field]"), categoryValue = find("[data-plot-category-value]");
    const timeField = find("[data-plot-time-field]"), timeMode = find("[data-plot-time-mode]"), timeUnit = find("[data-plot-time-unit]");
    const timeStart = find("[data-plot-time-start]"), timeEnd = find("[data-plot-time-end]"), timeHint = find("[data-plot-time-hint]");
    const provinceControls = find("[data-plot-province-controls]"), legendMode = find("[data-plot-legend-mode]"), legendSummary = find("[data-plot-legend-summary]");
    const drill = find("[data-plot-province-drill]"), provinceSelect = find("[data-plot-province]"), drillDetail = find("[data-plot-province-detail]");
    const playback = find("[data-plot-playback]"), play = find("[data-plot-play]"), position = find("[data-plot-position]"), rate = find("[data-plot-rate]");
    let plot, sources = [], active, fieldsState = {}, renderSerial = 0, actualType = "";
    let roles = {}, dragging = null, numericAvailable = new Set(), sourceExamples = [];
    let legendDomain = null, legendSignature = null, provinceChart = null, selectedProvince = "";
    let currentPlayback = [], playbackMode = "relative", cursor = 0, progress = 0, timer = null;
    let playbackPoints = [];
    type.append(new Option("自动推荐", "auto"));
    for (const [key, label] of Object.entries(charts)) type.append(new Option(label, key));
    const selected = () => Array.from(fields.querySelectorAll("input:checked"), (checkbox) => Number(checkbox.value));

    function currentFilters() {
      return { rowRange: rowsInput.value, category: { field: Number(categoryField.value), value: categoryValue.value },
        time: { field: Number(timeField.value), mode: timeMode.value, unit: timeUnit.value, start: timeStart.value, end: timeEnd.value } };
    }

    function updateCategoryOptions() {
      const index = Number(categoryField.value);
      const visible = validField(index);
      find("[data-plot-category-control]").hidden = !visible;
      const values = new Set();
      if (visible && active) {
        for (const row of active.table.rows) {
          const value = cellText(row[index]);
          if (value) values.add(value);
          if (values.size === 150) break;
        }
      }
      find("[data-plot-category-values]").replaceChildren(...Array.from(values, (value) => new Option(value, value)));
    }

    function updateTimeControls() {
      const visible = validField(Number(timeField.value));
      const calendar = timeMode.value === "calendar";
      for (const control of host.querySelectorAll("[data-plot-time-control]")) control.hidden = !visible;
      find("[data-plot-time-unit-control]").hidden = !visible || !calendar;
      timeHint.hidden = !visible;
      timeHint.textContent = calendar ? "填写日期或日期时间，默认 UTC。终点只填日期时包含该日全天。" : "按字段原单位填写起止时间，包含端点。";
      timeStart.placeholder = calendar ? "例如 2026-11-01" : "例如 0";
      timeEnd.placeholder = calendar ? "例如 2026-11-30" : "例如 1000";
    }

    function resetFilters() {
      rowsInput.value = categoryValue.value = timeStart.value = timeEnd.value = "";
      categoryField.value = timeField.value = "-1";
      timeMode.value = "numeric";
      timeUnit.value = "s";
      updateCategoryOptions();
      updateTimeControls();
    }

    categoryField.addEventListener("change", () => {
      categoryValue.value = "";
      updateCategoryOptions();
      draw();
    });
    timeField.addEventListener("change", () => {
      const index = Number(timeField.value);
      const name = active?.table.columns[index];
      timeStart.value = timeEnd.value = "";
      timeUnit.value = numericTimeUnit(name);
      timeMode.value = /epoch|unix|纪元/i.test(name ?? "") || sourceExamples.some(({ row }) =>
        number(row[index]) === null && Core.toTime(row[index]) !== null) ? "calendar" : "numeric";
      updateTimeControls();
      draw();
    });
    timeMode.addEventListener("change", () => {
      timeStart.value = timeEnd.value = "";
      updateTimeControls();
      draw();
    });
    for (const control of [categoryValue, timeUnit, timeStart, timeEnd]) control.addEventListener("change", draw);
    find("[data-plot-clear-filters]").addEventListener("click", () => { resetFilters(); draw(); });

    function field(key, label, options, preferred, hidden = false) {
      const wrapper = document.createElement("label");
      wrapper.className = "field";
      wrapper.hidden = hidden;
      const title = document.createElement("span");
      title.textContent = label;
      const select = document.createElement("select");
      select.dataset.plotField = key;
      for (const [value, name] of options) select.append(new Option(name, value));
      const retained = fieldsState[key] ?? preferred;
      select.value = String(retained);
      if (select.selectedIndex === -1) select.selectedIndex = 0;
      select.addEventListener("change", () => {
        fieldsState[key] = select.value;
        if (key === "weight") delete fieldsState.method;
        if (key === "locationMode") { delete fieldsState.city; delete fieldsState.province; }
        draw();
      });
      wrapper.append(title, select);
      inputs.append(wrapper);
      return select;
    }

    function syncShelves(choices, numeric) {
      numericAvailable = new Set(numeric.map(([index]) => index));
      for (const shelf of shelves) {
        const role = shelf.dataset.plotShelf;
        const select = shelf.querySelector("select");
        const options = role === "value" ? numeric : choices;
        if (!options.some(([index]) => index === roles[role])) delete roles[role];
        select.replaceChildren(new Option("自动选择", ""), ...options.map(([index, name]) => new Option(name, index)));
        select.value = roles[role] ?? "";
        shelf.classList.toggle("has-field", select.value !== "");
      }
    }

    function bindRole(role, index) {
      if (index === -1) delete roles[role];
      else roles[role] = index;
      for (const key of ["x", "y", "z", "lat", "lon", "city", "province", "category", "weight"]) delete fieldsState[key];
      draw();
    }

    for (const shelf of shelves) {
      const role = shelf.dataset.plotShelf;
      const select = shelf.querySelector("select");
      select.addEventListener("change", () => bindRole(role, select.value === "" ? -1 : Number(select.value)));
      shelf.addEventListener("dragover", (event) => {
        if (dragging === null || dragging.id !== active?.id) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        shelf.classList.add("is-drop-target");
      });
      shelf.addEventListener("dragleave", (event) => {
        if (!shelf.contains(event.relatedTarget)) shelf.classList.remove("is-drop-target");
      });
      shelf.addEventListener("drop", (event) => {
        if (dragging === null || dragging.id !== active?.id) return;
        event.preventDefault();
        shelf.classList.remove("is-drop-target");
        const index = dragging.index;
        const checkbox = fields.querySelector('input[value="' + index + '"]');
        if (!checkbox) return;
        if (role === "value" && !numericAvailable.has(index) && !active.table.rows.some((row) => number(row[index]) !== null)) {
          status.textContent = "数值槽需要包含有效数值的字段。";
          return;
        }
        checkbox.checked = true;
        bindRole(role, index);
      });
    }

    function refreshFields(allowed) {
      const focused = inputs.contains(document.activeElement) ? document.activeElement.dataset.plotField : null;
      inputs.replaceChildren();
      const columns = active.table.columns;
      const choices = allowed.map((index) => [index, columns[index]]);
      const examples = sourceExamples;
      const num = choices.filter(([index]) => active.profile?.columns[index]?.type === "number" || examples.some(({ row }) => number(row[index]) !== null));
      const numeric = num.length ? num : choices;
      syncShelves(choices, num);
      const recommendation = recommendChart(examples, columns, { ...roles, selected: allowed });
      const automatic = type.value === "auto";
      const nextType = automatic ? recommendation.type : type.value;
      if (actualType && nextType !== actualType) fieldsState = {};
      actualType = nextType;
      advice.hidden = !automatic;
      advice.dataset.chartType = actualType;
      advice.textContent = automatic ? "自动推荐 · " + charts[actualType] + " · " + recommendation.reason : "";
      const base = automatic ? recommendation : { type: actualType, selected: allowed };
      const categorical = describeFields(examples, columns, allowed).filter(f => !f.time && !f.numeric && f.distinct > 1 && f.distinct <= 70);
      const preferredGroup = choices.find(([index]) => index === categorical[0]?.index) ||
        choices.find(([index]) => active.profile?.columns[index]?.type === "text") || choices[0];
      const groupChoice = [["-1", "按原始行号"], ...choices];
      const row = roles.row, column = roles.column, value = roles.value;
      const use = (index) => num.some(([candidate]) => candidate === index) ? index : undefined;
      const set = (key, label, options, reserved, fallback) => {
        if (automatic) return base[key];
        return Number(field(key, label, options, reserved ?? fallback, reserved !== undefined).value);
      };

      if (["scatter", "bubble"].includes(actualType)) {
        const x = set("x", "X 轴数值", numeric, use(column), numeric[0]?.[0]);
        const y = set("y", "Y 轴数值", numeric, use(row) ?? (actualType === "scatter" ? value : undefined), numeric.find(([i]) => i !== x)?.[0]);
        if (actualType === "bubble") set("z", "气泡面积", numeric, value, numeric.find(([i]) => i !== x && i !== y)?.[0]);
      } else if (actualType === "time") {
        const timeHint = choices.find(([index, name]) => active.profile?.columns[index]?.type === "time" || /time|date|时间|日期/i.test(name))?.[0];
        const assignedTime = [row, column].find((index) => index !== undefined &&
          (index === timeHint || examples.some((item) => number(item.row[index]) === null && Core.toTime(item.row[index]) !== null)));
        const time = set("x", "时间字段", choices, assignedTime, timeHint);
        set("y", "曲线数值", numeric, value ?? [row, column].find((index) => index !== time && use(index) !== undefined), numeric.find(([index]) => index !== time)?.[0]);
        field("unit", "数值时间单位", [["s", "秒"], ["ms", "毫秒"]], numericTimeUnit(columns[time]));
        field("timeMode", "时间轴", [["auto", "自动识别"], ["relative", "相对时间（秒）"], ["calendar", "UTC 日期时间"]], "auto");
      } else if (mapCharts.has(actualType) && (!automatic || usesProvinceFill(base) || actualType === "region")) {
        const { lon, lat, city, province, category, country } = geographicFields(choices, examples);
        const assigned = [row, column].filter(validField);
        if (actualType === "region") {
          set("category", "国家 / 地区列", choices, row ?? column, country >= 0 ? country : category < 0 ? preferredGroup?.[0] : category);
        } else if (!automatic) {
          const heat = actualType === "geoheat";
          const preferredMode = heat && assigned.includes(province) ? "province" :
            city >= 0 && !assigned.includes(lat) && !assigned.includes(lon) && (heat || assigned.includes(city) || lon < 0 || lat < 0) ? "city" :
            heat && province >= 0 ? "province" : "coordinates";
          const modes = [["coordinates", "经纬度字段"], ["city", "中国城市名称"]];
          if (heat) modes.push(["province", "中国省份名称"]);
          const locationMode = field("locationMode", "位置来源", modes, preferredMode).value;
          if (locationMode === "city") {
            const cityIndex = set("city", "城市列", [[-1, "选择城市列"], ...choices], assigned.find(i => i === city), city);
            set("province", "省份列", [[-1, "可选，用于区分同名城市"], ...choices.filter(([i]) => i !== cityIndex)], assigned.find(i => i === province && i !== cityIndex), province);
            if (heat) field("heatStyle", "绘制方式", [["province", "省域分级着色"], ["points", "城市点位热力"]], "province");
          } else if (locationMode === "province") {
            const provinceField = set("province", "省份列", [[-1, "选择省份列"], ...choices], assigned.find(i => i === province), province);
            field("city", "下钻用城市列", [[-1, "城市未提供"], ...choices.filter(([index]) => index !== provinceField)], city);
          } else {
            set("lon", "经度列", [[-1, "选择经度列"], ...choices], assigned.find(i => i === lon) ?? (lon < 0 ? use(column) : undefined), lon);
            set("lat", "纬度列", [[-1, "选择纬度列"], ...choices], assigned.find(i => i === lat) ?? (lat < 0 ? use(row) : undefined), lat);
            field("category", "点位名称", [[-1, "使用行号"], ...choices], category);
          }
        }
        const weight = set("weight", "数值 / 权重", [["-1", "按记录数"], ...num], value, -1);
        const mode = inputs.querySelector('[data-plot-field="locationMode"]')?.value ?? base.locationMode;
        const heatStyle = inputs.querySelector('[data-plot-field="heatStyle"]')?.value;
        if (usesProvinceFill({ type: actualType, locationMode: mode, heatStyle }) || actualType === "region") {
          if (weight < 0) base.method = "count";
          if (!automatic || weight >= 0) field("method", actualType === "region" ? "地区汇总" : "省域汇总",
            weight < 0 ? [["count", sums.count]] : Object.entries(sums), weight < 0 ? "count" : "sum");
          if (automatic && weight >= 0) advice.textContent = "自动推荐 · " + charts[actualType] + " · 指标为「" + columns[weight] + "」，可切换汇总方式。";
        }
      } else if (!mapCharts.has(actualType)) {
        const composed = ["bar", "line", "pie", "heatmap"].includes(actualType);
        const heat = actualType === "heatmap";
        if (composed) {
          const x = set("x", heat ? "横轴分组" : "分组 / 横轴", groupChoice, heat ? column : row ?? column, preferredGroup?.[0]);
          if (heat) set("z", "纵轴分组", choices, row, categorical.find(f => f.index !== x)?.index ?? choices.find(([index]) => index !== x)?.[0]);
          if (["bar", "line"].includes(actualType) && row !== undefined && column !== undefined) base.z = column;
        }
        if (["radar", "box"].includes(actualType)) set("x", "分组", [["-1", "全部合并"], ...choices], row ?? column, actualType === "radar" ? categorical.find(f => f.distinct <= 12)?.index ?? -1 : -1);
        if (composed || ["hist", "box"].includes(actualType)) set("y", "数值字段", numeric, value, numeric[0]?.[0]);
        if (composed) {
          const methods = !num.length || (automatic && base.y < 0) ? [["count", sums.count]] : Object.entries(sums);
          field("method", "汇总方式", methods, automatic ? base.method : !num.length || (actualType === "pie" && value === undefined) ? "count" : "mean");
        }
      }
      if (focused) inputs.querySelector('[data-plot-field="' + focused + '"]:not([hidden])')?.focus({ preventScroll: true });
      return { ...base, ...Object.fromEntries(Array.from(inputs.querySelectorAll("select"), (select) =>
        [select.dataset.plotField, ["method", "unit", "timeMode", "locationMode", "heatStyle"].includes(select.dataset.plotField) ? select.value : select.value === "" ? -1 : Number(select.value)])) };
    }

    function changeSource(preferredType, render = true) {
      stop();
      renderSerial++;
      active = sources.find((asset) => asset.id === source.value);
      body.hidden = !active;
      find(".explorer-empty").hidden = Boolean(active);
      fullscreen.disabled = !active;
      fieldsState = {};
      roles = {};
      dragging = null;
      actualType = "";
      legendMode.value = "follow";
      legendDomain = legendSignature = provinceChart = null;
      selectedProvince = "";
      filterPanel.open = false;
      provinceControls.hidden = drill.hidden = true;
      fields.replaceChildren();
      const columns = active?.table.columns ?? [];
      for (const select of [categoryField, timeField]) {
        select.replaceChildren(new Option("不限", -1), ...columns.map((name, index) => new Option(name, index)));
      }
      resetFilters();
      if (!active) { sourceExamples = []; return; }
      sourceExamples = sample(active.table.rows, 250).map((row) => ({ row }));
      type.value = preferredType || "auto";
      const fragment = document.createDocumentFragment();
      columns.forEach((name, index) => {
        const label = document.createElement("label");
        label.className = "explorer-column-choice";
        label.dataset.plotColumn = String(index);
        label.draggable = true;
        label.title = name;
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = index;
        checkbox.checked = true;
        const caption = document.createElement("span");
        caption.textContent = name;
        label.append(checkbox, caption);
        label.addEventListener("dragstart", (event) => {
          dragging = { id: active.id, index };
          event.dataTransfer?.setData("text/plain", name);
          if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
        });
        label.addEventListener("dragend", () => {
          dragging = null;
          for (const shelf of shelves) shelf.classList.remove("is-drop-target");
        });
        fragment.append(label);
      });
      fields.append(fragment);
      if (render) draw();
    }

    function preview(rows, columns, indices) {
      find("[data-plot-preview-label]").textContent = "预览前 " + Math.min(rows.length, 12) + " / " + rows.length + " 行，所选 " + indices.length + " 列。";
      find("[data-plot-preview]").innerHTML = tableMarkup(["行号", ...indices.map((index) => columns[index])],
        rows.slice(0, 12).map(({ row, index }) => [index, ...indices.map((i) => row[i])]));
    }

    function tableMarkup(columns, records) {
      const th = columns.map((label) => '<th scope="col">' + html(label) + "</th>").join("");
      const tr = records.map((row) => "<tr>" + row.map((cell) => "<td>" + html(cell) + "</td>").join("") + "</tr>").join("");
      return '<table class="data-table"><thead><tr>' + th + "</tr></thead><tbody>" + tr + "</tbody></table>";
    }

    const ranking = find("[data-plot-ranking]");
    const skipped = find("[data-plot-issues]");
    function showIssues(issues = []) {
      skipped.hidden = !issues.length;
      skipped.querySelector("summary").textContent = "查看未计入地图的记录（前 " + issues.length + " 行）";
      skipped.querySelector("div").innerHTML = issues.length ? tableMarkup(["原表行号", "省份", "城市", "未计入原因"], issues) : "";
    }

    function showRanking(chart) {
      ranking.hidden = !chart?.ranked;
      ranking.parentElement.classList.toggle("with-ranking", !ranking.hidden);
      ranking.replaceChildren();
      if (ranking.hidden) return;
      const heading = document.createElement("h4");
      heading.textContent = chart.metric;
      const hint = document.createElement("p");
      hint.textContent = "按汇总值排序，点击查看城市和原始行";
      const list = document.createElement("div");
      const max = Math.max(...chart.ranked.map(item => Math.abs(item.value))) || 1;
      for (const item of chart.ranked) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.province = item.name;
        button.title = item.name + " · " + format(item.records) + " 条有效记录";
        button.style.setProperty("--share", 100 * Math.abs(item.value) / max + "%");
        button.style.setProperty("--shade", item.color);
        button.innerHTML = "<span>" + html(item.name) + "</span><strong>" + html(legendNumber(item.value)) + "</strong>";
        button.addEventListener("click", () => {
          selectedProvince = provinceSelect.value = item.name;
          showProvince();
          drill.scrollIntoView({ block: "nearest" });
        });
        list.append(button);
      }
      if (chart.ranked.some(item => item.value < 0)) hint.textContent += "。条长表示绝对值";
      ranking.append(heading, hint, list);
    }

    function showProvince() {
      for (const button of ranking.querySelectorAll("button")) {
        button.setAttribute("aria-pressed", String(selectedProvince === button.dataset.province));
      }
      const detail = provinceChart?.provinceDetails(selectedProvince);
      drillDetail.hidden = !detail;
      if (!detail) { drillDetail.replaceChildren(); return; }
      const expanded = drillDetail.querySelector("details")?.open;
      const { name, metric, measureLabel, value, matched, records, invalid, cities, preview } = detail;
      const cityTable = tableMarkup(["城市", metric, "匹配行", "有效行", "无效数值"],
        cities.map((city) => [city.name, city.value === null && city.records ? "超出数值范围" : legendNumber(city.value),
          format(city.matched), format(city.records), format(city.invalid)]));
      const rowTable = tableMarkup(["原表行号", "城市", measureLabel], preview.map((record) => [record.index, record.name, legendNumber(record.value)]));
      drillDetail.innerHTML = '<h4>' + html(name) + '</h4><p class="explorer-tip">' + html(metric) + ' <strong>' + html(legendNumber(value)) +
        '</strong> · 匹配 ' + format(matched) + ' 条 · 有效 ' + format(records) + ' 条 · 数值无效 ' + format(invalid) +
        ' 条</p><div class="table-scroll" tabindex="0" aria-label="省内城市汇总">' + cityTable + '</div>' + (records ?
          '<details' + (expanded ? ' open' : '') + '><summary>查看有效记录（前 ' + preview.length + ' / ' + format(records) +
          ' 条）</summary><div class="table-scroll" tabindex="0" aria-label="省内有效记录明细">' + rowTable + '</div></details>' : '');
    }

    function updateLegendSummary(domain) {
      const locked = legendMode.value === "lock";
      const range = domain && (domain[0] === domain[1] ? String(legendNumber(domain[0])) : legendLabels(domain).join("–"));
      legendSummary.textContent = range ? (locked ? "已锁定 " : "当前范围 ") + range :
        (locked ? "首次绘图后锁定色阶。" : "色阶按当前省域汇总值计算。");
      if (range) legendSummary.textContent += " · 蓝色越深，汇总值越大。白色表示没有有效记录。";
    }

    provinceSelect.addEventListener("change", () => { selectedProvince = provinceSelect.value; showProvince(); });
    legendMode.addEventListener("change", () => {
      legendDomain = legendMode.value === "lock" && provinceChart ? [...provinceChart.legendDomain] : null;
      draw();
    });

    function stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      play.textContent = "播放";
    }

    function move(index) {
      if (!currentPlayback.length) return;
      cursor = Math.max(0, Math.min(currentPlayback.length - 1, index));
      position.value = cursor;
      const point = currentPlayback[cursor];
      const label = timeLabel(point[0], playbackMode);
      find("[data-plot-clock]").textContent = label + " · 原表第 " + point[2] + " 行";
      position.setAttribute("aria-valuetext", label);
      plot.setOption({ series: [{ id: "timeline", data: playbackPoints.slice(0, cursor + 1) }] }, { lazyUpdate: false });
    }

    function seek(index) {
      move(index);
      const first = currentPlayback[0][0];
      const span = currentPlayback.at(-1)[0] - first;
      progress = span > 0 ? (currentPlayback[cursor][0] - first) / span : cursor / Math.max(1, currentPlayback.length - 1);
    }

    play.addEventListener("click", () => {
      if (timer !== null) { stop(); return; }
      if (playback.hidden || currentPlayback.length < 2) return;
      const last = currentPlayback.length - 1;
      if (cursor >= last) seek(0);
      const first = currentPlayback[0][0];
      const span = currentPlayback[last][0] - first;
      let previous = performance.now();
      play.textContent = "暂停";
      timer = setInterval(() => {
        const now = performance.now();
        progress = Math.min(1, progress + (now - previous) / playbackDurationMs * Number(rate.value));
        previous = now;
        const next = progress === 1 ? last : span > 0 ? timeIndexAt(currentPlayback, first + span * progress) : Math.floor(last * progress);
        if (cursor !== next) move(next);
        if (progress === 1) stop();
      }, currentPlayback.length > 8000 ? 120 : 45);
    });
    position.addEventListener("input", () => {
      if (!currentPlayback.length) return;
      stop();
      seek(Number(position.value));
    });

    async function draw() {
      if (!active) return;
      stop();
      playback.hidden = true;
      currentPlayback = [];
      playbackPoints = [];
      png.disabled = true;
      const current = ++renderSerial;
      const selection = selected();
      const columns = active.table.columns;
      chartNode.hidden = false;
      provinceChart = null;
      drill.hidden = true;
      showIssues();
      delete chartNode.dataset.chartType;
      status.textContent = "正在计算图表…";
      let chosen;
      try {
        if (!selection.length) {
          syncShelves([], []);
          inputs.replaceChildren();
          advice.hidden = true;
          provinceControls.hidden = true;
          throw new Error("请至少勾选一个参与分析的列。");
        }
        const config = refreshFields(selection);
        const chinaMode = usesChinaGeography(config);
        const provinceMode = usesProvinceFill(config);
        provinceControls.hidden = !provinceMode;
        if (provinceMode) {
          const method = provinceMethod(config.weight ?? -1, config.method);
          const signature = JSON.stringify([config.locationMode, config.locationMode === "city" && config.city, config.province,
            method === "count" ? -1 : config.weight, method]);
          if (legendSignature !== null && legendSignature !== signature) legendDomain = null;
          legendSignature = signature;
          config.legendMode = legendMode.value;
          config.legendDomain = legendDomain;
          updateLegendSummary(legendDomain);
        }
        chosen = selectRows(active.table.rows, rowsInput.value, currentFilters());
        preview(chosen, columns, selection);
        const totalRows = active.table.rows.length;
        const population = chosen.length < totalRows ? "筛选后 " + format(chosen.length) + " / " + format(totalRows) + " 行" : "";
        if (population && !chosen.length) throw new Error(population + "。请调整筛选条件。");
        const local = root.DataBeautyDatasetInput.localScript;
        const mapId = provinceMode ? chinaProvinceMap : chinaMode ? chinaMap : earthMap;
        const [engine, geography] = await Promise.all([
          local("./vendor/echarts-5.6.0.min.js", "echarts"),
          chinaMode ? local("./assets/china-provinces.js", "DataBeautyChinaProvinces") :
            mapCharts.has(config.type) ? local("./assets/world.js", "DataBeautyWorld") : null,
        ]);
        if (current !== renderSerial) return;
        if (geography && !engine.getMap(mapId)) engine.registerMap(mapId, provinceMode ? chinaGeography().provinceGeometry(geography) : geography);
        const data = buildChart(chosen, config, columns, geography);
        showRanking(data);
        showIssues(data.issues);
        chartNode.dataset.mapStyle = provinceMode ? "province" : "";
        if (!plot) {
          plot = engine.init(chartNode, null, { renderer: "canvas" });
          plot.on("click", ({ name, seriesType }) => {
            if (seriesType !== "map" || !provinceChart?.provinceNames.includes(name)) return;
            selectedProvince = provinceSelect.value = name;
            showProvince();
            drill.scrollIntoView({ block: "nearest" });
          });
        }
        // Clear the previous hover before resize can schedule a tooltip for the discarded option.
        plot.dispatchAction({ type: "hideTip" });
        plot.resize();
        plot.setOption({ color: palette, animation: false, backgroundColor: "#ffffff", textStyle: {
          color: "#172e3f", fontFamily: '"Segoe UI", "Microsoft YaHei", sans-serif'
        }, aria: { enabled: true }, tooltip: { confine: true, trigger: "item" },
        grid: { left: 36, right: 26, top: 45, bottom: 34, containLabel: true }, ...data.option }, { notMerge: true });
        chartNode.dataset.chartType = config.type;
        status.textContent = [population, data.stats].filter(Boolean).join(" · ");
        if (provinceMode) {
          if (config.legendMode === "lock") legendDomain = data.legendDomain;
          updateLegendSummary(data.legendDomain);
          provinceChart = data;
          const names = data.provinceNames.toSorted((a, b) => a.localeCompare(b, "zh-CN"));
          provinceSelect.replaceChildren(new Option("选择省份或点击地图", ""), ...names.map((name) => new Option(name, name)));
          provinceSelect.value = names.includes(selectedProvince) ? selectedProvince : "";
          showProvince();
          drill.hidden = false;
        }
        if (data.playback) {
          currentPlayback = data.playback;
          playbackPoints = currentPlayback.map(item => item.slice(0, 2));
          playbackMode = data.timeMode;
          position.max = currentPlayback.length - 1;
          play.disabled = position.disabled = currentPlayback.length < 2;
          playback.hidden = false;
          seek(currentPlayback.length - 1);
        }
        png.disabled = false;
      } catch (error) {
        if (current !== renderSerial) return;
        chartNode.hidden = true;
        showRanking(null);
        showIssues(error.issues);
        status.textContent = error.message;
        if (!chosen) {
          find("[data-plot-preview]").replaceChildren();
          find("[data-plot-preview-label]").textContent = "";
        }
      }
    }

    rowsInput.addEventListener("change", draw);
    source.addEventListener("change", () => changeSource());
    type.addEventListener("change", () => { fieldsState = {}; draw(); });
    fields.addEventListener("change", draw);
    find("[data-plot-redraw]").addEventListener("click", draw);
    for (const button of host.querySelectorAll("[data-column-select]")) button.addEventListener("click", () => {
      for (const checkbox of fields.querySelectorAll("input")) checkbox.checked = button.dataset.columnSelect === "all";
      draw();
    });
    png.addEventListener("click", () => {
      if (!plot) return;
      const anchor = document.createElement("a");
      anchor.href = plot.getDataURL({ type: "png", pixelRatio: 2, backgroundColor: "#fff" });
      anchor.download = "DataBeauty-" + charts[actualType] + ".png";
      anchor.click();
    });
    function fullLabel() { fullscreen.textContent = document.fullscreenElement === panel || panel.classList.contains("fullscreen-fallback") ? "退出全屏" : "全屏展示"; }
    fullscreen.addEventListener("click", async () => {
      if (document.fullscreenElement === panel) await document.exitFullscreen();
      else if (panel.classList.contains("fullscreen-fallback")) panel.classList.remove("fullscreen-fallback");
      else {
        try { await panel.requestFullscreen(); }
        catch { panel.classList.add("fullscreen-fallback"); }
      }
      fullLabel();
      plot?.resize();
    });
    document.addEventListener("fullscreenchange", fullLabel);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && panel.classList.contains("fullscreen-fallback")) {
        panel.classList.remove("fullscreen-fallback");
        fullLabel();
      }
    });
    new ResizeObserver(() => { if (!chartNode.hidden) plot?.resize(); }).observe(chartNode);
    return { getView() {
      if (!active) return null;
      const chartFields = Object.fromEntries(Array.from(inputs.querySelectorAll("select"), (select) => [select.dataset.plotField, select.value]));
      return { sourceId: active.id, chartType: type.value, selected: selected(), roles: { ...roles }, fields: { ...fieldsState, ...chartFields },
        filters: currentFilters(), legend: { mode: legendMode.value, domain: legendDomain && [...legendDomain] }, province: selectedProvince };
    }, restoreView(view) {
      if (!sources.some((asset) => asset.id === view?.sourceId)) return false;
      source.value = view.sourceId;
      changeSource(typeof view.chartType === "string" && Object.hasOwn(charts, view.chartType) ? view.chartType : "auto", false);
      const columns = active.table.columns;
      const supported = (index) => validField(index) && index < columns.length;
      const allowed = Array.isArray(view.selected) ? new Set(view.selected) : null;
      for (const checkbox of fields.querySelectorAll("input")) checkbox.checked = !allowed || allowed.has(Number(checkbox.value));
      for (const role of ["row", "column", "value"]) {
        if (supported(view.roles?.[role])) roles[role] = view.roles[role];
      }
      for (const field of ["x", "y", "z", "lat", "lon", "city", "province", "category", "weight", "method", "unit", "timeMode", "locationMode", "heatStyle"]) {
        const value = view.fields?.[field];
        if (typeof value === "string" || Number.isInteger(value)) fieldsState[field] = value;
      }
      const { rowRange, category, time } = view.filters ?? {};
      const savedText = (value) => typeof value === "string" ? value : "";
      rowsInput.value = savedText(rowRange);
      if (supported(category?.field)) {
        categoryField.value = category.field;
        categoryValue.value = savedText(category.value);
      }
      if (supported(time?.field)) {
        timeField.value = time.field;
        timeMode.value = time.mode === "calendar" ? "calendar" : "numeric";
        timeUnit.value = time.unit === "ms" ? "ms" : "s";
        timeStart.value = savedText(time.start);
        timeEnd.value = savedText(time.end);
      }
      filterPanel.open = validField(Number(categoryField.value)) || validField(Number(timeField.value));
      updateCategoryOptions();
      updateTimeControls();
      if (view.legend?.mode === "lock") {
        legendMode.value = "lock";
        if (validLegendDomain(view.legend.domain)) legendDomain = [...view.legend.domain];
      }
      selectedProvince = savedText(view.province);
      draw();
      return true;
    }, openSource(id, chartType) {
      if (!sources.some((item) => item.id === id)) return;
      source.value = id;
      changeSource(typeof chartType === "string" && Object.hasOwn(charts, chartType) ? chartType : "");
    }, setSources(next) {
      const previousId = active?.id;
      const added = next.filter((asset) => !sources.some((old) => old.id === asset.id));
      sources = next;
      source.replaceChildren(...sources.map((asset) => new Option(asset.name, asset.id)));
      const target = added.at(-1)?.id || (next.some((asset) => asset.id === previousId) ? previousId : next[0]?.id || "");
      source.value = target;
      if (target !== previousId) changeSource();
    } };
  }

  root.DataBeautyExplorer = { mount, selectRows, aggregate, pearson, geographicRows, timelineRows, timeIndexAt, buildChart, recommendChart };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyExplorer;
})(globalThis);
