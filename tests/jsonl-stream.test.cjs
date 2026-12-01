const assert = require("node:assert/strict");
const test = require("node:test");
const { isXz, isJsonl, inspect, records } = require("../dist/jsonl-stream.js");

// XZ fixtures generated with Python's liblzma. The multi-block fixture has
// two blocks in the same stream. The prefix and suffix divide a UTF-8 character.
const xz = {
  single: Buffer.from("/Td6WFoAAAFpIt42AgAhARYAAAB0L+WjAQA277u/eyJpZCI6IjkwMDcxOTkyNTQ3NDA5OTMiLCLkuK3mlociOiLpm6oifQ0KCnsiaWQiOjJ9CgAAXsVv8QABSzfqhraLkEKZDQEAAAAAAVla", "base64"),
  prefix: Buffer.from("/Td6WFoAAATm1rRGAgAhARYAAAB0L+WjAQAJeyJ0ZXh0Ijoi5gAAAHzw9WzK0LjEAAEiChUa4WcftvN9AQAAAAAEWVo=", "base64"),
  suffix: Buffer.from("/Td6WFoAAATm1rRGAgAhARYAAAB0L+WjAQARsYkifQp7InRleHQiOiJvayJ9AAAA6kpOMkMWgSYAASoSSwhUvB+2830BAAAAAARZWg==", "base64"),
  multi: Buffer.from("/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4ACxABpdAD2IiSaBk1Ox7Vh735IG4XQ/lG2qPD+JoAAAAAAAiOjaHQIQJ10CACEBFgAAAHQv5aMBAA4yNn0NCnsiaWQiOjExfQoAAIDV+tsmFYcHAAI2sgEnDwBLWr9IscRn+wIAAAAABFla", "base64"),
  earlyEnd: Buffer.from("/Td6WFoAAAFpIt42AgAhARYAAAB0L+WjAQA277u/eyJpZCI6IjkwMDcxOTkyNTQ3NDA5OTMiLCLkuK3mlociOiLpm6oifQ0KCnsiaWQiOjJ9CgAAXsVv8QABSzfqhraLkEKZDQEAAAAAAVlaAAFgN4N7xv2QQpkNAQAAAAABWVo=", "base64"),
  empty: Buffer.from("/Td6WFoAAATm1rRGAAAAABzfRCEftvN9AQAAAAAEWVo=", "base64"),
  sha256: Buffer.from("/Td6WFoAAArh+wyhAgAhARYAAAB0L+WjAQAIeyJpZCI6MTJ9AAAAAHGLL47JZJSigHhtnYrHrye8l1jl9/ldLpYLqLa3LdhRAAE5CTWA3lcYm0uaAQAAAAAKWVo=", "base64"),
};

async function collect(file, options) {
  const result = [];
  for await (const entry of records(file, options)) result.push(entry);
  return result;
}

test("recognizes JSONL/NDJSON extensions regardless of case", () => {
  assert.equal(isXz("rows.NDJSON.XZ"), true);
  assert.equal(isXz("rows.JsonL.xz"), true);
  assert.equal(isXz("rows.xz"), false);
  assert.equal(isJsonl("rows.NDJSON"), true);
  assert.equal(isJsonl("rows.JSONL.xz"), true);
  assert.equal(isJsonl("rows.json"), false);
});

test("plain JSONL carries UTF-8 across chunks and keeps physical line numbers and quoted IDs", async () => {
  const text = "文".repeat(100_000) + "🙂";
  const file = new File([`\uFEFF{"id":"0009007199254740993","文本":"${text}"}\r\n\r\n{"id":2}`], "local.NDJSON");
  const info = await inspect(file);
  const progress = [];
  assert.equal(info.expandedBytes, file.size);
  assert.deepEqual(await collect(file, { info, onProgress: (state) => progress.push(state) }), [
    { line: 1, record: { id: "0009007199254740993", 文本: text } },
    { line: 3, record: { id: 2 } },
  ]);
  assert.deepEqual(progress[0], { bytes: 0, totalBytes: file.size, rows: 0 });
  assert.deepEqual(progress.at(-1), { bytes: file.size, totalBytes: file.size, rows: 2 });
});

test("reports the physical line for invalid UTF-8 after valid rows in the same chunk", async () => {
  const file = new File(['{"id":1}\n{"text":"', Uint8Array.of(0xff), '"}\n'], "invalid.jsonl");
  const reader = records(file);
  assert.deepEqual(await reader.next(), { value: { line: 1, record: { id: 1 } }, done: false });
  await assert.rejects(reader.next(), /第 2 行.*UTF-8/);
});

test("reports the physical line for JSON syntax, non-object rows, and unsafe numeric values", async () => {
  const cases = [
    ['{"id":', /第 3 行.*JSON/],
    ["[1,2]", /第 3 行.*对象/],
    ["null", /第 3 行.*对象/],
    ['{"id":9007199254740993}', /第 3 行.*精确/],
    ['{"nested":[1e400]}', /第 3 行.*精确/],
    ['{"number":NaN,"id":9007199254740993}', /第 3 行.*精确/],
    ['{"value":+Infinity}', /第 3 行.*JSON/],
    ['{"value":[NaN,]}', /第 3 行.*JSON/],
    ['{"value":NaNish}', /第 3 行.*JSON/],
    ['{"value":-NaN}', /第 3 行.*JSON/],
    ['{"value":nan}', /第 3 行.*JSON/],
    ['{NaN:"key"}', /第 3 行.*JSON/],
  ];
  for (const [invalid, message] of cases) {
    await assert.rejects(collect(new File([`{"id":1}\r\n\n${invalid}`], "invalid.jsonl")), message);
  }
});

