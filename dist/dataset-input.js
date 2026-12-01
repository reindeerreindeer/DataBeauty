(function exposeDatasetInput(root) {
  "use strict";

  const scripts = new Map();
  const maxArchiveBytes = 256 * 1024 * 1024;
  const maxArchiveFiles = 3000;
  const normalizePath = (value) => String(value || "").replaceAll("\\", "/").replace(/^\.\//, "");

  function localScript(path, globalName) {
    if (root[globalName]) return Promise.resolve(root[globalName]);
    if (scripts.has(path)) return scripts.get(path);
    const request = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = path;
      script.onload = () => root[globalName] ? resolve(root[globalName]) : reject(new Error("组件加载失败。"));
      script.onerror = () => reject(new Error("无法读取本地组件 " + path));
      document.head.append(script);
    });
    scripts.set(path, request);
    request.catch(() => scripts.delete(path));
    return request;
  }

  async function readText(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return new TextDecoder("gb18030").decode(bytes);
    }
  }

  function recordsTable(text, lines = false) {
    let unsafe = false;
    function parse(value) {
      return JSON.parse(value, (_, cell) => {
        if (typeof cell === "number" && (!Number.isFinite(cell) || (Number.isInteger(cell) && !Number.isSafeInteger(cell)))) {
          unsafe = true;
        }
        return cell;
      });
    }

    const source = text.replace(/^\uFEFF/, "");
    let records;
    if (lines) {
      records = source.split(/\r?\n/).flatMap((line, index) => {
        if (!line.trim()) return [];
        try { return [parse(line)]; }
        catch { throw new Error("第 " + (index + 1) + " 行 JSON 无效。"); }
      });
    } else {
      try { records = parse(source); }
      catch { throw new Error("JSON 格式无效。"); }
    }
    if (unsafe) throw new Error("JSON 中有超出精确范围的数值。请将长整数或标识码加引号后导入。");
    return tableFromRecords(records);
  }

  function tableFromRecords(records) {
    if (!Array.isArray(records) || !records.length ||
        records.some((record) => !record || typeof record !== "object" || Array.isArray(record))) {
      throw new Error("请选择 JSON 对象数组或每行一条对象记录的 JSONL。");
    }
    const columns = [...new Set(records.flatMap((record) => Object.keys(record)))];
    if (!columns.length) throw new Error("JSON 记录中没有字段。");
    const rows = records.map((record) => columns.map((column) => {
      const cell = Object.hasOwn(record, column) ? record[column] : null;
      return cell === null ? "" : typeof cell === "object" ? JSON.stringify(cell) : String(cell);
    }));
    return { columns, rows };
  }

  function safeArchivePath(path) {
    const normalized = normalizePath(path);
    if (!normalized || /(^\/|:|[\u0000-\u001f])/.test(normalized) ||
        normalized.split("/").some((part) => !part || part === "." || part === "..")) return "";
    return normalized;
  }

  function checkArchive(entry, counters) {
    counters.files += 1;
    counters.bytes += entry.originalSize;
    if (counters.files > maxArchiveFiles || counters.bytes > maxArchiveBytes) {
      throw new Error("压缩包超过浏览器单次展开上限（3,000 个成员或 256 MiB）。请拆分后导入。");
    }
  }

  function archiveLib() {
    return localScript("./vendor/fflate-0.8.2.js", "fflate");
  }

  async function expandZip(file) {
    const zip = await archiveLib();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const counters = { files: 0, bytes: 0 };
    const paths = new Set();
    const contents = await new Promise((resolve, reject) => {
      zip.unzip(bytes, { filter(entry) {
        checkArchive(entry, counters);
        if (entry.name.endsWith("/") || entry.name.startsWith("__MACOSX/")) return false;
        const path = safeArchivePath(entry.name);
        if (!path || paths.has(path)) throw new Error("压缩包含重复或无效的文件路径。");
        paths.add(path);
        return true;
      } }, (error, entries) => error ? reject(error) : resolve(entries));
    });
    return Object.entries(contents).map(([path, contents]) => {
      const sourcePath = safeArchivePath(path);
      return { sourcePath, file: new File([contents], sourcePath.split("/").at(-1)) };
    });
  }

  function archiveCheck(bytes, zip) {
    const counters = { files: 0, bytes: 0 };
    zip.unzipSync(new Uint8Array(bytes), { filter(entry) { checkArchive(entry, counters); return false; } });
  }

  async function readWorkbook(file) {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength > maxArchiveBytes) throw new Error("工作簿超过 256 MiB，请拆分后导入。");
    const [bookEngine, zip] = await Promise.all([localScript("./vendor/xlsx-0.20.3.min.js", "XLSX"), archiveLib()]);
    const signature = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
    if (signature[0] === 0x50 && signature[1] === 0x4b) archiveCheck(bytes, zip);
    const book = bookEngine.read(bytes, { cellDates: true, cellFormula: false, cellStyles: false });
    const sheets = book.SheetNames.flatMap((sheetName) => {
      const records = bookEngine.utils.sheet_to_json(book.Sheets[sheetName], { header: 1, defval: "", blankrows: false, raw: true });
      if (!records.length) return [];
      const [header, ...rows] = records;
      const width = records.reduce((maximum, row) => Math.max(maximum, row.length), 0);
      const used = new Set();
      const columns = Array.from({ length: width }, (_, index) => {
        const base = String(header[index] ?? "").trim() || "列 " + (index + 1);
        let name = base, suffix = 2;
        while (used.has(name)) name = base + "_" + suffix++;
        used.add(name);
        return name;
      });
      return [{ sheetName, table: { columns, rows: rows.map((row) => columns.map((_, index) => {
        const value = row[index];
        if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
        if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
          throw new Error("工作表「" + sheetName + "」有长整数。请在源文件中按文本保存标识码。");
        }
        return value ?? "";
      })) } }];
    });
    if (!sheets.length) throw new Error("工作簿中没有可用的工作表。");
    return sheets;
  }

  async function makeZip(items) {
    const entries = Object.create(null);
    const parts = await Promise.all(items.map(async ({ path, blob }, index) => {
      const normalized = safeArchivePath(path) || "文件-" + (index + 1);
      return [normalized, new Uint8Array(await blob.arrayBuffer())];
    }));
    for (const [path, bytes] of parts) {
      let distinct = path;
      let serial = 2;
      while (Object.hasOwn(entries, distinct)) distinct = serial++ + "-" + path;
      entries[distinct] = bytes;
    }
    const zip = await archiveLib();
    return new Promise((resolve, reject) => {
      zip.zip(entries, { level: 3 }, (error, data) => error ? reject(error) : resolve(new Blob([data], { type: "application/zip" })));
    });
  }

  root.DataBeautyDatasetInput = { localScript, normalizePath, readText, recordsTable, tableFromRecords, expandZip, readWorkbook, makeZip };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyDatasetInput;
})(globalThis);
