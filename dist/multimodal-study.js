(function multimodalStudy(root) {
  "use strict";

  // Script order is immaterial as long as both modules are loaded before the studio mounts.
  const engine = () => root.DataBeautyMultimodalWorkbench || require("./dataset-multimodal.js");
  const limit = { train: 1024, test: 256, search: 384 };
  const labels = { mean: "训练均值", ridge: "岭回归", rbf: "径向基回归", attention: "相似样本加权" };
  const name = type => engine().names[type];
  const unique = list => [...new Set(list)];
  const n = value => value == null ? "—" : Number(value.toPrecision(5)).toString();
  const pct = value => value == null ? "—" : (value * 100).toFixed(1) + "%";
  const ratio = (value, base) => value + " / " + base + (base ? "（" + pct(value / base) + "）" : "");
  const describe = reasons => Object.entries(reasons).map(([reason, count]) => reason + " " + count).join("、") || "无";
  const increment = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };
  const everyNth = (arr, size) => arr.length <= size ? arr : Array.from({ length: size },
    (_, i) => arr[Math.round(i * (arr.length - 1) / (size - 1))]);

  function options(input, types) {
    const { a, b, c, space = "learned", tolerance = .4, k = 3, minSources = 2, weights = [1, 1, 1] } = input;
    if (!types.includes(a) || !types.includes(b) || a === b) throw new Error("请选两种不同的来源和目标模态。");
    if (!["shared", "learned"].includes(space)) throw new Error("请选择向量的比较方式。");
    if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error("时间容差须为非负秒数。");
    if (!Number.isInteger(k) || k < 1 || k > 10) throw new Error("候选数 K 须为 1 至 10 的整数。");
    if (![2, 3].includes(minSources)) throw new Error("融合至少需要两路或三路观测。");
    if (!Array.isArray(weights) || weights.length !== 3 || !weights.every(v => Number.isFinite(v) && v >= 0 && v <= 1000) ||
        weights.filter(x => x > 0).length < minSources) throw new Error("各路权重须在 0 至 1000 之间，正权重路数须满足最少观测数。");
    if (types.some(t => input.features?.[t]?.length > 32)) throw new Error("每路最多使用 32 个特征，请重新选列。");
    // Whitelist all settings so raw names, prompts and filenames never reach downloads or run history.
    return {
      a, b, c: types.includes(c) && ![a, b].includes(c) ? c : null, space, tolerance, k, minSources, weights: weights.slice(),
      pair: input.pair === "filename" ? "filename" : "manifest", id: input.id,
      requireTime: input.pairQuality === "require-time",
      offsets: Object.fromEntries(types.map(t => [t, input.offsets?.[t] ?? 0])),
      regularization: input.regularization ?? .02, centers: input.centers ?? 12,
      bandwidth: input.bandwidth ?? 1, temperature: input.temperature ?? .35
    };
  }

  function audit(matched, cfg) {
    const { samples, fields } = matched;
    const counts = new Map(), files = new Map();
    const types = unique([cfg.a, cfg.b, ...Object.keys(engine().names).filter(t =>
      (cfg.pair !== "filename" && (fields.declared[t] || fields.caption[t] >= 0)) ||
      samples.some(s => s.modal[t].present || s.modal[t].unresolved || s.modal[t].ambiguous))]);
    const patterns = new Map();
    const modalities = types.map(type => ({ type, observed: 0, complete: 0, dimension: null, embedded: false }));
    for (const sample of samples) {
      counts.set(sample.identity, (counts.get(sample.identity) || 0) + 1);
      const missing = [];
      for (const meta of modalities) {
        const item = sample.modal[meta.type];
        if (item.asset) files.set(item.asset, (files.get(item.asset) || 0) + 1);
        if (item.present) meta.observed++;
        else missing.push(meta.type);
        if (item.vector) {
          meta.complete++;
          meta.dimension ??= item.vector.length;
          if (item.tableEmbedding) meta.embedded = true;
        }
      }
      const key = missing.join("|");
      if (!patterns.has(key)) patterns.set(key, { missing, count: 0 });
      patterns.get(key).count++;
    }
    // The study uses stricter isolation than the optional "mark only" processing mode.
    function problems(sample, sides) {
      const issues = sample.joinIssues.slice();
      if (counts.get(sample.identity) > 1) issues.push("重复样本键");
      if (sample.missingKey) issues.push("样本键为空");
      const items = sides.map(type => sample.modal[type]);
      if (items.some(x => x.unresolved || x.ambiguous)) issues.push("文件引用未解析");
      if (items.some(x => x.asset && files.get(x.asset) > 1)) issues.push("重复使用同一文件");
      const observed = items.filter(x => x.present);
      const times = observed.map(x => x.time).filter(Number.isFinite);
      if (observed.length > 1 && cfg.requireTime && observed.length !== times.length) issues.push("配对时标不全");
      if (times.length > 1 && Math.max(...times) - Math.min(...times) >
          cfg.tolerance + Number.EPSILON * Math.max(1, ...times.map(Math.abs))) issues.push("配对时间超差");
      return issues;
    }
    const pairs = [], candidates = [], reviews = [];
    for (let i = 0; i < types.length; i++) {
      for (const b of types.slice(i + 1)) {
        const a = types[i], selected = a === cfg.a && b === cfg.b;
        const entry = { a, b, co: 0, usable: 0, vectors: 0, reasons: {} };
        const sides = [a, b];
        for (const s of samples) {
          const x = s.modal[a], y = s.modal[b], both = x.present && y.present;
          if (!both && !selected) continue;
          const issues = problems(s, sides);
          if (selected && issues.length) reviews.push({ row: s.index + 1, reasons: issues, both });
          if (!both) continue;
          entry.co++;
          if (issues.length) {
            issues.forEach(issue => increment(entry.reasons, issue));
            continue;
          }
          entry.usable++;
          if (!x.vector || !y.vector) continue;
          entry.vectors++;
          if (selected) candidates.push({ index: s.index, a: x.vector, b: y.vector,
            embedded: Boolean(x.tableEmbedding && y.tableEmbedding),
            timestamp: x.time == null || y.time == null ? null : Math.max(x.time, y.time) });
        }
        entry.rate = entry.co ? entry.usable / entry.co : null;
        pairs.push(entry);
      }
    }
    const selected = { ...pairs[0], reviews };
    return { problems, candidates, coverage: { total: samples.length, modalities, pairs, selected,
      patterns: [...patterns.values()].sort((x, y) => y.count - x.count) } };
  }

  function split(candidates, timed) {
    const ready = timed ? candidates.filter(x => x.timestamp != null).sort((x, y) => x.timestamp - y.timestamp || x.index - y.index)
      : candidates;
    const base = { timed, eligible: candidates.length, missingTime: candidates.length - ready.length };
    if (ready.length < 4) return { ...base, error: "至少需要 4 条通过核验且双侧特征完整的配对，当前有 " + ready.length +
      " 条。" + (base.missingTime ? "已声明时间字段，另有 " + base.missingTime + " 条双侧时标不全，未用于训练或留出。" : "") };
    const preferred = Math.max(3, Math.floor(ready.length * .7));
    let boundary = preferred;
    if (timed) {
      let distance = Infinity;
      for (let i = 3; i < ready.length; i++) {
        if (ready[i-1].timestamp < ready[i].timestamp && Math.abs(i - preferred) < distance) {
          boundary = i;
          distance = Math.abs(i - preferred);
        }
      }
      if (!Number.isFinite(distance)) return { ...base, error: "找不到安全的时间分界。请提供至少 3 条较早的配对和 1 条较晚的配对，同一时间不能分到两侧。" };
    }
    const train = everyNth(ready.slice(0, boundary), limit.train);
    const test = everyNth(ready.slice(boundary), limit.test);
    return { ...base, train, test, trainTotal: boundary, testTotal: ready.length - boundary,
      trainRows: train.map(x => x.index + 1), testRows: test.map(x => x.index + 1),
      lastTrainTime: train.at(-1).timestamp, firstTestTime: test[0].timestamp };
  }

  function comparison(splitData, cfg) {
    if (splitData.error) return { summary: splitData };
    const { train, test, ...summary } = splitData;
    const avg = train[0].b.map((_, j) => train.reduce((s, pair) => s + pair.b[j] / train.length, 0));
    let linear;
    function fit(key) {
      if (key === "mean") return () => avg;
      if (key === "ridge") {
        linear = engine().fitRidge(train, cfg.regularization);
        return linear.predict;
      }
      if (key === "rbf") {
        const radial = engine().fitRadial(train, cfg);
        return x => radial.decode(radial.project(x));
      }
      // No caption or prompt enters this benchmark. Only observed training donors are allowed.
      if (!linear) throw new Error("训练集标准化失败，无法计算相似样本权重。");
      const project = engine().fitDonors(train, linear, { temperature: cfg.temperature });
      return x => linear.decode(project(x));
    }
    const methods = [];
    for (const key of Object.keys(labels)) {
      try {
        const predict = fit(key);
        const errs = avg.map(() => 0), predictedMean = avg.map(() => 0);
        let rmse = 0;
        for (const pair of test) {
          const pred = predict(pair.a);
          if (!pred || pred.length !== avg.length || !pred.every(Number.isFinite)) throw new Error("无法预测全部留出行，请检查特征量级。");
          for (let j = 0; j < pred.length; j++) {
            const diff = Math.abs(pred[j] - pair.b[j]);
            errs[j] += diff / test.length;
            predictedMean[j] += pred[j] / test.length;
            rmse = Math.hypot(rmse, diff / Math.sqrt(test.length * pred.length));
          }
        }
        const mae = errs.reduce((s, value) => s + value / errs.length, 0);
        if (![mae, rmse, ...predictedMean].every(Number.isFinite)) throw new Error("误差超出数值范围，请先缩放特征。");
        const baseline = methods[0]?.mae;
        const gain = baseline > 0 ? 1 - mae / baseline : null;
        methods.push({ key, mae, rmse, count: test.length, perDimension: errs, predictedMean,
          improvement: Number.isFinite(gain) ? gain : null });
      } catch (error) {
        methods.push({ key, error: error.message, count: 0 });
      }
    }
    const best = methods.slice(1).filter(m => !m.error).sort((x, y) => x.mae - y.mae)[0];
    const baseline = methods[0].mae;
    const verdict = baseline == null ? "均值基线失败，无法衡量收益。" : !best ? "其余策略均失败，无法衡量收益。" :
      best.mae < baseline ? labels[best.key] + " 的平均绝对误差比训练均值低 " + pct(best.improvement) + "。" :
        baseline === 0 ? "均值基线的误差已为 0，没有可降低的误差。" : "没有策略的平均绝对误差低于训练均值。";
    return { linear, summary: { ...summary, methods, verdict } };
  }

  function retrieval(candidates, splitData, cfg, linear) {
    const shared = cfg.space === "shared";
    const mode = shared ? "同空间余弦" : "留出集映射距离";
    if (!shared && !linear) return { mode, error: splitData.error || "训练段无法拟合映射，请检查数值范围和正则强度。" };
    const source = shared ? candidates : splitData.test;
    const valid = [];
    for (const pair of source) {
      if (shared && (!pair.embedded || pair.a.length < 2 || pair.a.length !== pair.b.length ||
          !pair.a.some(Boolean) || !pair.b.some(Boolean))) continue;
      const x = shared ? pair.a : linear.project(pair.a);
      const y = shared ? pair.b : linear.encode(pair.b);
      if (!x || !y || !x.every(Number.isFinite) || !y.every(Number.isFinite)) continue;
      valid.push({ row: pair.index + 1, x, y });
    }
    const scope = { mode, eligible: valid.length, skipped: source.length - valid.length, requestedK: cfg.k };
    if (valid.length < 2) return { ...scope, error: "检索至少需要 2 条可比配对，当前有 " + valid.length + " 条。" +
      (shared ? "请确认两侧都有至少二维、同维且非零的清单向量，或改选训练映射。" : "请增加留出集大小并检查特征。") };
    const pool = everyNth(valid, limit.search), k = Math.min(cfg.k, pool.length);
    const score = shared ? engine().cosine : (a, b) => -Math.hypot(...a.map((v, j) => v - b[j]));
    let top1 = 0, topK = 0, tied = 0, suspected = 0;
    const rows = [];
    const close = (x, y) => Math.abs(x - y) <= 1e-10 * Math.max(1, Math.abs(x), Math.abs(y));
    for (const pair of pool) {
      const scores = pool.map(c => ({ row: c.row, score: score(pair.x, c.y) }));
      if (scores.some(c => !Number.isFinite(c.score))) return { ...scope, error: "检索距离溢出，请先缩放特征。" };
      const actual = scores.find(c => c.row === pair.row).score;
      const bestScore = Math.max(...scores.map(c => c.score));
      const winners = scores.filter(c => close(c.score, bestScore));
      const rankMin = 1 + scores.filter(c => c.score > actual && !close(c.score, actual)).length;
      const rankMax = rankMin - 1 + scores.filter(c => close(c.score, actual)).length;
      if (rankMax === 1) top1++;
      if (rankMax <= k) topK++;
      if (winners.length > 1) tied++;
      if (rankMin > 1) suspected++;
      const candidates = scores.sort((a, b) => b.score - a.score || a.row - b.row).slice(0,k).map(item => {
        const first = scores.findIndex(x => close(x.score, item.score));
        const last = scores.findLastIndex(x => close(x.score, item.score));
        return { ...item, rankMin: first + 1, rankMax: last + 1 };
      });
      rows.push({ row: pair.row, score: actual, bestScore, rankMin, rankMax, candidates,
        bestRow: winners.length === 1 ? winners[0].row : null, bestRows: winners.slice(0, 5).map(c => c.row), bestCount: winners.length,
        verdict: rankMin > 1 ? "疑似错配" : rankMax > 1 ? "首位并列" : "唯一命中" });
    }
    return { ...scope, n: pool.length, k, top1, topK, tied, suspected, rows };
  }

  function fusion(matched, cfg, coverage, problems, overlap) {
    const sides = [cfg.a, cfg.b, cfg.c];
    if (!cfg.c) return { error: "请选择不同于来源和目标的第三路模态。" };
    if (overlap) return { error: overlap };
    const meta = sides.map(t => coverage.modalities.find(m => m.type === t));
    if (meta.some(m => !m?.dimension)) return { error: "三路都需有完整数值特征。请为缺少特征的模态补充带前缀的数值列，或选择其他模态。" };
    const shared = cfg.space === "shared", widths = meta.map(m => m.dimension);
    if (shared && (unique(widths).length !== 1 || !meta.every(m => m.embedded))) {
      return { error: "同空间加权要求三路都有等维且含义一致的清单向量。独立坐标可改用分块拼接。" };
    }
    const width = shared ? widths[0] : widths.reduce((s, x) => s + x, 0);
    const reasons = {};
    let count = 0, complete = 0;
    const rows = matched.samples.map(sample => {
      const vectors = sides.map((t, i) => {
        const item = sample.modal[t], vec = shared ? item.tableEmbedding : item.vector;
        return vec?.length === widths[i] ? vec : null;
      });
      const mask = vectors.map(v => Number(Boolean(v)));
      const active = cfg.weights.map((w, i) => mask[i] ? w : 0);
      const issues = problems(sample, sides);
      if (active.filter(w => w > 0).length < cfg.minSources) issues.push("有效观测路数不足");
      const total = active.reduce((s, v) => s + v, 0);
      let weights = active.map(w => issues.length ? 0 : w / total), vector = null;
      if (!issues.length) {
        vector = shared ? Array.from({ length: width }, (_, j) =>
          vectors.reduce((s, v, i) => s + (v?.[j] ?? 0) * weights[i], 0))
          : widths.flatMap((size, i) => Array.from({ length: size }, (_, j) => (vectors[i]?.[j] ?? 0) * weights[i]));
        if (!vector.every(Number.isFinite)) {
          issues.push("融合数值溢出");
          weights = [0, 0, 0];
          vector = null;
        } else {
          count++;
          if (weights.every(w => w > 0)) complete++;
        }
      }
      issues.forEach(issue => increment(reasons, issue));
      return { row: sample.index + 1, mask, weights, vector, issues, privacyReview: Boolean(sample.contact) };
    });
    return { sides, widths, width, mode: shared ? "同空间加权平均" : "分块加权拼接", count, complete, reasons, rows };
  }

  function analyze(dataset, input, collectReview) {
    const mm = engine(), types = Object.keys(mm.names);
    const cfg = options(input, types);
    if (!Object.values(cfg.offsets).every(Number.isFinite)) throw new Error("时间偏移须为有效秒数。");
    if (cfg.pair !== "filename" && Object.values(input.features || {}).some(columns =>
      columns.some(i => mm.potentialLeak(dataset.table?.columns[i])))) {
      throw new Error("已选列含标签、事后信息或配对结果，请换成预测时可用的原始特征。");
    }
    const matched = mm.associate(dataset, { ...input, ...cfg });
    const { coverage, candidates, problems } = audit(matched, cfg);
    cfg.simulated = Boolean(dataset.assets?.some(a => a.sharedFeatureSpace === "demo-inspection-v1"));
    cfg.id ??= matched.fields.id;
    cfg.c ??= coverage.modalities.find(m => m.dimension && ![cfg.a, cfg.b].includes(m.type))?.type ?? null;
    cfg.features = Object.fromEntries(coverage.modalities.map(({type}) => [type, cfg.pair === "filename" ? [] :
      (input.features?.[type] ?? matched.fields.features[type]).filter(i => i !== cfg.id && matched.fields.numeric.includes(i))]));
    function conflict(sides) {
      const columns = sides.flatMap(t => cfg.features[t] || []);
      return unique(columns).length !== columns.length ? "不同模态不能共用同一列，会把目标信息带入输入。请检查各路特征列。" : null;
    }
    const overlap = conflict([cfg.a, cfg.b]);
    // A key-only join still has two placeholder time columns in the exported schema.
    const timed = cfg.pair !== "filename" && [cfg.a, cfg.b].some(t => matched.fields.time[t] != null &&
      (!matched.joined || matched.samples.some(s => s.modal[t].time != null)));
    const splitData = overlap ? { error: overlap } : split(candidates, timed);
    const { summary, linear } = comparison(splitData, cfg);
    const search = overlap ? { error: overlap } : retrieval(candidates, splitData, cfg, linear);
    // Keep local file handles out of the analysis object, report, downloads and history.
    if (collectReview && search.rows) for (const item of search.rows) {
      const modal = matched.samples[item.row - 1].modal;
      collectReview(item.row, { a: modal[cfg.a], b: modal[cfg.b] });
    }
    return {
      config: cfg, coverage,
      retrieval: search,
      comparison: summary,
      fusion: fusion(matched, cfg, coverage, problems, conflict([cfg.a, cfg.b, cfg.c]))
    };
  }

  function fusionTable(f) {
    if (f.error) throw new Error(f.error);
    return {
      columns: ["source_row", ...f.sides.map(t => t + "_features_present"), ...f.sides.map(t => t + "_weight"),
        "status", "privacy_review", ...Array.from({length: f.width}, (_, i) => "fused_" + (i + 1))],
      rows: f.rows.map(r => [r.row, ...r.mask, ...r.weights, r.issues.join("、") || "已融合", r.privacyReview ? "需复核" : "",
        ...(r.vector ?? Array(f.width).fill(""))])
    };
  }

  function rankText(item) {
    return item.rankMin === item.rankMax ? item.rankMin : item.rankMin + "–" + item.rankMax;
  }
  function candidateText(item) {
    return item.bestRow ?? item.bestRows.join("、") + (item.bestCount > item.bestRows.length ? " 等 " + item.bestCount + " 行" : "（并列）");
  }
  function reviewTable(r) {
    return { caption: "优先复核的检索结果（最多 20 条）", headers: ["数据行", "原配排名", "首选目标行", "原配得分", "最优得分", "判断"],
      rows: r.rows.filter(x => x.rankMax > 1).sort((a, b) => b.rankMin - a.rankMin || a.row - b.row)
        .slice(0, 20).map(x => [x.row, rankText(x), candidateText(x), n(x.score), n(x.bestScore), x.verdict]) };
  }
  function methodTable(c) {
    return { caption: "同一留出集上的特征补全", headers: ["策略", "留出行数", "MAE", "RMSE", "相对均值的误差降幅"],
      rows: c.methods.map(m => [labels[m.key], m.count, n(m.mae), n(m.rmse), m.error ?? (m.key === "mean" ? "基线" : pct(m.improvement))]) };
  }
  function pairTable(cov) {
    return { caption: "两两可配对率（分母为两路共现行数）", headers: ["两路模态", "共现", "可配对", "可配对率", "特征完整", "隔离原因（可重叠）"],
      rows: cov.pairs.map(p => [name(p.a) + " × " + name(p.b), p.co, p.usable, pct(p.rate), p.vectors, describe(p.reasons)]) };
  }
  function retrievalSummary(r) {
    if (r.error) return r.error;
    return r.mode + "，Top 1 命中 " + ratio(r.top1, r.n) + "，Top " + r.k + " 命中 " + ratio(r.topK, r.n) +
      "。疑似错配 " + r.suspected + " 条，首位并列 " + r.tied + " 条。";
  }
  function splitSummary(c) {
    if (c.error) return c.error;
    return (c.timed ? "按两路齐备时间先后划分，同一时间留在同一侧。" : "清单无双侧时间字段，按输入顺序划分，无法验证未来表现。") +
      "训练取 " + c.trainRows.length + " / " + c.trainTotal + " 条，留出取 " + c.testRows.length + " / " + c.testTotal + " 条。" +
      (c.missingTime ? "时标不全的 " + c.missingTime + " 条未参与。" : "") +
      (c.trainRows.length < c.trainTotal || c.testRows.length < c.testTotal ? "先划分，再在各段等距抽取，包含首尾行。" : "");
  }
  function fusionSummary(f) {
    return f.error || f.sides.map(name).join("、") + "采用" + f.mode + "，" + ratio(f.count, f.rows.length) +
      " 条生成 " + f.width + " 维向量，其中 " + f.complete + " 条有三路贡献。";
  }
  function evidence(result) {
    const { coverage: cov, config: cfg, retrieval: r, comparison: c, fusion: f } = result;
    const selected = cov.selected, tables = [pairTable(cov),
      { caption: "共同缺失模式", headers: ["缺失模态", "数据行数", "占全部行"],
        rows: cov.patterns.map(p => [p.missing.map(name).join("、") || "全部观测", p.count, pct(p.count / cov.total)]) }];
    if (r.rows && r.rows.some(x => x.rankMax > 1)) tables.push(reviewTable(r));
    if (c.methods) tables.push(methodTable(c));
    if (f.rows) tables.push({ caption: "三路融合设置", headers: ["模态", "特征维数", "输入权重"],
      rows: f.sides.map((t,i) => [name(t), f.widths[i], cfg.weights[i]]) });
    const scope = name(cfg.a) + " → " + name(cfg.b);
    const suspect = r.rows?.filter(item => item.rankMin > 1) ?? [];
    const assessments = suspect.length ? [{
      level: "review", title: "复核" + scope + "的疑似错配",
      evidence: "在 " + r.mode + " 检索中，" + ratio(suspect.length, r.n) + " 的原配得分低于另一条候选。请先看第 " +
        suspect.slice(0, 6).map(item => item.row).join("、") + " 行。" +
        (cfg.simulated ? "示例交换了两行合成音频特征，媒体文件保持原配。" : ""),
      impact: "错配会让补全或融合学到错误的对应关系。检索排名反映当前特征的一致性，不能单独证明配对错误。",
      possible: "采集错位、重复场景、特征空间不匹配或映射误差都可能改变排名。",
      action: "在检索结果展开逐行核对，对照来源、原配和候选的采集时刻、特征及本地样本。确认前先隔离可疑记录。",
      check: "回查样本键或采集日志，在固定候选池重算原配排名，记录复核决定和仍无法确认的行号。"
    }] : [];
    return {
      title: "跨模态检索、补全与三路融合",
      assessments,
      findings: [
        (cfg.simulated ? "示例使用预置模拟特征，未从媒体内容自动推断。" : "") + "共 " + cov.total + " 条，" + scope + " 的共现行中 " + ratio(selected.usable, selected.co) + " 可配对，双侧特征完整 " + selected.vectors + " 条。时间容差 " + cfg.tolerance + " 秒。",
        retrievalSummary(r) + (r.n ? "可比 " + r.eligible + " 条，候选池与查询取相同的 " + r.n + " 条，平局按最末名次计。" : ""),
        splitSummary(c) + (c.verdict ?? ""), fusionSummary(f)
      ],
      suggestions: [
        "核对重复或空白样本键、复用文件和时间差。行号从 1 开始，不含表头。疑似错配和并列都需人工核对，不自动修改配对。",
        "补全仅比较数值特征。请另用未参与选型的新数据验证效果，并核实特征的实际可得时间。",
        "导出的特征向量也可能含有敏感信息，分享前请复核。"
      ],
      tables,
      plots: [{ type: "bar", title: "各模态观测行数", labels: cov.modalities.map(m => name(m.type)), values: cov.modalities.map(m => m.observed) }]
    };
  }
  function runRecord(result) {
    const { coverage: cov, config, retrieval: r, comparison: c, fusion: f } = result;
    return { title: "跨模态检索、补全与三路融合", settings: config, metrics: {
      样本数: cov.total, 共现数: cov.selected.co, 可配对数: cov.selected.usable,
      ...(r.n ? { 检索分母: r.n, Top1命中: r.top1, TopK命中: r.topK, 实际K: r.k, 疑似错配: r.suspected } : { 检索说明: r.error }),
      ...(c.methods ? { 训练数: c.trainRows.length, 留出数: c.testRows.length,
        ...Object.fromEntries(c.methods.map(x => [labels[x.key] + "MAE", x.mae ?? x.error])) } : { 补全说明: c.error }),
      ...(f.rows ? { 融合数: f.count, 三路贡献数: f.complete } : { 融合说明: f.error })
    } };
  }

  const escape = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const note = text => '<p class="study-note">' + escape(text) + '</p>';
  const takeaway = text => '<p class="study-takeaway">' + escape(text) + '</p>';
  function table({ headers, rows, caption }) {
    const cells = (list, tag) => list.map(text => "<" + tag + ">" + escape(text) + "</" + tag + ">").join("");
    return '<div class="table-scroll" tabindex="0"><table class="data-table"><caption>' + escape(caption) +
      "</caption><thead><tr>" + cells(headers, "th") + "</tr></thead><tbody>" +
      rows.map(row => "<tr>" + cells(row, "td") + "</tr>").join("") + "</tbody></table></div>";
  }
  function bars(items, max) {
    return '<div class="study-bars">' + items.map(([text, value, detail]) =>
      '<div><span>' + escape(text) + '</span><progress aria-label="' + escape(text) + '" max="' + (max || 1) +
      '" value="' + value + '"></progress><strong>' + escape(detail) + "</strong></div>").join("") + "</div>";
  }
  function matrix(cov) {
    const modals = cov.modalities;
    const rows = modals.map((a, i) => '<tr><th scope="row">' + name(a.type) + "</th>" + modals.map((b, j) => {
      if (i === j) return '<td class="study-self">' + a.observed + ' 行<span>已观测</span></td>';
      const p = cov.pairs.find(x => (x.a === a.type && x.b === b.type) || (x.b === a.type && x.a === b.type));
      return '<td style="--study-pct:' + ((p.rate || 0) * 100).toFixed(2) + '%"><strong>' + pct(p.rate) +
        '</strong><span>' + p.usable + " / " + p.co + "</span></td>";
    }).join("") + "</tr>").join("");
    return '<div data-study-matrix class="table-scroll" tabindex="0"><table class="data-table study-matrix">' +
      '<caption>两两可配对率 · 可配对行数 / 共现行数</caption><thead><tr><th>模态</th>' +
      modals.map(m => '<th scope="col">' + name(m.type) + "</th>").join("") + "</tr></thead><tbody>" + rows + "</tbody></table></div>";
  }
  function coverageView(result) {
    const {coverage: cov, config: cfg} = result, pair = cov.selected;
    const all = cov.patterns.find(p => !p.missing.length)?.count || 0;
    const reviews = pair.reviews;
    return '<h4>哪些数据能放在一起用？</h4>' +
      takeaway("共 " + cov.total + " 行，" + all + " 行具备全部 " + cov.modalities.length + " 路观测。" +
        name(cfg.a) + "和" + name(cfg.b) + "同时出现 " + pair.co + " 行，通过核验 " + pair.usable + " 行，其中 " + pair.vectors + " 行两侧特征完整。") +
      note("同一行两边都有内容就算共现。可配对还要通过样本键、文件引用和时间检查。分母为 0 时显示“—”。") +
      matrix(cov) +
      note("深度分析始终隔离空键、重复键、重复使用的文件、未解析的引用和已知时间超差。" +
        (cfg.requireTime ? "缺少任一时标也隔离。" : "时标不全可计入配对，但无法据此确认同步。") +
        "各对都使用 " + cfg.tolerance + " 秒容差，" + name(cfg.b) + "的时间偏移为 " + n(cfg.offsets[cfg.b]) + " 秒。") +
      '<div class="study-pair-grid"><div><h5>每路覆盖 · 已观测 / 全部</h5>' +
      bars(cov.modalities.map(m => [name(m.type), m.observed, m.observed + " / " + cov.total]), cov.total) +
      '</div><div><h5>共同缺失 · 缺失组合及行数</h5>' +
      bars(cov.patterns.map(p => [p.missing.length ? "缺" + p.missing.map(name).join("、") : "全部观测", p.count, p.count]), cov.total) + "</div></div>" +
      table(pairTable(cov)) +
      (reviews.length ? table({ caption: "所选两路需核查的记录 · 前 20 条，含未共现行", headers: ["数据行", "两路共现", "原因"],
        rows: reviews.slice(0,20).map(x => [x.row, x.both ? "是" : "否", x.reasons.join("、")]) }) : "") +
      note("先检查清单的样本键、相对路径和设备时钟。文本描述或文件也算观测，特征完整要求选中的数值列都可用。");
  }
  function retrievalView(result) {
    const {retrieval: r, config: cfg} = result;
    let view = '<h4>用' + name(cfg.a) + '找' + name(cfg.b) + '，还能找到原来那一行吗？</h4>';
    if (r.error) return view + takeaway(r.error) + note("两路文件都存在，只能说明已关联。跨模态检索还需要足够的可比特征。");
    const review = reviewTable(r);
    const first = r.rows.find(x => x.rankMax > 1) ?? r.rows[0];
    return view + takeaway(retrievalSummary(r)) +
      bars([["Top 1", r.top1, ratio(r.top1, r.n)], ["Top " + r.k, r.topK, ratio(r.topK, r.n)]], r.n) +
      note("每条来源记录都在相同的 " + r.n + " 条目标记录中查找。Top 1 要求原配单独排第一，Top K 要求原配的最末可能名次不超过 K。首位并列和疑似错配可能重叠。") +
      note((cfg.space === "shared" ? "直接比较同空间清单向量的余弦，越接近 1 越相似。零向量和维度不符的行不参与。" :
        "只在训练段拟合岭回归，把来源投到目标空间。留出段内按标准化欧氏距离的相反数排名，越接近 0 越相似。") +
        "可比 " + r.eligible + " 行，额外跳过 " + r.skipped + " 行。" +
        (r.n < r.eligible ? "查询和候选均等距抽取 " + r.n + " 行，包含首尾，结果只适用于该候选池。" : "") +
        (r.k === r.n ? "K 已覆盖整个候选池，命中率没有区分力。请优先看 Top 1。" : "")) +
      (review.rows.length ? table(review) : note("本次检索没有发现原配落后或首位并列的记录。")) +
      '<details data-study-lookup><summary>逐行核对前 ' + r.k + ' 个候选</summary>' +
      '<label class="field">选择来源数据行<select data-study-query>' + r.rows.map(x =>
        '<option value="' + x.row + '"' + (x === first ? " selected" : "") + '>第 ' + x.row + ' 行 · ' + x.verdict + '</option>').join("") +
      '</select></label><div data-study-candidates></div>' +
      '<details data-study-media-review><summary>并排复核原配与候选</summary>' +
      '<p class="study-note">预览可能含敏感内容。这里只读取已导入的媒体，未导入文件时列出参与计算的特征与对齐时刻。' +
      (cfg.simulated ? '示例中交换的是第 49、50 行的模拟音频特征，原始录音仍在各自的行。' : '') + '</p>' +
      '<label class="field">对照候选<select data-study-media-choice></select></label><div class="study-review-grid" data-study-review-grid></div></details></details>' +
      note("请对照原文件、样本键和采集时间检查首选目标行。近似内容可能同样相似，系统不会自动换行。检索衡量与清单的一致性，不能证明配对真实。");
  }
  function comparisonView({ comparison: c, config: cfg, coverage: cov }) {
    const title = '<h4>暂时藏起已知的' + name(cfg.b) + '特征，哪种方法能补得更准？</h4>';
    if (c.error) return title + takeaway(c.error) + note("检查两路的特征列、时间列和配对情况，再重新运行。");
    const complete = c.methods.filter(x => x.mae != null);
    const scale = Math.max(0, ...complete.map(m => m.mae));
    return title + takeaway(c.verdict) + note(splitSummary(c)) +
      note("所有方法都用同一批留出行。只用训练段计算均值、标准差、核中心和相似样本权重。预测时只看来源，最后用留出的真实目标核算误差。") +
      bars(complete.map(m => [labels[m.key], m.mae, n(m.mae)]), scale) +
      table(methodTable(c)) +
      note("MAE 是每个目标坐标平均差多少，越小越好。RMSE 对大错更敏感。误差降幅为负表示比直接填训练均值更差。均值误差为零时不计算百分比。") +
      (complete.length ? '<details><summary>核对逐维误差和留出行号</summary>' +
        table({ caption: "每个目标坐标的 MAE", headers: ["维度", ...complete.map(m => labels[m.key])],
          rows: complete[0].perDimension.map((_, j) => [j+1, ...complete.map(m => n(m.perDimension[j]))]) }) +
        note("留出数据行 " + c.testRows.join("、") + "。") + "</details>" : "") +
      note("只评估数值特征，不能还原原始媒体。" +
        (cov.modalities.some(m => [cfg.a, cfg.b].includes(m.type) && !m.embedded) ? "当前含媒体尺寸、时长等基础属性，分数无法验证内容语义。" : "") +
        "各维按原单位等权汇总，量纲差异大时应分维查看。用这一批选出的策略仍需在新数据上做独立验证。");
  }
  function fusionView({fusion: f, config: cfg}) {
    const title = '<h4>每路数据在最终向量里占多少？</h4>';
    if (f.error) return title + takeaway(f.error) + note("可在上方展开配对与融合设置，选择第三路并确认特征列。");
    const preview = f.rows.slice(0,12);
    const weights = f.sides.map((t,i) => name(t) + " " + cfg.weights[i]).join("、");
    return title + takeaway(fusionSummary(f)) +
      note("设定权重为" + weights + "。对每行只保留有完整特征且权重大于零的路，再除以这些权重的总和。少于 " + cfg.minSources + " 路或未通过核验时留空。") +
      note((cfg.space === "shared" ? "每个坐标按实际权重求和。" : "各路先乘以实际权重，再按顺序拼接，缺失的块填 0 并保留观测标记。各路量纲不同，建模时还需在训练集内缩放。") +
        "这里仅使用观测特征。疑似错配仍需人工复核，未按检索得分自动剔除。") +
      table({ caption: "融合预览 · 前 12 行，顺序为" + f.sides.map(name).join("、"), headers: ["数据行", "观测标记", "实际权重", "向量前 4 维", "状态"],
        rows: preview.map(x => [x.row, x.mask.join(" / "), x.weights.map(n).join(" / "), x.vector?.slice(0, 4).map(n).join("，") ?? "—",
          x.issues.join("、") || (x.privacyReview ? "已融合，需隐私复核" : "已融合")]) }) +
      note("未生成原因可重叠。" + describe(f.reasons) + "。CSV 保留输入顺序、观测标记、实际权重、隐私复核标记和逐维特征。") +
      '<div class="actions"><button class="button primary small" type="button" data-study-csv>下载融合 CSV</button>' +
      '<button class="button ghost small" type="button" data-study-save>将融合表加入工作台</button></div>';
  }

  function mount(host, { find, readConfig, download, saveTable, onDiagnostic, onRun }) {
    const steps = { coverage: ["看覆盖", coverageView], retrieval: ["查错配", retrievalView],
      compare: ["比补全", comparisonView], fusion: ["做融合", fusionView] };
    const order = Object.keys(steps);
    host.innerHTML = [
      '<header><h3>跨模态分析</h3><p class="study-note">选两路数据，先查能否配对，再检查错配和补全误差。有第三路特征时，还能导出融合表。</p></header>',
      '<div class="study-controls" data-study-main><label class="field">特征的比较方式<select data-study-space>',
      '<option value="learned">坐标独立 · 训练映射</option><option value="shared">确认同空间 · 直接比较</option></select></label></div>',
      '<p class="study-note" data-study-inputs></p>',
      '<details data-study-settings><summary>配对与融合设置</summary>',
      '<div class="study-controls" data-study-pairing><label class="field">候选数 K<input data-study-k type="number" min="1" max="10" step="1" value="3"></label></div>',
      '<p class="study-note">偏移会先加到目标时间上。深度分析会隔离有问题的配对。选择“同时要求”还会隔离时标不全的配对。</p>',
      '<div class="study-controls"><label class="field">第三路模态<select data-study-c></select></label>',
      '<label class="field">至少几路参与<select data-study-min><option value="2">两路</option><option value="3">三路</option></select></label>',
      ...["a","b","c"].map(t => '<label class="field"><span data-study-label-' + t + '></span><input type="number" data-study-weight-' + t + ' min="0" max="1000" step="any" value="1"></label>'),
      '</div><div class="study-controls study-features" data-study-features><label class="field">第三路特征列<select multiple data-study-feature-c></select></label></div>',
      '<p class="study-note">留空时按字段前缀识别，例如 image_f1、audio_f1、text_f1，每路最多 32 列。可按 Ctrl 多选。已排除名称中明显的标签和事后字段，请继续核对是否有泄漏或共用列。</p>',
      '<p class="study-note">同空间要求三路坐标含义、维度和顺序相同。若来自不同编码器或只有媒体基础属性，请选训练映射。补全比较默认使用岭回归正则 0.02、12 个径向基中心、核宽度 1 和相似样本温度 0.35。</p></details>',
      '<div class="actions"><button class="button primary" type="button" data-study-run>运行跨模态分析</button>',
      '<button class="button ghost small" type="button" data-study-json hidden>下载分析 JSON</button></div>',
      '<p class="study-note" role="status" data-study-status></p>',
      '<div class="study-nav" role="group" aria-label="跨模态分析步骤">',
      ...order.map((key,i) => '<button type="button" data-study-step="' + key + '" disabled><span>' + (i+1) + "</span>" + steps[key][0] + "</button>"),
      '</div><section class="study-results" data-study-content hidden></section>'
    ].join("");
    const get = key => host.querySelector("[data-study-" + key + "]");
    const moveLabels = (to, fields) => get(to).prepend(...fields.map(key => find(key).closest("label")));
    moveLabels("main", ["a", "b"]);
    get("main").append(find("tolerance").closest("label"));
    moveLabels("pairing", ["pair", "id", "offset", "quality"]);
    moveLabels("features", ["feature-a", "feature-b"]);
    const navigation = [...host.querySelectorAll("[data-study-step]")];
    const localReview = new Map();
    let dataset, result, selected = "coverage", lastC, baseFields;
    function clearReview() {
      const grid = get("review-grid");
      if (!grid) return;
      for (const media of grid.querySelectorAll("audio, video")) {
        media.pause();
        media.removeAttribute("src");
        media.load();
      }
      grid.replaceChildren();
    }
    function displayReview(row, candidate) {
      clearReview();
      if (!row || !candidate || !get("media-review")?.open || !get("lookup")?.open) return;
      const doc = host.ownerDocument;
      const { a, b } = result.config;
      const grid = get("review-grid");
      function tile(label, type, rowNumber, side) {
        const source = localReview.get(rowNumber)?.[side];
        if (!source) return;
        const card = doc.createElement("section");
        const add = (tag, text) => {
          const el = doc.createElement(tag);
          el.textContent = text;
          card.append(el);
          return el;
        };
        const heading = label + name(type) + " · 第 " + rowNumber + " 行";
        add("strong", heading);
        add("small", source.time == null ? "未提供采集时刻" : "对齐时刻 " + String(source.time) + " 秒");
        const url = source.asset?.url;
        if (url?.startsWith("blob:") && ["image", "audio", "video"].includes(type)) {
          const media = doc.createElement(type === "image" ? "img" : type);
          if (type === "image") media.alt = heading;
          else {
            media.controls = true;
            media.preload = "metadata";
            media.setAttribute("aria-label", heading);
          }
          media.src = url;
          card.append(media);
        }
        if (source.caption) {
          const caption = engine().redact(source.caption);
          add("p", caption.slice(0, 160) + (caption.length > 160 ? "…" : ""));
        }
        if (source.vector) add("small", "特征 " + source.vector.slice(0, 8).map(n).join("，") + (source.vector.length > 8 ? " …" : ""));
        grid.append(card);
      }
      tile("来源", a, row.row, "a");
      tile("原配", b, row.row, "b");
      if (row.row !== candidate.row) tile("候选", b, candidate.row, "b");
      else {
        const message = doc.createElement("p");
        message.textContent = "所选候选与原配为同一条记录。";
        grid.append(message);
      }
    }
    function invalidate() {
      clearReview();
      localReview.clear();
      if (result) get("status").textContent = "参数已更改，请重新运行。报告保留上次运行的结果。";
      result = null;
      get("json").hidden = get("content").hidden = true;
      get("content").replaceChildren();
      for (const button of navigation) {
        button.disabled = true;
        button.removeAttribute("aria-current");
      }
    }
    function updateGuide() {
      if (!dataset) return;
      const a = find("a").value, b = find("b").value, c = get("c").value;
      if (lastC !== c) get("feature-c").selectedIndex = -1;
      lastC = c;
      for (const [key, type] of [["a",a], ["b",b], ["c",c]]) get("label-" + key).textContent = (name(type) || "第三路") + "权重";
      const demo = dataset.assets.some(asset => asset.sharedFeatureSpace === "demo-inspection-v1");
      const fields = [["a",a], ["b",b], ["c",c]].map(([key, t]) => {
        const chosen = key === "c" ? get("feature-c") : find("feature-" + key);
        const width = find("pair").value === "filename" ? 0 : chosen.selectedOptions.length || baseFields?.features[t]?.length || 0;
        return name(t) + (width ? " " + width + " 维" : " 未选数值列");
      });
      get("inputs").textContent = (demo ? "示例使用预置模拟特征，未从媒体内容自动推断。" : "") +
        fields.join(" · ") + "。" + (get("space").value === "shared" ? "仅当各路共享坐标含义和顺序时使用直接比较。" :
        "用训练配对学习两路之间的关系，三路融合保留各自坐标。未选数值列时可使用媒体基础属性。");
    }
    function setDataset(next, base) {
      invalidate();
      const changed = dataset !== next;
      dataset = next;
      get("run").disabled = !next;
      if (!next) return;
      baseFields = base.fields;
      const types = Object.keys(engine().names).filter(t => ![find("a").value, find("b").value].includes(t));
      const detected = types.filter(t => base.fields.features[t].length || base.samples.some(s => s.modal[t].vector));
      const current = get("c").value;
      get("c").replaceChildren(...types.map(t => new Option(name(t),t)));
      get("c").value = !changed && types.includes(current) ? current : detected[0] ?? types.find(t => base.fields.declared[t]) ?? types[0];
      if (changed) {
        get("space").value = next.assets.some(asset => asset.sharedFeatureSpace === "demo-inspection-v1") ? "shared" : "learned";
        get("feature-c").replaceChildren(...base.fields.numeric.map(index => new Option(base.fields.columns[index], index)));
        get("k").value = "3";
        get("min").value = "2";
        for (const t of ["a","b","c"]) get("weight-" + t).value = "1";
        selected = "coverage";
        get("status").textContent = base.samples.length + " 条记录待分析。运行后可按下方四步查看结果。";
      }
      updateGuide();
    }
    function showStep(key) {
      if (!result) return;
      clearReview();
      selected = key;
      for (const button of navigation) {
        if (button.dataset.studyStep === key) button.setAttribute("aria-current", "step");
        else button.removeAttribute("aria-current");
      }
      const i = order.indexOf(key), next = order[i+1];
      get("content").innerHTML = steps[key][1](result) +
        (next ? '<button class="button secondary small study-next" type="button" data-study-next>下一步 · ' + steps[next][0] + "</button>" : "");
      get("content").hidden = false;
      const query = get("query");
      if (query) {
        const choice = get("media-choice");
        const active = () => result?.retrieval.rows.find(x => x.row === Number(query.value));
        const preview = () => {
          if (!query.isConnected) return;
          const row = active();
          displayReview(row, row?.candidates[choice.selectedIndex]);
        };
        choice.addEventListener("change", preview);
        get("media-review").addEventListener("toggle", preview);
        get("lookup").addEventListener("toggle", preview);
        const showCandidates = () => {
          const row = active();
          choice.replaceChildren(...row.candidates.map(item => new Option("第 " + item.row + " 行 · 得分 " + n(item.score), item.row)));
          preview();
          get("candidates").innerHTML = table({ caption: "原配得分 " + n(row.score) + "，排名 " + rankText(row),
            headers: ["排名", "目标行", "得分", "与清单一致"],
            rows: row.candidates.map(item => [rankText(item), item.row, n(item.score), item.row === row.row ? "是" : "否"]) }) +
            (row.candidates.at(-1).rankMax > result.retrieval.k ? note("最后一个名次存在并列，仅列出前 K 项。请结合并列名次区间判断。") : "");
        };
        query.addEventListener("change", showCandidates);
        showCandidates();
      }
      get("next")?.addEventListener("click", () => {
        showStep(next);
        navigation[i+1].focus();
        navigation[i+1].scrollIntoView({block:"center"});
      });
      get("csv")?.addEventListener("click", () => {
        const { columns, rows } = fusionTable(result.fusion);
        download(new Blob(["\uFEFF", root.DataBeautyCore.stringifyCsv(columns, rows)], {type:"text/csv;charset=utf-8"}), "DataBeauty-三路融合.csv");
      });
      get("save")?.addEventListener("click", () => saveTable("多模态数据集 · 三路融合", fusionTable(result.fusion)));
    }
    for (const button of navigation) button.addEventListener("click", () => showStep(button.dataset.studyStep));
    for (const event of ["input", "change"]) host.addEventListener(event, e => {
      if (!e.target.matches("input,select") || get("content").contains(e.target)) return;
      invalidate();
      updateGuide();
    });
    get("json").addEventListener("click", () => {
      if (result) download(new Blob([JSON.stringify(result, null, 2)], {type:"application/json;charset=utf-8"}), "DataBeauty-跨模态分析.json");
    });
    get("run").addEventListener("click", () => {
      if (!dataset) return;
      invalidate();
      try {
        const cfg = readConfig();
        cfg.c = get("c").value;
        const third = Array.from(get("feature-c").selectedOptions, o => Number(o.value));
        if (third.length) cfg.features[cfg.c] = third;
        cfg.weights = ["a","b","c"].map(t => get("weight-" + t).valueAsNumber);
        cfg.minSources = Number(get("min").value);
        cfg.space = get("space").value;
        cfg.k = get("k").valueAsNumber;
        result = analyze(dataset, cfg, (index, source) => localReview.set(index, source));
        get("json").hidden = false;
        for (const button of navigation) button.disabled = false;
        showStep(selected);
        onRun?.(runRecord(result));
        onDiagnostic?.(evidence(result));
        get("status").textContent = "已登记到诊断报告。行号从 1 开始，不含表头" +
          (cfg.pair === "filename" || !dataset.table ? "，按同名分组顺序编号" : "") +
          "。下载内容省略原文、样本键和文件名，特征向量仍需注意隐私。";
      } catch (error) {
        invalidate();
        get("status").textContent = error.message;
      }
    });
    return { setDataset, invalidate, preset(space, execute) {
      invalidate();
      selected = "coverage";
      get("space").value = space;
      get("k").value = "3";
      get("min").value = "2";
      for (const t of ["a", "b", "c"]) get("weight-" + t).value = "1";
      updateGuide();
      if (execute) {
        get("run").click();
        return Boolean(result);
      }
    } };
  }

  // Audit observations only. This path never fits a model or fills a missing vector.
  function rawCoverage(dataset, input) {
    const mm = engine();
    const cfg = options(input, Object.keys(mm.names));
    const matched = mm.associate(dataset, { ...input, ...cfg });
    return { ...audit(matched, cfg).coverage, tolerance: cfg.tolerance, unresolved: matched.unresolved,
      sensitive: matched.samples.filter(sample => sample.contact).length };
  }

  root.DataBeautyMultimodalStudy = { analyze, rawCoverage, fusionTable, evidence, runRecord, mount };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyMultimodalStudy;
})(globalThis);
