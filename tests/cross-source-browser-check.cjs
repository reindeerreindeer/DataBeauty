const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { readFile } = require("node:fs/promises");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { parseDelimited } = require("../dist/core.js");

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_CHROMIUM, headless: true });
  const page = await browser.newPage({ viewport: { width: 1340, height: 910 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(9000);
  const field = name => page.locator("[data-cross-" + name + "]");
  try {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href);
    await field("example").click();
    await field("result").waitFor();
    assert.equal(await field("mode").inputValue(), "past");
    assert.equal(await field("right-unit").inputValue(), "ms");
    assert.match(await page.locator("[data-rh-latest]").textContent(), /跨表配对/);
    assert.match(await field("result").innerText(), /83\.3%/);
    assert.match(await field("result").innerText(), /候选不唯一/);
    await field("estimate").click();
    assert.match(await field("estimate-result").innerText(), /21.*0\.3/);
    await field("filter").selectOption("unused");
    assert.equal(await field("preview").locator("tbody tr").count(), 4);
    await field("filter").selectOption("all");
    const [download] = await Promise.all([page.waitForEvent("download"), field("download").click()]);
    const table = parseDelimited(await readFile(await download.path(), "utf8"));
    assert.equal(table.rows.length, 24);
    assert.equal(table.rows.filter(row => row[table.columns.indexOf("target_row")] !== "").length, 20);
    for (const name of ["sample_id", "image_f1", "audio_f1", "audio_time_s", "image_time_s"]) assert.ok(table.columns.includes(name));
    await field("offset").fill("0");
    assert.equal(await field("result").isVisible(), false);
    await field("mode").selectOption("nearest");
    await field("run").click();
    await field("result").waitFor();
    await field("mode").selectOption("key");
    await field("run").click();
    await field("result").waitFor();
    await field("report").click();
    await field("open").click();
    await page.waitForFunction(() => !document.querySelector("#report-download-html").disabled);
    assert.match(await page.locator("#reports").innerText(), /跨表配对/);
    await field("example").click();
    await field("save").click();
    await page.locator("#dataset-view-multimodal").waitFor();
    assert.equal(await page.locator("[data-mm-a]").inputValue(), "image");
    assert.equal(await page.locator("[data-mm-b]").inputValue(), "audio");
    await page.locator("[data-mm-run]").click();
    await page.locator("[data-mm-result]").waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    await page.setViewportSize({ width: 1340, height: 910 });
    await page.reload();
    const file = (name, body) => ({ name, mimeType: "text/csv", buffer: Buffer.from(body) });
    await page.locator("#files").setInputFiles([
      file("camera.csv", "id,device,brightness,label\n01,A,11,1\n01,B,17,0\n03,A,21,0\n04,B,9,1"),
      file("speech.csv", "id,device,score\n01,B,80\n01,A,20\n04,B,15\n04,B,25")
    ]);
    await field("form").waitFor();
    assert.equal(await field("mode").inputValue(), "key");
    assert.equal(await field("estimate").isDisabled(), true);
    assert.equal(await field("left-features").locator("input:checked").count(), 1);
    await field("left-modality").selectOption("video");
    await field("right-modality").selectOption("text");
    await field("run").click();
    assert.match(await field("metrics").innerText(), /50%/);
    const [custom] = await Promise.all([page.waitForEvent("download"), field("download").click()]);
    const parsed = parseDelimited(await readFile(await custom.path(), "utf8"));
    assert.deepEqual(parsed.rows.map(row => row[parsed.columns.indexOf("text_f1")]), ["20", "80", "", ""]);
    assert.deepEqual(parsed.rows.map(row => row[parsed.columns.indexOf("video_f1")]), ["11", "17", "21", "9"]);
    const [audit] = await Promise.all([page.waitForEvent("download"), field("targets").click()]);
    const checked = parseDelimited(await readFile(await audit.path(), "utf8"));
    assert.equal(checked.rows.length, 4);
    assert.deepEqual(checked.rows.map(row => row[checked.columns.indexOf("use_count")]), ["1", "1", "0", "0"]);
    await page.locator("[data-open-project]").click();
    await page.locator("[data-rh-name]").fill("跨表验收");
    await page.locator("[data-rh-save]").click();
    await page.locator("[data-rh-right] option").first().waitFor({ state: "attached" });
    const [history] = await Promise.all([page.waitForEvent("download"), page.locator("[data-rh-export]").click()]);
    const record = JSON.parse(await readFile(await history.path(), "utf8")).records[0];
    assert.equal(record.settings.mode, "key");
    assert.equal(record.metrics.成功配对, 2);
    assert.equal(record.sources.length, 2);
    await page.locator("#asset-list .asset-folder > summary").click();
    await page.locator("[data-remove-asset]").first().click();
    assert.equal(await field("result").isVisible(), false);
    assert.equal(await field("form").isVisible(), false);
    assert.deepEqual(errors, []);
    console.log("Verified in Chromium: example, offset estimate, conflict audit, stale results, all modes, report, downstream analysis, mobile width, two real CSV imports, both CSV exports, saved run and source removal.");
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
