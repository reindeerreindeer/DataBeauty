const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href);
    const lineCharts = await page.evaluate(async () => {
      const source = { id: "trace", name: "trace.csv", type: "table", table: { columns: ["x"], rows: [[1]] } };
      const build = async (last, threshold) => {
        const report = await DataBeautyReports.buildReport([source], { evidence: [{ title: "test curves", plots: [
          { title: "before/after", type: "line", x: [0, 1, 7], labels: ["0", "1", "7"], values: [0, 1, 5],
            series: [{ label: "after", values: [0, 1, 5] }, { label: "before", values: [0, null, last] }] },
          { title: "level", type: "line", labels: ["0 s", "1 s"], values: [-27, -4], overlay: threshold, min: -90, max: 0 },
        ] }] });
        return report.sections.at(-1).charts.map(chart => chart.dataUrl);
      };
      const first = await build(4, -23), second = await build(1, -40);
      return first.map((url, i) => url !== second[i]);
    });
    assert.deepEqual(lineCharts, [true, true], "both the second series and the activity threshold need to affect the exported PNG");
    const rows = Array.from({ length: 200 }, (_, i) => [i * 1000, i < 180 ? "A" : "B", i < 180 ? i : ""].join(","));
    await page.locator("#files").setInputFiles({ name: "读数.csv", mimeType: "text/csv",
      buffer: Buffer.from(["timestamp_ms,group,reading", ...rows].join("\n")) });
    const preview = page.locator("#report-preview");
    const create = async () => {
      await page.locator("#report-generate").click();
      await preview.waitFor();
      await page.waitForFunction(() => !document.querySelector("#report-download-html").disabled);
    };
    await page.locator("#quality-workbench [data-quality-issues] li").first().waitFor();
    await create();
    const overview = preview.locator(".report-overview");
    assert.match(await overview.textContent(), /20 \/ 20.+90 个百分点/);
    assert.ok(await preview.locator("figure img").count());
    await overview.locator(".report-priority-link").first().click();
    await page.waitForFunction(() => document.querySelector(".report-assessment:target"));
    assert.match(await preview.locator(".report-assessment:target").innerText(), /组内没有|这组没有/);
    await preview.locator("[data-report-jump]").selectOption({ index: 1 });
    await page.waitForFunction(() => document.activeElement.id === "db-chapter-1");
    if (process.env.DATABEAUTY_REPORT_PREVIEW) {
      await preview.locator("article").evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
      await page.waitForTimeout(400);
      await page.screenshot({ path: process.env.DATABEAUTY_REPORT_PREVIEW });
    }
    await page.locator("[data-report-brief]").click();
    await create();
    assert.equal(await preview.locator("table,figure").count(), 0);
    assert.ok(await preview.locator(".report-assessment").count());
    const input = page.locator("#report-tools").getByRole("group", { name: "读数.csv", exact: true });
    await input.getByLabel("处理建议", { exact: true }).uncheck();
    await create();
    assert.doesNotMatch(await preview.textContent(), /复核标准|核验步骤/);
    for (const format of ["word", "html"]) {
      const wait = page.waitForEvent("download");
      await page.locator("#report-download-" + format).click();
      const download = await wait;
      const bytes = await readFile(await download.path());
      const content = format === "word" ? strFromU8(unzipSync(bytes)["word/document.xml"]) : bytes.toString();
      assert.match(content, /90 个百分点/);
      assert.doesNotMatch(content, /复核标准|核验步骤|字段质量|<w:tbl>|<table>/);
      if (format === "html") {
        const standalone = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await standalone.setContent(content);
        await standalone.locator("[data-report-jump]").selectOption({ index: 1 });
        assert.equal(await standalone.evaluate(() => document.activeElement.id), "db-chapter-1");
        assert.equal(await standalone.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
        await standalone.close();
      }
    }
    await page.locator("[data-report-chapters-all]").click();
    await create();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    if (process.env.DATABEAUTY_REPORT_MOBILE) {
      await preview.locator("article").evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
      await page.waitForTimeout(400);
      await page.screenshot({ path: process.env.DATABEAUTY_REPORT_MOBILE });
    }
    assert.deepEqual(errors, []);
    console.log("Verified priority links, scope filtering, brief/full reports, PNG charts, editable Word and standalone HTML, desktop and mobile.");
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
