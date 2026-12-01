(function exposeRegMixWorkbench(root) {
  "use strict";

  const isNode = typeof module === "object" && module.exports;
  const Core = isNode ? require("./core.js") : root.DataBeautyCore;
  const mixtureColumn = /^train_the_pile_([a-z0-9_]+)$/i;
  const lossColumn = /^metric\/the_pile_([a-z0-9_]+)_val_loss$/i;
  const defaultTolerance = 0.005;
  const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });

  function clean(value) {
    return String(value ?? "").trim();
  }

  function columnNames(table) {
    return table.columns.map(value => clean(value).toLowerCase());
  }

  function domainFields(table, pattern) {
    return columnNames(table).flatMap((name, position) => {
      const match = pattern.exec(name);
      return match ? [{ domain: match[1], position }] : [];
    });
  }

  function schema(table, pattern) {
    const keys = columnNames(table).flatMap((name, position) => name === "index" ? [position] : []);
    if (keys.length !== 1) throw new Error("每份来源需要恰好一列 index。");
    const fields = domainFields(table, pattern);
    if (!fields.length) throw new Error("来源缺少 RegMix 域字段。");
    if (new Set(fields.map(field => field.domain)).size !== fields.length) throw new Error("来源存在重复的 RegMix 域字段。");
    return { keyColumn: keys[0], fields };
  }

  function catalogSources(assets) {
    const sources = { mixtures: [], losses: [], guides: [] };
    for (const asset of assets) {
      if (asset.type !== "table" || !Array.isArray(asset.table?.columns) || !Array.isArray(asset.table?.rows)) continue;
      const names = columnNames(asset.table);
      if (names.some(name => mixtureColumn.test(name))) sources.mixtures.push(asset);
      if (names.some(name => lossColumn.test(name))) sources.losses.push(asset);
      if (["mixture_domain", "quality_domain", "mapping_type"].every(name => names.includes(name))) sources.guides.push(asset);
    }
    return sources;
  }

  function location(asset) {
    const parts = (asset.sourcePath || asset.name || "").replace(/\\/g, "/").split("/");
    const filename = parts.pop();
    const dir = parts.join("/").toLowerCase();
    const match = /^(train|test|est)_(?:mixture|pile_loss)_([a-z0-9]+)\.csv$/i.exec(filename);
    return { filename, dir, variant: match ? match[1].toLowerCase() + "_" + match[2].toLowerCase() : null };
  }

  function sameBatch(first, second) {
    return !first.batchId || !second.batchId || first.batchId === second.batchId;
  }

  function suggestedLoss(mixture, losses) {
    if (!mixture) return null;
    const { dir, variant } = location(mixture);
    if (!variant) return null;
    const matches = losses.filter(loss => {
      const candidate = location(loss);
      return variant === candidate.variant && dir === candidate.dir && sameBatch(mixture, loss);
    });
    return matches.length === 1 ? matches[0] : null;
  }

  function suggestedGuide(mixture, guides) {
    if (!mixture) return null;
    const { dir } = location(mixture);
    const formatted = guides.map(asset => ({ asset, ...location(asset) }));
    const nearby = formatted.filter(guide => sameBatch(mixture, guide.asset) &&
      (!guide.dir || dir === guide.dir || dir.startsWith(guide.dir + "/")));
    if (nearby.length === 1) return nearby[0].asset;
    if (!nearby.length && guides.length === 1) return guides[0];
    return null;
  }

  function indexRows(table, keyColumn) {
    const keys = new Map();
    const stats = { rows: table.rows.length, missing: 0, duplicateKeys: 0, duplicateRows: 0, unmatched: 0, blocked: 0 };
    for (const [index, row] of table.rows.entries()) {
      const key = clean(row[keyColumn]);
      if (!key) {
        stats.missing++;
        continue;
      }
      const current = keys.get(key);
      if (current) {
        if (current.count === 1) {
          stats.duplicateKeys++;
          stats.duplicateRows++;
        }
        current.count++;
        stats.duplicateRows++;
      } else {
        keys.set(key, { index, count: 1 });
      }
    }
    return { keys, stats };
  }

  function alignRows(mixture, loss, mixKey, lossKey) {
    const left = indexRows(mixture, mixKey);
    const right = indexRows(loss, lossKey);
    const pairs = [];
    for (const [key, recipe] of left.keys) {
      if (recipe.count !== 1) continue;
      const outcome = right.keys.get(key);
      if (!outcome) left.stats.unmatched++;
      else if (outcome.count !== 1) left.stats.blocked++;
      else pairs.push([recipe.index, outcome.index]);
    }
    for (const [key, outcome] of right.keys) {
      if (outcome.count !== 1) continue;
      const recipe = left.keys.get(key);
      if (!recipe) right.stats.unmatched++;
      else if (recipe.count !== 1) right.stats.blocked++;
    }
    return { pairs, match: { matched: pairs.length, mixture: left.stats, loss: right.stats } };
  }

  function inspectRecipes(rows, fields, tolerance) {
    const check = { rows: rows.length, complete: 0, incomplete: 0, negative: 0, outsideTolerance: 0, valid: 0, maxDeviation: null };
    const weights = rows.map(row => {
      const values = fields.map(field => Core.toNumber(row[field.position]));
      const complete = values.every(Number.isFinite);
      const negative = values.some(value => value < 0);
      if (negative) check.negative++;
      if (!complete) {
        check.incomplete++;
        return null;
      }
      check.complete++;
      const deviation = Math.abs(values.reduce((total, value) => total + value, 0) - 1);
      const outside = !Number.isFinite(deviation) || deviation > tolerance + 1e-12;
      if (Number.isFinite(deviation)) check.maxDeviation = Math.max(check.maxDeviation ?? 0, deviation);
      if (outside) check.outsideTolerance++;
      if (negative || outside) return null;
      check.valid++;
      return values;
    });
    return { check, weights };
  }

  function readGuide(table) {
    const result = new Map();
    if (!table) return result;
    const names = columnNames(table);
    const domain = names.indexOf("mixture_domain");
    const quality = names.indexOf("quality_domain");
    const type = names.indexOf("mapping_type");
    if ([domain, quality, type].includes(-1)) return result;
    for (const row of table.rows) {
      const key = clean(row[domain]).toLowerCase();
      if (!key) continue;
      const value = clean(row[quality]);
      const qualityDomain = !value || /^\(none\)$/i.test(value) ? null : value;
      const mappingType = clean(row[type]) || null;
      const previous = result.get(key);
      const conflict = previous && (previous.qualityDomain !== qualityDomain || previous.mappingType !== mappingType);
      result.set(key, conflict ? { qualityDomain: null, mappingType: "映射冲突" } : { qualityDomain, mappingType });
    }
    return result;
  }

  function mean(values) {
    return values.length ? values.reduce((sum, value) => sum + value / values.length, 0) : null;
  }

  function summarizeLoss(domain, values) {
    const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
    const n = sorted.length;
    const middle = n ? (sorted[Math.floor((n - 1) / 2)] / 2) + (sorted[Math.floor(n / 2)] / 2) : null;
    return { domain, n, mean: mean(sorted), median: middle, min: sorted[0] ?? null, max: sorted.at(-1) ?? null };
  }

  function pearson(x, y) {
    if (x.length < 2) return null;
    const yScale = y.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0);
    if (!yScale) return null;
    const centerX = mean(x);
    const normalizedY = y.map(value => value / yScale);
    const centerY = mean(normalizedY);
    let varianceX = 0;
    let varianceY = 0;
    let covariance = 0;
    let variesX = false;
    let variesY = false;
    for (let i = 0; i < x.length; i++) {
      const dx = x[i] - centerX;
      const dy = normalizedY[i] - centerY;
      varianceX += dx * dx;
      varianceY += dy * dy;
      covariance += dx * dy;
      variesX ||= x[i] !== x[0];
      variesY ||= normalizedY[i] !== normalizedY[0];
    }
    if (!variesX || !variesY || !varianceX || !varianceY) return null;
    return Math.min(1, Math.max(-1, covariance / Math.sqrt(varianceX) / Math.sqrt(varianceY)));
  }

  function display(value) {
    if (value == null) return "—";
    return typeof value === "number" ? format.format(value) : String(value);
  }

  function ridgePredictor(records) {
    const width = records[0].weights.length;
    const center = Array.from({ length: width }, (_, index) => mean(records.map((record) => record.weights[index])));
    const intercept = mean(records.map((record) => record.loss));
    const matrix = center.map((_, index) => Array.from({ length: width + 1 }, (_, other) =>
      index === other ? 0.0001 * records.length : 0));
    for (const record of records) {
      const x = center.map((value, index) => record.weights[index] - value);
      const y = record.loss - intercept;
      for (let row = 0; row < width; row++) {
        for (let col = row; col < width; col++) matrix[row][col] += x[row] * x[col];
        matrix[row][width] += x[row] * y;
      }
    }
    for (let row = 0; row < width; row++) for (let col = 0; col < row; col++) matrix[row][col] = matrix[col][row];
    for (let col = 0; col < width; col++) {
      const pivot = matrix[col][col];
      for (let j = col; j <= width; j++) matrix[col][j] /= pivot;
      for (let row = 0; row < width; row++) {
        if (row === col) continue;
        const weight = matrix[row][col];
        for (let j = col; j <= width; j++) matrix[row][j] -= weight * matrix[col][j];
      }
    }
    return (weights) => weights.reduce((prediction, value, index) =>
      prediction + matrix[index][width] * (value - center[index]), intercept);
  }

  function validatePrediction(pairs, { seed = 20261123 } = {}) {
    const groups = new Map();
    const width = pairs[0]?.weights.length || 0;
    if (width < 2) throw new Error("至少需要两个配比域。");
    for (const pair of pairs) {
      const sum = pair.weights.reduce((value, weight) => value + weight, 0);
      if (!(sum > 0) || !Number.isFinite(sum) || !Number.isFinite(pair.loss) || pair.weights.length !== width ||
          pair.weights.some((weight) => !Number.isFinite(weight) || weight < 0)) continue;
      const weights = pair.weights.map((weight) => weight / sum);
      const key = weights.map((weight) => weight.toFixed(10)).join(",");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ...pair, weights });
    }
    const recipes = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, rows]) => rows);
    if (recipes.length < 15) throw new Error("留出预测至少需要 15 种有效配比，以划分训练、校准和测试。");
    let state = seed >>> 0;
    for (let index = recipes.length - 1; index > 0; index--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const swap = Math.floor(state / 0x100000000 * (index + 1));
      [recipes[index], recipes[swap]] = [recipes[swap], recipes[index]];
    }
    const trainEnd = Math.floor(recipes.length * .6);
    const calibrationEnd = Math.floor(recipes.length * .8);
    const windows = [recipes.slice(0, trainEnd), recipes.slice(trainEnd, calibrationEnd), recipes.slice(calibrationEnd)];
    const [train, calibration, test] = windows.map((items) => items.flat());
    const predict = ridgePredictor(train);
    const fallback = mean(train.map((entry) => entry.loss));
    const errors = calibration.map((entry) => Math.abs(predict(entry.weights) - entry.loss)).sort((a, b) => a - b);
    const calibrationRadius = errors[Math.ceil(.9 * (errors.length + 1)) - 1] ?? null;
    const candidates = test.map((entry) => {
      const predicted = predict(entry.weights);
      if (!Number.isFinite(predicted)) throw new Error("损失值的尺度超出回归计算范围。");
      return { key: entry.key, actual: entry.loss, predicted,
        low: calibrationRadius === null ? null : predicted - calibrationRadius,
        high: calibrationRadius === null ? null : predicted + calibrationRadius };
    }).sort((a, b) => a.predicted - b.predicted);
    const metrics = (values) => ({ mae: mean(values.map(Math.abs)), rmse: Math.sqrt(mean(values.map((value) => value * value))) });
    return { seed, uniqueRecipes: recipes.length,
      splits: [train, calibration, test].map((items, index) => ({ recipes: windows[index].length, keys: items.map((item) => item.key) })),
      model: metrics(candidates.map((entry) => entry.predicted - entry.actual)),
      baseline: metrics(candidates.map((entry) => fallback - entry.actual)),
      coverage: calibrationRadius === null ? null :
        candidates.filter((entry) => entry.actual >= entry.low && entry.actual <= entry.high).length / candidates.length,
      calibrationRadius, candidates };
  }

  function predictionEvidence(result, title) {
    return {
      title: title + " · 留出配比预测",
      findings: [
        "按归一化配比分组并用种子 " + result.seed + " 划分训练、校准和测试。同配比只在一个区间出现。",
        "三个区间依次覆盖 " + result.splits.map((item) => item.recipes + " 种配比 / " + item.keys.length + " 行").join("、") + "。",
        "测试集岭回归 MAE " + display(result.model.mae) + "，训练均值基线 MAE " + display(result.baseline.mae) + "。",
        result.calibrationRadius === null ? "校准样本不足以给出 90% 经验误差带。" :
          "校准绝对误差带半宽 " + display(result.calibrationRadius) + "，测试记录落入该带 " + display(100 * result.coverage) + "%。",
      ],
      suggestions: ["模型同时使用各域份额。候选排序来自同一批留出配比，适合检查排序与误差，低损失配比仍需独立训练复验。"],
      tables: [
        { caption: "留出损失误差", headers: ["方法", "MAE", "RMSE"], rows: [
          ["训练均值", result.baseline.mae, result.baseline.rmse], ["岭回归", result.model.mae, result.model.rmse],
        ] },
        { caption: "测试集预测损失较低的 10 条配比", headers: ["index", "预测损失", "实测损失", "经验下界", "经验上界"],
          rows: result.candidates.slice(0, 10).map((item) => [item.key, item.predicted, item.actual, item.low, item.high]) },
      ],
      plots: [{ title: "留出损失 MAE", type: "bar", labels: ["训练均值", "岭回归"], values: [result.baseline.mae, result.model.mae] }],
    };
  }

  function analyze(mixture, loss, { outcome, tolerance = defaultTolerance, guideTable } = {}) {
    if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) throw new Error("配比行和容差需为 0 至 1 的小数。");
    const mixSpec = schema(mixture, mixtureColumn);
    const lossSpec = schema(loss, lossColumn);
    const chosen = outcome ? lossSpec.fields.find(field => field.domain === outcome) : lossSpec.fields[0];
    if (!chosen) throw new Error("所选验证域已不在损失表中。");
    const { pairs, match } = alignRows(mixture, loss, mixSpec.keyColumn, lossSpec.keyColumn);
    const { check, weights } = inspectRecipes(mixture.rows, mixSpec.fields, tolerance);
    const lossValues = lossSpec.fields.map(field => pairs.map(([, right]) => Core.toNumber(loss.rows[right][field.position])));
    const losses = lossSpec.fields.map((field, index) => summarizeLoss(field.domain, lossValues[index]));
    const selected = lossValues[lossSpec.fields.indexOf(chosen)];
    const usable = pairs.flatMap(([left], index) => weights[left] && Number.isFinite(selected[index]) ?
      [{ key: clean(mixture.rows[left][mixSpec.keyColumn]), weights: weights[left], loss: selected[index] }] : []);
    const usableLoss = usable.map(pair => pair.loss);
    const mappings = readGuide(guideTable);
    const predictors = mixSpec.fields.map(({ domain }, index) => {
      const mixWeights = usable.map(pair => pair.weights[index]);
      const mapping = mappings.get(domain);
      return {
        domain, n: mixWeights.length, meanWeight: mean(mixWeights),
        zeroShare: mixWeights.length ? mixWeights.filter(value => value === 0).length / mixWeights.length : null,
        r: pearson(mixWeights, usableLoss),
        qualityDomain: mapping?.qualityDomain ?? null, mappingType: mapping?.mappingType ?? null
      };
    });
    const table = {
      columns: ["配比域", "验证损失域", "配对样本数", "平均配比", "零配比占比", "Pearson r", "质量域", "映射类型"],
      rows: predictors.map(item => [item.domain, chosen.domain, item.n, item.meanWeight, item.zeroShare, item.r,
        item.qualityDomain ?? "未映射", item.mappingType ?? "—"])
    };
    const alignment = {
      headers: ["来源", "总行数", "已对齐", "空 index", "重复 index 数", "重复涉及行数", "对方无此 index", "对方 index 重复"],
      rows: [["配比表", match.mixture], ["损失表", match.loss]].map(([label, counts]) => [label, counts.rows, match.matched,
        counts.missing, counts.duplicateKeys, counts.duplicateRows, counts.unmatched, counts.blocked])
    };
    const recipeAudit = {
      headers: ["配比总行数", "完整行", "缺字段或非数值", "含负值", "行和超容差", "最大行和偏差", "合格行"],
      rows: [[check.rows, check.complete, check.incomplete, check.negative, check.outsideTolerance, check.maxDeviation, check.valid]]
    };
    const lossOverview = {
      headers: ["验证域", "有效损失数", "均值", "中位数", "最小值", "最大值"],
      rows: losses.map(item => [item.domain, item.n, item.mean, item.median, item.min, item.max])
    };
    const correlations = predictors.filter(item => Number.isFinite(item.r)).sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
    const plotted = correlations.slice(0, 8);
    const plots = plotted.length ? [{ title: "配比与 " + chosen.domain + " 验证损失的 Pearson r", type: "bar",
      labels: plotted.map(item => item.domain), values: plotted.map(item => item.r) }] : [];
    const evidence = {
      title: "RegMix 配比与验证损失 · " + chosen.domain,
      findings: [
        "按双方唯一的 index 对齐 " + match.matched + " 对。空键与重复键涉及的行未参与配对。",
        "配比合格行 " + check.valid + " / " + check.rows + "，行和容差 ±" + tolerance + "。",
        "选定验证域 " + chosen.domain + " 的相关分析使用 " + usable.length + " 对配比合格且损失有效的记录。",
        "损失概览汇总全部已对齐记录中的有效损失。配比域均值和零配比占比基于选定验证域的有效配对。"
      ],
      suggestions: ["配比总和受约束，各域权重常同时变化。Pearson r 描述线性关联，单域影响需通过受控实验验证。"],
      tables: [alignment, recipeAudit, { headers: table.columns, rows: table.rows }, lossOverview],
      plots
    };
    return { match, check, outcome: chosen.domain, predictors, losses, table, evidence, correlations, usable };
  }

  function element(document, tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = display(value);
    return node;
  }

  function renderTable(document, title, { headers, rows }) {
    const section = element(document, "section", "regmix-evidence");
    const scroll = element(document, "div", "table-scroll");
    scroll.setAttribute("aria-label", title);
    scroll.tabIndex = 0;
    const table = element(document, "table", "data-table");
    const head = table.createTHead().insertRow();
    for (const header of headers) {
      const field = element(document, "th", null, header);
      field.scope = "col";
      head.append(field);
    }
    const body = table.createTBody();
    for (const values of rows) {
      const row = body.insertRow();
      for (const value of values) row.append(element(document, "td", null, value));
    }
    scroll.append(table);
    section.append(element(document, "h4", null, title), scroll);
    return section;
  }

  function renderCorrelations(document, result) {
    const figure = element(document, "figure", "regmix-chart");
    const title = "各域配比与 " + result.outcome + " 验证损失的 Pearson r";
    figure.append(element(document, "figcaption", null, title));
    if (!result.correlations.length) {
      figure.append(element(document, "p", "muted", "至少需要两对有效记录，且两个变量均须有变化。"));
      return figure;
    }
    const rows = element(document, "ul", "regmix-bars");
    const axis = element(document, "div", "regmix-axis");
    axis.setAttribute("aria-hidden", "true");
    for (const label of ["−1", "0", "+1"]) axis.append(element(document, "span", null, label));
    for (const item of result.correlations.slice(0, 8)) {
      const row = element(document, "li", "regmix-bar-row");
      const bar = element(document, "span", "regmix-bar-track");
      const value = element(document, "span", item.r < 0 ? "regmix-bar is-negative" : "regmix-bar");
      bar.setAttribute("aria-hidden", "true");
      value.style.width = Math.abs(item.r) * 50 + "%";
      bar.append(value);
      row.append(element(document, "span", "regmix-bar-name", item.domain), bar, element(document, "span", "regmix-bar-number", item.r.toFixed(3)));
      rows.append(row);
    }
    figure.append(element(document, "p", "muted", "按 |r| 排序，显示 " + rows.children.length + " / " + result.correlations.length + " 个可计算的域。"), axis, rows);
    return figure;
  }

  function pairingNotice(mixture, loss) {
    if (!mixture || !loss) return "请导入配比表和验证损失表。";
    const first = location(mixture);
    const second = location(loss);
    if (first.variant && second.variant && first.variant !== second.variant) {
      return "两份文件名对应的划分或规模不同。请核对同一 index 是否来自相同实验配置。";
    }
    if (!first.variant || !second.variant || first.dir !== second.dir || !sameBatch(mixture, loss)) {
      return "请核对两份来源中同一 index 是否来自相同实验配置。";
    }
    return "";
  }

  function sourceLabel(asset) {
    return asset.sourcePath || asset.name;
  }

  function resultName(mixture, loss, outcome) {
    const mixName = location(mixture).filename.replace(/\.[^.]+$/, "");
    const lossName = location(loss).filename.replace(/\.[^.]+$/, "");
    return ("RegMix " + mixName + " - " + lossName + " - " + outcome + " 关联").replace(/[\\/:*?"<>|\x00-\x1F]/g, "-").slice(0, 120);
  }

  function spreadsheetSafe(value) {
    if (typeof value !== "string") return value;
    return /^[=+@-]/.test(value.normalize("NFKC").trimStart()) ? "'" + value : value;
  }

  function mount(host, { saveTable, download, onDiagnostic } = {}) {
    const document = host.ownerDocument;
    host.classList.add("regmix-workbench", "panel");
    host.hidden = true;
    host.innerHTML = `
      <header class="regmix-header"><h3>RegMix 配比与损失对比</h3></header>
      <div class="regmix-controls">
        <label class="field"><span>训练配比表</span><select data-regmix-mixture></select></label>
        <label class="field"><span>验证损失表</span><select data-regmix-loss></select></label>
        <label class="field"><span>验证损失域</span><select data-regmix-domain></select></label>
        <label class="field"><span>配比行和容差</span><input type="number" data-regmix-tolerance min="0" max="1" step="any" value="0.005"></label>
      </div>
      <p class="regmix-notice muted" data-regmix-notice></p>
      <div class="actions"><button class="button primary small" type="button" data-regmix-run>分析配比与损失</button>
        <button class="button secondary small" type="button" data-regmix-predict disabled>检验留出配比预测</button>
        <button class="button secondary small" type="button" data-regmix-download disabled>下载关联表 CSV</button>
        <button class="button secondary small" type="button" data-regmix-save disabled>将关联表送入大屏</button></div>
      <p class="regmix-feedback" role="status" data-regmix-feedback></p>
      <div class="regmix-result" data-regmix-result hidden></div>
      <div class="regmix-result" data-regmix-prediction hidden></div>`;
    const refs = Object.fromEntries(["mixture", "loss", "domain", "tolerance", "notice", "run", "predict", "download", "save", "feedback", "result", "prediction"]
      .map(key => [key, host.querySelector("[data-regmix-" + key + "]")]));
    refs.save.hidden = typeof saveTable !== "function";
    refs.download.hidden = typeof download !== "function";
    let sources = catalogSources([]);
    let selection = [];
    let manuallySelectedLoss = false;
    let result = null;

    function feedback(message, isError = false) {
      refs.feedback.textContent = message;
      refs.feedback.classList.toggle("is-error", isError);
    }

    function optionValues(select, entries, value, placeholder) {
      const options = entries.length ? entries : [["", placeholder]];
      select.replaceChildren(...options.map(([id, label]) => {
        const option = element(document, "option", null, label);
        option.value = id;
        return option;
      }));
      select.value = options.some(([id]) => id === value) ? value : options[0][0];
      select.disabled = !entries.length;
    }

    function selectedFrom(items, select) {
      return items.find(asset => String(asset.id) === select.value) || null;
    }

    function invalidate() {
      result = null;
      refs.result.hidden = true;
      refs.result.replaceChildren();
      refs.prediction.hidden = true;
      refs.prediction.replaceChildren();
      refs.save.disabled = true;
      refs.download.disabled = true;
      refs.predict.disabled = true;
      feedback("");
    }

    function syncControls() {
      const mixture = selectedFrom(sources.mixtures, refs.mixture);
      const loss = selectedFrom(sources.losses, refs.loss);
      const guide = suggestedGuide(mixture, sources.guides);
      const fields = loss ? domainFields(loss.table, lossColumn) : [];
      optionValues(refs.domain, fields.map(field => [field.domain, field.domain]), refs.domain.value, "无验证域");
      const next = [mixture?.id, mixture?.table, loss?.id, loss?.table, guide?.id, guide?.table, refs.domain.value, refs.tolerance.value];
      if (next.some((value, i) => value !== selection[i])) invalidate();
      selection = next;
      const tolerance = Core.toNumber(refs.tolerance.value);
      const validTolerance = tolerance !== null && tolerance >= 0 && tolerance <= 1;
      refs.notice.textContent = validTolerance ? pairingNotice(mixture, loss) : "配比行和容差需为 0 至 1 的小数。";
      refs.run.disabled = !(mixture && loss && fields.length && validTolerance);
      return { mixture, loss, guide, tolerance };
    }

    function selectAssets(select, assets, asset, message) {
      optionValues(select, assets.map(value => [String(value.id), sourceLabel(value)]), asset ? String(asset.id) : "", message);
    }

    function setSources(assets) {
      sources = catalogSources(assets);
      host.hidden = !(sources.mixtures.length || sources.losses.length);
      const mix = selectedFrom(sources.mixtures, refs.mixture) ||
        sources.mixtures.find(candidate => suggestedLoss(candidate, sources.losses)) || sources.mixtures[0];
      const priorLoss = selectedFrom(sources.losses, refs.loss);
      manuallySelectedLoss &&= Boolean(priorLoss);
      const loss = (manuallySelectedLoss ? priorLoss : suggestedLoss(mix, sources.losses)) || priorLoss || sources.losses[0];
      selectAssets(refs.mixture, sources.mixtures, mix, "尚无配比表");
      selectAssets(refs.loss, sources.losses, loss, "尚无损失表");
      syncControls();
    }

    refs.mixture.addEventListener("change", () => {
      manuallySelectedLoss = false;
      const mix = selectedFrom(sources.mixtures, refs.mixture);
      const candidate = suggestedLoss(mix, sources.losses);
      if (candidate) refs.loss.value = String(candidate.id);
      syncControls();
    });
    refs.loss.addEventListener("change", () => {
      manuallySelectedLoss = true;
      syncControls();
    });
    refs.domain.addEventListener("change", syncControls);
    refs.tolerance.addEventListener("input", syncControls);

    refs.run.addEventListener("click", () => {
      const { mixture, loss, guide, tolerance } = syncControls();
      if (refs.run.disabled) return;
      try {
        result = analyze(mixture.table, loss.table, { outcome: refs.domain.value, tolerance, guideTable: guide?.table });
        result.name = resultName(mixture, loss, result.outcome);
        result.assets = [...new Set([mixture, loss, guide].filter(Boolean))];
        const evidence = result.evidence;
        evidence.title = result.name;
        evidence.findings.push("来源为配比表「" + sourceLabel(mixture) + "」和损失表「" + sourceLabel(loss) + "」。");
        evidence.findings.push(guide ? "域映射来自「" + sourceLabel(guide) + "」。" : "当前没有唯一可用的域映射表。");
        if (refs.notice.textContent) evidence.suggestions.push(refs.notice.textContent);

        const [alignment, closure, associations, overview] = evidence.tables;
        const qualityPanels = element(document, "div", "regmix-audit");
        qualityPanels.append(renderTable(document, "index 对齐检查", alignment), renderTable(document, "配比有效性检查", closure));
        const notes = element(document, "p", "muted", evidence.suggestions[0]);
        const population = element(document, "p", "muted", "先统计每侧空键与重复键涉及行，再统计其余唯一键。配比检查覆盖整张配比表，行和超容差按完整行统计。" + evidence.findings[3]);
        const mapping = element(document, "p", "muted", guide ? "映射来源为 " + sourceLabel(guide) + "。映射类型沿用原表，未给出质量域的记录显示为未映射。" : "当前没有唯一可用的域映射表。导入 domain_mapping_guide.csv 后可查看质量域和映射类型。");
        refs.result.replaceChildren(qualityPanels, population, renderCorrelations(document, result), notes,
          renderTable(document, "配比与损失关联及域映射", associations), mapping, renderTable(document, "验证损失域概览", overview));
        refs.result.hidden = false;
        refs.save.disabled = false;
        refs.download.disabled = false;
        refs.predict.disabled = false;
        feedback(evidence.findings[2] + " 行和容差 ±" + tolerance + "。");
        onDiagnostic?.(result.assets, evidence);
      } catch (error) {
        invalidate();
        feedback(error.message, true);
      }
    });

    refs.predict.addEventListener("click", () => {
      if (!result) return;
      try {
        const prediction = validatePrediction(result.usable);
        const evidence = predictionEvidence(prediction, result.name);
        const notes = evidence.findings.map((line) => element(document, "p", "muted", line));
        refs.prediction.replaceChildren(element(document, "h4", null, "留出配比预测结果"), ...notes,
          ...evidence.tables.map((table) => renderTable(document, table.caption, table)),
          element(document, "p", "muted", evidence.suggestions[0]));
        refs.prediction.hidden = false;
        feedback("已完成留出配比检验。");
        onDiagnostic?.(result.assets, evidence);
      } catch (error) { feedback(error.message, true); }
    });

    refs.download.addEventListener("click", () => {
      if (!result || !download) return;
      const table = result.table;
      const csv = Core.stringifyCsv(table.columns, table.rows.map(row => row.map(spreadsheetSafe)));
      download(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }), result.name + ".csv");
    });

    refs.save.addEventListener("click", async () => {
      if (!result || !saveTable) return;
      const current = result;
      refs.save.disabled = true;
      try {
        await saveTable(current.name, current.table);
        if (result === current) feedback("关联表已加入数据大屏。");
      } catch (error) {
        if (result === current) feedback(error.message, true);
      } finally {
        if (result === current) refs.save.disabled = false;
      }
    });

    return { setSources };
  }

  const api = { mount, analyze, validatePrediction, catalogSources, suggestedLoss };
  if (isNode) module.exports = api;
  else root.DataBeautyRegMixWorkbench = api;
})(globalThis);
