const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");

async function writeFixture(file) {
  const stream = await fs.open(file, "wx");
  try {
    await stream.writeFile("row_id,timestamp,value,note\r\n");
    for (let n = 1; n <= 1000002; n += 10000) {
      const chunk = [];
      for (let i = n; i < Math.min(n + 10000, 1000003); i++) {
        const day = i % 2 ? "2026-11-02" : "2026-11-01";
        chunk.push(i + "," + day + "T00:00:00Z," + (i % 2) + ",A\r\n");
      }
      await stream.writeFile(chunk.join(""));
    }
    await stream.writeFile('1000003,2026-12-01T00:00:00Z,911,"独特尾行\n含有""引号"""\r\n');
  } finally { await stream.close(); }
}

async function inspect(page, file) {
  const errors = [], workers = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("worker", worker => workers.push(worker.url()));
  await page.goto(pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href);
  const chooser = page.waitForEvent("filechooser");
  await page.locator("[data-import]").first().click();
  await (await chooser).setFiles(file);
  const view = family => page.locator('[data-indexed-workbench="' + family + '"]');
  const node = (panel, name) => panel.locator('[data-i="' + name + '"]');
  const table = view("table");
  await table.waitFor();
  assert.equal(await node(table, "rows").textContent(), "1,000,003");
  assert.equal(await node(table, "checkpoints").textContent(), "977");
  assert.equal(await page.locator("#model-table option").count(), 1);
  assert.equal(await page.locator("#table-select option").count(), 1);
  await node(table, "row").fill("1000003");
  await node(table, "jump").click();
  await node(table, "page").getByText(/独特尾行/).waitFor();
  assert.deepEqual(await node(table, "page").locator("tbody td").allTextContents(),
    ["1000003", "1000003", "2026-12-01T00:00:00Z", "911", '独特尾行\n含有"引号"']);
  await node(table, "axis").selectOption("2");
  await node(table, "measure").selectOption("0");
  await node(table, "bins").fill("8");
  await node(table, "calculate").click();
  await node(table, "export").waitFor();
  assert.match(await node(table, "bin-status").innerText(), /纳入 1,000,003 行，排除 0 行/);
  assert.deepEqual((await node(table, "result").locator("tbody tr").last().locator("td").allTextContents()).slice(2),
    ["1", "1", "1,000,003", "1,000,003", "1,000,003"]);
  const download = page.waitForEvent("download");
  await node(table, "export").click();
  const csv = await fs.readFile(await (await download).path(), "utf8");
  assert.equal(csv.trimEnd().split(/\r?\n/).length, 9);
  assert.match(csv, /,911,1,1,1000003,1000003,1000003$/);
  await page.locator("#dataset-view-table [data-dataset-report]").click();
  const report = page.locator("#report-preview");
  await report.waitFor();
  assert.match(await report.innerText(), /value · 全量等宽分桶/);
  assert.equal(await page.locator("#report-download-html").isDisabled(), false);

  await page.locator("#dataset-tab-time").click();
  const time = view("time");
  await node(time, "kind").selectOption("date");
  await node(time, "axis").selectOption("1");
  await node(time, "measure").selectOption("2");
  await node(time, "calculate").click();
  await node(time, "export").waitFor();
  assert.match(await node(time, "result").locator("tbody tr").last().innerText(), /2026-12-01T00:00:00\.000Z\s+1\s+1\s+911\s+911\s+911/);
  assert.equal(await report.isVisible(), false);
  assert.equal(await page.locator("#report-download-html").isDisabled(), true);
  await page.locator("#dataset-view-time [data-dataset-report]").click();
  await report.waitFor();
  assert.match(await report.innerText(), /1,000,003 条记录/);
  assert.match(await report.innerText(), /timestamp · 全量等宽分桶/);
  assert.doesNotMatch(await report.innerText(), /value · 全量等宽分桶/);
  assert.match(await report.innerText(), /911/);
  await node(time, "save").click();
  assert.match(await page.locator("#model-table option").last().textContent(), /全量等宽分桶/);
  assert.equal(await page.locator("#model-table option").count(), 2);

  await node(time, "calculate").click();
  await node(time, "cancel").click();
  await node(time, "bin-status").getByText("分桶已取消。").waitFor();
  await page.locator("#files").setInputFiles(file);
  await page.locator("[data-indexed-cancel-import]").first().click();
  await page.locator("#import-status").getByText(/任务已取消/).waitFor();
  assert.equal(await page.locator("#asset-count").textContent(), "2");
  await page.locator("[data-remove-asset]").first().click();
  assert.equal(await page.locator("#asset-count").textContent(), "1");
  assert.deepEqual(errors, []);
  assert.ok(workers.length >= 5 && workers.every(url => url.startsWith("blob:")));
  return { sourceRows: 1000003, fileBytes: (await fs.stat(file)).size, checkpoints: 977,
    lastValue: 911, workers: workers.length, pageErrors: errors.length };
}

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "databeauty-indexed-"));
  const file = path.join(dir, "million-rows.csv");
  let browser;
  try {
    await writeFixture(file);
    browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
    const page = await browser.newPage({ viewport: { width: 1240, height: 900 } });
    console.log("Verified file:// import, tail lookup, numeric and time bins, CSV, report, derived table and cancellation.",
      await inspect(page, file));
  } finally {
    await browser?.close();
    await fs.unlink(file);
    await fs.rmdir(dir);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
