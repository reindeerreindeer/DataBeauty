(function exposeCorpusQuality(global) {
  "use strict";

  const textFields = ["text", "content"];
  const idFields = ["id", "sample_id", "sampleId"];
  const domainFields = ["_source_domain", "source_domain", "domain"];
  const pathFields = ["_source_path", "source_path", "sub_path"];
  const domainsInAttachments = new Set([
    "arxiv", "github", "stackexchange", "wikipedia", "book", "commoncrawl", "c4",
    "wikipedia_en", "gutenberg_pg_19", "pile_cc", "dm_mathematics", "freelaw", "nih_exporter",
    "pubmed_central", "philpapers", "enron_emails", "ubuntu_irc", "europarl", "hackernews",
    "pubmed_abstracts", "uspto_backgrounds",
  ]);
  const signalName = /^(dsir_\w+|rps_\w+|modernbert_\w+|fluency_en|ad_en|qurater|fineweb_edu)(?:\[(0|[1-9]\d*)\])?$/;
  const lengthBuckets = [
    [100, "0–99"], [500, "100–499"], [1000, "500–999"], [5000, "1,000–4,999"],
    [20000, "5,000–19,999"], [100000, "20,000–99,999"], [Infinity, "≥100,000"],
  ];
  const surrogatePairs = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;
  const excerptLimit = 240;

  function domainFromFilename(path) {
    const stem = path.trim().split(/[\\/]/).pop().toLowerCase().replace(/\.(?:jsonl?|ndjson)(?:\.xz)?$/, "");
    const domain = stem.match(/^([a-z0-9_]+?)(?:_part-[a-z0-9_-]+|-\d+-\d+)$/)?.[1] ?? stem;
    return domainsInAttachments.has(domain) ? domain : null;
  }

  function getDomain(record, fileDomain) {
    for (const field of domainFields) {
      const value = record[field];
      if (typeof value === "string" && value.trim()) return { domain: value.trim(), source: "metadata" };
    }
    for (const field of pathFields) {
      const path = record[field];
      if (typeof path !== "string" || !path.trim()) continue;
      const directory = path.toLowerCase().split(/[\\/]/).slice(0, -1).reverse()
        .find((part) => domainsInAttachments.has(part));
      const domain = domainFromFilename(path) ?? directory;
      if (domain) return { domain, source: "path" };
    }
    if (fileDomain) return { domain: fileDomain, source: "filename" };
    return { domain: "unknown", source: "unknown" };
  }

  function getText(record) {
    for (const field of textFields) {
      if (typeof record[field] === "string") return record[field];
    }
    return null;
  }

  function countCharacters(text) {
    let length = text.length;
    for (const _pair of text.matchAll(surrogatePairs)) length--;
    return length;
  }

  function excerpt(text) {
    if (text === null) return "";
    if (text.length <= excerptLimit) return text;
    const prefix = text.slice(0, excerptLimit - 1).replace(/[\uD800-\uDBFF]$/, "");
    return prefix + "…";
  }

  function* signalValues(record) {
    for (const field of Object.keys(record)) {
      const match = field.match(signalName);
      if (!match) continue;
      const value = record[field];
      if (Number.isFinite(value)) {
        yield [field, value];
      } else if (match[2] === undefined && Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
          if (!Number.isFinite(value[index])) continue;
          const component = `${field}[${index}]`;
          if (!Object.hasOwn(record, component)) yield [component, value[index]];
        }
      }
    }
  }

  function addSignal(stats, field, value) {
    const summary = stats.get(field);
    if (!summary) {
      stats.set(field, { field, count: 1, mean: value, min: value, max: value });
      return;
    }
    summary.count++;
    const difference = value - summary.mean;
    summary.mean = Number.isFinite(difference)
      ? summary.mean + difference / summary.count
      : summary.mean * (1 - 1 / summary.count) + value / summary.count;
    summary.min = Math.min(summary.min, value);
    summary.max = Math.max(summary.max, value);
  }

  function orderSignals(signals) {
    return [...signals.values()].sort((left, right) => left.field.localeCompare(right.field, "en", { numeric: true }));
  }

  async function profile(entries, { keepRecords = false, sampleSize = 32, sourceName = "" } = {}) {
    const fileDomain = domainFromFilename(sourceName);
    const domainSources = { metadata: 0, path: 0, filename: 0, unknown: 0 };
    const domains = new Map();
    const signals = new Map();
    const lengthBins = lengthBuckets.map(([, label]) => ({ label, count: 0 }));
    const preview = [];
    const records = keepRecords ? [] : null;
    const previewLimit = Number.isFinite(sampleSize) ? Math.max(0, Math.floor(sampleSize)) : 32;
    let rows = 0;
    let textRows = 0;

    for await (const { record, line } of entries) {
      rows++;
      const { domain, source } = getDomain(record, fileDomain);
      domainSources[source]++;
      let group = domains.get(domain);
      if (!group) {
        group = { domain, rows: 0, textRows: 0, totalChars: 0, maxChars: null, signals: new Map() };
        domains.set(domain, group);
      }
      group.rows++;

      const text = getText(record);
      const length = text === null ? null : countCharacters(text);
      if (length !== null) {
        textRows++;
        group.textRows++;
        group.totalChars += length;
        group.maxChars = Math.max(group.maxChars ?? 0, length);
        lengthBins[lengthBuckets.findIndex(([upper]) => length < upper)].count++;
      }

      for (const [field, value] of signalValues(record)) {
        addSignal(signals, field, value);
        addSignal(group.signals, field, value);
      }
      if (preview.length < previewLimit) preview.push({ line, domain, domainSource: source, length, excerpt: excerpt(text) });
      if (records) records.push(record);
    }

    const groups = [...domains.values()].sort((left, right) => left.domain.localeCompare(right.domain, "en"));
    return {
      rows,
      textRows,
      domains: groups.map((group) => ({
        domain: group.domain,
        rows: group.rows,
        textRows: group.textRows,
        meanChars: group.textRows ? group.totalChars / group.textRows : null,
        maxChars: group.maxChars,
      })),
      signals: orderSignals(signals),
      domainSignals: groups.flatMap(({ domain, signals: groupSignals }) =>
        orderSignals(groupSignals).map((summary) => ({ domain, ...summary }))),
      lengthBins,
      preview,
      records,
      domainSources,
    };
  }

  function threshold(value, label, length) {
    if (value == null || (typeof value === "string" && !value.trim())) return null;
    const number = typeof value === "string" ? Number(value) : value;
    if (!Number.isFinite(number) || (length && (!Number.isInteger(number) || number < 0))) {
      throw new RangeError(`${label}须为${length ? "非负整数" : "有限数值"}。`);
    }
    return number;
  }

  function thresholds(min, max, label, length = false) {
    const lower = threshold(min, label + "下限", length);
    const upper = threshold(max, label + "上限", length);
    if (lower !== null && upper !== null && lower > upper) throw new RangeError(`${label}下限不能大于上限。`);
    return lower === null && upper === null ? null : [lower ?? -Infinity, upper ?? Infinity];
  }

  function withinBounds(value, [lower, upper]) {
    return Number.isFinite(value) && value >= lower && value <= upper;
  }

  function getSignal(record, field, [, base, component]) {
    if (component === undefined || Object.hasOwn(record, field)) return record[field];
    const values = record[base];
    return Array.isArray(values) ? values[Number(component)] : undefined;
  }

  function sampleId(record) {
    for (const field of idFields) {
      const value = record[field];
      if ((typeof value === "string" && value.trim()) || Number.isSafeInteger(value)) return value;
    }
    return null;
  }

  function textFingerprint(text) {
    // FNV-1a 64-bit over UTF-16LE code units, using two 32-bit limbs for the hash.
    let high = 0xcbf29ce4;
    let low = 0x84222325;
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      for (let shift = 0; shift < 16; shift += 8) {
        low = (low ^ ((code >>> shift) & 0xff)) >>> 0;
        // FNV prime 0x100000001b3 = 0x100 * 2^32 + 0x1b3.
        const lowProduct = low * 0x1b3;
        high = (Math.imul(high, 0x1b3) + Math.imul(low, 0x100) + Math.floor(lowProduct / 0x100000000)) >>> 0;
        low = lowProduct >>> 0;
      }
    }
    return `${text.length}:${high}:${low}`;
  }

  async function compareThresholds(entries, { sourceName = "", field, levels, direction = "above" } = {}) {
    const match = typeof field === "string" && field.match(signalName);
    if (!match) throw new Error("请选择质量信号及其分量。");
    if (!Array.isArray(levels) || !levels.length || levels.length > 6 || !levels.every(Number.isFinite) ||
        !["above", "below"].includes(direction)) throw new Error("请输入 1 至 6 个有限阈值，并选择保留方向。");
    const cutoffs = [...new Set(levels)].sort((a, b) => a - b);
    const scenarios = [null, ...cutoffs].map((cutoff) => ({ cutoff, kept: 0, textRows: 0, tokens: 0, duplicate: 0 }));
    const groups = new Map();
    const seen = new Map();
    const source = domainFromFilename(sourceName);
    let rows = 0, valid = 0;
    for await (const { record } of entries) {
      rows++;
      const { domain } = getDomain(record, source);
      if (!groups.has(domain)) groups.set(domain, { domain, total: 0, valid: 0, kept: Array(scenarios.length).fill(0) });
      const group = groups.get(domain);
      group.total++;
      const value = getSignal(record, field, match);
      if (Number.isFinite(value)) { group.valid++; valid++; }
      const text = getText(record);
      let tokens = 0;
      if (text) for (const _token of text.matchAll(/\p{Script=Han}|[^\s\p{Script=Han}]+/gu)) tokens++;
      const key = tokens ? textFingerprint(text) : null;
      const prior = seen.get(key) || 0;
      let current = prior;
      scenarios.forEach((scenario, index) => {
        if (index && !(Number.isFinite(value) && (direction === "above" ? value >= scenario.cutoff : value <= scenario.cutoff))) return;
        group.kept[index]++;
        scenario.kept++;
        if (!tokens) return;
        scenario.textRows++;
        scenario.tokens += tokens;
        const bit = 1 << index;
        if (prior & bit) scenario.duplicate++;
        current |= bit;
      });
      if (key) seen.set(key, current);
    }
    return { rows, valid, field, direction, scenarios, domains: [...groups.values()].sort((a, b) => a.domain.localeCompare(b.domain, "en")) };
  }

  function flattenSignals(record) {
    for (const field of Object.keys(record)) {
      const match = field.match(signalName);
      const value = record[field];
      if (!match || match[2] !== undefined || !Array.isArray(value)) continue;
      value.forEach((component, index) => {
        const key = `${field}[${index}]`;
        if (!Object.hasOwn(record, key)) record[key] = component;
      });
      delete record[field];
    }
  }

  async function* preprocess(entries, {
    sourceName = "", domains = [], minChars, maxChars, signalField = "", minSignal, maxSignal,
    normalize = false, flatten = false, metadataOnly = false, dedupe = false,
  } = {}, stats = {}) {
    const fileDomain = domainFromFilename(sourceName);
    const selectedDomains = new Set(domains);
    const lengthBounds = thresholds(minChars, maxChars, "文本长度", true);
    const signalBounds = thresholds(minSignal, maxSignal, "信号值");
    const selectedSignal = signalField.match(signalName);
    if (signalBounds && !selectedSignal) throw new Error("设定质量信号阈值时请选择有效信号字段。");
    const seen = dedupe ? new Set() : null;
    Object.assign(stats, { seen: 0, kept: 0, rejected: 0, duplicates: 0 });

    for await (const { record } of entries) {
      stats.seen++;
      if ((selectedDomains.size && !selectedDomains.has(getDomain(record, fileDomain).domain)) ||
          (signalBounds && !withinBounds(getSignal(record, signalField, selectedSignal), signalBounds))) {
        stats.rejected++;
        continue;
      }

      const output = normalize || flatten || metadataOnly ? { ...record } : record;
      if (normalize) {
        for (const field of textFields) {
          if (typeof output[field] === "string") output[field] = output[field].normalize("NFC").replace(/\r\n?/g, "\n").trim();
        }
      }
      const text = lengthBounds || dedupe ? getText(output) : null;
      if (lengthBounds && (text === null || !withinBounds(countCharacters(text), lengthBounds))) {
        stats.rejected++;
        continue;
      }

      if (seen) {
        const id = sampleId(record);
        const key = id !== null ? `id:${typeof id}:${id}` : text !== null ? `text:${textFingerprint(text)}` : null;
        if (key !== null && seen.has(key)) {
          stats.duplicates++;
          continue;
        }
        if (key !== null) seen.add(key);
      }

      if (metadataOnly) for (const field of textFields) delete output[field];
      if (flatten) flattenSignals(output);
      stats.kept++;
      yield output;
    }
  }

  const api = { profile, preprocess, compareThresholds };
  if (typeof module === "object" && module.exports) module.exports = api;
  else global.DataBeautyCorpusQuality = api;
})(globalThis);
