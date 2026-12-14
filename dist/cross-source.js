(function exposeCrossSource(root) {
  "use strict";

  const core = root.DataBeautyCore || (typeof require === "function" && require("./core.js"));
  const modalities = { image: "图像", audio: "音频", signal: "数值信号", text: "文本", video: "视频" };
  const modes = { key: "样本键相同", past: "仅取历史", nearest: "时间最近" };
  const units = { s: "秒", ms: "毫秒", us: "微秒", min: "分钟" };
  const status = {
    matched: "已配对", missingGroup: "来源缺组键", missingKey: "来源缺样本键", invalidTime: "来源时间无效",
    noGroup: "目标无同组记录", noKey: "目标无同键记录", noTime: "组内无有效目标时间",
    ambiguous: "候选不唯一", occupied: "候选已用", outOfRange: "超出容差", later: "只有未来观测"
  };
  const str = value => String(value ?? "").trim();
  const isMissing = value => !value || /^(?:na|n\/a|nan|null|<na>)$/i.test(value);
  const fmt = value => value == null ? "—" : Number(value.toPrecision(7)).toLocaleString("zh-CN", { maximumFractionDigits: 9 });
  const percent = (n, total) => total ? (100 * n / total).toFixed(1).replace(/\.0$/, "") + "%" : "—";
  const ascending = (a, b) => a - b;
  const quantile = (sorted, p) => {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * p, fraction = pos - Math.floor(pos);
    return sorted[Math.floor(pos)] * (1 - fraction) + sorted[Math.ceil(pos)] * fraction;
  };
  const seconds = (value, unit) => {
    const number = core.toNumber(value);
    if (number === null) return core.toTime(value);
    const converted = { s: number, ms: number / 1000, us: number / 1e6, min: number * 60 }[unit];
    return Number.isFinite(converted) ? converted : null;
  };

  function validate(a, b, cfg, calibrating = false) {
    if (!Object.hasOwn(modes, cfg.mode)) throw new Error("请选择配对方式。");
    if (core.toNumber(cfg.tolerance) === null || +cfg.tolerance < 0) throw new Error("容差需填写非负秒数，允许 0。");
    if (!calibrating && core.toNumber(cfg.offset) === null) throw new Error("请填写目标偏移秒数，未校准时填 0。");
    for (const [table, side, title] of [[a, cfg.left, "来源"], [b, cfg.right, "目标"]]) {
      if (!table?.rows?.length || !table.columns?.length) throw new Error(title + "表没有可配对的数据。");
      const valid = i => Number.isInteger(i) && i >= 0 && i < table.columns.length;
      const roles = [side.key, side.group, side.time].filter(i => i !== -1);
      if (!roles.every(valid) || new Set(roles).size !== roles.length) throw new Error(title + "表的样本键、时间、分组需使用不同的有效列。");
      if (!Object.hasOwn(units, side.unit)) throw new Error("请选择有效的时间单位。");
      if ((calibrating || cfg.mode === "key") && !valid(side.key)) throw new Error("请在两张表中分别选择样本键。");
      if ((calibrating || cfg.mode !== "key") && !valid(side.time)) throw new Error("按时间匹配或估算偏移需要两张表的时间列。");
      if (calibrating) continue;
      if (!Object.hasOwn(modalities, side.modality)) throw new Error("请选择有效的模态。");
      const fields = side.features;
      if (!fields?.length || fields.length > 32 || new Set(fields).size !== fields.length ||
          fields.some(i => !valid(i) || roles.includes(i))) throw new Error(title + "表请选择 1 至 32 个不同的数值特征，避开样本键、时间和分组。");
      if (!fields.every(i => table.rows.some(row => core.toNumber(row[i]) !== null))) throw new Error(title + "表所选特征中有整列缺失或没有数值，请调整选择。");
    }
    if ((cfg.left.group === -1) !== (cfg.right.group === -1)) throw new Error("分组需要两边同时选择，也可两边都选“不分组”。");
    if (!calibrating && cfg.left.modality === cfg.right.modality) throw new Error("来源与目标应选择两种不同的模态。");
  }

  function indexRows(table, side, offset) {
    const keys = new Map(), groups = new Map();
    const rows = table.rows.map((row, i) => {
      const key = side.key < 0 ? "" : str(row[side.key]);
      const group = side.group < 0 ? "" : str(row[side.group]);
      const missingKey = side.key >= 0 && isMissing(key), missingGroup = side.group >= 0 && isMissing(group);
      const raw = side.time < 0 ? null : seconds(row[side.time], side.unit);
      const time = raw !== null && Number.isFinite(raw + offset) ? raw + offset : null;
      const id = side.key < 0 || missingGroup || missingKey ? null : JSON.stringify([group, key]);
      const item = { index: i + 1, row, key, group, missingKey, missingGroup, raw, time, id, uses: 0 };
      if (id !== null) {
        if (!keys.has(id)) keys.set(id, []);
        keys.get(id).push(item);
      }
      if (!missingGroup) {
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(item);
      }
      return item;
    });
    for (const r of rows) r.duplicate = r.id !== null && keys.get(r.id).length > 1;
    return { rows, groups, keys };
  }

  function estimateOffset(a, b, cfg) {
    validate(a, b, cfg, true);
    const left = indexRows(a, cfg.left, 0), right = indexRows(b, cfg.right, 0);
    const diffs = [];
    let excluded = 0;
    for (const [id, x] of left.keys) {
      const y = right.keys.get(id);
      if (!y) continue;
      if (x.length !== 1 || y.length !== 1 || x[0].time === null || y[0].time === null) { excluded++; continue; }
      const diff = x[0].time - y[0].time;
      if (Number.isFinite(diff)) diffs.push(diff);
      else excluded++;
    }
    const offset = quantile(diffs.sort(ascending), .5);
    const deviations = diffs.map(d => Math.abs(d - offset)).sort(ascending);
    const supported = deviations.filter(d => d <= +cfg.tolerance).length;
    return { anchors: diffs.length, excluded, offset, supported, mad: quantile(deviations, .5),
      ambiguous: diffs.length < 3 || supported < .8 * diffs.length };
  }

  function align(a, b, options) {
    validate(a, b, options);
    const cfg = { ...options, tolerance: +options.tolerance, offset: +options.offset };
    const left = indexRows(a, cfg.left, 0), right = indexRows(b, cfg.right, cfg.offset);
    const records = new Array(a.rows.length);
    function decide(x, code, y = null, candidates = []) {
      if (y) y.uses++;
      const delta = y && x.time !== null && y.time !== null ? y.time - x.time : null;
      records[x.index - 1] = { x, y, code, delta: Number.isFinite(delta) ? delta : null,
        candidates: candidates.slice(0, 8).map(v => v.index), candidateCount: candidates.length };
    }
    for (const x of left.rows) {
      if (x.missingGroup) decide(x, "missingGroup");
      else if (cfg.mode === "key") {
        const candidates = right.keys.get(x.id);
        if (x.missingKey) decide(x, "missingKey");
        else if (!candidates) decide(x, "noKey");
        else if (candidates.length > 1) decide(x, "ambiguous", null, candidates);
        else if (candidates[0].uses && !cfg.reuse) decide(x, "occupied", null, candidates);
        else decide(x, "matched", candidates[0]);
      } else if (x.time === null) decide(x, "invalidTime");
    }
    if (cfg.mode !== "key") for (const [group, members] of left.groups) {
      const source = members.filter(x => x.time !== null).sort((u, v) => u.time - v.time || u.index - v.index);
      const targets = right.groups.get(group);
      const sorted = (targets || []).filter(y => y.time !== null).sort((u, v) => u.time - v.time || u.index - v.index);
      // Sweep in chronological order. A stack retains the next unused predecessor;
      // the cursor identifies the next successor. Equal times stay together for review.
      const buckets = [], history = [];
      for (const y of sorted) {
        const last = buckets.at(-1);
        if (last?.[0].time === y.time) last.push(y);
        else buckets.push([y]);
      }
      let cursor = 0, lastUsed = null;
      const past = cfg.mode === "past";
      for (const x of source) {
        if (!buckets.length) { decide(x, targets ? "noTime" : "noGroup"); continue; }
        while (cursor < buckets.length && buckets[cursor][0].time <= x.time && (!past || buckets[cursor][0].raw <= x.time)) {
          history.push(buckets[cursor++]);
        }
        const before = history.at(-1), after = !past && buckets[cursor];
        const earlier = before ? x.time - before[0].time : Infinity;
        const later = after ? after[0].time - x.time : Infinity;
        const best = Math.min(earlier, later);
        // Only the selected pair sets rounding precision. A distant outlier must not widen its time window.
        const closest = earlier <= later ? before : after;
        const epsilon = Number.EPSILON * Math.max(1, Math.abs(x.time), Math.abs(closest?.[0]?.time ?? 0));
        if (!Number.isFinite(best) || best > cfg.tolerance + epsilon) {
          if (lastUsed && Math.abs(lastUsed.time - x.time) <= cfg.tolerance + epsilon) decide(x, "occupied", null, [lastUsed]);
          else if (past && !before && cursor < buckets.length) decide(x, "later", null, buckets[cursor]);
          else decide(x, "outOfRange", null, closest || []);
          continue;
        }
        const tie = Math.abs(earlier - later) <= epsilon;
        if (tie || closest.length > 1) {
          const rivals = tie ? [...before.slice(0, 8), ...after.slice(0, 8)] : closest;
          decide(x, "ambiguous", null, rivals);
          if (tie) records[x.index - 1].candidateCount = before.length + after.length;
          continue;
        }
        decide(x, "matched", closest[0]);
        if (!cfg.reuse) {
          if (!lastUsed || lastUsed.time < closest[0].time) lastUsed = closest[0];
          if (closest === before) history.pop();
          else cursor++;
        }
      }
    }
    return summarize(records, left.rows, right.rows, cfg);
  }

  function summarize(records, left, right, cfg) {
    const count = (list, test) => list.reduce((n, x) => n + Number(test(x)), 0);
    const errors = [], bins = [0, 0, 0, 0, 0];
    const fields = side => side.features.map((_, i) => side.modality + "_f" + (i + 1));
    const columns = ["sample_id", ...fields(cfg.left), ...fields(cfg.right),
      cfg.left.modality + "_time_s", cfg.right.modality + "_time_s", "source_row", "target_row", "group_key",
      "source_key", "target_key", "target_original_time_s", "delta_s", "match_status", "review_reason",
      "candidate_rows", "candidate_count", "target_use_count"];
    const sample = x => x.id === null ? "" : cfg.left.group >= 0 ? x.id : x.key;
    const reserved = new Set(left.map(sample).filter(Boolean));
    const vector = (item, side) => side.features.map(i => item ? core.toNumber(item.row[i]) ?? "" : "");
    const rows = records.map(record => {
      const { x, y, delta, code } = record;
      const a = vector(x, cfg.left), b = vector(y, cfg.right);
      let id = sample(x);
      if (!id || x.duplicate) {
        id = "DB-A-" + x.index;
        while (reserved.has(id)) id = "_" + id;
      }
      record.complete = !!y && !a.includes("") && !b.includes("");
      record.future = !!y && x.time !== null && y.time !== null && (y.time > x.time || y.raw > x.time);
      const flags = [];
      if (x.duplicate) flags.push("来源重复键");
      if (x.missingKey && code !== "missingKey") flags.push("来源缺样本键");
      if (y?.duplicate) flags.push("目标重复键");
      if (y?.missingKey) flags.push("目标缺样本键");
      if (y?.uses > 1) flags.push("目标被复用");
      if (a.includes("")) flags.push("来源特征缺值");
      if (y && b.includes("")) flags.push("目标特征缺值");
      if (record.future) flags.push("目标晚于来源");
      if (y && delta === null && (cfg.left.time >= 0 || cfg.right.time >= 0)) flags.push("缺少可比时间");
      if (delta !== null) {
        const d = Math.abs(delta);
        errors.push(d);
        const tol = cfg.tolerance + Number.EPSILON * Math.max(1, Math.abs(x.time), Math.abs(y.time));
        bins[delta < -tol ? 0 : delta < 0 ? 1 : !delta ? 2 : delta <= tol ? 3 : 4]++;
        if (d > tol) flags.push("时间超差");
      }
      record.flags = flags;
      record.review = !y || !!flags.length;
      return [id, ...a, ...b, x.time ?? "", y?.time ?? "", x.index, y?.index ?? "", x.group, x.key,
        y?.key ?? "", y?.raw ?? "", delta ?? "", status[code], flags.join("、"), record.candidates.join("、"),
        record.candidateCount, y?.uses ?? ""];
    });
    errors.sort(ascending);
    const matched = count(records, r => !!r.y), used = count(right, y => y.uses > 0);
    const metrics = {
      total: left.length, targets: right.length, matched, used, unused: right.length - used, reused: matched - used,
      complete: count(records, r => r.complete), review: count(records, r => r.review),
      ambiguous: count(records, r => r.code === "ambiguous"), occupied: count(records, r => r.code === "occupied"),
      future: count(records, r => r.future), later: count(records, r => r.code === "later"),
      outOfRange: count(records, r => r.code === "outOfRange"), timed: errors.length,
      missingLeftKeys: count(left, x => x.missingKey), missingRightKeys: count(right, x => x.missingKey),
      missingLeftGroups: count(left, x => x.missingGroup), missingRightGroups: count(right, x => x.missingGroup),
      duplicateLeftKeys: count(left, x => x.duplicate), duplicateRightKeys: count(right, x => x.duplicate),
      invalidLeftTimes: cfg.left.time < 0 ? 0 : count(left, x => x.time === null),
      invalidRightTimes: cfg.right.time < 0 ? 0 : count(right, x => x.time === null),
      median: quantile(errors, .5), p95: quantile(errors, .95), bins
    };
    return { table: { columns, rows }, records, targets: right, metrics, settings: cfg };
  }

  function csv(table) {
    // Quoting alone does not disable spreadsheet formulas. Keep signed numeric cells numeric.
    const rows = table.rows.map(row => row.map(value => typeof value === "string" &&
      (/^[\s\uFEFF]*[=+@-]/.test(value) || /^[\t\r\n]/.test(value)) && core.toNumber(value) === null ? "'" + value : value));
    return "\uFEFF" + core.stringifyCsv(table.columns, rows);
  }

  function examples() {
    const a = { columns: ["sample_id", "device", "image_time_s", "亮度", "纹理"], rows: [] };
    const b = { columns: ["sample_id", "device", "audio_time_ms", "能量", "过零率"], rows: [] };
    for (let i = 0; i < 24; i++) {
      const group = i % 2 ? "机位乙" : "机位甲", id = "S" + String(i + 1).padStart(2, "0");
      const t = Math.floor(i / 2) * 2 + 1, value = 20 + (i * 7) % 31;
      a.rows.push([id, group, t, value, i % 5]);
      if (i === 4 || i === 16) continue;
      const stamp = t * 1000 - 250 - (i % 4) * 50;
      const row = [id, group, i === 10 ? stamp + 1300 : stamp, value * 2 + i % 3, i === 12 ? "" : i % 5 + .2];
      b.rows.push(row);
      if (i === 7) b.rows.push([...row.slice(0, 3), value + 7, .8]);
    }
    b.rows.push(["", "机位乙", "无时标", 43, .5]);
    return [{ name: "合成示例 · 图像特征.csv", table: a }, { name: "合成示例 · 音频特征.csv", table: b }];
  }

  function exampleSettings() {
    return { mode: "past", reuse: false, tolerance: .4, offset: .25,
      left: { modality: "image", key: 0, group: 1, time: 2, unit: "s", features: [3, 4] },
      right: { modality: "audio", key: 0, group: 1, time: 2, unit: "ms", features: [3, 4] } };
  }

  const labels = ["过早", "稍早", "同步", "稍晚", "过晚"];
  const reviewHeaders = ["来源行", "目标行", "候选行", "偏差（秒）", "状态", "复核原因"];
  function reviewRow(r) {
    const more = r.candidateCount - r.candidates.length;
    return [r.x.index, r.y?.index ?? "—", (r.candidates.join("、") || "—") + (more > 0 ? " 等 " + r.candidateCount + " 行" : ""),
      fmt(r.delta), status[r.code], r.flags.join("、") || "—"];
  }

  function evidence(result) {
    const { metrics: m, records, settings: cfg } = result;
    const review = records.filter(r => r.review).slice(0, 30);
    return {
      title: "跨表配对 · " + modalities[cfg.left.modality] + "与" + modalities[cfg.right.modality],
      findings: [
        modes[cfg.mode] + "，" + (cfg.left.group < 0 ? "不分组" : "仅同组") + "，" + (cfg.reuse ? "允许复用" : "目标只用一次") +
          "。目标时间加 " + cfg.offset + " 秒，容差 " + cfg.tolerance + " 秒。" + (cfg.mode === "key" ? "时间仅供复核。" : ""),
        "来源 " + m.total + " 行，配对 " + m.matched + " 行（" + percent(m.matched, m.total) + "），双侧特征完整 " + m.complete +
          " 行。目标 " + m.targets + " 行中有 " + m.unused + " 行未用，额外复用 " + m.reused + " 次。",
        "需复核 " + m.review + " 行，候选不唯一 " + m.ambiguous + " 行，已占用 " + m.occupied + " 行。目标原始或校正时间晚于来源 " + m.future + " 行。",
        m.timed ? "可比较时间 " + m.timed + " 对，绝对偏差中位数 " + fmt(m.median) + " 秒，95 分位数 " + fmt(m.p95) + " 秒。" : "没有可比较的双侧时间。"
      ],
      suggestions: [
        m.ambiguous ? "根据行号核对重复记录，补充分组字段或更精确的时间后再配对。" : "用稳定样本键抽查同组内的配对，确认两种特征描述同一对象。",
        cfg.mode === "past" ? "历史模式要求原始和校正后的目标时间均不晚于来源。还需确认时间代表数据实际可用时刻，校准只能使用训练期信息。"
          : "面向预测时使用仅取历史，并核实数据实际可用时间，避免未来信息进入特征。",
        "只将双侧特征完整且经复核的配对用于拟合。复用目标时，同一条目标记录应放在同一个训练或评估分区。"
      ],
      tables: [{ caption: "输入质量 · 按涉及行数统计", headers: ["表", "缺键", "重复键", "缺组", "无效时间"],
        rows: [["来源", cfg.left.key < 0 ? "—" : m.missingLeftKeys, cfg.left.key < 0 ? "—" : m.duplicateLeftKeys,
          cfg.left.group < 0 ? "—" : m.missingLeftGroups, cfg.left.time < 0 ? "—" : m.invalidLeftTimes],
          ["目标", cfg.right.key < 0 ? "—" : m.missingRightKeys, cfg.right.key < 0 ? "—" : m.duplicateRightKeys,
            cfg.right.group < 0 ? "—" : m.missingRightGroups, cfg.right.time < 0 ? "—" : m.invalidRightTimes]] },
      ...(review.length ? [{ caption: "待复核记录（前 30 条，行号从 1 开始，不含表头）", headers: reviewHeaders, rows: review.map(reviewRow) }] : [])],
      plots: [{ title: "来源表配对情况", type: "bar", labels: ["特征完整", "已配但缺值", "未配对"],
        values: [m.complete, m.matched - m.complete, m.total - m.matched] },
      ...(m.timed ? [{ title: "目标相对来源的时间偏差（前后界限为容差）", type: "bar", labels, values: m.bins }] : [])]
    };
  }

  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
  const redact = value => root.DataBeautyMultimodalWorkbench?.redact?.(value) ?? value;
  const optionsHtml = values => Object.entries(values).map(([key, label]) =>
    `<option value="${esc(key)}">${esc(label)}</option>`).join("");
  const select = (key, label, choices = {}) => `<label class="field">${label}<select data-cross-${key}>${optionsHtml(choices)}</select></label>`;
  const sourceNames = { left: "来源", right: "目标" };

  function sidePanel(side) {
    const name = sourceNames[side];
    return `<section class="cross-side" aria-label="${name}表设置">
      <div class="cross-between"><h4>${side === "left" ? "A · 来源表" : "B · 目标表"}</h4><span class="muted" data-cross-${side}-count></span></div>
      <div class="cross-pair">
        ${select(side, name + "表") }${select(side + "-modality", name + "模态", modalities)}
        ${select(side + "-key", name + "样本键") }${select(side + "-group", name + "分组")}
        ${select(side + "-time", name + "时间") }${select(side + "-unit", name + "时间单位", units)}
      </div>
      <div class="cross-features">
        <div class="cross-between"><strong>${name}数值特征</strong><span class="muted" data-cross-${side}-n></span></div>
        <div class="field-pills" role="group" aria-label="${name}数值特征" data-cross-${side}-features></div>
      </div>
    </section>`;
  }

  function guessUnit(name) {
    return /(?:ms|毫秒)$/i.test(name) ? "ms" : /(?:us|微秒)$/i.test(name) ? "us" : /(?:min|分钟)$/i.test(name) ? "min" : "s";
  }

  function guess(table, modality) {
    const cols = table.columns;
    const key = cols.findIndex(c => /^(?:(?:sample|record|pair|event)[_ -]?)?(?:id|key)$|^(?:样本|事件|记录)(?:编号|键|id)?$|^编号$/i.test(c));
    const group = cols.findIndex(c => /^(?:group|device|session|subject|patient|user|machine|camera|speaker|site)(?:[_ -]?id)?$|^(?:分组|组别|设备|机位|主体|用户|患者|会话|站点)(?:编号|id)?$/i.test(c));
    const time = cols.findIndex(c => /(?:time(?:stamp)?|datetime|start|日期|时间戳?|时刻)(?:[_ .-]?(?:ms|us|min|s|秒|毫秒|微秒|分钟))?$/i.test(c));
    const unit = guessUnit(str(cols[time]));
    const sample = table.rows.slice(0, 64);
    const features = cols.flatMap((name, i) => {
      if ([key, group, time].includes(i) || /(?:^|[_ -])(?:id|label|outcome|target|y|class|index|key|timestamp|time|date|future|split)(?:$|[_ -])|标签|预测目标|结果|编号|时间|日期|未来/i.test(name)) return [];
      return sample.some(row => core.toNumber(row[i]) !== null) ? [i] : [];
    }).slice(0, 32);
    return { modality, time, key, group, unit, features };
  }

  function targetAudit(result) {
    const columns = ["target_row", "target_key", "group_key", "target_original_time_s", "target_corrected_time_s", "use_count", "review_reason"];
    const rows = result.targets.map(r => {
      const issues = [];
      if (r.missingGroup) issues.push("缺分组");
      if (r.missingKey) issues.push("缺样本键");
      if (r.duplicate) issues.push("重复样本键");
      if (result.settings.right.time >= 0 && r.time === null) issues.push("无效时间");
      if (!r.uses) issues.push("未使用");
      if (r.uses > 1) issues.push("复用");
      return [r.index, r.key, r.group, r.raw ?? "", r.time ?? "", r.uses, issues.join("、")];
    });
    return { columns, rows };
  }

  function renderTable(headers, rows) {
    const head = headers.map(h => `<th scope="col">${esc(h)}</th>`).join("");
    const body = rows.map(row => "<tr>" + row.map(value => `<td title="${esc(value)}">${esc(value)}</td>`).join("") + "</tr>").join("");
    return `<table class="data-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  }

  function displayMetrics(result) {
    const m = result.metrics;
    const values = [
      ["来源配对率", percent(m.matched, m.total), m.matched + " / " + m.total + " 行"],
      ["双侧特征完整", m.complete + " 对", (m.matched - m.complete) + " 对特征有缺值"],
      ["待复核", m.review + " 行", "其中 " + m.ambiguous + " 行候选不唯一"],
      ["目标使用率", percent(m.used, m.targets), m.unused + " 行未用 · 额外复用 " + m.reused + " 次"]
    ];
    return values.map(([label, value, detail]) =>
      `<div><span>${label}</span><strong>${value}</strong><small>${detail}</small></div>`).join("");
  }

  function distribution(result) {
    const { metrics: m, settings: cfg } = result;
    if (!m.timed) return '<p class="muted">暂无可比较的配对时间。选择双侧时间列后可检查偏差分布。</p>';
    return `<div class="cross-between"><h4>配对时间差</h4><span class="muted">绝对偏差中位数 ${fmt(m.median)} 秒 · P95 ${fmt(m.p95)} 秒</span></div>
      <div class="cross-distribution">${m.bins.map((value, i) =>
        `<div><span>${labels[i]}</span><strong>${value}</strong><progress aria-label="${labels[i]}的配对数" max="${m.timed}" value="${value}"></progress></div>`).join("")}</div>
      <p class="muted">共 ${m.timed} 对有时间可比。校正后目标时间减去来源时间，负值表示目标更早。超过 ±${fmt(cfg.tolerance)} 秒记作过早或过晚。</p>`;
  }

  function mount(host, { download, onExample, saveTable, onDiagnostic, onRun, openReport }) {
    host.classList.add("cross-source");
    host.innerHTML = `<div class="module-heading advanced-heading">
      <div><h3>跨表配对</h3><p>把两张表按样本或采集时间合成一张清单，接着检查缺失、补偿特征或融合模态。</p></div>
      <div class="actions"><button type="button" class="button ghost small" data-import>导入表格</button>
        <button type="button" class="button secondary small" data-cross-example>一键体验双表示例</button></div>
    </div>
    <div class="panel cross-panel">
      <div class="cross-guide" data-cross-guide>
        <div><strong>1　选两张表</strong><p data-cross-empty></p></div>
        <div><strong>2　确定配对规则</strong><p>有共同编号就按键连接。两台设备采样频率不同，可在同组内按时间匹配。</p></div>
        <div><strong>3　核对后继续分析</strong><p>检查没配上的数据和时间差，再把清单送到多模态工作台。</p></div>
      </div>
      <div data-cross-form hidden>
        <div class="cross-between"><h4>1　选择两张表和特征</h4><span class="muted">每行来源数据保留一行。目标没配上时，对应特征留空。</span></div>
        <div class="cross-sides">${sidePanel("left")}${sidePanel("right")}</div>
        <p class="muted">勾选已提取的数值特征，每侧最多 32 列。默认参考前 64 行，请排除标签和事后字段。分组可选设备、用户等，空组不会互配。</p>
        <div class="cross-rule">
          <h4>2　设置匹配规则</h4>
          <div class="cross-settings">
            ${select("mode", "匹配方式", modes)}
            ${select("reuse", "同一目标行", { once: "只用一次", allow: "允许复用" })}
            <label class="field">时间容差（秒）<input type="number" min="0" step="any" data-cross-tolerance value="0.4"></label>
            <label class="field">目标时间偏移（秒）<input type="number" step="any" data-cross-offset value="0"></label>
          </div>
          <p class="cross-advice" data-cross-advice></p>
          <div class="actions"><button type="button" class="button secondary small" data-cross-estimate>估算时间偏移</button>
            <span class="muted">校正时间 = 目标时间 + 偏移。目标时钟快 0.2 秒时填 −0.2。</span></div>
          <div class="actions" data-cross-estimate-box hidden><p class="muted" role="status" data-cross-estimate-result></p>
            <button class="button secondary small" type="button" data-cross-apply>填入估计值</button></div>
          <details class="cross-help"><summary>怎样避免错配和未来信息？</summary>
            <p>时间匹配只比较同组时间，样本键用于追溯和估算偏移。若需要同一主体，请两边都选对应分组。日期时间可用 ISO 格式，无时区按 UTC 解析。</p>
            <p>样本键按文本去掉首尾空白，区分大小写并保留前导零。空白、NA、N/A、NaN、null 和 &lt;NA&gt; 视为缺失。重复目标键或同样近的候选会留空待核对。</p>
            <p>按时间模式先处理较早的来源行，同一时刻按原行序；按键模式按原行序。只用一次时选仍可用的最佳候选，允许复用时要防止同一目标跨训练与评估分区。</p>
            <p>历史回测应选择数据实际可用时间，确认标签已成熟，只用训练期信息校准时钟。时间顺序本身无法证明特征在当时已可用。</p>
          </details>
        </div>
        <div class="actions"><button type="button" class="button primary" data-cross-run>生成配对清单</button>
          <span class="muted">确认配置后运行，结果可另存为数据集。</span></div>
      </div>
      <p class="cross-status muted" data-cross-status role="status"></p>
      <section data-cross-result hidden>
        <h4>3　核对配对质量</h4>
        <div class="cross-kpis" data-cross-metrics></div>
        <div class="cross-detail">
          <div class="cross-block" data-cross-distribution></div>
          <div class="cross-block"><h4>输入质量 · 涉及行数</h4><div class="table-scroll" tabindex="0" data-cross-quality></div></div>
        </div>
        <p class="cross-advice" data-cross-conclusion></p>
        <div class="cross-between">
          ${select("filter", "查看记录", { review: "待复核的来源行", all: "全部来源行", paired: "已配对", skipped: "未配对", unused: "未使用的目标行" })}
          <div class="actions"><span class="muted" data-cross-page></span>
            <button class="button secondary small" type="button" data-cross-prev>上一页</button>
            <button class="button secondary small" type="button" data-cross-next>下一页</button></div>
        </div>
        <div class="table-scroll" data-cross-preview tabindex="0" aria-label="配对行及候选行"></div>
        <p class="muted">行号从 1 开始，不含表头。冲突时最多列出前 8 个候选行，完整数量见清单。导出保留原始键和分组，分享前请检查隐私。</p>
        <details class="cross-help"><summary>查看特征列映射与清单说明</summary><div data-cross-mapping></div>
          <p>sample_id 使用来源键；分组时组合组名与键，缺键或重复时改用来源行代号。时间统一为秒，目标已加偏移，继续分析时无需再次校正。非数值特征值留空。</p>
        </details>
        <div class="actions">
          <button type="button" class="button primary" data-cross-save>加入工作台并打开多模态</button>
          <button type="button" class="button secondary small" data-cross-download>下载完整清单 CSV</button>
          <button type="button" class="button secondary small" data-cross-targets>下载目标核对表 CSV</button>
          <button type="button" class="button ghost small" data-cross-report>加入诊断报告</button>
          <button type="button" class="button secondary small" data-cross-open hidden>打开诊断报告</button>
        </div>
        <p class="muted" data-cross-action-status role="status"></p>
      </section>
    </div>`;
    const get = key => host.querySelector("[data-cross-" + key + "]");
    const sides = ["left", "right"];
    let assets = [], current = [], result = null, estimate = null, page = 0, viewRows = [], viewHeaders = [];
    const pageSize = 8;
    const ids = () => current.map(a => a.id);
    const asset = side => assets.find(a => String(a.id) === get(side).value);
    const field = (side, key) => get(side + "-" + key);
    const featureIndices = side => Array.from(field(side, "features").querySelectorAll("input:checked"), input => +input.value);
    const setStatus = (text, error = false) => {
      get("status").textContent = text;
      get("status").classList.toggle("is-error", error);
    };
    function invalidate() {
      estimate = null;
      get("estimate-box").hidden = true;
      if (result) setStatus("设置已变化，请重新生成清单。");
      result = null;
      viewRows = [];
      get("result").hidden = true;
      get("preview").replaceChildren();
      get("action-status").textContent = "";
    }

    function readSide(side) {
      return { modality: field(side, "modality").value, group: +field(side, "group").value,
        key: +field(side, "key").value, time: +field(side, "time").value, unit: field(side, "unit").value,
        features: featureIndices(side) };
    }
    function readConfig() {
      return { mode: get("mode").value, reuse: get("reuse").value === "allow",
        tolerance: get("tolerance").value, offset: get("offset").value, left: readSide("left"), right: readSide("right") };
    }
    function refreshAdvice() {
      const mode = get("mode").value;
      const rules = {
        key: "仅配同组同键。时间和容差只用来标注偏差，可能包含未来观测。适合同一次采集有共同编号的两张表。",
        past: "只取容差内最近的历史目标。目标的原始时间和校正时间都不能晚于来源，适合预测和回测。",
        nearest: "在容差内选前后距离最近的目标，可能选到未来数据。适合离线同步，不宜直接用于预测。"
      };
      get("advice").textContent = rules[mode] + (mode === "key" ? "" : " 时间匹配不要求样本键相同。");
      const bothTimes = sides.every(side => +field(side, "time").value >= 0);
      for (const side of sides) field(side, "unit").disabled = +field(side, "time").value < 0;
      get("estimate").disabled = !bothTimes || sides.some(side => +field(side, "key").value < 0);
      get("estimate").title = get("estimate").disabled ? "两张表都需有样本键和时间列" : "用同组同键的唯一配对估算时钟差";
    }
    function countFeatures(side) {
      field(side, "n").textContent = "已选 " + featureIndices(side).length + " / 32";
    }
    function populateFeatures(side, selected) {
      const roles = ["time", "key", "group"].map(key => +field(side, key).value);
      field(side, "features").innerHTML = asset(side).table.columns.map((name, i) => roles.includes(i) ? "" :
        `<label class="chip" title="${esc(name)}"><input type="checkbox" value="${i}" ${selected.includes(i) ? "checked" : ""}>${esc(name)}</label>`
      ).join("") || '<span class="muted">可用列已用于键或时间，请重新分配或更换表格。</span>';
      countFeatures(side);
    }

    function configure(config) {
      invalidate();
      setStatus("");
      current = sides.map(asset);
      const [a, b] = current.map(x => x.table);
      if (!config) {
        const left = guess(a, "image"), right = guess(b, "audio");
        if (left.group < 0 || right.group < 0) left.group = right.group = -1;
        const mode = left.time >= 0 && right.time >= 0 ? "past" : "key";
        config = { left, right, mode, tolerance: .4, offset: 0, reuse: false };
      }
      for (const side of sides) {
        const { columns, rows } = asset(side).table;
        field(side, "count").textContent = fmt(rows.length) + " 行 · " + fmt(columns.length) + " 列";
        for (const [key, none] of [["key", "不使用样本键"], ["group", "不分组"], ["time", "无时间列"]]) {
          const el = field(side, key);
          el.replaceChildren(new Option(none, "-1"), ...columns.map((name, i) => new Option(name, i)));
        }
        for (const key of ["modality", "key", "group", "time", "unit"]) field(side, key).value = config[side][key];
        populateFeatures(side, config[side].features);
      }
      for (const key of ["mode", "tolerance", "offset"]) get(key).value = config[key];
      get("reuse").value = config.reuse ? "allow" : "once";
      refreshAdvice();
    }

    function setAssets(next) {
      assets = next.filter(a => a.type === "table" && Array.isArray(a.table?.rows) && a.table.columns?.length);
      const ready = assets.length >= 2;
      get("form").hidden = !ready;
      get("guide").hidden = ready;
      get("empty").textContent = assets.length ? "已有一张表。再导入一张带数值特征的普通表，就能开始配对。" :
        "导入两张带数值特征的普通表，或用合成的图像与音频特征练习。";
      if (!ready) {
        current = [];
        invalidate();
        setStatus("");
        for (const side of sides) get(side).replaceChildren();
        return;
      }
      const previous = current.map(a => assets.find(x => x.id === a.id));
      const left = previous[0] || assets.find(a => a !== previous[1]);
      const right = previous[1] || assets.find(a => a !== left);
      for (const side of sides) {
        get(side).replaceChildren(...assets.map(a => new Option(a.name, a.id)));
        get(side).value = (side === "left" ? left : right).id;
      }
      if (left.table !== current[0]?.table || right.table !== current[1]?.table ||
          left.id !== current[0]?.id || right.id !== current[1]?.id) configure();
      else current = [left, right];
    }

    function renderPage() {
      if (!result) return;
      const start = page * pageSize, end = Math.min(viewRows.length, start + pageSize);
      const unused = get("filter").value === "unused";
      const rows = viewRows.slice(start, end).map(r => {
        if (unused) return [r[0], redact(r[1]), redact(r[2]), fmt(r[3] === "" ? null : r[3]), fmt(r[4] === "" ? null : r[4]), r[6]];
        const [source, target, candidates, delta, state, reasons] = reviewRow(r);
        return [source, target, state, candidates, delta, redact(r.x.key) || "—",
          redact(r.y?.key ?? "") || "—", redact(r.x.group) || "—", reasons];
      });
      get("page").textContent = rows.length ? (start + 1) + "–" + end + " / " + viewRows.length + " 行" : "0 行";
      get("prev").disabled = page === 0;
      get("next").disabled = end >= viewRows.length;
      get("preview").innerHTML = rows.length ? renderTable(viewHeaders, rows) : '<p class="muted">当前条件下没有记录。</p>';
      get("preview").scrollTop = 0;
    }

    function refreshView() {
      if (!result) return;
      page = 0;
      const mode = get("filter").value;
      if (mode === "unused") {
        viewHeaders = ["目标行", "目标键", "组别", "原时间（秒）", "校正后（秒）", "说明"];
        viewRows = targetAudit(result).rows.filter(row => !row[5]);
      } else {
        viewHeaders = ["来源行", "目标行", "状态", "候选行", "偏差（秒）", "来源键", "目标键", "组别", "复核原因"];
        viewRows = mode === "all" ? result.records : result.records.filter(r =>
          mode === "review" ? r.review : mode === "paired" ? !!r.y : !r.y);
      }
      renderPage();
    }

    function renderResult() {
      const { settings: cfg, metrics: m } = result;
      get("metrics").innerHTML = displayMetrics(result);
      get("distribution").innerHTML = distribution(result);
      const quality = evidence(result).tables[0];
      get("quality").innerHTML = renderTable(quality.headers, quality.rows);
      get("conclusion").textContent = [
        m.future ? "有 " + m.future + " 对目标的原始或校正时间晚于来源，做预测时请改用“仅取历史”。" : "",
        m.ambiguous ? m.ambiguous + " 行候选不唯一，已留空。请检查同组重复键或并列时刻。" : "",
        m.outOfRange ? m.outOfRange + " 行超出容差，请核对时间单位与设备时钟。" : "",
        m.later ? m.later + " 行只有后续目标可选，历史模式已排除。" : "",
        m.occupied ? m.occupied + " 行的候选已用。若目标允许多次对应，可开启复用。" : "",
        !m.complete ? "没有双侧完整配对，请检查键、分组、特征和时间设置。" :
          m.complete < 4 ? "拟合补偿模型至少需要 4 对完整样本，可先核对配对。" : "",
        m.reused ? "复用目标要留在同一训练或评估分区。" : ""
      ].filter(Boolean).join(" ") || "可从下表抽查配对。确认同组特征属于同一对象后，再送入工作台继续分析。";
      get("mapping").innerHTML = sides.map((side, n) => {
        const fields = cfg[side].features.map((i, k) => cfg[side].modality + "_f" + (k + 1) + " ← " + current[n].table.columns[i]);
        return "<p>" + sourceNames[side] + "　" + esc(fields.join("　")) + "</p>";
      }).join("");
      get("report").disabled = false;
      get("open").hidden = true;
      get("save").disabled = !m.matched;
      get("filter").value = m.review ? "review" : "all";
      refreshView();
      get("result").hidden = false;
    }

    function run(example = false) {
      invalidate();
      try {
        const [a, b] = current;
        result = align(a.table, b.table, readConfig());
        renderResult();
        const { settings, metrics: m } = result;
        onRun?.(current, { title: "跨表配对", settings, metrics: {
          来源行数: m.total, 目标行数: m.targets, 成功配对: m.matched, 双侧完整: m.complete, 待复核: m.review,
          候选不唯一: m.ambiguous, 目标未用: m.unused, 额外复用: m.reused, 目标晚于来源: m.future,
          绝对偏差中位数秒: m.median, 绝对偏差P95秒: m.p95
        } });
        setStatus(example ? "已用合成数据完成配对。两个机位分别匹配，音频毫秒换算为秒后加 0.25 秒。试着检查同一时刻的两条候选。" :
          "已生成 " + m.total + " 行清单。可在工作台的项目面板保存本次运行。");
      } catch (error) { invalidate(); setStatus(error.message, true); }
    }

    get("form").addEventListener("input", invalidate);
    get("form").addEventListener("change", event => {
      const el = event.target;
      invalidate();
      for (const side of sides) {
        if (el === get(side)) {
          const other = side === "left" ? "right" : "left";
          if (el.value === get(other).value) get(other).value = current[sides.indexOf(side)].id;
          configure();
          return;
        }
        if (["time", "group", "key"].some(key => el === field(side, key))) {
          populateFeatures(side, featureIndices(side));
          if (el === field(side, "time")) {
            field(side, "unit").value = guessUnit(asset(side).table.columns[+el.value] ?? "");
          }
        }
        if (field(side, "features").contains(el)) countFeatures(side);
      }
      refreshAdvice();
    });
    get("example").addEventListener("click", async () => {
      get("example").disabled = true;
      try {
        const { leftId, rightId } = await onExample();
        get("left").value = leftId;
        get("right").value = rightId;
        if (!asset("left") || !asset("right")) throw new Error("示例未载入工作台，请重新载入。");
        configure(exampleSettings());
        run(true);
        if (result) get("status").scrollIntoView({ block: "start" });
      } catch (error) { setStatus(error.message, true); }
      finally { get("example").disabled = false; }
    });
    get("run").addEventListener("click", () => run());
    get("estimate").addEventListener("click", () => {
      try {
        const cfg = readConfig();
        estimate = estimateOffset(current[0].table, current[1].table, cfg);
        const e = estimate;
        get("estimate-result").textContent = e.anchors ?
          "全表 " + e.anchors + " 对同组唯一键，来源减目标的中位数为 " + fmt(e.offset) + " 秒，中位绝对偏差 " + fmt(e.mad) +
          " 秒。校正后 " + e.supported + " 对在容差内，排除 " + e.excluded + " 组重复键或无效时间。" +
          (e.ambiguous ? " 少于 3 对或支持率低于 80%，估计有歧义，请核对时钟。" : "") +
          " 仅作参考，未自动应用。历史回测请单独用训练期估计。" :
          "没有同时满足同组、键唯一和双侧时间有效的样本，请核对键或时标。";
        get("apply").hidden = e.ambiguous || cfg.mode === "past";
        get("estimate-box").hidden = false;
      } catch (error) { get("estimate-box").hidden = true; setStatus(error.message, true); }
    });
    get("apply").addEventListener("click", () => {
      if (estimate && !estimate.ambiguous && get("mode").value !== "past") {
        get("offset").value = Number(estimate.offset.toPrecision(12));
        invalidate();
        setStatus("已填入全表估计值。请确认时间基准，重新生成清单。");
      }
    });
    get("filter").addEventListener("change", refreshView);
    get("prev").addEventListener("click", () => { page--; renderPage(); });
    get("next").addEventListener("click", () => { page++; renderPage(); });
    for (const key of ["download", "targets"]) get(key).addEventListener("click", () => {
      if (!result) return;
      const full = key === "download";
      download(new Blob([csv(full ? result.table : targetAudit(result))], { type: "text/csv;charset=utf-8" }),
        full ? "DataBeauty-跨表配对清单.csv" : "DataBeauty-目标核对表.csv");
    });
    get("save").addEventListener("click", () => {
      if (result) saveTable("跨表配对清单 · " + modalities[result.settings.left.modality] + "与" +
        modalities[result.settings.right.modality], result.table, ids());
    });
    get("report").addEventListener("click", () => {
      if (!result) return;
      onDiagnostic(current, evidence(result));
      get("report").disabled = true;
      get("open").hidden = false;
      get("action-status").textContent = "已加入诊断报告，包含配对质量、时间分布及复核行号。";
    });
    get("open").addEventListener("click", () => { if (result) openReport(ids()); });
    setAssets([]);
    return { setAssets };
  }

  const api = { align, estimateOffset, csv, examples, exampleSettings, evidence, mount };
  root.DataBeautyCrossSource = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
