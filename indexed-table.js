(function exposeIndexedTables(root) {
  "use strict";

  // Everything used by the worker lives in this factory so the same static script
  // can start a local Blob worker from either HTTPS or a double-clicked index.html.
  function createEngine() {
    const maxChunk = 1024 * 1024;
    const maxRecord = 4 * 1024 * 1024;
    const maxColumns = 4096;
    const maxCheckpoints = 32768;
    const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
    const iso = /^(\d{4}-\d{2}-(\d{2}))(?:[Tt ](\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?)?$/;

    function number(value) {
      const text = String(value ?? "").trim();
      if (!decimal.test(text)) return null;
      const numeric = Number(text);
      return Number.isFinite(numeric) ? numeric : null;
    }

    function date(value) {
      if (typeof value !== "string") return null;
      const text = value.trim();
      if (text[4] !== "-" || text[7] !== "-") return null;
      const match = iso.exec(text);
      if (!match) return null;
      const [, day, dayNumber, clock = "00:00", second = "00", fraction = "", zone = "Z"] = match;
      if (new Date(day + "T00:00:00Z").getUTCDate() !== Number(dayNumber)) return null;
      const milliseconds = Date.parse(day + "T" + clock + ":" + second + fraction + zone.toUpperCase());
      return Number.isFinite(milliseconds) ? milliseconds : null;
    }

    function nextMean(previous, value, count) {
      if (count === 1) return value;
      const difference = value - previous;
      return Number.isFinite(difference) ? previous + difference / count :
        (previous * ((count - 1) / count)) + value / count;
    }

    function detectSeparator(header) {
      let quoted = false;
      for (const character of header) {
        if (character === '"') quoted = !quoted;
        if (!quoted && character === "\t") return "\t";
      }
      return ",";
    }

    function cells(text, separator) {
      if (!text.includes('"')) {
        const fields = text.split(separator, maxColumns + 1);
        if (fields.length > maxColumns) throw new Error("单条记录超过 4,096 列。");
        return fields;
      }
      const result = [];
      let field = "", state = "start";
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (state === "quoted") {
          if (c !== '"') field += c;
          else if (text[i + 1] === '"') { field += '"'; i++; }
          else state = "closed";
        } else if (c === separator) {
          result.push(field);
          if (result.length >= maxColumns) throw new Error("单条记录超过 4,096 列。");
          field = ""; state = "start";
        } else if (state === "closed") {
          if (c !== " " && c !== "\t") throw new Error("引号后应是分隔符或换行。");
        } else if (state === "start" && c === '"') state = "quoted";
        else { field += c; state = "plain"; }
      }
      if (state === "quoted") throw new Error("记录包含未闭合的引号。");
      result.push(field);
      return result;
    }

    function distinct(names) {
      const originals = names.map(name => name.trim());
      const reserved = new Set(originals), used = new Set();
      return originals.map((name, i) => {
        const base = name || "列" + (i + 1);
        let candidate = base, suffix = 2;
        if (used.has(candidate) || (!name && reserved.has(candidate))) {
          do { candidate = base + "_" + suffix++; } while (reserved.has(candidate) || used.has(candidate));
        }
        used.add(candidate);
        return candidate;
      });
    }

    function jsonRecord(text, line) {
      let object, unsafe = false;
      try {
        object = JSON.parse(text, (_, value) => {
          if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) unsafe = true;
          return value;
        });
      } catch { throw new Error("第 " + line + " 行 JSON 无效。"); }
      if (unsafe) throw new Error("第 " + line + " 行包含超出精确范围的数值，请给长整数或标识码加引号。");
      if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error("第 " + line + " 行需要一个 JSON 对象。");
      return object;
    }

    function stringCell(value) {
      return value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    }

    async function encodingOf(file) {
      const bytes = new Uint8Array(await file.slice(0, 3).arrayBuffer());
      if (bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: "utf-16le", bom: 2 };
      if (bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: "utf-16be", bom: 2 };
      const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
      return { encoding: "utf-8", bom };
    }

    // Locate record boundaries in original bytes, including embedded newlines in
    // quoted CSV. UTF-16 is scanned by code unit, so offsets always address File.slice().
    async function scan(file, layout, start, accept, progress, chunkBytes = maxChunk) {
      const { encoding, format } = layout;
      const utf16 = encoding.startsWith("utf-16"), unit = utf16 ? 2 : 1;
      const little = encoding === "utf-16le";
      const size = Math.max(unit, Math.min(maxChunk, Math.floor(chunkBytes / unit) * unit));
      const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
      let recordStart = start, parts = [], quoted = false, closed = false, fieldStart = true, afterCR = false;

      function deliver(tail, end) {
        const length = end - recordStart;
        if (length > maxRecord) throw new Error("单条记录超过 4 MiB，请拆分该条记录。");
        let bytes = tail;
        if (parts.length) {
          bytes = new Uint8Array(length);
          let filled = 0;
          for (const part of parts) { bytes.set(part, filled); filled += part.length; }
          bytes.set(tail, filled);
          parts = [];
        }
        let text;
        try { text = decoder.decode(bytes); }
        catch {
          const error = new Error("文件编码无效，请使用 UTF-8、带 BOM 的 UTF-16 或 GB18030。");
          error.code = "ENCODING";
          throw error;
        }
        return accept(text, recordStart);
      }

      for (let offset = start; offset < file.size; offset += size) {
        const end = Math.min(file.size, offset + size);
        const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        let partStart = 0;
        for (let i = 0; i < bytes.length; i += unit) {
          const c = !utf16 ? bytes[i] : little ? bytes[i] | bytes[i + 1] << 8 : bytes[i] << 8 | bytes[i + 1];
          if (afterCR) {
            afterCR = false;
            if (c === 10) { partStart = i + unit; recordStart = offset + partStart; continue; }
          }
          if (format !== "jsonl") {
            if (quoted) { if (c === 34) { quoted = false; closed = true; } continue; }
            if (closed && c === 34) { quoted = true; closed = false; continue; }
            if (c === 34 && fieldStart) { quoted = true; fieldStart = false; continue; }
            if (c !== 10 && c !== 13) {
              const separator = layout.separator;
              fieldStart = separator ? c === separator.charCodeAt(0) : c === 44 || c === 9;
              if (fieldStart) closed = false;
              continue;
            }
          }
          if (c !== 10 && c !== 13) continue;
          if (deliver(bytes.subarray(partStart, i), offset + i) === false) return;
          afterCR = c === 13;
          closed = false; fieldStart = true;
          partStart = i + unit; recordStart = offset + partStart;
        }
        if (end - recordStart > maxRecord) throw new Error("单条记录超过 4 MiB，请拆分该条记录。");
        if (partStart < bytes.length) parts.push(bytes.subarray(partStart));
        progress?.(end);
      }
      if (recordStart < file.size) deliver(new Uint8Array(0), file.size);
    }

    function profile(name) {
      return { name, present: 0, numericCount: 0, min: null, max: null, mean: null,
        dateCount: 0, dateMin: null, dateMax: null };
    }

    function observe(field, value) {
      const text = stringCell(value).trim();
      if (!text) return;
      field.present++;
      const numeric = number(text);
      if (numeric !== null) {
        field.numericCount++;
        field.min = field.min === null ? numeric : Math.min(numeric, field.min);
        field.max = field.max === null ? numeric : Math.max(numeric, field.max);
        field.mean = nextMean(field.mean, numeric, field.numericCount);
      } else {
        const time = date(text);
        if (time === null) return;
        field.dateCount++;
        field.dateMin = field.dateMin === null ? time : Math.min(time, field.dateMin);
        field.dateMax = field.dateMax === null ? time : Math.max(time, field.dateMax);
      }
    }

    async function buildIndex({ file, name, chunkBytes }, encoding, progress) {
      const format = /\.(?:jsonl|ndjson)$/i.test(name) ? "jsonl" : /\.tsv$/i.test(name) ? "tsv" : "csv";
      const layout = { ...encoding, format, separator: format === "tsv" ? "\t" : null };
      const fields = [], fieldMap = new Map();
      let offsets = [], stride = 1024, rowCount = 0, line = 0, schemaLength = 0;
      function addField(name) {
        schemaLength += name.length;
        if (fields.length >= maxColumns || schemaLength > 1024 * 1024) throw new Error("字段超出索引上限（4,096 列或合计 1 Mi 个列名字符）。");
        const field = profile(name);
        fields.push(field); fieldMap.set(name, field);
        return field;
      }
      await scan(file, layout, layout.bom, (text, offset) => {
        line++;
        if (format === "jsonl") {
          if (!text.trim()) return;
          const object = jsonRecord(text, line);
          for (const [key, value] of Object.entries(object)) observe(fieldMap.get(key) || addField(key), value);
        } else {
          if (!text && fields.length !== 1) return;
          if (!fields.length) {
            layout.separator ||= detectSeparator(text);
            for (const name of distinct(cells(text, layout.separator))) addField(name);
            return;
          }
          const row = cells(text, layout.separator);
          if (row.length > fields.length) throw new Error("第 " + (rowCount + 1) + " 条数据的列比表头多，请检查分隔符和引号。");
          for (let i = 0; i < row.length; i++) observe(fields[i], row[i]);
        }
        if (rowCount % stride === 0) {
          if (offsets.length >= maxCheckpoints) {
            offsets = offsets.filter((_, index) => index % 2 === 0);
            stride *= 2;
          }
          if (rowCount % stride === 0) offsets.push(offset);
        }
        rowCount++;
      }, bytes => progress?.({ bytes, totalBytes: file.size, rows: rowCount }), chunkBytes);
      if (!fields.length) throw new Error(format === "jsonl" ? "JSONL 中没有可用字段。" : "文件为空，需要一行列名。");
      const columns = fields.map(({ present, ...field }) => ({ ...field, missing: rowCount - present }));
      const missingCells = columns.reduce((sum, col) => sum + col.missing, 0);
      return { layout, offsets: Float64Array.from(offsets), summary: { format, encoding: layout.encoding, bytes: file.size,
        rowCount, columnCount: columns.length, columns, missingCells, stride, checkpointCount: offsets.length } };
    }

    async function index(input, progress) {
      const layout = await encodingOf(input.file);
      try { return await buildIndex(input, layout, progress); }
      catch (error) {
        if (error.code !== "ENCODING" || layout.encoding !== "utf-8" || layout.bom) throw error;
        return buildIndex(input, { encoding: "gb18030", bom: 0 }, progress);
      }
    }

    async function visit({ file, index, chunkBytes }, start, accept, progress) {
      const { layout, offsets, summary } = index;
      if (start >= summary.rowCount) return;
      const checkpoint = Math.floor(start / summary.stride);
      let rowNumber = checkpoint * summary.stride;
      const names = summary.columns.map(col => col.name);
      await scan(file, layout, offsets[checkpoint], text => {
        if (layout.format === "jsonl" ? !text.trim() : !text && names.length !== 1) return;
        const position = rowNumber++;
        if (position < start) return;
        if (layout.format === "jsonl") {
          const object = jsonRecord(text, position + 1);
          return accept(i => Object.hasOwn(object, names[i]) ? stringCell(object[names[i]]) : "", position);
        }
        const row = cells(text, layout.separator);
        return accept(i => row[i] ?? "", position);
      }, bytes => progress?.({ bytes, totalBytes: file.size, rows: rowNumber }), chunkBytes);
    }

    async function page(input) {
      const { start = 0, limit = 20, firstColumn = 0, index } = input;
      const width = input.width ?? index.summary.columnCount;
      if (![start, limit, firstColumn, width].every(Number.isSafeInteger) || start < 0 || limit < 1 || limit > 100 ||
          firstColumn < 0 || firstColumn >= index.summary.columnCount || width < 1) throw new Error("请求的行列范围无效。");
      const columns = index.summary.columns.slice(firstColumn, firstColumn + width).map(col => col.name);
      const rows = [];
      let characters = 0;
      await visit(input, start, cell => {
        const row = columns.map((_, i) => cell(firstColumn + i));
        const length = row.reduce((sum, item) => sum + item.length + 1, 0);
        if (rows.length && characters + length > 256 * 1024) return false;
        rows.push(row); characters += length;
        return rows.length < limit && characters < 256 * 1024;
      });
      return { start, columns, rows };
    }

    function bucketPosition(edges, value) {
      let left = 0, right = edges.length - 2;
      while (left < right) {
        const mid = Math.ceil((left + right) / 2);
        if (value < edges[mid]) right = mid - 1;
        else left = mid;
      }
      return left;
    }

    async function bins(input, progress) {
      const { settings, index } = input;
      const { axis, kind, count, measure = -1 } = settings;
      const selected = index.summary.columns[axis];
      if (!Number.isInteger(axis) || !selected || !["number", "date", "seconds", "milliseconds"].includes(kind) ||
          !Number.isInteger(count) || count < 1 || count > 128 || !Number.isInteger(measure) ||
          measure < -1 || measure >= index.summary.columnCount) throw new Error("请选择有效字段及 1 至 128 个分桶。");
      const normalize = kind === "milliseconds" ? value => value / 1000 : value => value;
      const rawMin = kind === "date" ? selected.dateMin : selected.min;
      const rawMax = kind === "date" ? selected.dateMax : selected.max;
      if (rawMin === null) throw new Error("该字段没有所选轴类型的有效值。");
      const min = normalize(rawMin), max = normalize(rawMax), edges = [min];
      for (let i = 1; i < count && min < max; i++) {
        const fraction = i / count;
        const edge = Number.isFinite(max - min) ? min + (max - min) * fraction : min * (1 - fraction) + max * fraction;
        if (edge > edges.at(-1) && edge < max) edges.push(edge);
      }
      edges.push(max);
      const buckets = edges.slice(1).map((high, i) => ({ low: edges[i], high, rows: 0,
        valid: 0, min: null, max: null, mean: null }));
      let included = 0;
      await visit(input, 0, cell => {
        const x = kind === "date" ? date(cell(axis)) : number(cell(axis));
        if (x === null) return;
        const bucket = buckets[bucketPosition(edges, normalize(x))];
        bucket.rows++; included++;
        if (measure < 0) return;
        const value = number(cell(measure));
        if (value === null) return;
        bucket.valid++;
        bucket.min = bucket.min === null ? value : Math.min(value, bucket.min);
        bucket.max = bucket.max === null ? value : Math.max(value, bucket.max);
        bucket.mean = nextMean(bucket.mean, value, bucket.valid);
      }, progress);
      return { settings: { axis, kind, count, measure }, axisName: selected.name,
        measureName: measure < 0 ? null : index.summary.columns[measure].name,
        included, excluded: index.summary.rowCount - included, buckets };
    }
    return { index, page, bins };
  }

  function workerMain(engine) {
    self.onmessage = async ({ data }) => {
      let last = -Infinity;
      function progress(value) {
        const now = performance.now();
        if (now - last < 100 && value.bytes !== value.totalBytes) return;
        last = now;
        self.postMessage({ progress: value });
      }
      try { self.postMessage({ result: await engine[data.method](data.input, progress) }); }
      catch (error) { self.postMessage({ error: error.message }); }
    };
  }

  const workerSource = "(" + workerMain.toString() + ")((" + createEngine.toString() + ")())";
  const cancelError = () => new DOMException("任务已取消。", "AbortError");
  function callWorker(method, input, { signal, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(cancelError()); return; }
      let worker, url;
      function finish(fn, value) {
        signal?.removeEventListener("abort", abort);
        worker?.terminate();
        if (url) URL.revokeObjectURL(url);
        fn(value);
      }
      const abort = () => finish(reject, cancelError());
      try {
        url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
        worker = new Worker(url);
        worker.onerror = () => finish(reject, new Error("浏览器无法运行本地后台线程，请使用允许 Blob Worker 的现代浏览器或站点。"));
        worker.onmessageerror = () => finish(reject, new Error("无法接收后台任务结果。"));
        worker.onmessage = ({ data }) => {
          if (data.progress) onProgress?.(data.progress);
          else if (data.error) finish(reject, new Error(data.error));
          else finish(resolve, data.result);
        };
        signal?.addEventListener("abort", abort, { once: true });
        worker.postMessage({ method, input });
      } catch (error) { finish(reject, error); }
    });
  }

  function shouldIndex(file) {
    return file.size >= 1000000 && /\.(?:csv|tsv|jsonl|ndjson)$/i.test(file.name);
  }

  async function open(file, options) {
    const index = await callWorker("index", { file, name: file.name }, options);
    const jobs = new Set();
    let closed = false;
    async function run(method, args, { signal, onProgress } = {}) {
      if (closed || signal?.aborted) throw cancelError();
      const job = new AbortController();
      const abort = () => job.abort();
      signal?.addEventListener("abort", abort, { once: true });
      jobs.add(job);
      try { return await callWorker(method, { file, index, ...args }, { signal: job.signal, onProgress }); }
      finally { jobs.delete(job); signal?.removeEventListener("abort", abort); }
    }
    return {
      summary: index.summary, lastBins: null,
      page(start, limit, options = {}) {
        const { firstColumn, width, ...job } = options;
        return run("page", { start, limit, firstColumn, width }, job);
      },
      bins(settings, options) { return run("bins", { settings }, options); },
      close() { closed = true; for (const job of jobs) job.abort(); }
    };
  }

  function binTable(bins) {
    const time = bins.settings.kind === "date";
    const seconds = ["seconds", "milliseconds"].includes(bins.settings.kind);
    const bound = n => time ? new Date(n).toISOString() : n;
    const unit = time ? "（UTC）" : seconds ? "（秒）" : "";
    const headers = ["区间下限" + unit, "区间上限" + unit, "记录数"];
    if (bins.measureName !== null) headers.push("有效数值数", "最小值", "最大值", "均值");
    return { caption: bins.axisName + " · 全量等宽分桶" + (bins.measureName !== null ? " · 汇总 " + bins.measureName : ""),
      headers, rows: bins.buckets.map(b => {
        const row = [bound(b.low), bound(b.high), b.rows];
        if (bins.measureName !== null) row.push(b.valid, b.min, b.max, b.mean);
        return row;
      }) };
  }

  function evidence(asset) {
    const { summary, lastBins } = asset.indexed;
    const tables = [{ caption: "全量字段画像", headers: ["字段", "缺失数", "有效数值数", "最小值", "最大值", "均值", "ISO 时间数", "最早时间（UTC）", "最晚时间（UTC）"],
      rows: summary.columns.map(c => [c.name, c.missing, c.numericCount, c.min, c.max, c.mean, c.dateCount,
        c.dateMin === null ? null : new Date(c.dateMin).toISOString(), c.dateMax === null ? null : new Date(c.dateMax).toISOString()]) }];
    const findings = ["完整文件共 " + summary.rowCount.toLocaleString("zh-CN") + " 条记录、" + summary.columnCount +
      " 个字段，缺失 " + summary.missingCells.toLocaleString("zh-CN") + " 个单元格。缺失包括空白、JSON null 或缺少字段。"];
    if (lastBins) {
      tables.push(binTable(lastBins));
      findings.push("分桶纳入 " + lastBins.included.toLocaleString("zh-CN") + " 行，排除轴值缺失或无法转换的 " +
        lastBins.excluded.toLocaleString("zh-CN") + " 行。区间左闭右开，末桶含上限。");
    }
    return { title: asset.name + " · 全量索引诊断", findings, suggestions: [], tables, plots: [] };
  }

  root.DataBeautyIndexedTable = { createEngine, shouldIndex, open, evidence, binTable };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyIndexedTable;
})(globalThis);
