(function exposeJsonlStream(root) {
  "use strict";

  const chunkBytes = 256 * 1024;
  const metadataChunkBytes = 64 * 1024;
  const maxLineMiB = 16;
  const maxLineBytes = maxLineMiB * 1024 * 1024;
  const xzMagic = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
  const layouts = new WeakMap();

  const isXz = (name) => /\.(?:jsonl|ndjson)\.xz$/i.test(name);
  const isJsonl = (name) => /\.(?:jsonl|ndjson)(?:\.xz)?$/i.test(name);
  const invalidXz = () => new Error("XZ 文件已损坏、被截断，或格式无效。");
  const uint32 = (bytes, offset) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);

  function checkAbort(signal) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("已取消读取。", "AbortError");
  }

  async function readBytes(file, start, end, signal) {
    checkAbort(signal);
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    checkAbort(signal);
    if (bytes.byteLength !== end - start) throw new Error("本地文件读取不完整。");
    return bytes;
  }

  const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
    let value = initial;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
  });

  function updateCrc32(bytes, crc = 0xffffffff) {
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    return crc;
  }

  function checkCrc32(crc, expected) {
    if (((crc ^ 0xffffffff) >>> 0) !== expected) throw invalidXz();
  }

  // XZ file format sections 2 and 4: walk footers and indexes backwards to
  // locate independent streams without loading any compressed block data.
  async function readFooter(file, end, signal) {
    while (end >= 32) {
      const footer = await readBytes(file, end - 12, end, signal);
      if (footer[10] === 0x59 && footer[11] === 0x5a) {
        checkCrc32(updateCrc32(footer.subarray(4, 10)), uint32(footer, 0));
        return { end, footer };
      }
      if (uint32(footer, 8) !== 0) throw invalidXz();
      const start = Math.max(0, end - metadataChunkBytes);
      const padding = await readBytes(file, start, end, signal);
      const words = new Uint32Array(padding.buffer);
      let last = words.length;
      while (last > 0 && words[last - 1] === 0) last--;
      end = start + last * 4;
    }
    throw invalidXz();
  }

  async function readIndex(file, start, end, signal) {
    const crcStart = end - 4;
    let crc = 0xffffffff;
    let stage = "indicator", remaining = 0, value = 0, factor = 1, padding = 0;
    let blocksBytes = 0, expandedBytes = 0;

    for (let offset = start; offset < crcStart;) {
      const next = Math.min(offset + metadataChunkBytes, crcStart);
      const bytes = await readBytes(file, offset, next, signal);
      crc = updateCrc32(bytes, crc);
      for (const byte of bytes) {
        if (stage === "indicator") {
          if (byte !== 0) throw invalidXz();
          stage = "count";
          continue;
        }
        if (stage === "padding") {
          if (byte !== 0 || ++padding > 3) throw invalidXz();
          continue;
        }

        value += (byte & 0x7f) * factor;
        if (!Number.isSafeInteger(value)) throw invalidXz();
        if (byte & 0x80) {
          factor *= 128;
          if (!Number.isSafeInteger(factor)) throw invalidXz();
          continue;
        }
        if (byte === 0 && factor !== 1) throw invalidXz();

        if (stage === "count") {
          remaining = value;
          stage = remaining ? "unpadded" : "padding";
        } else if (stage === "unpadded") {
          const paddedBytes = Math.ceil(value / 4) * 4;
          if (value < 5 || paddedBytes > start - 12 - blocksBytes) throw invalidXz();
          blocksBytes += paddedBytes;
          stage = "expanded";
        } else {
          expandedBytes += value;
          if (!Number.isSafeInteger(expandedBytes)) throw invalidXz();
          remaining--;
          stage = remaining ? "unpadded" : "padding";
        }
        value = 0;
        factor = 1;
      }
      offset = next;
    }

    if (stage !== "padding") throw invalidXz();
    const checksum = await readBytes(file, crcStart, end, signal);
    checkCrc32(crc, uint32(checksum, 0));
    return { blocksBytes, expandedBytes };
  }

  async function inspect(file, { signal } = {}) {
    checkAbort(signal);
    if (!isJsonl(file?.name)) throw new Error("请选择 JSONL、NDJSON 或其 XZ 压缩文件。");

    const compressed = isXz(file.name);
    const streams = [];
    let expandedBytes = file.size;
    if (compressed) {
      if (file.size < 32 || file.size % 4 !== 0) throw invalidXz();
      expandedBytes = 0;
      for (let cursor = file.size; cursor > 0;) {
        const { end, footer } = await readFooter(file, cursor, signal);
        const indexEnd = end - 12;
        const indexBytes = (uint32(footer, 4) + 1) * 4;
        const indexStart = indexEnd - indexBytes;
        if (indexBytes < 8 || indexStart < 12) throw invalidXz();

        const index = await readIndex(file, indexStart, indexEnd, signal);
        const start = indexStart - index.blocksBytes - 12;
        const header = await readBytes(file, start, start + 12, signal);
        if (!xzMagic.every((byte, i) => byte === header[i]) || header[6] !== 0 || header[7] >= 16 ||
            header[6] !== footer[8] || header[7] !== footer[9]) throw invalidXz();
        checkCrc32(updateCrc32(header.subarray(6, 8)), uint32(header, 8));
        if (![0, 1, 4].includes(header[7])) throw new Error("XZ 文件使用了当前解码器不支持的完整性校验。");

        streams.push({ start, end, expandedBytes: index.expandedBytes });
        expandedBytes += index.expandedBytes;
        if (!Number.isSafeInteger(expandedBytes)) throw invalidXz();
        cursor = start;
      }
      streams.reverse();
    }

    const info = Object.freeze({ expandedBytes });
    layouts.set(info, { file, compressed, streams });
    return info;
  }

  async function* plainChunks(file, signal) {
    for (let offset = 0; offset < file.size;) {
      const next = Math.min(offset + chunkBytes, file.size);
      yield await readBytes(file, offset, next, signal);
      offset = next;
    }
  }

  async function* xzChunks(file, streams, signal) {
    const decoderPath = "./vendor/xz-decompress-0.2.3.min.js";
    const { XzReadableStream } = typeof module === "object" && module.exports
      ? require(decoderPath)
      : await root.DataBeautyDatasetInput.localScript(decoderPath, "xz-decompress");

    for (const { start, end, expandedBytes } of streams) {
      checkAbort(signal);
      let supplied = start;
      const input = new ReadableStream({
        async pull(controller) {
          if (supplied === end) {
            controller.close();
            return;
          }
          // The decoder must request the footer magic itself. With no input
          // prefetch an early stream end cannot consume trailing bytes silently.
          const boundary = supplied < end - 4 ? end - 4 : end;
          const next = Math.min(supplied + chunkBytes, boundary);
          const bytes = await readBytes(file, supplied, next, signal);
          supplied = next;
          controller.enqueue(bytes);
        },
      }, { highWaterMark: 0 });

      const reader = new XzReadableStream(input).getReader();
      let decoded = 0;
      try {
        while (true) {
          checkAbort(signal);
          const { value, done } = await reader.read();
          checkAbort(signal);
          if (done) break;
          decoded += value.byteLength;
          if (decoded > expandedBytes) throw invalidXz();
          if (value.byteLength) yield value;
        }
        if (decoded !== expandedBytes || supplied !== end) throw invalidXz();
      } catch (error) {
        checkAbort(signal);
        throw new Error("XZ 解压失败。文件可能已损坏、被截断，或使用了当前解码器不支持的设置。", { cause: error });
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
  }

  function repairNonFinite(text) {
    const parts = [];
    let copied = 0, repairs = 0, inString = false;
    for (let index = 0; index < text.length; index++) {
      const character = text[index];
      if (inString && character === "\\") {
        index++;
        continue;
      }
      if (character === '"') {
        inString = !inString;
        continue;
      }
      if (inString || (character !== "N" && character !== "I" && character !== "-")) continue;
      if (index > 0 && !" \t\r\n[,:".includes(text[index - 1])) continue;

      let length = 0;
      if (text.startsWith("NaN", index)) length = 3;
      else if (text.startsWith("Infinity", index)) length = 8;
      else if (text.startsWith("-Infinity", index)) length = 9;
      const end = index + length;
      if (!length || (end < text.length && !" \t\r\n,]}".includes(text[end]))) continue;
      parts.push(text.slice(copied, index), "null");
      copied = end;
      index = end - 1;
      repairs++;
    }
    if (!repairs) return null;
    parts.push(text.slice(copied));
    return { text: parts.join(""), repairs };
  }

  function parseLine(bytes, line, decoder) {
    let text;
    try { text = decoder.decode(bytes); }
    catch { throw new Error("第 " + line + " 行包含无效的 UTF-8 编码。"); }
    if (line === 1 && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (!text.trim()) return null;

    let unsafe = false, repairs = 0;
    let record;
    function preserveNumbers(_, value) {
      if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        unsafe = true;
      }
      return value;
    }
    try {
      record = JSON.parse(text, preserveNumbers);
    } catch {
      // Some corpora were written with Python's non-standard NaN/Infinity literals.
      const fixed = repairNonFinite(text);
      if (!fixed) throw new Error("第 " + line + " 行 JSON 格式无效。");
      try { record = JSON.parse(fixed.text, preserveNumbers); }
      catch { throw new Error("第 " + line + " 行 JSON 格式无效。"); }
      repairs = fixed.repairs;
    }
    if (unsafe) throw new Error("第 " + line + " 行含有超出精确范围的数值。请将长整数标识码加引号后导入。");
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("第 " + line + " 行必须是一个 JSON 对象。");
    const entry = { record, line };
    if (repairs) entry.repairs = repairs;
    return entry;
  }

  async function* records(file, { info, signal, onProgress } = {}) {
    checkAbort(signal);
    const layout = layouts.get(info);
    if (!layout || layout.file !== file) info = await inspect(file, { signal });
    const { compressed, streams } = layouts.get(info);
    const chunks = compressed ? xzChunks(file, streams, signal) : plainChunks(file, signal);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const totalBytes = info.expandedBytes;
    let bytes = 0, rows = 0, line = 1, repairs = 0;
    let pending = new Uint8Array(0), pendingLength = 0;
    let nextProgressAt = performance.now() + 100;
    let nextYieldAt = performance.now() + 20;

    function append(part) {
      const length = pendingLength + part.byteLength;
      if (length > maxLineBytes) throw new Error("第 " + line + " 行超过 " + maxLineMiB + " MiB，请拆分这条记录后导入。");
      if (length > pending.byteLength) {
        const larger = new Uint8Array(Math.max(length, Math.min(maxLineBytes, pending.byteLength * 2)));
        larger.set(pending.subarray(0, pendingLength));
        pending = larger;
      }
      pending.set(part, pendingLength);
      pendingLength = length;
    }

    function reportProgress() {
      if (!onProgress) return;
      const progress = { bytes, totalBytes, rows };
      if (repairs) progress.repairs = repairs;
      onProgress(progress);
    }

    async function checkpoint() {
      checkAbort(signal);
      const now = performance.now();
      if (onProgress && now >= nextProgressAt) {
        reportProgress();
        nextProgressAt = now + 100;
      }
      if (now >= nextYieldAt) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        nextYieldAt = performance.now() + 20;
      }
      checkAbort(signal);
    }

    reportProgress();
    for await (const chunk of chunks) {
      const offset = bytes;
      for (let start = 0; start < chunk.byteLength;) {
        checkAbort(signal);
        const newline = chunk.indexOf(0x0a, start);
        if (newline < 0) {
          append(chunk.subarray(start));
          break;
        }

        let row = chunk.subarray(start, newline);
        if (pendingLength) {
          append(row);
          row = pending.subarray(0, pendingLength);
          pendingLength = 0;
        }
        bytes = offset + newline + 1;
        const entry = parseLine(row, line, decoder);
        if (entry) {
          rows++;
          repairs += entry.repairs ?? 0;
          yield entry;
        }
        line++;
        start = newline + 1;
        if (line % 512 === 0) await checkpoint();
      }
      bytes = offset + chunk.byteLength;
      await checkpoint();
    }

    if (pendingLength) {
      const entry = parseLine(pending.subarray(0, pendingLength), line, decoder);
      if (entry) {
        rows++;
        repairs += entry.repairs ?? 0;
        yield entry;
      }
    }
    checkAbort(signal);
    reportProgress();
  }

  root.DataBeautyJsonlStream = { isXz, isJsonl, inspect, records };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyJsonlStream;
})(globalThis);
