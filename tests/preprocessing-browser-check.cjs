const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { readFile } = require("node:fs/promises");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");

const checks = {
  table: ["表格", "497 / 550", "缺失组合与原始行号"],
  time: ["时序", "估计缺 17 个采样点", "6 个不可用读数"],
  text: ["文本", "完全重复 45 条", "多出 2 条相同记录"],
  image: ["图像", "几何影响估算", "预计补边"],
  audio: ["音频", "低能量窗口", "近满幅"],
  video: ["视频", "黑帧候选与回放位置", "未抽查"],
  multimodal: ["多模态", "39 / 43", "缺失模态组合"],
};
const address = process.env.DATABEAUTY_URL || pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href;

async function check() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(60000);
    const preview = page.locator("#report-preview");
    let total = 0;
    for (const [family, [title, ...terms]] of Object.entries(checks)) {
      await page.setViewportSize({ width: 1366, height: 810 });
      await page.goto(address);
      const view = page.locator("#dataset-view-" + family);
      await page.locator("#dataset-tab-" + family).click();
      await view.locator("[data-dataset-example]").click();
      await view.locator("[data-dataset-example]:enabled").waitFor();
      const result = view.locator("[data-stage=result]");
      const card = view.locator("[data-recipes]:visible");
      const generate = view.locator("[data-dataset-report]");
      await card.waitFor();
      assert.ok(await result.isDisabled());
      if (family === "table") {
        await page.locator("[data-report-chapters-clear]").click();
        assert.ok(await page.locator("#report-generate").isDisabled());
      }
      await generate.click();
      await preview.waitFor();
      const caption = "预处理前分析 · " + title;
      const original = preview.locator("article > section").filter({ has: page.getByRole("heading", { name: caption, exact: true }) });
      const body = await original.innerText();
      for (const term of [...terms, "推荐预设与复核方法"]) assert.ok(body.includes(term), family + " lacks " + term);
      assert.ok(await original.locator("table").count() >= 2);
      assert.ok(await original.locator("figure img").count());
      assert.ok(await result.isDisabled(), "review must not run preprocessing");
      assert.equal(await page.locator("#report-include-processing").isChecked(), false);
      for (const format of ["word", "html"]) {
        const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#report-download-" + format).click()]);
        const bytes = await readFile(await download.path());
        const file = format === "word" ? strFromU8(unzipSync(bytes)["word/document.xml"]) : bytes.toString();
        for (const term of [caption, ...terms, "推荐预设与复核方法"]) assert.ok(file.includes(term), format + " lacks " + term);
        assert.match(file, format === "word" ? /<w:drawing/ : /data:image\/png/);
      }
      await page.locator("[data-report-back]").click();
      const choose = card.locator("[data-recipe-choice]");
      const run = card.locator("[data-recipe-run]");
      await page.setViewportSize({ width: 390, height: 844 });
      await view.locator("[data-stage=settings]").click();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), family + " overflow");
      await card.locator("[data-recipe-apply]").click();
      await card.locator("[data-recipe-apply]:enabled").waitFor();
      assert.match(await card.locator("[data-recipe-status]").innerText(), /尚未执行/);
      assert.ok(await result.isDisabled());
      if (family === "table") assert.ok(await view.locator("[name=indicators]").isChecked());
      await page.setViewportSize({ width: 1366, height: 810 });
      const count = await choose.locator("option").count();
      assert.ok(count >= 3);
      for (let index = 0; index < count; index++) {
        await choose.selectOption({ index });
        await run.click();
        await card.locator("[data-recipe-run]:enabled").waitFor();
        assert.match(await card.locator("[data-recipe-status]").innerText(), /已运行/, family + " " + index);
        assert.ok(await result.isEnabled());
        if (!index) {
          await generate.click();
          await preview.waitFor();
          assert.ok(await page.locator("#report-include-processing").isChecked());
          assert.ok(!((await preview.innerText()).includes(caption)), "raw workspace selection must be replaced");
        }
        total++;
      }
      console.log(family, "verified original HTML and DOCX, result report and", count, "presets");
    }
    await page.goto(address);
    await page.locator("#files").setInputFiles({
      name: "自有数据.csv", mimeType: "text/csv",
      buffer: Buffer.from("id,金额,描述,第二段\n1,30,阿,重复\n2,,飞,重复\n3,20,安,Ａ\n4,24,晴,A")
    });
    const table = page.locator("#dataset-view-table");
    assert.match(await table.locator("[data-recipes]").innerText(), /「金额」缺 1 个值/);
    await table.locator("[data-dataset-report]").click();
    await preview.waitFor();
    const review = preview.locator("article > section").nth(1);
    assert.match(await review.innerText(), /可保留 3 \/ 4/);
    assert.doesNotMatch(await review.innerText(), /以「id」为例/);
    await page.locator("#dataset-tab-text").click();
    const text = page.locator("#dataset-view-text");
    await text.locator("[name=textColumn]").selectOption({ label: "第二段" });
    await text.locator("[data-dataset-report]").click();
    await preview.waitFor();
    assert.match(await review.innerText(), /正文列「第二段」[\s\S]*完全重复 1 条[\s\S]*多出 1 条相同记录/);
    assert.doesNotMatch(await preview.innerText(), /预处理前分析 · 表格/);
    assert.deepEqual(errors, []);
    console.log("Validated", total, "one-click runs.");
  } finally { await browser.close(); }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
