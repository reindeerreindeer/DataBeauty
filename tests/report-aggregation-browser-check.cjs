const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 910 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href);
    const panel = page.locator("#dataset-view-multimodal");
    await page.locator("#dataset-tab-multimodal").click();
    await panel.locator("[data-dataset-example]").click();
    await page.waitForFunction(() => document.querySelector("[data-study-space]")?.value === "shared" &&
      document.querySelector("[data-mm-study]")?.innerText.includes("预置模拟"), undefined, { timeout: 60000 });
    await panel.locator("[data-study-run]").click();
    await panel.locator("[data-study-matrix]").waitFor();
    const clock = Date.now();
    await panel.locator("[data-dataset-report]").click();
    const preview = page.locator("#report-preview");
    await preview.waitFor();
    const durationMs = Date.now() - clock;
    const merged = await preview.locator(":scope > article > section").count();
    const info = await preview.locator('.report-assessment[data-level="info"]').count();
    const headings = await preview.locator("h4").allInnerTexts();
    const merge = page.locator("#report-merge-media");
    const summary = await preview.locator("table").filter({ hasText: "媒体筛查汇总" }).allInnerTexts();
    console.log(JSON.stringify({ durationMs, merged, info, headings: headings.slice(0, 6), summary }));
    assert.ok(merged <= 6 && info < 12);
    assert.ok(await merge.isChecked());
    assert.match(headings.join(" "), /批次诊断.+跨模态检索/);
    assert.equal(summary.length, 1);
    assert.match(await preview.textContent(), /合并.+媒体文件/);
    const outline = page.locator("[data-report-chapter-list] .report-chapter");
    await merge.uncheck();
    const expanded = await outline.count();
    assert.ok(expanded > 150);
    assert.ok(await preview.isHidden());
    await merge.check();
    assert.equal(await outline.count(), merged);
    await page.locator("[data-report-chapters-clear]").click();
    assert.ok(await page.locator("#report-generate").isDisabled());
    await page.locator("[data-report-chapters-all]").click();
    assert.equal(await outline.count(), merged);
    await page.locator("#report-generate").click();
    await preview.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    assert.deepEqual(errors, []);
    console.log("Verified the 60-row multimodal example, retained study evidence, toggled " + expanded + " chapters and restored " + merged + ".");
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
