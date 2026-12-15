(function exposeMultimodal(root) {
  "use strict";

  const Core = root.DataBeautyCore || (typeof require === "function" ? require("./core.js") : null);
  const names = { signal: "数值信号", text: "文本", image: "图像", audio: "音频", video: "视频" };
  const types = Object.keys(names);
  const prefixes = {
    signal: /^(signal|sensor|series|vibration|数值|信号|振动|传感|时序)(?=[_\- .]|[\u4e00-\u9fff]|$)/i,
    text: /^(text|transcript|subtitle|caption|文本|字幕|转录)(?=[_\- .]|[\u4e00-\u9fff]|$)/i,
    image: /^(image|img|photo|vision|图像|照片|图片|视觉)(?=[_\- .]|[\u4e00-\u9fff]|$)/i,
    audio: /^(audio|sound|acoustic|音频|音轨|声学)(?=[_\- .]|[\u4e00-\u9fff]|$)/i,
    video: /^(video|clip|movie|视频|片段)(?=[_\- .]|[\u4e00-\u9fff]|$)/i
  };
  const pathTail = /(?:path|file|filename|uri|文件名|路径|文件)$/i;
  const timeTail = /(?:timestamp|time|start|时间戳|时间|起点)(?:[_ .-]?(?:ms|s|milliseconds?|seconds?|毫秒|秒))?$/i;
  const captionTail = /(?:caption|description|content|transcript|描述|内容|转录|说明)$/i;
  const idPattern = /^(sample[_ -]?id|record[_ -]?id|pair[_ -]?id|id|样本编号|样本ID|编号|样本)$/i;
  const identifier = (value) => idPattern.test(value) ||
    /(?:^|[_ .-])(?:id|key|code|uuid|guid|identifier)$/i.test(value) || /(?:Id|ID|UUID|编号|证件号|标识符?)$/.test(value);
  const potentialLeak = value => /(?:^|[_ .-])(?:label|outcome|ground[_ .-]?truth|future|post[_ .-]?event|target)(?:$|[_ .-])|标签|事后|未来|真实结果/i.test(value) ||
    /^(?:source_row|candidate_count|delta_s)$/i.test(value);
  const measure = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });
  const html = (value) => String(value ?? "").replace(/[&<>"']/g, (symbol) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[symbol]);
  const show = (value) => value === null || value === undefined ? "—" : typeof value === "number" ? measure.format(value) : value;
  const scalar = (value) => Core.toNumber(value);
  function cleanPath(value) {
    const parts = [];
    for (const part of String(value ?? "").trim().replaceAll("\\", "/").split("/")) {
      if (!part || part === ".") continue;
      if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
      else parts.push(part);
    }
    return parts.join("/");
  }
  const leaf = (value) => cleanPath(value).split("/").at(-1);
  const stem = (value) => leaf(value).replace(/\.[^.]+$/, "").replace(/[_ .-](image|img|photo|text|caption|audio|video|clip)$/i, "");
  const tokenizer = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh-CN", { granularity: "word" }) : null;

  function redact(value) {
    const text = String(value ?? "");
    return text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[邮箱]")
      .replace(/(?<!\d)(?:(?:\+?86)[ -]?)?1[3-9]\d{9}(?!\d)/g, "[手机号]")
      .replace(/(?<!\d)\d{6}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, "[证件号]");
  }

  function semanticText(value) {
    return redact(value).replace(/\[(?:邮箱|手机号|证件号)\]/g, " ");
  }

  function tokens(text) {
    const value = String(text || "").normalize("NFKC").toLowerCase().slice(0, 16000);
    return tokenizer ? Array.from(tokenizer.segment(value)).filter((part) => part.isWordLike).map((part) => part.segment)
      : value.match(/[\p{L}\p{N}]+/gu) || [];
  }

  function lexicalVectors(documents) {
    const frequency = new Map();
    const counts = documents.map((text) => {
      const words = new Map();
      for (const token of tokens(text)) words.set(token, (words.get(token) || 0) + 1);
      for (const word of words.keys()) frequency.set(word, (frequency.get(word) || 0) + 1);
      return words;
    });
    return counts.map((count) => new Map([...count].map(([word, n]) => [word, (1 + Math.log(n)) * (1 + Math.log((documents.length + 1) / (frequency.get(word) + 1)))])));
  }

  function cosine(a, b) {
    if (!a || !b || a.length !== b.length || !a.length) return null;
    const left = Math.max(...a.map(Math.abs)), right = Math.max(...b.map(Math.abs));
    if (!left || !right) return null;
    const x = a.map((value) => value / left), y = b.map((value) => value / right);
    const dot = x.reduce((sum, value, index) => sum + value * y[index], 0);
    return Math.max(-1, Math.min(1, dot / (Math.hypot(...x) * Math.hypot(...y))));
  }

  function sparseCosine(a, b) {
    if (!a?.size || !b?.size) return null;
    let dot = 0, left = 0, right = 0;
    for (const [word, value] of a) { dot += value * (b.get(word) || 0); left += value * value; }
    for (const value of b.values()) right += value * value;
    return dot / Math.sqrt(left * right);
  }

  function metadataVector(asset) {
    const info = asset?.info || {};
    if (asset?.type === "image") return [info.width, info.height, info.luminance];
    if (asset?.type === "audio") return [info.duration, info.peak, info.silenceFraction];
    if (asset?.type === "video") return [info.duration, info.width, info.height];
    if (asset?.type === "text" && asset.text) {
      const terms = tokens(asset.text);
      return [terms.length, new Set(terms).size, [...asset.text.slice(0, 16000)].length];
    }
    return [];
  }

  function describeFields(table) {
    const columns = table?.columns || [];
    const features = {};
    const numeric = columns.flatMap((name, index) =>
      !identifier(name) && !pathTail.test(name) && !timeTail.test(name) && !captionTail.test(name) && /\S/.test(name) &&
      table.rows.some((row) => scalar(row[index]) !== null) ? [index] : []);
    const path = {}, time = {}, caption = {}, declared = {};
    for (const type of types) {
      const matches = columns.flatMap((name, index) => prefixes[type].test(name) ? [index] : []);
      declared[type] = matches.some(i => !identifier(columns[i]) && !potentialLeak(columns[i]));
      path[type] = matches.find((index) => pathTail.test(columns[index]));
      time[type] = matches.find((index) => timeTail.test(columns[index]));
      caption[type] = matches.find((index) => captionTail.test(columns[index]) && !pathTail.test(columns[index]));
      features[type] = matches.filter((index) => numeric.includes(index) && !potentialLeak(columns[index])).slice(0, 32);
    }
    if (caption.text === undefined) caption.text = columns.findIndex((name) => /^(caption|text|transcript|文本|描述|内容)$/i.test(name));
    return { columns, features, path, time, caption, numeric, declared, id: columns.findIndex((name) => idPattern.test(name)) };
  }

  function makeLookup(assets, getter) {
    const entries = new Map();
    for (const asset of assets) {
      const key = getter(asset);
      if (!key) continue;
      if (!entries.has(key)) entries.set(key, []);
      entries.get(key).push(asset);
    }
    return entries;
  }

  function pairedManifest(dataset) {
    const { table, assets = [] } = dataset;
    if (!table) return null;
    const columns = table.columns;
    const attached = assets.some(x => x.table === table && x.pairedSources?.length === 2);
    const exported = ["source_row", "target_row", "target_use_count", "match_status", "review_reason"]
      .every(key => columns.includes(key));
    if (!attached && !exported) return null;
    const ordered = [...new Set(columns.map(key => key.match(/^([a-z]+)_f\d+$/i)?.[1]?.toLowerCase())
      .filter(type => types.includes(type)))];
    return { ordered, uses: columns.indexOf("target_use_count"), review: columns.indexOf("review_reason") };
  }

  function associate(dataset, config = {}) {
    const { table } = dataset;
    const fields = describeFields(table);
    const assets = dataset.assets || [];
    const media = assets.filter((asset) => asset.type !== "table");
    const exact = makeLookup(media, (asset) => cleanPath(asset.sourcePath || asset.name));
    const byLeaf = makeLookup(media, (asset) => leaf(asset.sourcePath || asset.name));
    const byStem = makeLookup(media, (asset) => stem(asset.sourcePath || asset.name));
    const manifestPath = cleanPath(assets.find((asset) => asset.type === "table" && asset.table === table)?.sourcePath);
    const relativeDirectory = manifestPath.includes("/") ? manifestPath.slice(0, manifestPath.lastIndexOf("/") + 1) : "";
    const assetsSeen = new Set(), issues = { duplicate: 0, unresolved: 0, ambiguous: 0 };
    const keys = new Set(), samples = [];
    const hasTable = table && config.pair !== "filename";
    const joined = hasTable && pairedManifest(dataset);
    const rows = hasTable ? table.rows : [...byStem.keys()].map((name) => [name]);
    const id = hasTable ? config.id ?? fields.id : 0;
    for (const [index, row] of rows.entries()) {
      const sourceKey = String(row[id] ?? "").trim();
      const key = sourceKey || "行-" + (index + 1);
      const identity = sourceKey ? "key:" + sourceKey : "row:" + index;
      if (keys.has(identity)) issues.duplicate++;
      keys.add(identity);
      const modal = {};
      for (const type of types) {
        const ref = hasTable ? cleanPath(row[fields.path[type]]) : "";
        let matches = [];
        if (ref) {
          const typed = (candidates) => (candidates || []).filter((candidate) => candidate.type === type);
          matches = typed(exact.get(cleanPath(relativeDirectory + ref)));
          if (!matches.length) matches = typed(exact.get(ref));
          if (!matches.length && !ref.includes("/")) matches = typed(byLeaf.get(ref));
        }
        else if (!hasTable || fields.path[type] === undefined) matches = (byStem.get(key) || []).filter((candidate) => candidate.type === type);
        if (matches.length > 1) issues.ambiguous++;
        if (ref && matches.length !== 1) issues.unresolved++;
        const asset = matches.length === 1 ? matches[0] : null;
        if (asset) assetsSeen.add(asset);
        const indexes = hasTable
          ? (config.features?.[type] ?? fields.features[type]).filter((column) => column !== id && fields.numeric.includes(column)) : [];
        const vector = indexes.length ? indexes.map((column) => scalar(row[column])) : metadataVector(asset);
        const timestampColumn = fields.time[type];
        const unit = /(?:ms|milliseconds?|毫秒)$/i.test(fields.columns[timestampColumn] || "") ? "ms" : "s";
        const time = hasTable ? Core.toTime(row[timestampColumn], unit) : null;
        const clockOffset = config.offsets?.[type] ?? 0;
        const timeAligned = time === null ? null : time + clockOffset;
        const columnCaption = hasTable ? String(row[fields.caption[type]] ?? "").trim() : "";
        const caption = columnCaption || (asset?.type === "text" ? String(asset.text || "").slice(0, 16000) : "");
        const valid = vector.length && vector.every(Number.isFinite) ? vector : null;
        const metadataText = asset?.type === "text" ? (asset.text || "") : "";
        const assetPath = asset?.sourcePath || asset?.name || "";
        modal[type] = { asset, caption, time: Number.isFinite(timeAligned) ? timeAligned : null, vector: valid,
          ambiguous: matches.length > 1, unresolved: Boolean(ref && matches.length !== 1),
          tableEmbedding: indexes.length ? valid : null,
          present: Boolean(asset || caption || (indexes.length && vector.some(Number.isFinite))),
          sensitive: redact(caption) !== caption || redact(metadataText) !== metadataText || redact(ref) !== ref || redact(assetPath) !== assetPath };
      }
      const safeRecord = hasTable ? row.map((value) => redact(value)) : [];
      const metadataSensitive = hasTable && safeRecord.some((value, i) => value !== String(row[i] ?? ""));
      const marked = hasTable && fields.columns.some((name, i) => /^(privacy|needs_redaction|pii|敏感标记|需脱敏|需复核)$/i.test(name) &&
        /^(true|yes|1|是|需处理)$/i.test(String(row[i] || "").trim()));
      const joinIssues = [];
      if (joined) {
        if (scalar(row[joined.uses]) > 1) joinIssues.push("跨表目标行被复用");
        if (/(?:来源|目标)(?:重复键|缺样本键)/.test(row[joined.review])) joinIssues.push("跨表原始键重复或为空");
      }
      samples.push({ key, identity, index, modal, safeRecord, joinIssues, missingKey: Boolean(hasTable && id >= 0 && !sourceKey),
        contact: metadataSensitive || marked || types.some((type) => modal[type].sensitive) });
    }
    return { samples, fields, joined: Boolean(joined), unused: media.length - assetsSeen.size, ...issues };
  }

  function statistics(vectors) {
    const units = vectors[0].map((_, index) => vectors.reduce((max, vector) => Math.max(max, Math.abs(vector[index])), 0) || 1);
    const center = units.map((unit, index) => vectors.reduce((sum, vector) => sum + vector[index] / unit, 0) / vectors.length);
    const scales = center.map((mean, index) => Math.sqrt(vectors.reduce((sum, vector) =>
      sum + (vector[index] / units[index] - mean) ** 2, 0) / vectors.length) || 1);
    return {
      center,
      standardize: (vector) => vector.map((value, index) => (value / units[index] - center[index]) / scales[index]),
      restore: (vector) => vector.map((value, index) => (value * scales[index] + center[index]) * units[index])
    };
  }

  function solve(matrix, right) {
    const size = matrix.length;
    const rows = matrix.map((row, i) => [...row, ...right[i]]);
    for (let index = 0; index < size; index++) {
      let pivot = index;
      for (let pos = index + 1; pos < size; pos++) if (Math.abs(rows[pos][index]) > Math.abs(rows[pivot][index])) pivot = pos;
      [rows[index], rows[pivot]] = [rows[pivot], rows[index]];
      const value = rows[index][index];
      if (!Number.isFinite(value) || Math.abs(value) < 1e-12) throw new Error("特征矩阵无法拟合。请增大正则强度或更换特征。");
      for (let col = index; col < rows[index].length; col++) rows[index][col] /= value;
      for (let pos = 0; pos < size; pos++) {
        if (pos === index) continue;
        const factor = rows[pos][index];
        for (let col = index; col < rows[pos].length; col++) rows[pos][col] -= factor * rows[index][col];
      }
    }
    return rows.map((row) => row.slice(size));
  }

  function fitRidge(pairs, regularization) {
    const x = statistics(pairs.map((pair) => pair.a));
    const y = statistics(pairs.map((pair) => pair.b));
    const width = x.center.length, output = y.center.length;
    const gram = Array.from({ length: width }, (_, i) => Array.from({ length: width }, (_, j) => i === j ? regularization : 0));
    const cross = Array.from({ length: width }, () => Array(output).fill(0));
    for (const { a, b } of pairs) {
      const left = x.standardize(a), right = y.standardize(b);
      for (let i = 0; i < width; i++) {
        for (let j = 0; j < width; j++) gram[i][j] += left[i] * left[j];
        for (let j = 0; j < output; j++) cross[i][j] += left[i] * right[j];
      }
    }
    const weights = solve(gram, cross);
    function project(vector) {
      if (!vector || vector.length !== width) return null;
      const scaled = x.standardize(vector);
      const values = y.center.map((_, j) => scaled.reduce((sum, value, i) => sum + value * weights[i][j], 0));
      return values.every(Number.isFinite) ? values : null;
    }
    function encode(vector) {
      if (!vector || vector.length !== output) return null;
      const values = y.standardize(vector);
      return values.every(Number.isFinite) ? values : null;
    }
    function decode(vector) {
      if (!vector) return null;
      const values = y.restore(vector);
      return values.every(Number.isFinite) ? values : null;
    }
    return { x, project, encode, decode, predict: (vector) => decode(project(vector)) };
  }

  function fitRadial(train, config) {
    const bandwidth = config.bandwidth ?? 1;
    const limit = config.centers ?? 12;
    if (!Number.isFinite(bandwidth) || bandwidth < .05 || bandwidth > 10 ||
        !Number.isInteger(limit) || limit < 2 || limit > 32) throw new Error("核宽度须为 0.05–10，中心数须为 2–32 的整数。");
    const x = statistics(train.map(pair => pair.a));
    const standardized = train.map(pair => x.standardize(pair.a));
    const distance = (a, b) => a.reduce((sum, value, i) => sum + (value - b[i]) ** 2, 0) / a.length;
    const centers = [standardized[0]];
    const nearest = new Float64Array(train.length).fill(Infinity);
    while (centers.length < Math.min(limit, train.length)) {
      const last = centers[centers.length - 1];
      let farthest = 0;
      for (let i = 0; i < nearest.length; i++) {
        nearest[i] = Math.min(nearest[i], distance(standardized[i], last));
        if (nearest[i] > nearest[farthest]) farthest = i;
      }
      if (nearest[farthest] < 1e-12) break;
      centers.push(standardized[farthest]);
    }
    const expand = vector => [...vector, ...centers.map(center => Math.exp(-distance(vector, center) / (2 * bandwidth ** 2)))];
    const regression = fitRidge(train.map((pair, i) => ({ a: expand(standardized[i]), b: pair.b })), config.regularization ?? .02);
    const project = vector => vector?.length === x.center.length ? regression.project(expand(x.standardize(vector))) : null;
    return { project, encode: regression.encode, decode: regression.decode, centerCount: centers.length };
  }

  function fitDonors(train, model, config) {
    const query = new Map(tokens(semanticText(config.prompt)).map((term) => [term, 1]));
    const donors = train.map(({ a, b, caption, index }) => {
      const words = new Map(tokens(semanticText(caption)).map((term) => [term, 1]));
      return { a: model.x.standardize(a), b: model.encode(b), index, promptScore: (sparseCosine(query, words) ?? 0) * .5 };
    });
    return (vector) => {
      if (!vector || vector.length !== train[0].a.length) return null;
      const normalized = model.x.standardize(vector);
      if (!normalized.every(Number.isFinite)) return null;
      const scored = donors.map((donor) => ({ ...donor, score: (cosine(normalized, donor.a) ?? 0) + donor.promptScore }))
        .sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 8);
      const weights = scored.map((donor) => Math.exp((donor.score - scored[0].score) / (config.temperature ?? .35)));
      const total = weights.reduce((sum, value) => sum + value, 0);
      return scored[0].b.map((_, i) => scored.reduce((sum, donor, j) => sum + donor.b[i] * (weights[j] / total), 0));
    };
  }

  function learnAlignment(samples, config, excluded) {
    const counts = new Map();
    for (const sample of samples) counts.set(sample.identity, (counts.get(sample.identity) || 0) + 1);
    const shapes = new Map();
    let duplicated = 0, complete = 0, qualityExcluded = 0;
    for (const sample of samples) {
      const a = sample.modal[config.a], b = sample.modal[config.b];
      if (!a.vector || !b.vector) continue;
      if (counts.get(sample.identity) > 1) {
        duplicated++;
        continue;
      }
      if (excluded.has(sample.index) || sample.joinIssues.length) {
        qualityExcluded++;
        continue;
      }
      complete++;
      const shape = a.vector.length + ":" + b.vector.length;
      if (!shapes.has(shape)) shapes.set(shape, []);
      shapes.get(shape).push({
        a: a.vector, b: b.vector, index: sample.index,
        timestamp: a.time === null || b.time === null ? null : Math.max(a.time, b.time),
        caption: b.caption || sample.modal.text.caption || a.caption
      });
    }
    const comparable = [...shapes.values()].sort((a, b) => b.length - a.length)[0] || [];
    const pairCount = comparable.length;
    const summary = { pairCount, duplicated, qualityExcluded, dimensionExcluded: complete - pairCount };
    if (pairCount < 4) return { ...summary, error: "至少需要 4 条样本键唯一、维度一致的完整配对，当前 " + pairCount + " 条。" };
    const timed = comparable.every((pair) => pair.timestamp !== null);
    const preferred = Math.min(pairCount - 1, Math.max(3, Math.floor(pairCount * .7)));
    let trainCount = preferred;
    if (timed) {
      comparable.sort((a, b) => a.timestamp - b.timestamp || a.index - b.index);
      let nearest = Infinity;
      for (let index = 3; index < pairCount; index++) {
        const distance = Math.abs(index - preferred);
        if (distance < nearest && comparable[index - 1].timestamp < comparable[index].timestamp) {
          trainCount = index;
          nearest = distance;
        }
      }
      if (!Number.isFinite(nearest)) return { ...summary, timed, error: "完整配对的时间没有形成可用留出边界，需至少 3 条较早配对和 1 条较晚配对。" };
    }
    const train = comparable.slice(0, trainCount), test = comparable.slice(trainCount);
    try {
      const linear = fitRidge(train, config.regularization ?? .02);
      const model = config.strategy === "rbf" ? fitRadial(train, config) : linear;
      const project = config.strategy === "attention" ? fitDonors(train, model, config) : model.project;
      const predict = (vector) => model.decode(project(vector));
      const predictions = test.map((pair) => predict(pair.a));
      if (predictions.includes(null)) throw new Error("留出配对的数值范围超出可计算范围，请先缩放特征。");
      const maes = test[0].b.map((_, j) => test.reduce((sum, pair, row) =>
        sum + Math.abs(predictions[row][j] - pair.b[j]) / test.length, 0));
      if (!maes.every(Number.isFinite)) throw new Error("留出误差超出可计算范围，请先缩放特征。");
      let linearMaes;
      if (config.strategy === "rbf") {
        linearMaes = Array(maes.length).fill(0);
        for (const pair of test) {
          const baseline = linear.predict(pair.a);
          if (!baseline) throw new Error("线性基线预测超出可计算范围，请先缩放特征。");
          baseline.forEach((value, j) => { linearMaes[j] += Math.abs(value - pair.b[j]) / test.length; });
        }
      }
      return {
        ...summary, trainCount, testCount: test.length, maes, timed, holdoutStart: timed ? test[0].timestamp : null,
        ...(linearMaes ? { centerCount: model.centerCount, linearMaes } : {}),
        predict, sourceEmbedding: config.strategy === "rbf" ? project : linear.project, targetEmbedding: model.encode
      };
    } catch (error) {
      return { ...summary, timed, error: error.message };
    }
  }

  function maskedMean(a, b) {
    if (!a || !b) return a || b || null;
    return a.length === b.length ? a.map((value, index) => value / 2 + b[index] / 2) : null;
  }

  function sampleKeys(samples, privacy) {
    if (privacy !== "alias") return samples.map((sample) => redact(sample.key));
    const aliases = new Map();
    return samples.map((sample) => {
      if (!aliases.has(sample.identity)) aliases.set(sample.identity, "DB-" + String(aliases.size + 1).padStart(4, "0"));
      return aliases.get(sample.identity);
    });
  }

  function analyze(dataset, config) {
    if (!types.includes(config.a) || !types.includes(config.b) || config.a === config.b) throw new Error("选择两种不同的模态。");
    const policy = config.pairQuality ?? "observe";
    if (!["observe", "exclude-invalid", "require-time"].includes(policy)) throw new Error("请选择配对核验规则。");
    const matched = associate(dataset, config);
    const lexical = config.semantic === "embedding" ? [] : lexicalVectors(matched.samples.flatMap((sample) => [
      semanticText(sample.modal[config.a].caption),
      semanticText(sample.modal[config.b].caption)
    ]));
    const keys = sampleKeys(matched.samples, config.privacy);
    const counts = new Map();
    for (const sample of matched.samples) counts.set(sample.identity, (counts.get(sample.identity) || 0) + 1);
    const checks = matched.samples.map((sample) => {
      const a = sample.modal[config.a], b = sample.modal[config.b];
      const delta = a.time === null || b.time === null ? null : Math.abs(a.time - b.time);
      const distance = Number.isFinite(delta) ? delta : null;
      const timeTolerance = (config.tolerance ?? .4) + Number.EPSILON * Math.max(1, Math.abs(a.time), Math.abs(b.time));
      const timeAligned = distance === null ? null : distance <= timeTolerance;
      const pairIssues = sample.joinIssues.slice();
      if (counts.get(sample.identity) > 1) pairIssues.push("重复样本键");
      if (a.unresolved || b.unresolved) pairIssues.push("文件引用未解析");
      if (timeAligned === false) pairIssues.push("配对时间超差");
      if (policy === "require-time" && a.present && b.present && timeAligned === null) pairIssues.push("配对时标不全");
      return { distance, timeAligned, pairIssues, quarantined: policy !== "observe" && pairIssues.length > 0 };
    });
    const excluded = new Set(matched.samples.filter((_, index) => checks[index].quarantined).map((sample) => sample.index));
    const embeddingDimensions = new Set();
    for (const sample of matched.samples) {
      if (excluded.has(sample.index)) continue;
      for (const type of [config.a, config.b]) {
        const vector = sample.modal[type].tableEmbedding;
        if (vector) embeddingDimensions.add(vector.length);
      }
    }
    const compareEmbedding = config.semantic === "embedding" && embeddingDimensions.size === 1;
    const alignment = config.strategy === "mask" ? null : learnAlignment(matched.samples, config, excluded);
    const rows = matched.samples.map((sample, index) => {
      const a = sample.modal[config.a], b = sample.modal[config.b];
      const checked = checks[index];
      const semantic = config.semantic === "embedding" ? (compareEmbedding ? cosine(a.tableEmbedding, b.tableEmbedding) : null)
        : sparseCosine(lexical[2 * index], lexical[2 * index + 1]);
      const inference = !checked.quarantined && !b.vector ? alignment?.predict?.(a.vector) || null : null;
      const bVector = checked.quarantined ? null : b.vector || inference || null;
      let fused = null, fusionSpace = null;
      if (!checked.quarantined && config.strategy === "mask" && compareEmbedding) {
        fused = maskedMean(a.tableEmbedding, b.tableEmbedding);
        if (fused) fusionSpace = "同空间嵌入";
      } else if (!checked.quarantined && alignment?.sourceEmbedding) {
        fused = inference ? alignment.targetEmbedding(inference) :
          maskedMean(alignment.sourceEmbedding(a.vector), alignment.targetEmbedding(b.vector));
        if (fused) fusionSpace = "训练集标准化目标空间";
      }
      return {
        sample, ...checked,
        semantic, inference, bVector, fused, fusionSpace,
        featureWeight: checked.quarantined ? 0 : b.vector ? 1 : inference ? config.inferredWeight ?? .25 : 0,
        mask: types.map((type) => Number(sample.modal[type].present)), key: keys[index]
      };
    });
    const totals = {
      aligned: rows.filter((row) => row.timeAligned === true).length,
      timed: rows.filter((row) => row.distance !== null).length,
      inferred: rows.filter((row) => row.inference).length,
      privacy: rows.filter(({ sample }) => sample.contact).length,
      comparable: rows.filter((row) => row.semantic !== null).length,
      semanticWeak: rows.filter((row) => row.semantic !== null && row.semantic < .2).length,
      fused: rows.filter((row) => row.fused !== null).length,
      quarantined: excluded.size
    };
    return { ...matched, rows, alignment, totals, compareEmbedding, coverage: types.map((_, i) => rows.reduce((sum, row) => sum + row.mask[i], 0)) };
  }

  function outputColumns(config) {
    return [
      "sample_id", ...types.map((type) => type + "_observed"),
      config.a + "_features_observed", config.b + "_features_observed",
      config.a + "_time_s", config.b + "_aligned_time_s", "time_delta_s", "time_within_tolerance", "semantic_similarity",
      config.b + "_feature_provenance", config.b + "_feature_weight", config.b + "_vector", "fused_vector", "fusion_space", "privacy_review",
      "pair_processing_status", "pair_review_reason"
    ];
  }

  function rowValues(row, config) {
    const a = row.sample.modal[config.a], b = row.sample.modal[config.b];
    return [
      row.key, ...row.mask, Number(Boolean(a.vector)), Number(Boolean(b.vector)), a.time, b.time, row.distance, row.timeAligned, row.semantic,
      row.quarantined ? "待复核" : row.inference ? "补偿" : b.vector ? "观测" : "不可用",
      row.featureWeight, row.bVector, row.fused, row.fusionSpace, row.sample.contact ? "需复核" : "",
      row.quarantined ? "隔离待复核" : row.pairIssues.length ? "标记待复核" : "可处理", row.pairIssues.join("、")
    ];
  }

  function outputTable(result, config) {
    return {
      columns: outputColumns(config),
      rows: result.rows.map((row) => rowValues(row, config).map((value) =>
        Array.isArray(value) ? JSON.stringify(value) : typeof value === "boolean" ? Number(value) : value ?? ""))
    };
  }

  function exportManifest(result, config, datasetName) {
    const columns = outputColumns(config);
    const aliased = config.privacy === "alias";
    const { prompt, ...parameters } = config;
    const { alignment } = result;
    return {
      dataset: aliased ? "多模态数据集" : redact(datasetName),
      config: aliased ? parameters : { ...parameters, prompt: redact(prompt) },
      evaluation: alignment ? {
        complete_pairs: alignment.pairCount, duplicates_excluded: alignment.duplicated,
        dimensions_excluded: alignment.dimensionExcluded, quality_excluded: alignment.qualityExcluded, training_rows: alignment.trainCount,
        holdout_rows: alignment.testCount, holdout_order: alignment.timed ? "latest_pair_time" : "input", holdout_start_s: alignment.holdoutStart,
        mae: alignment.maes, linear_baseline_mae: alignment.linearMaes, radial_centers: alignment.centerCount, error: alignment.error
      } : null,
      records: result.rows.map((row) => Object.fromEntries(rowValues(row, config).map((value, index) => [columns[index], value]))),
      source: result.rows.map((row) => aliased
        ? { sample_id: row.key, associated_media: types.filter((type) => row.sample.modal[type].asset) }
        : { sample_id: row.key, fields: row.sample.safeRecord }),
      ...(aliased ? {} : { manifestFields: result.fields.columns.map(redact) })
    };
  }

  function evidence(result, config, datasetName) {
    const { totals, alignment, rows, coverage } = result;
    const scope = names[config.a] + " → " + names[config.b];
    const reviewed = rows.filter((row) => row.pairIssues.length);
    return {
      title: (config.privacy === "alias" ? "多模态数据集" : redact(datasetName)) + " · 多模态诊断",
      findings: [
        rows.length + " 条样本，存在 " + result.duplicate + " 个重复键、" + result.unresolved + " 个无法唯一解析的文件引用，另有 " + result.unused + " 个媒体文件未关联。",
        totals.timed ? scope + " 在 " + totals.timed + " 条可比较样本中有 " + totals.aligned + " 条落在 ±" + config.tolerance + " 秒的容差内。"
          : "所选两种模态无成对可比较的时间戳。",
        totals.comparable ? "在 " + totals.comparable + " 条可比较配对中有 " + totals.semanticWeak + " 条相似度低于 0.2。" : "当前配对缺少所选语义比较所需的双侧数据。",
        reviewed.length + " 条配对需复核，" + totals.quarantined + " 条从融合、补偿和所选配对拟合中隔离。",
        alignment && !alignment.error ? "完整配对 " + alignment.pairCount + " 条，训练 " + alignment.trainCount + " 条，" +
          (alignment.timed ? "按配对齐备时间" : "按输入次序") + "留出 " + alignment.testCount +
          " 条。每维留出 MAE 为 " + alignment.maes.map(show).join("、") + "。补偿 " + totals.inferred + " 条目标特征。" :
          alignment?.error || "启用缺失标记模式，获得 " + totals.fused + " 条同空间掩码融合向量。",
        totals.privacy + " 条存在邮箱、手机号、证件号模式或人工隐私标记，已在结果清单中标注复核。"
      ],
      suggestions: [
        result.duplicate || result.unresolved ? "先核对样本键唯一性和相对路径。区分文件未上传、路径拼写错误和原始缺失。" : "把样本键、相对路径和各模态时间戳保留在配对清单中。",
        totals.timed > totals.aligned ? "检查不同设备的时钟基准与起始偏移，按场景确定容差，复核超差样本。" : "继续检查配对的时间覆盖和起点，定期校验采集时钟。",
        "保留观测与补偿标记。配对齐备时间取两侧对齐时间的较晚值，相同时间留在同一侧。批量补偿统一使用训练段拟合结果。",
        "含隐私标记的样本统一进入复核队列，图像和音视频内容需单独检查。"
      ],
      tables: [{ headers: ["模态", "已观测样本", "未观测样本"], rows: types.map((type, i) => [names[type], coverage[i], rows.length - coverage[i]]) },
        ...(alignment?.linearMaes ? [{ caption: "同一留出集的补偿误差", headers: ["目标特征维度", "径向基 MAE", "线性基线 MAE"],
          rows: alignment.maes.map((value, i) => [i + 1, show(value), show(alignment.linearMaes[i])]) }] : []),
        ...(reviewed.length ? [{ caption: "待复核配对（最多 30 条）", headers: ["样本", "处置", "原因"],
          rows: reviewed.slice(0, 30).map((row) => [row.key, row.quarantined ? "隔离" : "标记", row.pairIssues.join("、")]) }] : [])],
      plots: [{ title: "各模态观测覆盖", type: "bar", labels: types.map((type) => names[type]), values: coverage }]
    };
  }

  function mount(host, { download, saveTable, onDiagnostic, onRun }) {
    const options = (list) => list.map(([key, label]) => '<option value="' + key + '">' + label + "</option>").join("");
    const modalityOptions = options(Object.entries(names));
    host.innerHTML = [
      '<div class="modal-workbench"><section class="modal-subsection"><section data-mm-study></section>',
      '<details class="mm-file-preview"><summary>查看原始文件关联与隐私标记</summary><p class="modal-method">清单按样本键和各模态文件路径配对。也可使用同名文件，如 001.png、001.wav 和 001.txt。</p>',
      '<div class="modal-coverage" data-mm-coverage></div><div class="table-scroll" data-mm-overview tabindex="0"></div></details>',
      '<h3>生成双路对齐与补偿清单</h3><p class="modal-method">沿用上方选定的两路数据和配对设置。可在这里单独选择一种补偿方法，生成每行的处理结果。</p><div class="modal-grid">',
      '<label class="field">配对方式<select data-mm-pair><option value="manifest">清单优先</option><option value="filename">按文件名</option></select></label>',
      '<label class="field">样本键<select data-mm-id></select></label>',
      '<label class="field">来源模态<select data-mm-a>' + modalityOptions + "</select></label>",
      '<label class="field">目标模态<select data-mm-b>' + modalityOptions + "</select></label>",
      '<label class="field">语义比较<select data-mm-semantic><option value="lexical">配对描述 · TF-IDF</option><option value="embedding">同空间嵌入 · 余弦</option></select></label>',
      '<label class="field">缺失策略<select data-mm-strategy><option value="ridge">岭回归 · 共享特征补偿</option>',
      '<option value="rbf">非线性补偿 · 高斯径向基回归</option><option value="attention">提示 / 注意力加权</option><option value="mask">仅标记与掩码融合</option></select></label>',
      '<label class="field">时间容差（秒）<input type="number" data-mm-tolerance min="0" step=".05" value="0.4"></label>',
      '<label class="field">目标时间偏移（秒）<input type="number" data-mm-offset step=".05" value="0"></label>',
      '<label class="field">配对核验<select data-mm-quality><option value="observe">标记待复核</option>' +
      '<option value="exclude-invalid">隔离重复、坏引用和时间超差</option><option value="require-time">同时要求已配对样本有双侧时标</option></select></label>',
      '<label class="field">补偿特征建议权重<input type="number" data-mm-weight min="0" max="1" step=".01" value=".25"></label>',
      '<label class="field">隐私一致性<select data-mm-privacy><option value="alias">统一样本代号并掩码</option><option value="mask">保留掩码后的样本键</option></select></label></div>',
      '<details><summary>双路补偿模型参数</summary><div class="modal-grid">',
      '<label class="field">来源特征列<select data-mm-feature-a multiple></select></label>',
      '<label class="field">目标特征列<select data-mm-feature-b multiple></select></label>',
      '<label class="field">岭回归正则<input type="number" data-mm-ridge min=".00001" step=".01" value=".02"></label>',
      '<label class="field">径向基中心数<input type="number" data-mm-centers min="2" max="32" step="1" value="12"></label>',
      '<label class="field">高斯核宽度<input type="number" data-mm-bandwidth min=".05" max="10" step=".05" value="1"></label>',
      '<label class="field">提示关键词<input type="text" data-mm-prompt placeholder="例如：设备发热"></label>',
      '<label class="field">注意力温度<input type="number" data-mm-temperature min=".01" step=".05" value=".35"></label></div>',
      '<p class="modal-method">未指定时识别带模态前缀的数值列，或提取媒体的尺寸、时长等基础特征。完整配对按两侧齐备时间排序，训练和留出以不同时间划界。时间不全时按输入顺序划分。重复键不参与拟合或评估。</p>',
      '<p class="modal-method">径向基回归在训练数据中选取分散的中心，用高斯核学习弯曲关系，同一留出集上的线性基线供比较。核宽度按标准化特征计算。提示加权使用训练样本的词元和特征相似度。同空间融合要求坐标、维度和顺序一致。</p></details>',
      '<div class="actions"><button class="button primary" type="button" data-mm-run>运行对齐与诊断</button>',
      '<button class="button ghost small" type="button" data-mm-report disabled>加入诊断报告</button></div>',
      '<p data-mm-status aria-live="polite" class="modal-method"></p>',
      '<p class="modal-method">补偿结果是目标特征向量，建议权重用于下游加权。统一代号导出只包含结果、代号与关联模态，常见联系方式进入人工复核。</p></section>',
      '<section class="modal-subsection" data-mm-result hidden><h3>处理结果</h3><div class="table-scroll" data-mm-preview tabindex="0"></div>',
      '<div class="actions"><button class="button secondary small" type="button" data-mm-download>下载 JSON 清单</button>',
      '<button class="button ghost small" type="button" data-mm-save>将结果表加入工作台</button></div></section></div>'
    ].join("");
    const find = (key) => host.querySelector("[data-mm-" + key + "]");
    let dataset = null, result = null, activeConfig;

    function table(headers, rows) {
      const cells = (values, heading = false) => values.map((value) => heading
        ? '<th scope="col">' + html(show(value)) + "</th>" : "<td>" + html(show(value)) + "</td>").join("");
      return '<table class="data-table"><thead><tr>' + cells(headers, true) + "</tr></thead><tbody>" +
        rows.map((row) => "<tr>" + cells(row) + "</tr>").join("") + "</tbody></table>";
    }

    function pairingConfig() {
      const a = find("a").value, b = find("b").value;
      const features = {};
      for (const key of ["a", "b"]) {
        const checked = Array.from(find("feature-" + key).selectedOptions, (option) => +option.value);
        if (checked.length) features[find(key).value] = checked;
      }
      return { a, b, pair: find("pair").value, id: +find("id").value, privacy: find("privacy").value, features };
    }

    const study = root.DataBeautyMultimodalStudy?.mount(find("study"), {
      find, download, saveTable, onDiagnostic, onRun,
      readConfig() {
        const cfg = pairingConfig();
        return { ...cfg, pairQuality: find("quality").value, tolerance: find("tolerance").valueAsNumber,
          offsets: { [cfg.b]: find("offset").valueAsNumber } };
      }
    });

    function config() {
      const pairing = pairingConfig();
      if (Object.values(pairing.features).some((columns) => columns.length > 32)) throw new Error("请为每个模态选择不超过 32 个特征。");
      const numeric = (key, minimum, maximum = Infinity) => {
        const parsed = scalar(find(key).value);
        if (parsed === null || parsed < minimum || parsed > maximum) throw new Error(find(key).parentElement.firstChild.textContent + "超出可用范围。");
        return parsed;
      };
      const strategy = find("strategy").value;
      return {
        ...pairing, strategy, semantic: find("semantic").value, pairQuality: find("quality").value, offsets: { [pairing.b]: numeric("offset", -Infinity) },
        tolerance: numeric("tolerance", 0), inferredWeight: strategy === "mask" ? 0 : numeric("weight", 0, 1),
        regularization: strategy === "mask" ? null : numeric("ridge", .00001),
        ...(strategy === "rbf" ? { bandwidth: numeric("bandwidth", .05, 10), centers: numeric("centers", 2, 32) } : {}),
        temperature: strategy === "attention" ? numeric("temperature", .01) : null,
        prompt: strategy === "attention" ? find("prompt").value : ""
      };
    }

    function clearResult() {
      result = null;
      activeConfig = null;
      find("result").hidden = true;
      find("report").disabled = true;
    }

    function overview() {
      const cfg = pairingConfig();
      const base = associate(dataset, cfg);
      study?.setDataset(dataset, base);
      const keys = sampleKeys(base.samples, cfg.privacy);
      const total = base.samples.length;
      find("coverage").innerHTML = types.map((type) => {
        const count = base.samples.reduce((sum, sample) => sum + Number(sample.modal[type].present), 0);
        return "<label><span>" + names[type] + '</span><progress max="' + (total || 1) + '" value="' + count +
          '"></progress><span>' + count + " / " + total + "</span></label>";
      }).join("");
      find("overview").innerHTML = table(["样本", ...types.map((type) => names[type]), "隐私复核"], base.samples.slice(0, 14).map((sample, index) => [
        keys[index], ...types.map((type) => sample.modal[type].present ? sample.modal[type].asset ? "关联文件" : "可用字段 / 描述" : "缺失"),
        sample.contact ? "需复核" : "—"
      ]));
      find("status").textContent = total + " 条样本 · " + base.unresolved + " 个未解析引用 · " + base.duplicate + " 个重复键";
      clearResult();
    }

    function setDataset(next) {
      dataset = next;
      clearResult();
      find("run").disabled = !next;
      if (!next) {
        study?.setDataset(null);
        find("coverage").replaceChildren();
        find("overview").replaceChildren();
        find("status").replaceChildren();
        return;
      }
      const fields = describeFields(next.table);
      find("id").replaceChildren(new Option("用原始行号", "-1"), ...fields.columns.map((name, index) => new Option(name, index)));
      find("id").value = fields.id;
      for (const key of ["feature-a", "feature-b"]) find(key).replaceChildren(...fields.numeric.map((index) => new Option(fields.columns[index], index)));
      const detected = types.filter((type) => fields.features[type].length || fields.caption[type] >= 0 ||
        next.assets.some((asset) => asset.type === type));
      const paired = pairedManifest(next);
      if (paired) {
        find("offset").value = "0";
        find("pair").value = "manifest";
      }
      const pair = paired?.ordered.length >= 2 ? paired.ordered :
        ["image", "audio"].every((type) => detected.includes(type)) ? ["image", "audio"] : detected;
      find("a").value = pair[0] || "signal";
      find("b").value = pair[1] || (pair[0] === "audio" ? "image" : "audio");
      overview();
    }

    function run() {
      if (!dataset) return;
      try {
        const cfg = config();
        if (cfg.a === cfg.b) throw new Error("选择两种不同的模态。");
        result = analyze(dataset, cfg);
        activeConfig = cfg;
        const output = outputTable(result, cfg);
        const previewColumns = [
          ["sample_id", "样本"], ...types.map((type) => [type + "_observed", names[type] + "观测"]),
          ["time_delta_s", "时间差（秒）"], ["semantic_similarity", "语义相似度"], [cfg.b + "_feature_provenance", "目标特征来源"],
          ["pair_processing_status", "配对状态"], ["pair_review_reason", "复核原因"],
          [cfg.b + "_feature_weight", "建议权重"], ["fused_vector", "融合向量"], ["privacy_review", "隐私复核"]
        ];
        const statusColumns = previewColumns.map(([column]) => output.columns.indexOf(column));
        find("preview").innerHTML = table(previewColumns.map(([, title]) => title),
          output.rows.slice(0, 16).map((row) => statusColumns.map((index) => row[index])));
        const { totals, alignment } = result;
        find("status").textContent = "时间达标 " + totals.aligned + " / " + totals.timed + " · 语义可比 " + totals.comparable +
          " · 隔离 " + totals.quarantined + " · 补偿 " + totals.inferred + " · 融合 " + totals.fused + " · 隐私复核 " + totals.privacy +
          (cfg.semantic === "embedding" && !result.compareEmbedding ? "。同空间模式需提供维度一致的数值列。" : "") +
          (alignment?.error ? "。 " + alignment.error : "") +
          (alignment?.maes ? "。 " + (alignment.timed ? "按时间" : "按清单顺序") + "留出 " + alignment.testCount +
            " 条，各维 MAE " + alignment.maes.map(show).join(" / ") : "") +
          (alignment?.linearMaes ? "。线性基线 MAE " + alignment.linearMaes.map(show).join(" / ") + "，实际核中心 " + alignment.centerCount + " 个。" : "");
        const safeConfig = { ...cfg };
        if (cfg.privacy === "alias") delete safeConfig.prompt;
        onRun?.({ title: "多模态对齐与补偿", settings: safeConfig, metrics: {
          样本数: result.rows.length, 补偿数: totals.inferred, 融合数: totals.fused, 隔离数: totals.quarantined,
          ...(alignment?.maes ? { 训练配对: alignment.trainCount, 留出配对: alignment.testCount, 留出MAE: alignment.maes } : {})
        } });
        find("result").hidden = false;
        find("report").disabled = false;
      } catch (error) {
        find("status").textContent = error.message;
        clearResult();
      }
    }

    function settingsChanged() {
      if (!result) return;
      clearResult();
      find("status").textContent = "参数已更改，请重新运行对齐与诊断。";
    }
    for (const key of ["pair", "id", "privacy", "feature-a", "feature-b"]) {
      find(key).addEventListener("change", () => { if (dataset) overview(); });
    }
    for (const key of ["a", "b"]) find(key).addEventListener("change", () => {
      find("feature-" + key).selectedIndex = -1;
      if (dataset) overview();
    });
    for (const key of ["strategy", "semantic", "tolerance", "offset", "quality", "weight", "ridge", "centers", "bandwidth", "temperature", "prompt"]) {
      find(key).addEventListener("change", settingsChanged);
    }
    const toggleRadial = () => {
      for (const key of ["centers", "bandwidth"]) find(key).disabled = find("strategy").value !== "rbf";
    };
    find("strategy").addEventListener("change", toggleRadial);
    toggleRadial();
    find("run").addEventListener("click", run);
    find("report").addEventListener("click", () => {
      if (!result) return;
      onDiagnostic?.(evidence(result, activeConfig, dataset.name));
      find("report").disabled = true;
      find("status").textContent += "。已将证据加入诊断报告。";
    });
    find("save").addEventListener("click", () => {
      if (result) saveTable((activeConfig.privacy === "alias" ? "多模态数据集" : redact(dataset.name)) + " · 对齐结果", outputTable(result, activeConfig));
    });
    find("download").addEventListener("click", () => {
      if (!result) return;
      const data = exportManifest(result, activeConfig, dataset.name);
      download(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }), "DataBeauty-多模态对齐.json");
    });
    return { setDataset,
      reviewInput() {
        const cfg = pairingConfig();
        return { ...cfg, tolerance: find("tolerance").valueAsNumber, pairQuality: find("quality").value,
          offsets: { [cfg.b]: find("offset").valueAsNumber } };
      },
      getReportEvidence() { return result ? evidence(result, activeConfig, dataset.name) : null; },
      applyPreset(plan) {
        if (find("a").value === find("b").value) throw new Error("请先选择两个不同的模态。");
        clearResult();
        find("quality").value = "exclude-invalid";
        find("tolerance").value = "0.4";
        find("offset").value = "0";
        find("privacy").value = "alias";
        overview();
        if (plan.study) study.preset(plan.space);
        if (!plan.strategy) return;
        find("semantic").value = "lexical";
        find("strategy").value = plan.strategy;
        find("weight").value = ".25";
        find("ridge").value = ".02";
        find("centers").value = "12";
        find("bandwidth").value = "1";
        toggleRadial();
      },
      runPreset(plan) {
        if (plan.study && !study.runPreset()) return false;
        if (!plan.strategy) return true;
        run();
        return Boolean(result);
      }
    };
  }

  root.DataBeautyMultimodalWorkbench = { mount, analyze, associate, fitRidge, fitRadial, fitDonors, cosine, names, describeFields, potentialLeak, redact, evidence, outputTable, exportManifest };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyMultimodalWorkbench;
})(globalThis);
