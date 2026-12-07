const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");

async function check() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => { if (response.status() >= 400) errors.push([response.status(), response.url()]); });
    const url = process.env.DATABEAUTY_URL || pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href;
    page.setDefaultTimeout(url.startsWith("file:") ? 20000 : 100000);
    await page.goto(url);
    const panel = page.locator("#dataset-view-table");
    const btn = selector => panel.locator(selector);
    assert.equal(await page.locator(".main-nav [aria-current]").getAttribute("href"), "#workspace");
    assert.ok(await btn("[data-dataset-source]").isHidden());
    assert.ok(await btn("[data-dataset-empty]").isVisible());
    await btn("[data-dataset-example]").click();
    assert.match(await btn("[data-guide-title]").textContent(), /订单金额.*41 \/ 550/);
    assert.match(await btn(".dbt-source-chart").innerText(), /订单金额 · 数值分布/);
    assert.equal(await btn("[data-stage=result]").isDisabled(), true);
    await btn("[data-guide] summary").click();
    assert.match(await btn(".guide-examples tr").nth(1).innerText(), /1.*DB20001.*空白/);
    await btn("[data-guide-apply]").click();
    assert.equal(await btn("select[name=operation]").inputValue(), "impute");
    assert.deepEqual(await btn("[name=fields]:checked").evaluateAll(nodes => nodes.map(n => n.value)), ["3"]);
    assert.equal(await btn("input[name=indicators]").isChecked(), true);
    assert.ok(await btn("[data-stage=result]").isDisabled());
    await btn(".dbt-form [type=submit]").click();
    await btn("[data-stage=result]").click();
    assert.match(await btn(".dbt-result").innerText(), /41 \/ 550 行发生变化/);
    assert.match(await btn("[data-change-audit]").innerText(), /订单金额.*1,063\.3/);
    assert.match(await btn(".dbt-result .workflow-method").innerText(), /509.*550/);
    await btn("[data-dataset-report]").click();
    const report = page.locator("#report-preview");
    await report.waitFor();
    await page.locator("#report-download-word:enabled").waitFor();
    const content = await report.innerText();
    assert.match(content, /插补前后分布复核/);
    assert.match(content, /本次处理路径/);
    assert.match(content, /核对插补对分布的影响/);
    const outputs = {};
    for (const format of ["html", "word"]) {
      const [file] = await Promise.all([page.waitForEvent("download"), page.locator("#report-download-" + format).click()]);
      const bytes = await fs.readFile(await file.path());
      const body = format === "html" ? bytes.toString("utf8") : strFromU8(unzipSync(bytes)["word/document.xml"]);
      for (const term of ["订单金额", "插补前后分布复核", "核对插补对分布的影响", "变更核对"]) assert.ok(body.includes(term), format + " lacks " + term);
      outputs[format] = bytes.length;
    }
    await btn(".dbt-exports").getByText("用结果继续处理", { exact: true }).click();
    assert.equal(await btn("select[name=input]").inputValue(), "previous");
    const csv = '代码,金额\nA,"1,710.29"\nB,20\nC,';
    await page.locator("#files").setInputFiles(Array.from({ length: 5 }, (_, i) => ({
      name: "批次-" + i + ".csv", mimeType: "text/csv", buffer: Buffer.from(csv)
    })));
    await page.waitForFunction(() => document.querySelector("#asset-count").textContent === "6");
    await page.locator("#asset-search").fill("批次-2");
    assert.equal(await page.locator(".asset-item:visible").count(), 1);
    await page.locator(".asset-item:visible [data-view-asset]").click();
    assert.match(await btn("[data-guide-basis]").textContent(), /千分位/);
    assert.ok(await btn("[data-stage=result]").isDisabled());
    assert.match(await btn(".dbt-source-chart").innerText(), /金额 · 数值分布/);
    await page.setViewportSize({ width: 390, height: 844 });
    await btn("[data-guide] summary").click();
    await btn("[data-stage=settings]").click();
    await page.waitForFunction(() => {
      const steps = document.querySelector("#dataset-view-table .workflow-steps").getBoundingClientRect();
      return steps.top >= document.querySelector(".site-header").getBoundingClientRect().bottom - 1 &&
        document.querySelector("#dataset-view-table .dbt-processing").getBoundingClientRect().top >= steps.bottom - 1;
    });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.locator(".main-nav [href='#advanced']").click();
    await page.waitForSelector(".main-nav [href='#advanced'][aria-current=location]");
    await page.locator("[data-cross-example]").click();
    await page.locator("[data-cross-save]:enabled").waitFor();
    await page.locator("[data-cross-save]").click();
    await page.locator("#dataset-view-multimodal [data-study-run]").click();
    await page.locator("[data-study-content]:visible").waitFor();
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ order: { valid: 509, missing: 41, type: "number" }, outputs, fileSearch: true,
      groupedImport: true, mobile: true, crossSourceToStudy: true, pageErrors: 0 }));
  } finally { await browser.close(); }
}

check().catch(error => { console.error(error); process.exitCode = 1; });