test("counts bare non-finite values as repairs without changing quoted or escaped text", async () => {
  const first = String.raw`{"text":"\"NaN\" and Infinity \\ -Infinity","quality":[NaN, Infinity, -Infinity],"NaN":"NaN"}`;
  const second = '{"score":Infinity}';
  const third = '{"text":"-Infinity","score":null}';
  const file = new File([[first, second, third].join("\n")], "source.jsonl");
  const progress = [];
  assert.deepEqual(await collect(file, { onProgress: (state) => progress.push(state) }), [
    { line: 1, record: { text: '"NaN" and Infinity \\ -Infinity', quality: [null, null, null], NaN: "NaN" }, repairs: 3 },
    { line: 2, record: { score: null }, repairs: 1 },
    { line: 3, record: { text: "-Infinity", score: null } },
  ]);
  assert.deepEqual(progress.at(-1), { bytes: file.size, totalBytes: file.size, rows: 3, repairs: 4 });
});

test("bounds a single record even when no newline follows it", async () => {
  const overlong = new Uint8Array(16 * 1024 * 1024 + 1).fill(32);
  await assert.rejects(collect(new File(["\n", overlong], "line.jsonl")), /第 2 行.*16 MiB/);
});

test("streams an XZ archive with CRC32 and reports decoded progress", async () => {
  const file = new File([xz.single], "sample.JSONL.XZ");
  const info = await inspect(file);
  const progress = [];
  assert.equal(info.expandedBytes, 55);
  assert.deepEqual(await collect(file, { info, onProgress: (state) => progress.push(state) }), [
    { line: 1, record: { id: "9007199254740993", 中文: "雪" } },
    { line: 3, record: { id: 2 } },
  ]);
  assert.deepEqual(progress.at(-1), { bytes: 55, totalBytes: 55, rows: 2 });
});

test("reads all blocks in one XZ stream", async () => {
  const file = new File([xz.multi], "multiple.jsonl.xz");
  const info = await inspect(file);
  assert.equal(info.expandedBytes, 193);
  assert.deepEqual(await collect(file, { info }), [
    { line: 1, record: { id: 10, length: 26 } },
    { line: 2, record: { id: 11 } },
  ]);
});

test("reads concatenated XZ streams with padding without breaking a split UTF-8 line", async () => {
  const file = new File([xz.prefix, Buffer.alloc(8), xz.empty, xz.suffix, Buffer.alloc(65_548)], "concatenated.ndjson.xz");
  const info = await inspect(file);
  assert.equal(info.expandedBytes, 28);
  assert.deepEqual(await collect(file, { info }), [
    { line: 1, record: { text: "汉" } },
    { line: 2, record: { text: "ok" } },
  ]);
});

test("rejects incomplete XZ metadata, nonzero trailing bytes, and a bad index CRC", async () => {
  const badIndex = Buffer.from(xz.single);
  badIndex[badIndex.length - 13] ^= 1;
  const files = [
    xz.single.subarray(0, -4),
    Buffer.concat([xz.single, Buffer.alloc(1)]),
    Buffer.concat([xz.single, Buffer.from([0, 0, 1, 0])]),
    Buffer.concat([Buffer.alloc(4), xz.single]),
    badIndex,
  ];
  for (const contents of files) {
    await assert.rejects(inspect(new File([contents], "damaged.jsonl.xz")), /XZ/);
  }
});

test("rejects corrupted XZ block checks after validating the index", async () => {
  const badBlock = Buffer.from(xz.multi);
  // This is the final byte of the second block's CRC64, before the index.
  badBlock[107] ^= 1;
  const file = new File([badBlock], "damaged.jsonl.xz");
  const info = await inspect(file);
  assert.equal(info.expandedBytes, 193);
  await assert.rejects(collect(file, { info }), /XZ/);
});

test("requires the decoder to reach the footer found during XZ preflight", async () => {
  // The original complete stream is followed by a fabricated index and footer.
  const file = new File([xz.earlyEnd], "damaged.jsonl.xz");
  await assert.rejects(collect(file), /XZ/);
});

test("reports unsupported XZ check types explicitly", async () => {
  await assert.rejects(collect(new File([xz.sha256], "sha256.jsonl.xz")), /XZ.*校验/);
});

test("honors abort before inspection and between rows and releases the decoder", async () => {
  const file = new File([xz.multi], "cancel.jsonl.xz");
  const controller = new AbortController();
  const reader = records(file, { signal: controller.signal });
  assert.deepEqual(await reader.next(), { value: { line: 1, record: { id: 10, length: 26 } }, done: false });
  controller.abort();
  await assert.rejects(reader.next(), { name: "AbortError" });
  await assert.rejects(inspect(file, { signal: controller.signal }), { name: "AbortError" });
  assert.equal((await collect(file)).length, 2);
});
