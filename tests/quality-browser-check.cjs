const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1240, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href);
    assert.equal(await page.locator("#workspace > .module-heading button").count(), 0);
    assert.equal(await page.locator("#workspace #quality-workbench").count(), 0);
    assert.equal(await page.locator("#reports #quality-workbench").count(), 1);

    const rows = Array.from({ length: 200 }, (_, index) => [index * 1000, index < 180 ? "A" : "B", index < 180 ? index : "NA"].join(","));
    await page.locator("#files").setInputFiles({ name: "分组观测.csv", mimeType: "text/csv",
      buffer: Buffer.from(["timestamp_ms,group,temperature", ...rows].join("\n")) });

    const panel = page.locator("#quality-workbench");
    const firstCard = panel.locator("[data-quality-issues] li").first();
    await firstCard.waitFor();
    assert.equal(await firstCard.getAttribute("data-severity"), "high");
    assert.match(await firstCard.innerText(), /temperature.+B[\s\S]*20 \/ 20（100%）[\s\S]*20 \/ 200（10%）/);
    await firstCard.getByRole("button", { name: "查看证据" }).click();
    const evidence = panel.locator("[data-quality-evidence]");
    assert.equal(await evidence.locator("tbody tr").first().locator("td").first().innerText(), "181");
    await evidence.getByRole("button", { name: "下一页" }).click();
    assert.equal(await evidence.locator("tbody tr").last().locator("td").first().innerText(), "200");
    await evidence.getByRole("button", { name: "加入诊断报告" }).click();
    await evidence.getByRole("button", { name: "用该字段试验" }).click();
    const repair = panel.locator("[data-quality-repair]");
    await repair.getByRole("button", { name: "比较三种处理" }).click();
    const groupImpact = repair.getByRole("region", { name: "分组影响" });
    assert.match(await groupImpact.getByRole("row").filter({ hasText: /^B/ }).innerText(), /B\s+20 \/ 20\s+20\s+20 \/ 20\s+0\s+10% → 0%/);
    await repair.getByRole("button", { name: "加入诊断报告" }).click();
    await repair.getByRole("button", { name: "比较三种处理" }).click();
    await repair.getByRole("button", { name: "加入诊断报告" }).click();

    const gap = panel.locator("[data-quality-gap]");
    await gap.locator("summary").first().click();
    await gap.getByRole("button", { name: "模拟并比较" }).click();
    const validation = gap.getByRole("region", { name: "时序缺口回顾性评估" });
    assert.match(await validation.getByRole("row").filter({ hasText: "前向填充" }).innerText(), /前向填充\s+36\s+36\s+2/);
    assert.match(await gap.getByRole("region", { name: "分组验证支持量" }).getByRole("row").filter({ hasText: /^B/ }).innerText(), /B\s+20\s+0\s+0\s+0/);
    await gap.locator("summary").filter({ hasText: "查看遮蔽点" }).click();
    assert.match(await gap.getByRole("region", { name: "遮蔽点明细" }).getByRole("row").nth(1).innerText(), /A\s+2\s+1 秒\s+1\s+0\s+1/);
    await gap.getByRole("button", { name: "加入诊断报告" }).click();

    await page.locator("#report-generate").click();
    const report = page.locator("#report-preview");
    await report.waitFor();
    assert.match(await report.innerText(), /20 \/ 20（100%）/);
    const references = await report.locator("section").filter({ has: page.getByRole("heading", { name: "缺失处理试验 · temperature" }) })
      .locator("p").allInnerTexts();
    assert.equal(references.length, 2);
    assert.ok(references.every(reference => reference.startsWith("步骤编号 ")));
    assert.equal(new Set(references).size, 2);
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "下载 HTML" }).click();
    const html = await readFile(await (await downloadPromise).path(), "utf8");
    assert.match(html, /分组缺失筛查/);
    for (const reference of references) assert.ok(html.includes(reference));

    const settings = panel.locator("[data-quality-settings]");
    await settings.locator("summary").click();
    await settings.locator("[data-quality-group-mode]").selectOption("time");
    const bucketWidth = settings.locator("[data-quality-group-width]");
    await bucketWidth.fill("180");
    await bucketWidth.blur();
    assert.match(await firstCard.innerText(), /180 秒 至 360 秒.*?[\s\S]*20 \/ 20/);
    await page.locator("#report-generate").click();
    await page.waitForFunction(() => !document.querySelector("#report-download-html").disabled);
    assert.match(await report.innerText(), /180 秒为宽度分桶/);
    await settings.locator("[data-quality-group-mode]").selectOption("off");
    await page.locator("#report-generate").click();
    await page.waitForFunction(() => !document.querySelector("#report-download-html").disabled);
    assert.doesNotMatch(await report.innerText(), /180 秒为宽度分桶/);

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    assert.deepEqual(errors, []);
    console.log("Browser verified: default and configurable groups, original rows, repair trial, masked truth/MAE, unique step IDs, HTML export, mobile width.");
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
