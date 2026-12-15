(function (root) {
  "use strict";

  const isNode = typeof module === "object" && module.exports;
  const Core = isNode ? require("./core.js") : root.DataBeautyCore;
  const Keywords = isNode ? require("./text-keywords.js") : root.DataBeautyTextKeywords;
  const Sentiment = isNode ? require("./text-sentiment.js") : root.DataBeautyTextSentiment;
  const Inference = isNode ? require("./local-inference.js") : root.DataBeautyLocalInference;
  const locale = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
  const percentage = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
  const structured = /\.(?:csv|tsv|json|jsonl|ndjson)$/i;
  const lineJson = /\.(?:jsonl|ndjson)$/i;
  const wordSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh-CN", { granularity: "word" }) : null;
  const contactRules = [
    String.raw`(?<email>(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,10}\.[a-z]{2,63}(?![a-z0-9-]))`,
    String.raw`(?<url>(?:https?://|www\.)[^\s<>"'，。！？、；,;!?()[\]{}「」“”‘’]+(?:\?(?=[a-z0-9%_.~&#=-])[^\s<>"'，。！？、；,;!()[\]{}「」“”‘’]+)?)`,
    String.raw`(?<mobile>(?<![a-z0-9_])(?:\+?86[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?![a-z0-9_]))`
  ];
  const contactPattern = new RegExp(contactRules.join("|"), "giu");
  const contactLabels = { email: "[EMAIL]", mobile: "[MOBILE]", url: "[URL]" };
  const removalLabels = { empty: "空／无词元", below: "低于词元数下限", above: "高于词元数上限", duplicate: "重复" };
  const textDefaults = {
    ...Keywords.defaults,
    keywordMinLength: wordSegmenter ? Keywords.defaults.keywordMinLength : 1,
    encoding: "auto", recordMode: "lines", textColumn: "", unicode: "NFKC", collapse: true,
    controls: true, lowercase: true, urls: false, htmlTags: false, dedupe: true, dropEmpty: true, redactContacts: false,
    relaxedDedupe: false,
    minTokens: 0, maxTokens: 0,
    tokenizer: "word", chunkLength: 128, overlap: 24, sequenceLength: 128, vocabSize: 4000,
    augmentation: "swap", variants: 0, seed: 42, sentimentEngine: "rules"
  };
  const imageDefaults = {
    width: 256, height: 256, resize: "contain", rotation: 0, flip: false, brightness: 0, contrast: 100,
    denoise: "none", levels: "none", segment: "off", threshold: 128,
    channels: "rgb", normalization: "unit", variants: 0, seed: 42
  };
  function fileName(asset) {
    return String(asset.sourcePath || asset.name || "未命名文件");
  }

  function decodeText(buffer, encoding = "auto") {
    const bytes = new Uint8Array(buffer);
    if (encoding === "auto") {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
      else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
      else {
        try {
          return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" };
        } catch {
          encoding = "gb18030";
        }
      }
    }
    return { text: new TextDecoder(encoding).decode(bytes), encoding };
  }

  function decodedFilename(asset, source) {
    if (asset.corpus) return "";
    const namedFormat = [asset.file?.name, asset.name, source].find((name) => name && structured.test(name));
    if (namedFormat) return namedFormat;
    const mime = asset.file?.type?.split(";", 1)[0].toLowerCase();
    if (mime === "application/json") return source + ".json";
    if (mime === "application/jsonl" || mime === "application/x-ndjson" || mime === "application/ndjson") return source + ".jsonl";
    if (mime === "text/tab-separated-values") return source + ".tsv";
    if (mime === "text/csv") return source + ".csv";
    return "";
  }

  function parseJson(value) {
    return JSON.parse(value, (_, item) => {
      if (typeof item === "number" && (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))) {
        throw new Error("超出精确范围的数值需以字符串表示。");
      }
      return item;
    });
  }

  function parseTextTable(name, decoded) {
    const text = decoded.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (!/\.(?:json|jsonl|ndjson)$/i.test(name)) return Core.parseDelimited(text, /\.tsv$/i.test(name) ? "\t" : undefined);

    const valid = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    const rowNumbers = [];
    let rows;
    if (lineJson.test(name)) {
      rows = [];
      for (const [index, line] of text.split("\n").entries()) {
        if (!line.trim()) continue;
        try {
          const row = parseJson(line);
          if (!valid(row)) throw new Error("每个非空行应为对象。");
          rows.push(row);
          rowNumbers.push(index + 1);
        } catch (error) {
          throw new Error("第 " + (index + 1) + " 行无法解析（" + error.message + "）");
        }
      }
    } else {
      rows = parseJson(text);
      if (!Array.isArray(rows) || !rows.every(valid)) throw new Error("JSON 应为记录对象数组。");
    }
    const columns = new Set();
    for (const row of rows) for (const column of Object.keys(row)) columns.add(column);
    if (!columns.size) throw new Error("数据中没有可选字段。");
    return { columns: [...columns], rows, rowNumbers };
  }

  function splitRecords(text, mode) {
    if (mode === "document") return [text];
    if (mode === "paragraphs") return text.trim().split(/\n(?:[^\S\n]*\n)+/u);
    if (mode === "sentences") {
      const sentences = typeof Intl.Segmenter === "function"
        ? Array.from(new Intl.Segmenter("zh-CN", { granularity: "sentence" }).segment(text), part => part.segment)
        : text.split(/(?<=[。！？!?])|(?<=\.)\s+|\n+/u);
      return sentences.map(value => value.trim()).filter(Boolean);
    }
    return text.replace(/\n$/, "").split("\n");
  }

  async function loadTextSources(dataset, options = {}) {
    const settings = { ...textDefaults, ...options };
    const sources = [];
    const errors = [];
    const notices = [];
    const assets = (dataset?.assets || []).filter((asset) =>
      asset.type === "text" || asset.type === "table" || structured.test(fileName(asset)));
    let hasStructured = false;
    for (const asset of assets) {
      const name = fileName(asset);
      const tableAsset = asset.type === "table" || Boolean(asset.table) || structured.test(name);
      hasStructured ||= tableAsset;
      try {
        let text = asset.text;
        const format = tableAsset ? decodedFilename(asset, name) : "";
        if ((!tableAsset || format) && typeof asset.file?.arrayBuffer === "function") {
          const decoded = decodeText(await asset.file.arrayBuffer(), settings.encoding);
          text = decoded.text;
          const replacements = (text.match(/\uFFFD/g) || []).length;
          if (replacements) notices.push(name + " · " + decoded.encoding + " 解码后有 " + replacements + " 个替代字符。");
          else if (settings.encoding === "auto" && decoded.encoding === "gb18030") notices.push(name + " 已按 GB18030 解码。");
        }
        if (tableAsset) {
          const table = typeof text === "string" && format ? parseTextTable(format, text) : asset.table || dataset?.table;
          if (!table?.columns?.length || !Array.isArray(table.rows)) throw new Error("没有可用的结构化记录。");
          sources.push({ source: name, table });
        } else {
          if (typeof text !== "string") throw new Error("没有可读的文本内容。");
          text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
          const lines = splitRecords(text, settings.recordMode);
          sources.push({ source: name, lines });
        }
      } catch (error) {
        errors.push(name + " · " + error.message);
      }
    }
    if (!hasStructured && dataset?.table?.columns?.length && Array.isArray(dataset.table.rows)) {
      sources.push({ source: dataset.name || "文本记录表", table: dataset.table });
    }
    return { sources, errors, notices };
  }

  function asText(value) {
    if (value == null) return "";
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  }

  function tableValue(row, columns, index) {
    if (Array.isArray(row)) return row[index];
    return row && Object.hasOwn(row, columns[index]) ? row[columns[index]] : undefined;
  }

  function textRecords(loaded, requested = "") {
    const columns = [...new Set(loaded.sources.flatMap((source) => source.table?.columns || []))];
    const preferred = columns.find((column) => /^(?:text|content|document|body|review|comment|sentence|description|message|caption|title|文本|正文|内容|评论|评价|描述|标题|原文|句子)$/iu.test(column));
    const selected = columns.includes(requested) ? requested : preferred || columns[0] || "";
    const records = [];
    const missingColumn = [];
    for (const { source, table, lines } of loaded.sources) {
      if (!table) {
        for (const [index, text] of lines.entries()) records.push({ source, row: index + 1, text });
        continue;
      }
      const columnIndex = table.columns.indexOf(selected);
      if (columnIndex < 0) {
        missingColumn.push(source);
        continue;
      }
      for (const [index, row] of table.rows.entries()) {
        const fields = Object.fromEntries(table.columns.flatMap((column, fieldIndex) =>
          fieldIndex === columnIndex ? [] : [[column, tableValue(row, table.columns, fieldIndex) ?? null]]));
        records.push({
          source, row: table.rowNumbers?.[index] ?? index + 1, fields,
          text: asText(tableValue(row, table.columns, columnIndex))
        });
      }
    }
    return { columns, selected, records, missingColumn };
  }

  function cleanText(value, settings) {
    let text = value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (settings.unicode !== "none") text = text.normalize(settings.unicode);
    if (settings.controls) text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b\u2060\ufeff]/g, "");
    if (settings.htmlTags) text = text.replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<\/?[a-z][^<>]*>/gi, " ")
      .replace(/&(nbsp|lt|gt|amp|quot|apos);/gi, (_, key) =>
        ({ nbsp: " ", lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" })[key.toLowerCase()]);
    if (settings.urls) text = text.replace(/(?:https?:\/\/|www\.)[^\s<>"'，。！？、；]+/giu, " ");
    if (settings.lowercase) text = text.toLowerCase();
    return (settings.collapse ? text.replace(/\s+/gu, " ") : text).trim();
  }

  function maskContacts(text, counts) {
    // Fold fullwidth ASCII for matching while preserving every unmatched source character.
    const searchable = text.replace(/[\uFF01-\uFF5E\u3000]/gu, (character) =>
      character === "\u3000" ? " " : String.fromCharCode(character.charCodeAt(0) - 0xfee0));
    const parts = [];
    let cursor = 0;
    for (const match of searchable.matchAll(contactPattern)) {
      const field = match.groups.url ? "url" : match.groups.email ? "email" : "mobile";
      const length = field === "url" ? match[0].replace(/[.!?]+$/g, "").length : match[0].length;
      if (!length) continue;
      if (counts) counts[field]++;
      parts.push(text.slice(cursor, match.index), contactLabels[field]);
      cursor = match.index + length;
    }
    if (!parts.length) return text;
    parts.push(text.slice(cursor));
    return parts.join("");
  }

  function maskedSource(source, names) {
    if (!names.has(source)) {
      const text = asText(source);
      const masked = maskContacts(text);
      names.set(source, masked === text ? text : masked + " · 来源 " + (names.size + 1));
    }
    return names.get(source);
  }

  function maskFields(value, counts) {
    if (typeof value === "string") return maskContacts(value, counts);
    if (Number.isSafeInteger(value) && value > 0) {
      const raw = String(value);
      const masked = maskContacts(raw, counts);
      return masked === raw ? value : masked;
    }
    if (Array.isArray(value)) return value.map((entry) => maskFields(entry, counts));
    if (!value || typeof value !== "object") return value;
    const entries = new Map();
    for (const [key, entry] of Object.entries(value)) {
      const masked = maskContacts(key, counts);
      let label = masked;
      for (let suffix = 2; entries.has(label); suffix++) label = masked + " (" + suffix + ")";
      entries.set(label, maskFields(entry, counts));
    }
    return Object.fromEntries(entries);
  }

  function* wordSegments(text) {
    if (!wordSegmenter) {
      for (const match of text.matchAll(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)) {
        yield { segment: match[0], index: match.index };
      }
      return;
    }
    for (const segment of wordSegmenter.segment(text)) if (segment.isWordLike) yield segment;
  }

  function tokenize(text, mode, segment = wordSegments) {
    if (mode === "character") return Array.from(text).filter((character) => !/\s/u.test(character));
    if (mode === "space") return text.match(/\S+/gu) || [];
    return Array.from(segment(text), item => item.segment);
  }

  function seededRandom(seed, key) {
    let state = (2166136261 ^ seed) >>> 0;
    for (let index = 0; index < key.length; index++) state = Math.imul(state ^ key.charCodeAt(index), 16777619) >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let next = Math.imul(state ^ (state >>> 15), state | 1);
      next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
      return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
    };
  }

  function augmentText(tokens, mode, random) {
    if (tokens.length < 2) return tokens;
    const augmented = [...tokens];
    if (mode === "drop") augmented.splice(Math.floor(random() * tokens.length), 1);
    else {
      const index = Math.floor(random() * (tokens.length - 1));
      [augmented[index], augmented[index + 1]] = [augmented[index + 1], augmented[index]];
    }
    return augmented;
  }

  function prepareText(records, options = {}, model = null) {
    const settings = { ...textDefaults, ...options };
    const neural = settings.sentimentEngine === "neural";
    if (neural && !model?.classify) throw new Error("情感模型权重尚未加载。");
    if (options.overlap === undefined) settings.overlap = Math.min(settings.overlap, settings.chunkLength - 1);
    if (!Number.isInteger(settings.overlap) || settings.overlap < 0 || settings.overlap >= settings.chunkLength) {
      throw new Error("重叠词元数须小于分块长度。");
    }
    if (![settings.chunkLength, settings.sequenceLength, settings.vocabSize].every((value) => Number.isSafeInteger(value) && value > 0) ||
        !Number.isInteger(settings.variants) || settings.variants < 0 || settings.variants > 5) {
      throw new Error("分块长度、编码长度、词表大小和增强份数须在可用范围内。");
    }
    const { minTokens, maxTokens, redactContacts } = settings;
    if (![minTokens, maxTokens].every((value) => Number.isSafeInteger(value) && value >= 0) ||
        (maxTokens && maxTokens < minTokens)) {
      throw new Error("词元数上下限须为非负整数，非零上限不能低于下限。");
    }
    const documents = [];
    const removed = [];
    const removalCounts = { empty: 0, below: 0, above: 0, duplicate: 0 };
    const redactions = { text: { email: 0, mobile: 0, url: 0 }, fields: { email: 0, mobile: 0, url: 0 } };
    const sources = redactContacts ? new Map() : null;
    const counts = new Map();
    const seen = new Map();
    const analyzer = Keywords.create(exportedSettings(settings), wordSegments);
    let emptyCount = 0;
    let duplicateCount = 0;
    let modelStopTokens = 0;
    for (const record of records) {
      const text = cleanText(asText(record.text), settings);
      const dedupeKey = settings.relaxedDedupe ? text.replace(/[\s\p{P}]/gu, "") || text : text;
      const cleaned = redactContacts ? maskContacts(text, redactions.text) : text;
      const tokens = tokenize(cleaned, settings.tokenizer, analyzer.segment);
      const reference = { source: sources ? maskedSource(record.source, sources) : record.source, row: record.row };
      if (!tokens.length) emptyCount++;
      let reason = null;
      if (!tokens.length && settings.dropEmpty) reason = "empty";
      else if (tokens.length < minTokens) reason = "below";
      else if (maxTokens && tokens.length > maxTokens) reason = "above";
      if (reason) {
        removalCounts[reason]++;
        removed.push({ ...reference, tokenCount: tokens.length, reason });
        continue;
      }
      const retained = seen.get(dedupeKey);
      if (retained) {
        duplicateCount++;
        if (settings.dedupe) {
          removalCounts.duplicate++;
          removed.push({
            ...reference, tokenCount: tokens.length, reason: "duplicate",
            retainedSource: retained.source, retainedRow: retained.row
          });
          continue;
        }
      } else {
        seen.set(dedupeKey, reference);
      }
      const analysisText = redactContacts ? cleaned : maskContacts(cleaned);
      analyzer.add(analysisText);
      let modelTokens = tokens;
      if (settings.applyStopwordsToModel) {
        const filtered = analyzer.filterModel(cleaned);
        modelStopTokens += filtered.removed;
        if (filtered.removed) modelTokens = tokenize(filtered.text, settings.tokenizer, analyzer.segment);
      }
      for (const token of modelTokens) counts.set(token, (counts.get(token) || 0) + 1);
      documents.push({
        ...(redactContacts ? { ...reference, fields: maskFields(record.fields, redactions.fields) } : record),
        cleaned, tokens: modelTokens,
        sentiment: neural ? model.classify(analysisText) : Sentiment.analyze(analysisText)
      });
    }

    const frequencies = [...counts].sort(([leftToken, left], [rightToken, right]) =>
      right - left || (leftToken < rightToken ? -1 : leftToken > rightToken ? 1 : 0));
    const vocabulary = [{ token: "[PAD]", id: 0, count: 0 }, { token: "[UNK]", id: 1, count: 0 }];
    const ids = new Map();
    for (const [token, count] of frequencies) {
      if (ids.size >= settings.vocabSize) break;
      if (token === "[PAD]" || token === "[UNK]") continue;
      const id = vocabulary.length;
      vocabulary.push({ token, id, count });
      ids.set(token, id);
    }
    const positions = [];
    for (const [index, document] of documents.entries()) {
      if (settings.applyStopwordsToModel && !document.tokens.length) continue;
      for (let variant = 0; variant <= settings.variants; variant++) {
        const random = seededRandom(settings.seed, document.source + "\n" + document.row + "\n" + variant);
        const tokens = variant ? augmentText(document.tokens, settings.augmentation, random) : document.tokens;
        let start = 0;
        let chunk = 1;
        do {
          if (positions.length >= 500000) throw new Error("分块数量超过 50 万，请加大分块长度或降低重叠与增强份数。");
          const end = Math.min(start + settings.chunkLength, tokens.length);
          positions.push({ document: index, variant, chunk: chunk++, start, end, tokens });
          if (end === tokens.length) break;
          start = end - settings.overlap;
        } while (start < tokens.length);
      }
    }
    return {
      settings, modelId: neural ? model.id : null, documents, duplicateCount, emptyCount, droppedEmpty: removalCounts.empty, removed, removalCounts,
      redactions, vocabulary, frequencies, ids, positions, modelStopTokens, keywords: analyzer.summary()
    };
  }

  function modelInput(result, position) {
    const document = result.documents[position.document];
    const tokens = position.tokens.slice(position.start, position.end);
    const length = result.settings.sequenceLength;
    const input_ids = Array(length).fill(0);
    const attention_mask = Array(length).fill(0);
    for (let index = 0; index < Math.min(length, tokens.length); index++) {
      input_ids[index] = result.ids.get(tokens[index]) ?? 1;
      attention_mask[index] = 1;
    }
    return {
      source: document.source, row: document.row, fields: document.fields || {},
      variant: position.variant, chunk: position.chunk, start_token: position.start, end_token: position.end,
      tokens, input_ids, attention_mask, truncated: Math.max(0, tokens.length - length)
    };
  }

  function luminance(red, green, blue) {
    return (red * 2126 + green * 7152 + blue * 722) / 10000;
  }

  function imageVariant(source, variant, settings) {
    if (!variant) return { flip: false, angle: 0, zoom: 1, brightness: 0 };
    const random = seededRandom(settings.seed, source + "\n" + variant);
    return {
      flip: random() > 0.5,
      angle: Math.round(random() * 24 - 12),
      zoom: (103 + Math.round(random() * 13)) / 100,
      brightness: Math.round(random() * 38 - 19)
    };
  }

  function luminanceWindow(pixels) {
    const histogram = new Float64Array(256);
    let weight = 0;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const alpha = pixels[offset + 3];
      if (!alpha) continue;
      histogram[Math.round(luminance(pixels[offset], pixels[offset + 1], pixels[offset + 2]))] += alpha;
      weight += alpha;
    }
    let low = null;
    let high = null;
    if (weight) {
      let cumulative = 0;
      for (let level = 0; level < histogram.length; level++) {
        cumulative += histogram[level];
        if (low === null && cumulative >= 0.02 * weight) low = level;
        if (cumulative >= 0.98 * weight) {
          high = level;
          break;
        }
      }
    }
    return { low, high, applied: low !== null && high > low };
  }

  function medianChannel(pixels, neighbors, count, ordered, channel, weight) {
    for (let index = 0; index < count; index++) {
      const offset = neighbors[index];
      let position = index;
      while (position && pixels[ordered[position - 1] + channel] > pixels[offset + channel]) {
        ordered[position] = ordered[position - 1];
        position--;
      }
      ordered[position] = offset;
    }
    let cumulative = 0;
    for (let index = 0; index < count; index++) {
      const offset = ordered[index];
      cumulative += pixels[offset + 3];
      if (2 * cumulative > weight || index === count - 1) return pixels[offset + channel];
      if (2 * cumulative === weight) return (pixels[offset + channel] + pixels[ordered[index + 1] + channel]) / 2;
    }
  }

  function processPixels(pixels, width, height, settings = {},
    levels = settings.levels === "percentile" ? luminanceWindow(pixels) : null, model = null, diagnostics = null) {
    const neural = settings.denoise === "neural";
    if (neural) {
      if (!model?.enhance) throw new Error("降噪模型权重尚未加载。");
      const enhanced = model.enhance(pixels, width, height);
      pixels = enhanced.pixels;
      if (diagnostics) {
        diagnostics.changedPixels = enhanced.changedPixels;
        diagnostics.visiblePixels = enhanced.visiblePixels;
        diagnostics.meanAbsoluteDelta = enhanced.meanAbsoluteDelta;
      }
    }
    const median = settings.denoise === "median";
    const denoise = median || settings.denoise === "mean";
    const neighbors = median ? new Uint32Array(9) : null;
    const ordered = median ? new Uint32Array(9) : null;
    const gain = (settings.contrast ?? 100) / 100;
    const brightness = settings.brightness ?? 0;
    const output = neural ? pixels : new Uint8ClampedArray(pixels);
    if (!denoise && !levels?.applied && gain === 1 && !brightness && settings.channels !== "grayscale") return output;
    const levelGain = levels?.applied ? 255 / (levels.high - levels.low) : 1;
    const stretch = (value) => Math.min(255, Math.max(0, (value - levels.low) * levelGain));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = (y * width + x) * 4;
        if (!pixels[index + 3]) continue;
        let red = pixels[index];
        let green = pixels[index + 1];
        let blue = pixels[index + 2];
        if (denoise) {
          let weight = 0;
          let count = 0;
          let redSum = 0, greenSum = 0, blueSum = 0;
          for (let neighborY = Math.max(0, y - 1); neighborY <= Math.min(height - 1, y + 1); neighborY++) {
            for (let neighborX = Math.max(0, x - 1); neighborX <= Math.min(width - 1, x + 1); neighborX++) {
              const neighbor = (neighborY * width + neighborX) * 4;
              const alpha = pixels[neighbor + 3];
              if (!alpha) continue;
              weight += alpha;
              if (median) {
                neighbors[count++] = neighbor;
              } else {
                redSum += pixels[neighbor] * alpha;
                greenSum += pixels[neighbor + 1] * alpha;
                blueSum += pixels[neighbor + 2] * alpha;
              }
            }
          }
          red = median ? medianChannel(pixels, neighbors, count, ordered, 0, weight) : redSum / weight;
          green = median ? medianChannel(pixels, neighbors, count, ordered, 1, weight) : greenSum / weight;
          blue = median ? medianChannel(pixels, neighbors, count, ordered, 2, weight) : blueSum / weight;
        }
        if (settings.channels === "grayscale") red = green = blue = luminance(red, green, blue);
        if (levels?.applied) {
          red = stretch(red);
          green = stretch(green);
          blue = stretch(blue);
        }
        output[index] = (red - 127.5) * gain + 127.5 + brightness;
        output[index + 1] = (green - 127.5) * gain + 127.5 + brightness;
        output[index + 2] = (blue - 127.5) * gain + 127.5 + brightness;
      }
    }
    return output;
  }

  function segmentPixels(pixels, threshold, direction) {
    const mask = new Uint8Array(pixels.length / 4);
    const foreground = new Uint8ClampedArray(pixels.length);
    let selected = 0;
    for (let pixel = 0; pixel < mask.length; pixel++) {
      const offset = pixel * 4;
      if (!pixels[offset + 3]) continue;
      const level = luminance(pixels[offset], pixels[offset + 1], pixels[offset + 2]);
      if (direction === "bright" ? level < threshold : level > threshold) continue;
      mask[pixel] = 255;
      selected++;
      for (let channel = 0; channel < 4; channel++) foreground[offset + channel] = pixels[offset + channel];
    }
    return { mask, foreground, fraction: selected / mask.length };
  }

  function encodeNpy(pixels, width, height, settings = {}) {
    if (pixels.length !== width * height * 4) throw new Error("像素数量与张量尺寸不一致。");
    const channels = settings.channels === "grayscale" ? 1 : 3;
    const text = "{'descr': '<f4', 'fortran_order': False, 'shape': (" + height + ", " + width + ", " + channels + "), }";
    const pad = (16 - (10 + text.length + 1) % 16) % 16;
    const header = new TextEncoder().encode(text + " ".repeat(pad) + "\n");
    const dataOffset = 10 + header.length;
    const bytes = new Uint8Array(dataOffset + width * height * channels * 4);
    const view = new DataView(bytes.buffer);
    bytes.set([147, 78, 85, 77, 80, 89, 1, 0]);
    view.setUint16(8, header.length, true);
    bytes.set(header, 10);

    const valueAt = (offset, channel) => {
      const alpha = pixels[offset + 3] / 255;
      const value = channels === 1
        ? luminance(pixels[offset], pixels[offset + 1], pixels[offset + 2]) : pixels[offset + channel];
      return (value * alpha + 255 * (1 - alpha)) / 255;
    };
    const means = new Float64Array(channels);
    const deviations = new Float64Array(channels).fill(1);
    if (settings.normalization === "standard") {
      const squares = new Float64Array(channels);
      const count = width * height;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        for (let channel = 0; channel < channels; channel++) {
          const value = valueAt(offset, channel);
          means[channel] += value;
          squares[channel] += value * value;
        }
      }
      for (let channel = 0; channel < channels; channel++) {
        means[channel] /= count;
        const variance = squares[channel] / count - means[channel] ** 2;
        deviations[channel] = variance > 1e-12 ? Math.sqrt(variance) : 1;
      }
    }
    let cursor = dataOffset;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      for (let channel = 0; channel < channels; channel++) {
        let value = valueAt(offset, channel);
        if (settings.normalization === "signed") value = value * 2 - 1;
        else if (settings.normalization === "standard") {
          value = (value - means[channel]) / deviations[channel];
          if (Math.abs(value) < 1e-12) value = 0;
        }
        view.setFloat32(cursor, value, true);
        cursor += 4;
      }
    }
    return new Blob([bytes], { type: "application/octet-stream" });
  }

  const imageLevelLabels = ["0–31", "32–63", "64–95", "96–127", "128–159", "160–191", "192–223", "224–255"];

  function imageStats(pixels) {
    const counts = new Array(8).fill(0);
    let alphaWeight = 0;
    let transparent = 0;
    let sum = 0;
    let squares = 0;
    let shadows = 0;
    let highlights = 0;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const alpha = pixels[offset + 3] / 255;
      if (alpha < 1) transparent++;
      if (!alpha) continue;
      const level = luminance(pixels[offset], pixels[offset + 1], pixels[offset + 2]);
      counts[Math.min(7, Math.floor(level / 32))] += alpha;
      alphaWeight += alpha;
      sum += alpha * level;
      squares += alpha * level * level;
      if (level <= 5) shadows += alpha;
      if (level >= 250) highlights += alpha;
    }
    const mean = alphaWeight ? sum / alphaWeight : null;
    return {
      luminance: mean === null ? null : mean / 255,
      contrast: mean === null ? null : Math.sqrt(Math.max(0, squares / alphaWeight - mean ** 2)) / 255,
      transparentFraction: transparent / (pixels.length / 4),
      shadowFraction: alphaWeight ? shadows / alphaWeight : null,
      highlightFraction: alphaWeight ? highlights / alphaWeight : null,
      histogram: counts.map((count) => alphaWeight ? count / alphaWeight : 0)
    };
  }

  function canvas2d(width, height) {
    const canvas = root.document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("当前浏览器无法访问 Canvas 像素。");
    context.imageSmoothingQuality = "high";
    return { canvas, context };
  }

  async function withImage(asset, task) {
    if (asset.file instanceof Blob && typeof root.createImageBitmap === "function") {
      const bitmap = await root.createImageBitmap(asset.file).catch(() => null);
      if (bitmap) {
        try {
          return await task(bitmap);
        } finally {
          bitmap.close();
        }
      }
    }
    const localUrl = /^(?:blob:|data:image\/)/i.test(asset.url || "") ? asset.url : "";
    const temporary = !localUrl && asset.file instanceof Blob ? root.URL.createObjectURL(asset.file) : "";
    const url = localUrl || temporary;
    if (!url) throw new Error("图像缺少本地文件。");
    const image = new root.Image();
    let timer;
    try {
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error("当前浏览器无法解码此图像。"));
        timer = root.setTimeout(() => reject(new Error("图像解码超时。")), 12000);
        image.src = url;
      });
      if (!image.naturalWidth || !image.naturalHeight) throw new Error("图像缺少有效的尺寸。");
      return await task(image);
    } finally {
      root.clearTimeout(timer);
      image.onload = image.onerror = null;
      image.removeAttribute("src");
      if (temporary) root.URL.revokeObjectURL(temporary);
    }
  }

  function sampleCanvas(image, width, height, limit = 240) {
    const scale = Math.min(1, limit / Math.max(width, height));
    const sampleWidth = Math.max(1, Math.round(width * scale));
    const sampleHeight = Math.max(1, Math.round(height * scale));
    const { canvas, context } = canvas2d(sampleWidth, sampleHeight);
    context.drawImage(image, 0, 0, sampleWidth, sampleHeight);
    return { canvas, context, width: sampleWidth, height: sampleHeight };
  }

  function originalImage(image) {
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    const sample = sampleCanvas(image, width, height);
    const pixels = sample.context.getImageData(0, 0, sample.width, sample.height).data;
    return { width, height, ...imageStats(pixels), preview: sample.canvas.toDataURL() };
  }

  function maskCanvas(mask, width, height) {
    const { canvas, context } = canvas2d(width, height);
    const data = context.createImageData(width, height);
    for (let pixel = 0; pixel < mask.length; pixel++) {
      const offset = pixel * 4;
      data.data[offset] = data.data[offset + 1] = data.data[offset + 2] = mask[pixel];
      data.data[offset + 3] = 255;
    }
    context.putImageData(data, 0, 0);
    return canvas;
  }

  function colorCanvas(pixels, width, height) {
    const { canvas, context } = canvas2d(width, height);
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
    return canvas;
  }

  function imageShape(image, settings, variant, model) {
    const { width, height } = settings;
    const sourceWidth = image.naturalWidth || image.width;
    const sourceHeight = image.naturalHeight || image.height;
    const quarterTurn = Math.abs(settings.rotation % 180) === 90;
    const x = width / (quarterTurn ? sourceHeight : sourceWidth);
    const y = height / (quarterTurn ? sourceWidth : sourceHeight);
    const ratio = settings.resize === "cover" ? Math.max(x, y) : Math.min(x, y);
    const stretch = settings.resize === "stretch";
    const scaleX = (stretch ? x : ratio) * variant.zoom;
    const scaleY = (stretch ? y : ratio) * variant.zoom;
    const { context } = canvas2d(width, height);
    context.translate(width / 2, height / 2);
    context.scale(settings.flip !== variant.flip ? -1 : 1, 1);
    context.rotate(variant.angle * Math.PI / 180);
    context.scale(scaleX, scaleY);
    context.rotate(settings.rotation * Math.PI / 180);
    context.drawImage(image, -sourceWidth / 2, -sourceHeight / 2);
    const raw = context.getImageData(0, 0, width, height).data;
    const levels = settings.levels === "percentile" ? luminanceWindow(raw) : null;
    const enhancement = model ? {} : null;
    const pixels = processPixels(raw, width, height, { ...settings, brightness: settings.brightness + variant.brightness }, levels, model, enhancement);
    const segmentation = settings.segment === "off" ? null : segmentPixels(pixels, settings.threshold, settings.segment);
    return { pixels, segmentation, levels, enhancement };
  }

  function processedImageEntry(image, original, source, index, variantIndex, settings, model) {
    const variant = imageVariant(source, variantIndex, settings);
    const { width, height } = settings;
    const { pixels, segmentation, levels, enhancement } = imageShape(image, settings, variant, model);
    const thumbnail = (canvas) => sampleCanvas(canvas, width, height).canvas.toDataURL();
    const preview = thumbnail(colorCanvas(pixels, width, height));
    return {
      source, index, variantIndex, variant, original, preview, width, height, levels, enhancement,
      ...imageStats(pixels),
      mask: segmentation ? thumbnail(maskCanvas(segmentation.mask, width, height)) : "",
      foreground: segmentation ? thumbnail(colorCanvas(segmentation.foreground, width, height)) : "",
      foregroundFraction: segmentation?.fraction ?? null
    };
  }

  function canvasBlob(canvas) {
    return new Promise((resolve, reject) => canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new Error("浏览器未能生成 PNG 文件。")), "image/png"));
  }

  function jsonBlob(value) {
    return new Blob([JSON.stringify(value, null, 2)], { type: "application/json;charset=utf-8" });
  }

  function csvBlob({ columns, rows }) {
    return new Blob(["\uFEFF", Core.stringifyCsv(columns, rows)], { type: "text/csv;charset=utf-8" });
  }

  function safeFilename(value) {
    return String(value || "数据集").replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/\.[^.]+$/, "").slice(0, 95) || "数据集";
  }

  function imageExportName(entry) {
    const leaf = entry.source.split(/[\\/]/).at(-1);
    const suffix = entry.variantIndex ? "-增强" + entry.variantIndex : "";
    return String(entry.index + 1).padStart(4, "0") + "-" + safeFilename(leaf) + suffix;
  }

  async function imageFiles(asset, entry, settings, only, model) {
    return withImage(asset, async (image) => {
      const { width, height } = settings;
      const { pixels, segmentation } = imageShape(image, settings, entry.variant, model);
      const name = imageExportName(entry);
      const output = [];
      if (!only || only === "image") {
        output.push({ path: "图像/" + name + ".png", blob: await canvasBlob(colorCanvas(pixels, width, height)) });
      }
      if (segmentation && (!only || only === "mask")) {
        output.push({ path: "掩码/" + name + ".png", blob: await canvasBlob(maskCanvas(segmentation.mask, width, height)) });
      }
      if (segmentation && (!only || only === "foreground")) {
        output.push({ path: "前景/" + name + ".png", blob: await canvasBlob(colorCanvas(segmentation.foreground, width, height)) });
      }
      if (!only || only === "tensor") output.push({ path: "张量/" + name + ".npy", blob: encodeNpy(pixels, width, height, settings) });
      return output;
    });
  }

  function escaped(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  }

  function format(value) {
    return Number.isFinite(value) ? locale.format(value) : "—";
  }

  function percent(value) {
    return Number.isFinite(value) ? percentage.format(value) : "—";
  }

  function shorten(value, length = 160) {
    const text = String(value ?? "");
    return text.length > length ? text.slice(0, length - 1) + "…" : text;
  }

  function displayedTable(headers, rows) {
    if (!rows.length) return '<p class="empty-note">暂无可显示记录。</p>';
    return '<div class="ti-table" tabindex="0"><table><thead><tr>' +
      headers.map((header) => '<th scope="col">' + escaped(header) + '</th>').join("") +
      '</tr></thead><tbody>' + rows.map((row) => '<tr>' + row.map((value) =>
        '<td title="' + escaped(shorten(value, 240)) + '">' + escaped(shorten(value)) + '</td>').join("") +
      '</tr>').join("") + '</tbody></table></div>';
  }

  function metricGrid(entries) {
    return '<dl class="ti-metrics">' + entries.map(([label, value]) =>
      '<div><dt>' + escaped(label) + '</dt><dd>' + escaped(value) + '</dd></div>').join("") + '</dl>';
  }

  function bars(title, labels, values, comparison = null) {
    const maximum = Math.max(1, ...values, ...(comparison || []));
    const valueFormat = comparison ? percent : format;
    return '<figure class="ti-chart"><figcaption>' + escaped(title) + '</figcaption>' +
      (comparison ? '<p class="ti-legend"><span>处理前</span><span>处理后</span></p>' : '') +
      '<ul>' + labels.map((label, index) => {
        const valuesHere = [values[index], ...(comparison ? [comparison[index]] : [])];
        return '<li><span class="ti-bar-label" title="' + escaped(label) + '">' + escaped(label) + '</span><span class="ti-track">' +
          valuesHere.map((value, series) => '<span class="ti-bar-fill" style="width:' + (100 * value / maximum) +
            '%" data-series="' + series + '"></span>').join("") + '</span><span class="ti-bar-number">' +
          valuesHere.map((value) => valueFormat(value)).join(" / ") + '</span></li>';
      }).join("") + '</ul></figure>';
  }

  function histogram(values, upperBounds) {
    const bins = new Array(upperBounds.length + 1).fill(0);
    for (const value of values) {
      const index = upperBounds.findIndex((bound) => value <= bound);
      bins[index < 0 ? upperBounds.length : index]++;
    }
    return bins;
  }

  function statusNotes(items) {
    return items.length ? '<details class="ti-notes"><summary>' + format(items.length) +
      ' 条来源提示</summary><ul>' + items.map((item) => '<li>' + escaped(item) + '</li>').join("") + '</ul></details>' : "";
  }

  function characterCount(text) {
    let count = 0;
    for (const character of text) count++;
    return count;
  }

  function textOverview(loaded, selection, redactContacts) {
    const { records, missingColumn } = selection;
    const seen = new Set();
    const lengths = [];
    let empty = 0;
    let repeated = 0;
    for (const { text } of records) {
      const cell = text.trim();
      lengths.push(characterCount(text));
      if (!cell) {
        empty++;
        continue;
      }
      if (seen.has(cell)) repeated++;
      seen.add(cell);
    }
    const labels = ["0", "1–20", "21–60", "61–120", "121–300", "301+"];
    const sourceNames = redactContacts ? new Map() : null;
    const notes = [...loaded.errors, ...loaded.notices,
      ...missingColumn.map((source) => source + " 没有“" + selection.selected + "”列。")];
    return metricGrid([
      ["可用来源", format(loaded.sources.length - missingColumn.length)], ["原始记录", format(records.length)],
      ["空白记录", format(empty)], ["重复记录", format(repeated)]
    ]) + '<div class="ti-columns"><article><h4>' + (redactContacts ? "原始记录长度" : "原始文本") + '</h4>' +
      displayedTable(["来源", "行", "字符", ...(redactContacts ? [] : ["原文"])], records.slice(0, 8).map((record, index) =>
        [sourceNames ? maskedSource(record.source, sourceNames) : record.source, record.row, lengths[index],
          ...(redactContacts ? [] : [record.text])])) +
      '</article>' + bars("记录字符数分布", labels, histogram(lengths, [0, 20, 60, 120, 300])) + '</div>' +
      (redactContacts && notes.length ? '<p class="ti-note">' + format(notes.length) + ' 条来源读取提示。掩码模式仅显示数量。</p>' : statusNotes(notes));
  }

  function imageOverview(sources, errors) {
    const rows = sources.map(({ source, info, asset }) => [
      source, info.width, info.height, percent(info.luminance), percent(info.transparentFraction),
      Number.isFinite(asset.size) ? format(asset.size / 1024) + " KB" : "—"
    ]);
    const dimensions = sources.map(({ info }) => Math.max(info.width, info.height));
    const levels = sources.map(({ info }) => (info.luminance ?? -1) * 100);
    return metricGrid([
      ["可读图像", format(sources.length)], ["尺寸种类", format(new Set(sources.map(({ info }) => info.width + "×" + info.height)).size)],
      ["含透明像素", format(sources.filter(({ info }) => info.transparentFraction > 0).length)], ["读取提示", format(errors.length)]
    ]) + '<article><h4>图像来源</h4>' + displayedTable(["文件", "宽", "高", "平均亮度", "透明比例", "大小"], rows.slice(0, 10)) +
      '</article><div class="ti-columns">' +
      bars("长边像素分布", ["≤128", "129–512", "513–1024", "1025+"], histogram(dimensions, [128, 512, 1024])) +
      bars("图像平均亮度", ["无可见像素", "0–25%", ">25–50%", ">50–75%", ">75–100%"], histogram(levels, [-1, 25, 50, 75])) +
      '</div>' + statusNotes(errors);
  }

  function countSentiment(result) {
    const labels = Object.values(Sentiment.labels).filter(label => !result.modelId || label !== Sentiment.labels.mixed);
    const counts = new Map(labels.map(label => [label, 0]));
    for (const document of result.documents) {
      const label = document.sentiment.label;
      counts.set(label, counts.get(label) + 1);
    }
    return counts;
  }

  function sentimentEvidence(sentiment) {
    return sentiment.evidence.map(({ phrase, label, rule }) =>
      phrase + "（" + label + (rule === "词语或短语" ? "" : " · " + rule) + "）").join("、");
  }

  const sentimentRuleNote = "中性依据明确的中性表达或客观记录。混合表示同一条记录含有正向和负向线索。";
  const sentimentModelNote = "模型为中英文短评给出正向、中性、负向三个归一化分值。训练使用合成语料，分值未经真实评论校准。";

  function sentimentSummary(counts, total, modelId) {
    const unresolved = counts.get(Sentiment.labels.unknown);
    const identified = total - unresolved;
    if (modelId) return "本地模型 " + modelId + " 已分析 " + format(total) + " 条保留记录，其中 " +
      format(identified) + " 条给出类别，" + format(unresolved) + " 条证据不足。";
    return "在 " + format(total) + " 条保留记录中，" + format(identified) + " 条有判定线索" +
      (total ? "（" + percent(identified / total) + "）" : "") + "，" + format(unresolved) + " 条证据不足。";
  }

  function sentimentRows(result, label = "") {
    const documents = label ? result.documents.filter(row => row.sentiment.label === label) : result.documents;
    if (result.modelId) {
      const table = textCleanedTable({ ...result, documents: documents.slice(0, 10) });
      const names = ["情感标签", "正向分值", "中性分值", "负向分值", "模型判定说明", "来源", "原始行", "清洗文本"];
      const rows = table.rows.map(row => names.map((name, index) => {
        const value = row[table.columns.indexOf(name)];
        return index >= 1 && index <= 3 ? percent(value) : value;
      }));
      return displayedTable(names, rows) + (rows.length ? '<p class="ti-note">显示 ' + format(rows.length) + ' / ' +
        format(documents.length) + ' 条。清洗 CSV 包含全部记录、分值和词表覆盖率。</p>' : '');
    }
    const columns = ["情感标签", "得分", "判定线索", "来源", "行", ...(result.settings.redactContacts ? [] : ["原文"]), "清洗后"];
    const rows = documents.slice(0, 10).map(row => [row.sentiment.label, format(row.sentiment.score),
      sentimentEvidence(row.sentiment) || "—", row.source, row.row, ...(result.settings.redactContacts ? [] : [row.text]), row.cleaned]);
    return displayedTable(columns, rows) + (rows.length ? '<p class="ti-note">显示 ' + format(rows.length) + ' / ' +
      format(documents.length) + ' 条。完整标签、得分和判定线索可从清洗 CSV 下载。</p>' : '');
  }

  function sentimentResult(result) {
    const counts = countSentiment(result);
    return '<section class="ti-sentiment-result" data-ti-sentiment aria-label="情感分析"><h4>情感分析</h4>' +
      '<div class="ti-columns">' + bars("情感分布", [...counts.keys()], [...counts.values()]) +
      '<div class="ti-sentiment-details"><p class="ti-note" data-ti-sentiment-summary>' +
      sentimentSummary(counts, result.documents.length, result.modelId) + '</p><p class="ti-note">' +
      (result.modelId ? sentimentModelNote : sentimentRuleNote + '得分为正向线索数减负向线索数。') +
      '</p><label class="field">筛选判定样本<select data-ti-sentiment-filter><option value="">全部标签</option>' +
      Array.from(counts, ([label, count]) => '<option value="' + escaped(label) + '"' + (count ? '' : ' disabled') + '>' +
        escaped(label) + '（' + format(count) + '）</option>').join('') + '</select></label></div></div>' +
      '<div class="ti-sentiment-preview" data-ti-sentiment-rows>' + sentimentRows(result) + '</div></section>';
  }

  function keywordSummary(keywords) {
    return keywords.preset + (keywords.customCount ? " · 自定义 " + format(keywords.customCount) + " 项" : "") +
      (keywords.protectedCount ? " · 保留词 " + format(keywords.protectedCount) + " 项" : "") + "。在 " +
      format(keywords.records) + " 条保留记录中检查 " + format(keywords.scannedTokens) + " 个词元，过滤停用词 " +
      format(keywords.stopTokens) + " 个词元、纯数字 " + format(keywords.numberTokens) + " 个、过短词元 " +
      format(keywords.shortTokens) + " 个。" + (keywords.belowFrequency ? "另有 " + format(keywords.belowFrequency) +
        " 种词未达到次数或覆盖门槛。" : "") + (keywords.combined ? "已合并 " + format(keywords.combined) + " 次同义写法。" : "") +
      "词云按" + Keywords.weights[keywords.weight] + "排序。";
  }

  function cloudOptions(result) {
    const { keywordWeight, cloudShape, cloudBackground } = result.settings;
    return { keywordWeight, cloudShape, cloudBackground, records: result.keywords.records };
  }

  function keywordTable(result, limit = Infinity) {
    const pictured = new Set(result.cloudTerms.map(({ token }) => token));
    const { records, weight } = result.keywords;
    return { columns: ["词语", "出现次数", "覆盖记录", "覆盖率", "入图", "权重（" + Keywords.weights[weight] + "）"],
      rows: result.keywords.terms.slice(0, limit).map(item => [item.token, item.count, item.documents, percent(item.documents / records),
        pictured.has(item.token) ? "是" : "—", Number(Keywords.score(item, weight, records).toFixed(5))]) };
  }

  function keywordCsv(result) {
    const table = keywordTable(result);
    for (const row of table.rows) if (/^[\s]*[=+@−-]/u.test(row[0])) row[0] = "'" + row[0];
    return csvBlob(table);
  }

  function keywordResult(result) {
    const { keywords, cloudTerms } = result;
    const table = keywordTable(result, 10);
    const head = keywords.terms.slice(0, result.settings.keywordLimit);
    const matched = keywords.excluded.slice(0, 12).map(({ token, count }) => [token, count]);
    const requested = Math.min(keywords.terms.length, result.settings.keywordLimit);
    return '<section class="ti-keyword-result" aria-label="关键词分析"><h4>关键词分析</h4>' +
      '<p class="ti-note" data-ti-keyword-summary>' + escaped(keywordSummary(keywords)) + '</p>' +
      '<div class="ti-keyword-layout"><figure class="ti-chart ti-keyword-chart"><figcaption>词云 · ' + Keywords.weights[keywords.weight] + '</figcaption>' +
      (cloudTerms.length ? '<div data-ti-cloud-slot></div>' +
        '<p class="ti-note">点击词语查看原句。字号按权重对数缩放，长词会适当缩小。已绘制 ' + cloudTerms.length + ' 个词' +
        (cloudTerms.length < requested ? '，请求 ' + requested + ' 个。' : '。') + '</p>' :
        '<p class="empty-note">' + (requested ? '当前关键词过长，未能排入词云。' :
          '当前规则下无可入图关键词。可调整词表、最短词长或最低词频。') + '</p>') +
      '</figure><article data-ti-keyword-table><h4>关键词排行</h4>' +
      displayedTable(["词语", "次数", "覆盖率", ...(keywords.weight === "tfidf" ? ["权重"] : [])],
        table.rows.map(row => [row[0], row[1], row[3], ...(keywords.weight === "tfidf" ? [format(row[5])] : [])])) +
      (keywords.terms.length > table.rows.length ? '<p class="ti-note">共 ' + format(keywords.terms.length) +
        ' 种关键词，完整结果可下载。</p>' : '') + '</article></div>' +
      (head.length ? '<div class="ti-word-proof"><div><label class="field">核对关键词<select data-ti-word>' +
        head.map((t, i) => '<option value="' + i + '">' + escaped(t.token) + ' · ' + t.count + ' 次</option>').join("") +
        '</select></label><button class="button secondary small" type="button" data-ti-exclude>加入停用词并更新</button>' +
        '</div><div data-ti-context aria-live="polite"></div></div>' : '') +
      '<div class="ti-undo" data-ti-undo-panel hidden><span role="status"></span>' +
      '<button type="button" class="button secondary small" data-ti-undo>撤销并更新</button></div>' +
      (keywords.terms.length ? '<div class="actions ti-keyword-actions">' + (cloudTerms.length ?
        '<button class="button secondary small" type="button" data-ti-action="text-cloud">下载词云 PNG</button>' +
        '<button class="button secondary small" type="button" data-ti-action="text-svg">下载矢量 SVG</button>' : '') +
        '<button class="button secondary small" type="button" data-ti-action="text-keywords">下载词频 CSV</button></div>' : '') +
      (matched.length ? '<details class="ti-expand" data-ti-excluded-words><summary>查看命中的停用词' +
        (keywords.excluded.length > matched.length ? '（前 ' + matched.length + ' 项）' : '') + '</summary>' +
        displayedTable(["排除词语", "匹配次数"], matched) + '</details>' : '') + '</section>';
  }

  function textRedactionSummary(redactions) {
    const describe = ({ email, mobile, url }) =>
      "邮箱 " + format(email) + "、手机号 " + format(mobile) + "、网址 " + format(url);
    return "正文掩码命中 " + describe(redactions.text) + "。保留记录的附带字段命中 " + describe(redactions.fields) + "。";
  }

  function textExclusionTable(result, limit = Infinity) {
    return {
      columns: ["来源", "原始行", "词元数", "筛除原因", "保留记录来源", "保留记录原始行"],
      rows: result.removed.slice(0, limit).map((record) => [
        record.source, record.row, record.tokenCount, removalLabels[record.reason], record.retainedSource, record.retainedRow
      ])
    };
  }

  function textResult(result) {
    const { documents, settings, positions, vocabulary, emptyCount, duplicateCount, removalCounts } = result;
    const cut = positions.reduce((sum, position) => sum + +(position.end - position.start > settings.sequenceLength), 0);
    const preview = positions.slice(0, 12).map((position) => {
      const row = modelInput(result, position);
      return [row.source, row.row, row.variant || "原始", row.chunk, row.start_token + "–" + row.end_token,
        row.tokens.join(" "), row.input_ids.slice(0, 14).join(" ") + (row.input_ids.length > 14 ? " …" : ""), row.truncated];
    });
    const masked = settings.redactContacts;
    const exclusions = textExclusionTable(result, 8);
    return '<h3>文本处理结果</h3>' + metricGrid([
      ["保留记录", format(documents.length)], ["分块与增强", format(positions.length)],
      ["词表项目", format(vocabulary.length)], ["截断分块", format(cut)]
    ]) + '<p class="ti-note">空／无词元 ' + format(emptyCount) + ' 条，重复 ' + format(duplicateCount) +
      ' 条。词表含 [PAD]=0 与 [UNK]=1，按本次语料词频构建。用于模型评估时，请在训练集拟合词表。</p>' +
      (settings.applyStopwordsToModel ? '<p class="ti-note">模型分词前过滤 ' + format(result.modelStopTokens) +
        ' 个停用词词元，过滤后为空的记录仍保留清洗文本。</p>' : '') +
      (settings.minTokens || settings.maxTokens ? '<p class="ti-note">词元数筛除了 ' +
        format(removalCounts.below) + ' 条过短记录、' + format(removalCounts.above) + ' 条过长记录。</p>' : "") +
      (masked ? '<p class="ti-note">' + textRedactionSummary(result.redactions) + '</p>' : "") +
      (result.removed.length ? '<details class="ti-expand"><summary>查看 ' + format(result.removed.length) +
        ' 条筛除记录</summary>' + displayedTable(exclusions.columns, exclusions.rows) +
        '<p class="ti-note">处理包内的 exclusions.csv 包含全部筛除记录和重复项的保留来源。</p></details>' : "") +
      keywordResult(result) +
      sentimentResult(result) +
      '<article><h4>模型输入预览</h4>' + displayedTable(
        ["来源", "行", "版本", "分块", "词元区间", "词元", "输入 ID", "截断"], preview) +
      '<p class="ti-note">区间起点从 0 开始，终点为开区间。完整模型序列、补齐掩码和来源字段可从 JSONL 导出。</p></article>';
  }

  function textCleanedTable(result) {
    const originalColumn = result.settings.redactContacts ? [] : ["原文"];
    if (result.modelId) {
      return {
        columns: ["来源", "原始行", ...originalColumn, "清洗文本", "词元数", "情感标签", "模型最高分", "正向分值", "中性分值",
          "负向分值", "词表覆盖率", "输入截断", "模型判定说明", "情感模型", "其他字段"],
        rows: result.documents.map(row => {
          const { label, score, scores, coverage, truncated, reason } = row.sentiment;
          return [row.source, row.row, ...(originalColumn.length ? [row.text] : []), row.cleaned, row.tokens.length, label, score,
            ...(scores || [null, null, null]), coverage, truncated, reason || "三类最高分", result.modelId, row.fields ? JSON.stringify(row.fields) : ""];
        })
      };
    }
    return {
      columns: ["来源", "原始行", ...originalColumn, "清洗文本", "词元数", "情感标签", "情感得分", "识别线索数", "其他字段", "判定线索"],
      rows: result.documents.map((row) => [row.source, row.row, ...(originalColumn.length ? [row.text] : []), row.cleaned, row.tokens.length,
        row.sentiment.label, row.sentiment.score, row.sentiment.hits, row.fields ? JSON.stringify(row.fields) : "", sentimentEvidence(row.sentiment)])
    };
  }

  function textModelBlob(result) {
    if (result.positions.length * result.settings.sequenceLength > 20000000) {
      throw new Error("本批次超过 2,000 万个模型输入位置。可降低编码长度、降低增强份数或分批导入。");
    }
    const parts = [];
    let block = [];
    for (const position of result.positions) {
      block.push(JSON.stringify(modelInput(result, position)) + "\n");
      if (block.length === 256) {
        parts.push(block.join(""));
        block = [];
      }
    }
    if (block.length) parts.push(block.join(""));
    return new Blob(parts, { type: "application/x-ndjson;charset=utf-8" });
  }

  function imageMetricsTable(result, includeToneDetails = true) {
    const columns = ["来源", "版本", "原图宽", "原图高", "输出宽", "输出高", "原图亮度", "输出亮度", "原图对比度",
      "输出对比度", "原图透明比例", "输出透明比例", "前景比例"];
    if (includeToneDetails) columns.push("原图近黑比例", "输出近黑比例", "原图近白比例", "输出近白比例",
      "拉伸黑点", "拉伸白点", "已应用亮度拉伸");
    if (result.modelId) columns.push("降噪模型", "模型改变像素数", "模型处理可见像素数", "模型通道平均绝对改变量");
    return { columns, rows: result.entries.map((entry) => [
      entry.source, entry.variantIndex, entry.original.width, entry.original.height, entry.width, entry.height,
      entry.original.luminance, entry.luminance, entry.original.contrast, entry.contrast,
      entry.original.transparentFraction, entry.transparentFraction, entry.foregroundFraction,
      ...(includeToneDetails ? [
        entry.original.shadowFraction, entry.shadowFraction, entry.original.highlightFraction, entry.highlightFraction,
        entry.levels?.low ?? null, entry.levels?.high ?? null, entry.levels?.applied ?? null
      ] : []),
      ...(result.modelId ? [result.modelId, entry.enhancement.changedPixels, entry.enhancement.visiblePixels, entry.enhancement.meanAbsoluteDelta] : [])
    ]) };
  }

  function imageComparison(entry, settings) {
    const image = (title, url) => '<figure><div class="ti-image"><img alt="' + escaped(title) + '" src="' + escaped(url) +
      '"></div><figcaption>' + escaped(title) + '</figcaption></figure>';
    const mode = settings.normalization === "standard" ? "逐图逐通道 z 分数" : settings.normalization === "signed" ? "[-1, 1]" : "[0, 1]";
    const before = entry.original;
    const levels = entry.levels;
    const levelRow = levels ? [["亮度分位点（2%–98%）", "—", levels.low === null ? "无可见像素，跳过" :
      levels.low + "–" + levels.high + (levels.applied ? "" : "（分位点相同，跳过）")]] : [];
    return '<div class="ti-gallery">' + image("原图", before.preview) + image("处理后", entry.preview) +
      (entry.mask ? image("二值掩码", entry.mask) + image("提取前景", entry.foreground) : "") + '</div>' +
      '<div class="ti-columns"><article><h4>处理前后指标</h4>' + displayedTable(["指标", "处理前", "处理后"], [
        ["尺寸", before.width + " × " + before.height, entry.width + " × " + entry.height],
        ["平均亮度", percent(before.luminance), percent(entry.luminance)],
        ["亮度标准差", percent(before.contrast), percent(entry.contrast)],
        ["近黑比例（≤5）", percent(before.shadowFraction), percent(entry.shadowFraction)],
        ["近白比例（≥250）", percent(before.highlightFraction), percent(entry.highlightFraction)],
        ["透明像素占比", percent(before.transparentFraction), percent(entry.transparentFraction)],
        ["前景占比", "—", percent(entry.foregroundFraction)],
        ...levelRow,
        ...(entry.enhancement ? [
          ["模型改变像素数 / 可见像素数", "—", format(entry.enhancement.changedPixels) + " / " + format(entry.enhancement.visiblePixels)],
          ["模型通道平均绝对改变量（0–255）", "—", format(entry.enhancement.meanAbsoluteDelta)]
        ] : [])
      ]) + '<p class="ti-note">原图指标来自最长边 240 像素以内的缩略采样。亮度和近黑、近白比例按像素透明度加权。张量为 ' +
      entry.height + ' × ' + entry.width + ' × ' + (settings.channels === "grayscale" ? 1 : 3) +
      '（HWC），归一化方式为 ' + mode + '。透明像素以白底合成后进入张量。</p></article>' +
      bars("像素亮度分布", imageLevelLabels, before.histogram, entry.histogram) + '</div>';
  }

  function imageResult(result) {
    const { entries, errors, settings } = result;
    const base = entries.filter((entry) => entry.variantIndex === 0);
    return '<h3>图像处理结果</h3>' + metricGrid([
      ["处理图像", format(base.length)], ["输出版本", format(entries.length)], ["输出尺寸", settings.width + " × " + settings.height],
      ["掩码数量", settings.segment === "off" ? "—" : format(entries.length)]
    ]) + (result.modelId ? '<p class="ti-note">本地降噪模型 ' + escaped(result.modelId) +
      '。像素改变量以几何变换后的输入和降噪输出计算，单位为 8 位 RGB 通道值。</p>' : '') +
      '<label class="field ti-inspect">对比图像<select data-ti-inspect>' +
      entries.map((entry, index) => '<option value="' + index + '">' + escaped(entry.source) +
        (entry.variantIndex ? ' · 增强 ' + entry.variantIndex : ' · 基础') + '</option>').join("") + '</select></label>' +
      '<div data-ti-comparison>' + imageComparison(entries[0], settings) + '</div>' + statusNotes(errors);
  }

  function evidenceFor(family, dataset, result) {
    if (family === "text") {
      const top = keywordTable(result, 12);
      const counts = countSentiment(result);
      const total = result.documents.length;
      const name = result.settings.redactContacts ? maskContacts(dataset.name || "") : dataset.name;
      return {
        stepId: "text-preprocessing",
        title: name + " · 文本诊断",
        findings: [
          "清洗后保留 " + result.documents.length + " 条记录，共 " + result.positions.length + " 个模型输入分块与增强版本。",
          "识别空／无词元 " + result.emptyCount + " 条，移除 " + result.droppedEmpty + " 条，识别重复 " + result.duplicateCount + " 条。",
          ...(result.settings.minTokens || result.settings.maxTokens ? ["词元长度筛除 " + result.removalCounts.below +
            " 条过短记录、" + result.removalCounts.above + " 条过长记录。"] : []),
          ...(result.settings.redactContacts ? [textRedactionSummary(result.redactions)] : []),
          "按本次语料词频创建 " + result.vocabulary.length + " 个词表项目，含补齐和未知词元。",
          keywordSummary(result.keywords),
          "关键词共 " + format(result.keywords.terms.length) + " 种，词云绘制 " + format(result.cloudTerms.length) + " 种。",
          sentimentSummary(counts, total, result.modelId),
          result.modelId ? sentimentModelNote : sentimentRuleNote,
          ...(result.settings.applyStopwordsToModel ? ["模型分词前过滤 " + format(result.modelStopTokens) + " 个停用词词元。"] : [])
        ],
        suggestions: [
          "训练评估时先划分数据，再在训练集拟合词表和生成增强；同一来源记录的分块和增强需在同一数据划分中。",
          result.modelId ? "结合原文抽查反讽、长文本、专业术语、褒贬并存和证据不足的记录。" :
            "情感分析依据中英文词语、短语及局部否定规则。抽查反讽、专业术语和证据不足的记录。"
        ],
        tables: [
          ...(top.rows.length ? [{ caption: "关键词频", headers: top.columns, rows: top.rows }] : []),
          { caption: "情感类别统计", headers: ["情感标签", "记录数", "占比"], rows: Array.from(counts,
            ([label, count]) => [label, count, total ? percent(count / total) : "—"]) }
        ],
        plots: [
          ...(result.cloudTerms.length ? [{ title: "关键词词云 · " + Keywords.weights[result.keywords.weight], type: "wordcloud",
            options: cloudOptions(result), terms: result.keywords.terms.slice(0, result.settings.keywordLimit) }] : []),
          { title: "情感分布", type: "bar", labels: [...counts.keys()], values: [...counts.values()], unit: "条" }
        ]
      };
    }
    const after = result.entries[0];
    const rows = imageMetricsTable(result, false);
    const enhancement = result.modelId ? enhancementTotals(result.entries) : null;
    return {
      title: dataset.name + " · 图像诊断",
      findings: [
        "处理 " + result.entries.filter((entry) => !entry.variantIndex).length + " 张原图，共 " + result.entries.length + " 个输出版本。",
        "输出尺寸为 " + after.width + " × " + after.height + " 像素。",
        ...(enhancement ? ["本地降噪模型 " + result.modelId + " 改变了 " + format(enhancement.changedPixels) + " / " +
          format(enhancement.visiblePixels) + " 个可见像素，每通道平均绝对改变量为 " + format(enhancement.meanAbsoluteDelta) + "（0–255）。"] : []),
          ...(result.settings.levels === "percentile" ? ["以逐图亮度分位点拉伸 " +
            result.entries.filter((entry) => entry.levels?.applied).length + " 个输出版本。"] : []),
        result.settings.segment === "off" ? "本次未启用二值分割。" : "分割结果包含二值掩码和带透明背景的前景。"
      ],
      suggestions: ["检查处理前后的亮度和透明比例，结合原图复核阈值选择。"],
      tables: [{ headers: rows.columns, rows: rows.rows.slice(0, 15) }],
      plots: [{ title: "首张结果图像亮度分布（%）", type: "bar", labels: imageLevelLabels, values: after.histogram.map((value) => Math.round(value * 1000) / 10) }]
    };
  }

  function enhancementTotals(entries) {
    let changedPixels = 0, visiblePixels = 0, total = 0;
    for (const { enhancement } of entries) {
      changedPixels += enhancement.changedPixels;
      visiblePixels += enhancement.visiblePixels;
      total += (enhancement.meanAbsoluteDelta || 0) * enhancement.visiblePixels;
    }
    return { changedPixels, visiblePixels, meanAbsoluteDelta: visiblePixels ? total / visiblePixels : null };
  }

  function exportedSettings(settings) {
    if (!settings.redactContacts) return { ...settings };
    return { ...settings, textColumn: maskContacts(settings.textColumn),
      customStopwords: maskContacts(settings.customStopwords), protectedKeywords: maskContacts(settings.protectedKeywords),
      keywordAliases: maskContacts(settings.keywordAliases) };
  }

  function runRecord(family, result) {
    const settings = exportedSettings(result.settings);
    if (result.modelId) settings.modelId = result.modelId;
    if (family === "text") {
      const counts = Array.from(countSentiment(result), ([label, count]) => ["情感 · " + label, count]);
      return { title: "文本预处理", settings, metrics: { 保留记录数: result.documents.length, 筛除记录数: result.removed.length,
        模型输入分块数: result.positions.length, ...Object.fromEntries(counts) } };
    }
    const entries = result.entries;
    const visible = entries.filter(entry => Number.isFinite(entry.luminance));
    const metrics = { 处理图像数: entries.filter(entry => !entry.variantIndex).length, 输出版本数: entries.length };
    if (visible.length) metrics.输出平均亮度 = visible.reduce((sum, entry) => sum + entry.luminance, 0) / visible.length;
    if (result.modelId) {
      const totals = enhancementTotals(entries);
      metrics.模型改变像素数 = totals.changedPixels;
      if (totals.meanAbsoluteDelta !== null) metrics.模型通道平均绝对改变量 = totals.meanAbsoluteDelta;
    }
    return { title: "图像预处理", settings, metrics };
  }

  function selectField(defaults, key, label, options) {
    return '<label class="field">' + label + '<select name="' + key + '">' +
      options.map(([value, title]) => '<option value="' + value + '"' + (value === defaults[key] ? " selected" : "") +
        '>' + title + '</option>').join("") + '</select></label>';
  }

  function numberField(defaults, key, label, min, max) {
    return '<label class="field">' + label + '<input name="' + key + '" type="number" value="' + defaults[key] +
      '" min="' + min + '" max="' + max + '" step="1" required></label>';
  }

  function checkField(defaults, key, label) {
    return '<label class="ti-check"><input name="' + key + '" type="checkbox"' + (defaults[key] ? " checked" : "") + '>' + label + '</label>';
  }

  function textSetup() {
    const choice = (key, label, options) => selectField(textDefaults, key, label, options);
    const number = (key, label, min, max) => numberField(textDefaults, key, label, min, max);
    const check = (key, label) => checkField(textDefaults, key, label);
    return {
      source: '<div class="ti-fields ti-source-fields">' +
        choice("encoding", "文件编码", [["auto", "自动识别（BOM / UTF-8 / GB18030）"], ["utf-8", "UTF-8"], ["gb18030", "GB18030 / GBK"], ["big5", "Big5"],
          ["utf-16le", "UTF-16 LE"], ["utf-16be", "UTF-16 BE"], ["windows-1252", "Windows-1252"]]) +
        choice("recordMode", "纯文本记录单位", [["lines", "一行一条"], ["sentences", "一句一条"], ["paragraphs", "按空行分段"], ["document", "一文件一条"]]) +
        '<label class="field" data-ti-column-field hidden>文本列<select name="textColumn"></select></label></div>',
      recipe: '<div class="ti-fields">' +
        choice("unicode", "Unicode 规范化", [["NFKC", "NFKC · 折叠全角／兼容字符"], ["NFC", "NFC · 合并规范等价字符"], ["none", "保留字形"]]) +
        choice("tokenizer", "分词方式", [["word", wordSegmenter ? "中文词语／英文单词" : "中文逐字／英文单词"],
          ["character", "Unicode 逐字符"], ["space", "按空白分词"]]) +
        number("chunkLength", "每块词元数", 1, 4096) +
        number("overlap", "相邻块重叠词元", 0, 4095) +
        number("sequenceLength", "编码长度（补齐／截断）", 1, 4096) +
        number("vocabSize", "词表上限（另加 2 特殊项）", 1, 50000) +
        choice("sentimentEngine", "情感分析方法", [["rules", "词语与否定规则"], ["neural", "本地中英文短评模型"]]) + '</div>' +
        '<p class="ti-note ti-model-note" data-ti-model-note hidden>首次运行需加载约 99 KiB 模型权重。' +
        '模型最多读取前 256 个中文字或英文词，输出正向、中性、负向分值。<a href="./models/MODELS.html" target="_blank" rel="noopener">模型与训练数据说明</a></p>' +
        '<details class="ti-expand"><summary>清洗规则</summary><div class="ti-checks">' +
        check("controls", "移除控制字符") + check("collapse", "合并连续空白") + check("lowercase", "转小写") +
        check("urls", "移除网址") + check("htmlTags", "清理 HTML 标签、脚本与样式") +
        check("dropEmpty", "移除空／无词元记录") + check("dedupe", "清洗后按全文去重") +
        check("relaxedDedupe", "比对重复时忽略空白和标点") +
        check("redactContacts", "掩码常见联系方式与网址") +
        '</div><p class="ti-note">去重保留首条记录。忽略标点会合并部分数字、型号或语气不同的句子，请复查筛除清单。联系方式掩码作用于正文与附带字段，去重使用掩码前的文本。</p>' +
        '<div class="ti-fields">' + number("minTokens", "最少词元数", 0, 10000000) +
        number("maxTokens", "最多词元数（0 为不限）", 0, 10000000) + '</div></details>' +
        '<details class="ti-expand ti-keyword-settings" open><summary>停用词与词云</summary><div class="ti-fields">' +
        choice("stopwordPreset", "停用词预设", Object.entries(Keywords.presets)) +
        number("keywordMinLength", "最短词长（字符）", 1, 1000) +
        number("keywordMinFrequency", "最低出现次数", 1, 10000000) +
        number("keywordMinDocuments", "至少覆盖几条记录", 1, 10000000) +
        choice("keywordWeight", "词云和排行依据", Object.entries(Keywords.weights)) +
        choice("cloudShape", "图片比例", [["wide", "横版 · 2400 × 1440"], ["square", "方形 · 2400 × 2400"]]) +
        choice("cloudBackground", "图片背景", [["white", "白色"], ["transparent", "透明"]]) +
        number("keywordLimit", "词云最多显示", 1, 100) + '</div><div class="ti-columns ti-keyword-editors">' +
        '<label class="field">自定义停用词<textarea name="customStopwords" rows="3" maxlength="100000" placeholder="例如：点击查看、for example"></textarea></label>' +
        '<label class="field">保留词（优先）<textarea name="protectedKeywords" rows="3" maxlength="100000" placeholder="例如：泵、传感器漂移"></textarea></label></div>' +
        '<p class="ti-note">按次数看高频词，按覆盖记录数减少单条长文的影响。TF-IDF 总权重 = 总词频 × [1 + ln((记录数 + 1) / (覆盖记录数 + 1))]，用于突出集中在少数记录的词。</p>' +
        '<p class="ti-note">停用词和保留词每行一项，也可用逗号分隔。保留词优先，并跳过长度、次数和覆盖门槛。使用词语分词时，中文保留词还会作为完整词组进入模型输入。</p>' +
        '<label class="field ti-keyword-editors">合并同义词（每行一组，仅用于关键词分析）<textarea name="keywordAliases" rows="2" maxlength="100000" placeholder="人工智能=AI|artificial intelligence&#10;展览=展会|展览会"></textarea></label>' +
        '<label class="field ti-stopfile">追加停用词库（TXT）<input type="file" data-ti-stopfile accept=".txt,text/plain"></label>' +
        '<div class="ti-checks">' + check("keywordExcludeNumbers", "词云排除纯数字") +
        check("applyStopwordsToModel", "模型输入也使用停用词") + '</div>' +
        '<p class="ti-note">统计基于清洗后保留的记录，跳过识别到的联系方式与网址。词云过滤不改写正文，也不会删除情感判断中的否定词。</p></details>' +
        '<details class="ti-expand"><summary>文本增强</summary><div class="ti-fields">' +
        choice("augmentation", "增强方式", [["swap", "随机交换相邻词元"], ["drop", "随机删除一个词元"]]) +
        number("variants", "每条记录增加版本", 0, 5) + number("seed", "随机种子", 0, 4294967295) +
        '</div><p class="ti-note">从保留的原句生成增强版本。短句或重复词元可能保留原样，含标签文本需检查语义。</p></details>',
      exports: [
        ["text-csv", "下载清洗 CSV"], ["text-model", "下载模型输入 JSONL"], ["text-zip", "下载文本处理包"], ["text-save", "存为数据表"]
      ]
    };
  }

  function imageSetup() {
    const choice = (key, label, options) => selectField(imageDefaults, key, label, options);
    const number = (key, label, min, max) => numberField(imageDefaults, key, label, min, max);
    return {
      source: "",
      recipe: '<div class="ti-fields">' + number("width", "输出宽度（像素）", 1, 2048) + number("height", "输出高度（像素）", 1, 2048) +
        choice("resize", "缩放方式", [["contain", "等比适应，透明补边"], ["cover", "等比填满，居中裁切"], ["stretch", "拉伸至输出尺寸"]]) +
        choice("rotation", "顺时针旋转", [[0, "0°"], [90, "90°"], [180, "180°"], [270, "270°"]]) +
        number("contrast", "对比度（100 为原值）", 0, 300) + number("brightness", "亮度偏移", -255, 255) +
        choice("denoise", "降噪", [["none", "关闭"], ["mean", "3 × 3 均值滤波"], ["median", "3 × 3 中值滤波"], ["neural", "本地神经网络降噪"]]) +
        choice("levels", "逐图亮度拉伸", [["none", "关闭"], ["percentile", "2%–98% 亮度分位"]]) +
        choice("segment", "阈值分割", [["off", "关闭"], ["bright", "亮部为前景"], ["dark", "暗部为前景"]]) +
        number("threshold", "亮度阈值（0–255）", 0, 255) +
        choice("channels", "图像与张量通道", [["rgb", "RGB 三通道"], ["grayscale", "灰度单通道"]]) +
        choice("normalization", "张量归一化", [["unit", "缩放到 [0, 1]"], ["signed", "缩放到 [-1, 1]"], ["standard", "逐图逐通道 z 分数"]]) +
        '</div><div class="ti-checks">' + checkField(imageDefaults, "flip", "水平翻转") + '</div>' +
        '<p class="ti-note ti-model-note" data-ti-model-note hidden>首次运行需加载约 0.8 KiB 模型权重。' +
        '适用于轻度至中度颗粒噪声，请对照细节与纹理。<a href="./models/MODELS.html" target="_blank" rel="noopener">模型与训练数据说明</a></p>' +
        '<p class="ti-note">亮度拉伸以缩放、旋转后的可见像素计算黑白点（按透明度加权）。像素先降噪再拉伸，然后调整对比度和亮度。</p>' +
        '<details class="ti-expand"><summary>图像增强</summary><div class="ti-fields">' +
        number("variants", "每张图增加版本", 0, 5) + number("seed", "随机种子", 0, 4294967295) +
        '</div><p class="ti-note">增强版本由种子决定水平翻转、小角度旋转、放大和亮度扰动。</p></details>',
      exports: [
        ["image", "下载当前 PNG"], ["tensor", "下载当前 NPY"], ["mask", "下载当前掩码"], ["foreground", "下载当前前景"],
        ["image-zip", "下载图像处理包"], ["image-save", "存入指标表"]
      ]
    };
  }

  function readFields(form, defaults) {
    const settings = { ...defaults };
    for (const [name, value] of Object.entries(defaults)) {
      const field = form.elements.namedItem(name);
      if (!field) continue;
      if (typeof value === "boolean") settings[name] = field.checked;
      else if (typeof value === "number") settings[name] = Number(field.value);
      else settings[name] = field.value;
    }
    return settings;
  }

  function sameDataset(oldDataset, newDataset) {
    if (!oldDataset || !newDataset) return oldDataset === newDataset;
    const before = oldDataset.assets || [];
    const after = newDataset.assets || [];
    return oldDataset.id === newDataset.id && oldDataset.name === newDataset.name &&
      oldDataset.table === newDataset.table && before.length === after.length && before.every((asset, index) => asset === after[index]);
  }

  function nextFrame() {
    return new Promise((resolve) => root.setTimeout(resolve, 0));
  }

  function mount(host, options) {
    const { family, download, downloadZip, saveTable, onDiagnostic, onRun } = options;
    const isText = family === "text";
    const label = isText ? "文本" : "图像";
    const defaults = isText ? textDefaults : imageDefaults;
    const markup = isText ? textSetup() : imageSetup();
    host.innerHTML = '<div class="ti-workbench" data-ti-workbench="' + family + '">' +
      '<p class="empty-note ti-empty" data-ti-empty>导入' + label + '或载入示例后可开始处理。</p>' +
      '<section data-ti-content hidden><form><header class="ti-heading"><h3>' + label + '数据集概览</h3><p data-ti-name></p></header>' +
      markup.source + '<div data-ti-overview></div><section class="ti-section"><h3>' + label + '预处理参数</h3>' +
      '<fieldset class="ti-settings" aria-label="' + label + '预处理参数">' + markup.recipe + '</fieldset>' +
      '<div class="actions"><button class="button primary" type="submit" data-ti-run disabled>运行' + label + '预处理</button></div>' +
      '</section></form><p class="ti-status" data-ti-status role="status" aria-live="polite"></p>' +
      '<section class="ti-section ti-results" data-ti-results hidden></section>' +
      '<div class="actions ti-exports" data-ti-exports hidden>' + markup.exports.map(([action, title]) =>
        '<button class="button secondary small" type="button" data-ti-action="' + action + '">' + title + '</button>').join("") +
      '</div></section></div>';

    const shell = host.firstElementChild;
    const find = (name) => shell.querySelector("[data-ti-" + name + "]");
    const form = shell.querySelector("form");
    const fieldset = form.querySelector("fieldset");
    let dataset = null;
    let loadedText = null;
    let selection = null;
    let loadedImages = null;
    let result = null;
    let sourceRevision = 0;
    let runRevision = 0;
    let pending;
    let running = false;
    let exporting = false;
    let selectedImage = 0;
    let lastExclusion = null;

    function status(message, error = false) {
      const node = find("status");
      node.textContent = message;
      node.classList.toggle("is-error", error);
    }

    function updateRunState() {
      const count = isText ? selection?.records.length : loadedImages?.length;
      fieldset.disabled = running || exporting;
      find("run").disabled = running || exporting || !count;
      if (isText) for (const name of ["encoding", "recordMode", "textColumn"]) form.elements.namedItem(name).disabled = running || exporting;
      for (const button of shell.querySelectorAll("[data-ti-action]")) button.disabled = exporting;
      for (const button of shell.querySelectorAll("[data-ti-exclude], [data-ti-undo]")) {
        button.disabled = exporting || running || button.dataset.protected === "true";
      }
    }

    function clearResult() {
      runRevision++;
      running = false;
      exporting = false;
      result = null;
      selectedImage = 0;
      find("results").hidden = true;
      find("results").replaceChildren();
      find("exports").hidden = true;
      updateRunState();
    }

    function renderTextSource() {
      selection = textRecords(loadedText, form.elements.namedItem("textColumn").value);
      const masked = form.elements.namedItem("redactContacts").checked;
      const select = form.elements.namedItem("textColumn");
      select.replaceChildren(...selection.columns.map((column) => new Option(masked ? maskContacts(column) : column, column)));
      select.value = selection.selected;
      find("column-field").hidden = !selection.columns.length;
      form.elements.namedItem("recordMode").closest("label").hidden = !loadedText.sources.some((source) => source.lines);
      find("name").textContent = masked ? maskContacts(dataset.name || "") : dataset.name || "";
      find("overview").innerHTML = textOverview(loadedText, selection, masked);
    }

    async function loadDataset() {
      const revision = ++sourceRevision;
      loadedText = selection = loadedImages = null;
      clearResult();
      find("empty").hidden = Boolean(dataset);
      find("content").hidden = !dataset;
      find("name").textContent = !isText || !form.elements.namedItem("redactContacts").checked ? dataset?.name || "" : "";
      find("overview").replaceChildren();
      if (!dataset) return;
      status("正在读取" + label + "来源…");
      if (isText) {
        const next = await loadTextSources(dataset, readFields(form, defaults));
        if (revision !== sourceRevision) return;
        loadedText = next;
        renderTextSource();
        status(selection.records.length ? "" : "当前来源没有可用记录。");
      } else {
        const candidates = (dataset.assets || []).filter((asset) => asset.type === "image");
        const entries = [];
        const errors = [];
        for (const [index, asset] of candidates.entries()) {
          const source = fileName(asset);
          try {
            const info = asset.info?.width && asset.info?.height ? asset.info : await withImage(asset, originalImage);
            if (revision !== sourceRevision) return;
            entries.push({ asset, index, source, info });
          } catch (error) {
            errors.push(source + " · " + error.message);
          }
        }
        if (revision !== sourceRevision) return;
        loadedImages = entries;
        find("overview").innerHTML = imageOverview(entries, errors);
        status(entries.length ? "" : "当前来源没有可用图像。");
      }
      updateRunState();
    }

    function setDataset(next) {
      if (next?.family && next.family !== family) next = null;
      next ||= null;
      if (sameDataset(dataset, next)) return pending;
      dataset = next;
      lastExclusion = null;
      if (isText) {
        form.elements.namedItem("textColumn").replaceChildren();
        find("column-field").hidden = true;
      }
      pending = loadDataset().catch((error) => {
        if (dataset === next) status(error.message, true);
      });
      return pending;
    }

    async function appendStopwords(file) {
      if (!file) return;
      const revision = sourceRevision;
      try {
        if (file.size > 1024 * 1024) throw new Error("停用词库文件须小于 1 MiB。");
        const { text } = decodeText(await file.arrayBuffer());
        if (revision !== sourceRevision || running || exporting) return;
        if (!text.trim()) throw new Error("这个停用词库没有内容。");
        const field = form.elements.namedItem("customStopwords");
        const combined = [field.value.trim(), text.trim()].filter(Boolean).join("\n");
        if (combined.length > field.maxLength) throw new Error("追加后的自定义词库超过 " + format(field.maxLength) + " 个字符。");
        field.value = combined;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        status("已追加停用词库。运行预处理以更新关键词和词云。");
      } catch (error) {
        if (revision === sourceRevision) status(error.message, true);
      }
    }

    function inspectKeyword(current, index) {
      const term = current.keywords.terms[index];
      if (!term) return;
      find("word").value = String(index);
      const exclude = find("exclude");
      const locked = Keywords.splitList(current.settings.protectedKeywords).includes(term.token);
      exclude.dataset.protected = String(locked);
      exclude.disabled = locked || exporting || running;
      exclude.textContent = locked ? "已设为保留词" : "加入停用词并更新";
      const context = find("context");
      const examples = current.keywords.examples.get(term.token) ?? [];
      const title = document.createElement("strong");
      title.textContent = "覆盖 " + term.documents + " / " + current.keywords.records +
        " 条记录，以下列出前 " + examples.length + " 条清洗文本节选";
      context.replaceChildren(title);
      for (const [position, offset, end] of examples) {
        const record = current.documents[position];
        const line = document.createElement("p");
        const label = document.createElement("span");
        label.textContent = record.source + " · 第 " + record.row + " 条";
        const text = current.settings.redactContacts ? record.cleaned : maskContacts(record.cleaned);
        const start = Math.max(0, offset - 46);
        const highlight = document.createElement("mark");
        highlight.textContent = shorten(text.slice(offset, end), 96);
        line.append(label, (start > 0 ? "…" : "") + text.slice(start, offset), highlight, shorten(text.slice(end), 76));
        context.append(line);
      }
    }

    async function changeStopwords(undo) {
      if (!result || running || exporting || !form.reportValidity()) return;
      const field = form.elements.namedItem("customStopwords");
      if (undo) {
        if (!lastExclusion || lastExclusion.combined !== field.value) return;
        field.value = lastExclusion.previous;
        lastExclusion = null;
      } else {
        if (find("exclude").disabled) return;
        const token = result.keywords.terms[Number(find("word").value)].token;
        const combined = [field.value, token].filter(Boolean).join("\n");
        if (combined.length > field.maxLength) {
          status("停用词库已达长度上限，请先整理自定义停用词。", true);
          return;
        }
        lastExclusion = { previous: field.value, combined, token };
        field.value = combined;
      }
      await run();
      if (result) shell.querySelector(".ti-keyword-result")?.scrollIntoView({ block: "nearest" });
    }

    function connectCloud(canvas, current) {
      const point = event => {
        const rect = canvas.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width * canvas.width;
        const y = (event.clientY - rect.top) / rect.height * canvas.height;
        return current.cloudTerms.find(t => Math.abs(x - t.x) < t.halfWidth && Math.abs(y - t.y) < t.halfHeight);
      };
      canvas.addEventListener("pointermove", event => {
        const t = point(event);
        canvas.style.cursor = t ? "pointer" : "default";
        canvas.title = t ? t.token + " · " + t.count + " 次 · 覆盖 " + t.documents + " 条" : "";
      });
      canvas.addEventListener("click", event => {
        const t = point(event);
        if (t) inspectKeyword(current, current.keywords.terms.findIndex(item => item.token === t.token));
      });
    }

    async function run() {
      if (find("run").disabled || !form.reportValidity()) return;
      clearResult();
      running = true;
      updateRunState();
      const revision = runRevision;
      const current = () => revision === runRevision;
      const settings = readFields(form, defaults);
      status("正在处理" + label + "…");
      await nextFrame();
      try {
        if (!current()) return;
        let next;
        let model = null;
        if (settings.sentimentEngine === "neural" || settings.denoise === "neural") {
          status("正在加载本地" + (isText ? "情感" : "降噪") + "模型权重…");
          if (!Inference) throw new Error("本地模型组件加载失败，请刷新页面后重试。");
          model = await Inference.load(isText ? "sentiment" : "denoise");
          if (!current()) return;
          status("正在运行" + label + "模型…");
          await nextFrame();
          if (!current()) return;
        }
        if (isText) {
          next = prepareText(selection.records, settings, model);
        } else {
          const entries = [];
          const errors = [];
          for (const [progress, assetEntry] of loadedImages.entries()) {
            if (!current()) return;
            const { asset, source, index } = assetEntry;
            status("正在处理第 " + (progress + 1) + " / " + loadedImages.length + " 张图像…");
            try {
              await withImage(asset, async (image) => {
                const original = originalImage(image);
                for (let variant = 0; variant <= settings.variants; variant++) {
                  if (!current()) break;
                  entries.push(processedImageEntry(image, original, source, index, variant, settings, model));
                  await nextFrame();
                }
              });
            } catch (error) {
              errors.push(source + " · " + error.message);
            }
          }
          if (!entries.length) throw new Error(errors[0] || "没有生成输出图像。");
          next = { entries, settings, errors, model, modelId: model?.id || null };
        }
        if (!current()) return;
        const results = find("results");
        if (isText) {
          const canvas = host.ownerDocument.createElement("canvas");
          const terms = next.keywords.terms.slice(0, settings.keywordLimit);
          next.cloudTerms = terms.length ? Keywords.drawCloud(canvas, terms, cloudOptions(next)) : [];
          results.innerHTML = textResult(next);
          if (terms.length) inspectKeyword(next, 0);
          if (lastExclusion && lastExclusion.combined === settings.customStopwords) {
            const panel = find("undo-panel");
            panel.hidden = false;
            panel.querySelector("span").textContent = "已将「" + lastExclusion.token + "」加入自定义停用词。";
          }
          if (next.cloudTerms.length) {
            canvas.setAttribute("data-ti-cloud", "");
            canvas.setAttribute("role", "img");
            canvas.setAttribute("aria-label", "过滤后的关键词词云");
            find("cloud-slot").append(canvas);
            connectCloud(canvas, next);
          }
        } else results.innerHTML = imageResult(next);
        results.hidden = false;
        result = next;
        if (isText) {
          const hasDocuments = result.documents.length > 0;
          find("exports").hidden = !hasDocuments && !result.removed.length;
          for (const action of ["text-csv", "text-save"]) {
            shell.querySelector('[data-ti-action="' + action + '"]').hidden = !hasDocuments;
          }
          shell.querySelector('[data-ti-action="text-model"]').hidden = !result.positions.length;
        } else {
          find("exports").hidden = false;
          for (const action of ["mask", "foreground"]) {
            shell.querySelector('[data-ti-action="' + action + '"]').hidden = settings.segment === "off";
          }
        }
        status(isText && !result.documents.length ? "本次没有保留记录。可下载处理包核对筛除记录。" : "处理完成。");
        onRun?.(runRecord(family, result));
        onDiagnostic?.(evidenceFor(family, dataset, result));
      } catch (error) {
        if (current()) status(error.message, true);
      } finally {
        if (current()) {
          running = false;
          updateRunState();
        }
      }
    }

    async function exportImageZip(currentResult, name, images, current) {
      const { settings, entries, errors } = currentResult;
      const channels = settings.channels === "grayscale" ? 1 : 3;
      if (entries.length * settings.width * settings.height * channels * 4 > 400 * 1024 * 1024) {
        throw new Error("本批张量超过 400 MiB。请降低输出尺寸、增强份数或分批导入。");
      }
      const files = [];
      const produced = [];
      const issues = [...errors];
      const byIndex = new Map(images.map((item) => [item.index, item.asset]));
      for (const [index, entry] of entries.entries()) {
        if (!current()) return;
        status("正在生成第 " + (index + 1) + " / " + entries.length + " 个输出…");
        try {
          const items = await imageFiles(byIndex.get(entry.index), entry, settings, null, currentResult.model);
          produced.push({
            source: entry.source, source_index: entry.index + 1, variant: entry.variantIndex, transform: entry.variant,
            input_shape: [entry.original.height, entry.original.width],
            output_shape: [entry.height, entry.width, channels], foreground_fraction: entry.foregroundFraction,
            luminance_stretch: entry.levels,
            ...(entry.enhancement ? { neural_denoise: entry.enhancement } : {}),
            paths: items.map(({ path }) => path)
          });
          files.push(...items);
        } catch (error) {
          issues.push(entry.source + " · 版本 " + entry.variantIndex + " · " + error.message);
        }
      }
      if (!current()) return;
      if (!files.length) throw new Error(issues.at(-1) || "没有可下载的结果。");
      const written = new Set(produced.map((entry) => entry.source_index + ":" + entry.variant));
      const table = imageMetricsTable({ modelId: currentResult.modelId, entries: entries.filter((entry) => written.has((entry.index + 1) + ":" + entry.variantIndex)) });
      files.push({ path: "metrics.csv", blob: csvBlob(table) });
      files.push({ path: "manifest.json", blob: jsonBlob({
        settings, ...(currentResult.modelId ? { denoise_model: currentResult.modelId } : {}),
        tensor: { layout: "HWC", dtype: "float32 little-endian", alpha_background: "white" }, images: produced, errors: issues
      }) });
      await downloadZip(name + "-图像处理.zip", files);
      return issues.length;
    }

    async function exportResult(action) {
      if (!result || exporting) return;
      const revision = runRevision;
      const current = () => revision === runRevision;
      const currentResult = result;
      const name = safeFilename(isText && result.settings.redactContacts ? maskContacts(dataset.name || "") : dataset.name);
      exporting = true;
      updateRunState();
      try {
        let issues = 0;
        if (isText) {
          const { settings, vocabulary } = currentResult;
          if (action === "text-save") await saveTable(name + " · 清洗文本", textCleanedTable(currentResult));
          else if (action === "text-csv") await download(csvBlob(textCleanedTable(currentResult)), name + "-清洗文本.csv");
          else if (action === "text-model") await download(textModelBlob(currentResult), name + "-模型输入.jsonl");
          else if (action === "text-keywords") await download(keywordCsv(currentResult), name + "-词频.csv");
          else if (action === "text-svg") {
            await download(new Blob([Keywords.cloudSvg(currentResult.cloudTerms, settings)], { type: "image/svg+xml;charset=utf-8" }), name + "-词云.svg");
          }
          else if (action === "text-cloud") {
            const blob = await canvasBlob(find("cloud"));
            if (current()) await download(blob, name + "-词云.png");
          }
          else if (action === "text-zip") {
            const sourceMessages = [...loadedText.errors, ...loadedText.notices];
            const cloud = currentResult.cloudTerms.length ? await canvasBlob(find("cloud")) : null;
            if (!current()) return;
            const { terms, excluded, examples, ...keywordStats } = currentResult.keywords;
            await downloadZip(name + "-文本处理.zip", [
              { path: "cleaned.csv", blob: csvBlob(textCleanedTable(currentResult)) },
              { path: "inputs.jsonl", blob: textModelBlob(currentResult) },
              { path: "vocabulary.json", blob: jsonBlob(vocabulary) },
              { path: "keywords.csv", blob: keywordCsv(currentResult) },
              ...(cloud ? [{ path: "wordcloud.png", blob: cloud }, { path: "wordcloud.svg",
                blob: new Blob([Keywords.cloudSvg(currentResult.cloudTerms, settings)], { type: "image/svg+xml;charset=utf-8" }) }] : []),
              ...(currentResult.removed.length ?
                [{ path: "exclusions.csv", blob: csvBlob(textExclusionTable(currentResult)) }] : []),
              { path: "manifest.json", blob: jsonBlob({
                settings: exportedSettings(settings),
                records: currentResult.documents.length, model_inputs: currentResult.positions.length,
                pad_id: 0, unknown_id: 1, removed: currentResult.removalCounts,
                keywords: { ...keywordStats, unique_terms: terms.length, matched_stopword_types: excluded.length,
                  wordcloud_terms: currentResult.cloudTerms.length, model_stop_tokens: currentResult.modelStopTokens },
                sentiment_labels: Object.fromEntries(countSentiment(currentResult)),
                ...(currentResult.modelId ? { sentiment_model: currentResult.modelId } : {}),
                ...(settings.redactContacts ? { redactions: currentResult.redactions } : {}),
                source_messages: settings.redactContacts && sourceMessages.length ?
                  ["启用掩码，已省略 " + sourceMessages.length + " 条来源读取提示的详情。"] : sourceMessages
              }) }
            ]);
          }
        } else if (action === "image-save") {
          await saveTable(name + " · 图像指标", imageMetricsTable(currentResult));
        } else if (action === "image-zip") {
          issues = await exportImageZip(currentResult, name, loadedImages, current);
        } else {
          const entry = currentResult.entries[selectedImage];
          const asset = loadedImages.find((item) => item.index === entry.index).asset;
          const [item] = await imageFiles(asset, entry, currentResult.settings, action, currentResult.model);
          if (current() && item) await download(item.blob, item.path.split("/").at(-1));
        }
        if (current()) status(issues ? "下载已生成，详情见包内 manifest.json，共 " + issues + " 条提示。" :
          action.endsWith("-save") ? "结果已存为数据表。" : "下载已生成。");
      } catch (error) {
        if (current()) status(error.message, true);
      } finally {
        if (current()) {
          exporting = false;
          updateRunState();
        }
      }
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      run();
    });
    shell.addEventListener("change", (event) => {
      const target = event.target;
      if (target.matches("[data-ti-inspect]")) {
        selectedImage = Number(target.value);
        find("comparison").innerHTML = imageComparison(result.entries[selectedImage], result.settings);
        return;
      }
      if (isText && result && target.matches("[data-ti-word]")) {
        inspectKeyword(result, Number(target.value));
        return;
      }
      if (isText && result && target.matches("[data-ti-sentiment-filter]")) {
        find("sentiment-rows").innerHTML = sentimentRows(result, target.value);
        return;
      }
      if (!dataset || running || exporting || !form.contains(target)) return;
      if (target.name === "customStopwords") lastExclusion = null;
      if (target.name === (isText ? "sentimentEngine" : "denoise")) find("model-note").hidden = target.value !== "neural";
      if (isText && target.matches("[data-ti-stopfile]")) {
        const file = target.files[0];
        target.value = "";
        appendStopwords(file);
        return;
      }
      if (isText && ["encoding", "recordMode"].includes(target.name)) {
        pending = loadDataset().catch((error) => status(error.message, true));
        return;
      }
      const changedAfterRun = Boolean(result);
      clearResult();
      if (isText && ["textColumn", "redactContacts"].includes(target.name) && loadedText) renderTextSource();
      updateRunState();
      if (changedAfterRun) status("参数已更改，请重新运行预处理。");
    });
    shell.addEventListener("click", (event) => {
      if (isText && event.target.closest("[data-ti-exclude], [data-ti-undo]")) {
        changeStopwords(Boolean(event.target.closest("[data-ti-undo]")));
        return;
      }
      const action = event.target.closest("[data-ti-action]")?.dataset.tiAction;
      if (action) exportResult(action);
    });
    return {
      setDataset,
      async reviewInput() {
        const original = dataset;
        await pending;
        if (original !== dataset) throw new Error("数据来源已变化，请重新生成。");
        if (!isText) return {};
        return { records: selection?.records ?? [], column: selection?.selected, mode: form.elements.recordMode.value,
          unreadable: (loadedText?.errors.length ?? 0) + (selection?.missingColumn.length ?? 0) };
      },
      async applyPreset(plan) {
        const original = dataset;
        await pending;
        if (original !== dataset || running || exporting || find("run").disabled) throw new Error("请等待当前任务完成并确认来源可读。");
        // Keep the user's text boundary, private dictionaries and redaction choices.
        const preserve = new Set(["encoding", "textColumn", "recordMode", "customStopwords", "protectedKeywords",
          "keywordAliases", "redactContacts"]);
        clearResult();
        for (const [name, value] of Object.entries({ ...defaults, ...plan })) {
          const input = form.elements.namedItem(name);
          if (!input || preserve.has(name)) continue;
          if (input.type === "checkbox") input.checked = value;
          else input.value = value;
        }
        find("model-note").hidden = true;
        status("");
      },
      async runPreset() {
        if (running || exporting || find("run").disabled) return false;
        await run();
        return Boolean(result);
      }
    };
  }

  if (isNode) {
    module.exports = {
      mount, loadTextSources, textRecords, prepareText, modelInput, textCleanedTable, imageVariant, processPixels, segmentPixels, encodeNpy
    };
  } else {
    root.DataBeautyTextImageWorkbench = { mount };
  }
})(globalThis);
