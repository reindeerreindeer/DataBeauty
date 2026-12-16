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

async function checkManualSteps(page) {
  await page.goto(address);
  await page.locator("#files").setInputFiles({
    name: "单列读数.csv", mimeType: "text/csv", buffer: Buffer.from("金额\n1\n2\n4\n3\n6\n90\n")
  });
  const view = page.locator("#dataset-view-table");
  const card = view.locator("[data-recipes]:visible"), form = view.locator(".dbt-form");
  const operation = form.locator("[name=operation]"), toggle = form.locator("[data-table-step]");
  const step = name => card.locator('[data-recipe-step="' + name + '"]');
  await card.waitFor();
  assert.equal(await card.getByRole("checkbox").count(), 4);
  assert.equal(await operation.locator("option").count(), 13);
  await card.getByRole("checkbox", { name: "异常值标记" }).check();
  await form.locator("[name=factor]").fill("2.3");
  await card.getByRole("checkbox", { name: "Z-score 标准化" }).check();
  assert.ok(await operation.isEnabled() && await operation.isVisible());
  await operation.selectOption("impute");
  assert.equal(await card.locator(":checked").count(), 2);
  await form.locator("[name=method]").selectOption("mean");
  await operation.selectOption("outliers");
  assert.equal(await form.locator("[name=factor]").inputValue(), "2.3");
  await step("缺失值处理").click();
  assert.equal(await form.locator("[name=method]").inputValue(), "mean");
  assert.equal(await card.locator("[data-recipe-step]").count(), 3);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await operation.isVisible());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await form.locator("button[type=submit]").click();
  await view.locator(".recipe-outputs").waitFor();
  assert.equal(await view.locator(".recipe-outputs button").count(), 3);
  assert.match(await view.locator(".dbt-result").innerText(), /方法 均值[\s\S]*阈值倍数 2.3/);
  await toggle.click();
  assert.equal(await step("缺失值处理").count(), 0);
  assert.equal(await card.locator(":checked").count(), 2);
  await card.locator("[data-recipe-clear]").click();
  await operation.selectOption("discretize");
  await form.locator("[name=bins]").fill("3");
  await toggle.click();
  await operation.selectOption("encode");
  await form.locator("[name=method]").selectOption("ordinal");
  await operation.selectOption("discretize");
  assert.equal(await form.locator("[name=bins]").inputValue(), "3");
  assert.equal(await card.locator(":checked").count(), 0);
  await card.locator("[data-recipe-run]").click();
  assert.equal(await view.locator(".recipe-outputs button").count(), 2);
  assert.match(await view.locator(".recipe-outputs").innerText(), /类别编码/);
  await card.getByRole("checkbox", { name: "等频分箱" }).check();
  assert.equal(await step("离散化分箱").count(), 0);
  assert.equal(await step("类别编码").count(), 1);
  await card.locator("[data-recipe-clear]").click();
  assert.equal(await card.locator("[data-recipe-step]").count(), 0);
  assert.ok(await operation.isEnabled());
  await page.setViewportSize({ width: 1366, height: 810 });
  console.log("Verified table operation picker, mixed and manual-only runs, edits, replacement and removal.");
}

async function check() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(60000);
    const preview = page.locator("#report-preview");
    await checkManualSteps(page);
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
      const choose = card.getByRole("checkbox");
      const clear = card.locator("[data-recipe-clear]");
      const run = card.locator("[data-recipe-run]");
      await page.setViewportSize({ width: 390, height: 844 });
      await view.locator("[data-stage=settings]").click();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), family + " overflow");
      assert.equal(await card.getByRole("combobox").count(), 0);
      await choose.first().check();
      await card.locator("[data-recipe-run]:enabled").waitFor();
      assert.match(await card.locator("[data-recipe-status]").innerText(), /已套用/);
      assert.ok(await result.isDisabled());
      if (family === "table") assert.ok(await view.locator("[name=indicators]").isChecked());
      await clear.click();
      assert.equal(await card.locator(":checked").count(), 0);
      await page.setViewportSize({ width: 1366, height: 810 });
      const count = await choose.count();
      assert.ok(count >= 3);
      for (let index = 0; index < count; index++) {
        if (index) {
          await clear.click();
          await choose.nth(index).check();
        }
        if (family === "table" && await card.getByRole("checkbox", { name: "异常值标记" }).isChecked()) {
          await view.locator("[name=factor]").fill("2.2");
        }
        await run.click();
        await card.locator("[data-recipe-run]:enabled").waitFor();
        assert.match(await card.locator("[data-recipe-status]").innerText(), /已运行/, family + " " + index);
        assert.ok(await result.isEnabled());
        if (family === "table" && await card.getByRole("checkbox", { name: "异常值标记" }).isChecked()) {
          assert.match(await view.locator(".dbt-result").innerText(), /2.2 × IQR/);
        }
        if (!index) {
          await generate.click();
          await preview.waitFor();
          assert.ok(await page.locator("#report-include-processing").isChecked());
          assert.ok(!((await preview.innerText()).includes(caption)), "raw workspace selection must be replaced");
        }
        total++;
      }
      await clear.click();
      // Select all in reverse order. Alternative methods replace each other, not unrelated steps.
      for (let i = count - 1; i >= 0; i--) {
        await choose.nth(i).check();
        await card.locator("[data-recipe-run]:enabled").waitFor();
      }
      if (family === "time") {
        assert.ok(!(await card.getByRole("checkbox", {name: "采样与异常核查"}).isChecked()));
        await view.locator("[name=decomposition]").selectOption("additive");
        await card.getByRole("checkbox", {name: "插值与归一化"}).check();
        assert.equal(await view.locator("[name=decomposition]").inputValue(), "additive");
        await view.locator("[name=decomposition]").selectOption("auto");
      }
      const selected = {table: 9, time: 3, text: 2, image: 3, audio: 3, video: 3, multimodal: 2}[family];
      assert.equal(await card.locator(":checked").count(), selected);
      if (family === "table") {
        assert.match(await card.locator("[data-recipe-status]").innerText(), /替换/);
        assert.ok(await view.locator(".dbt-form").isVisible());
        assert.ok(await view.locator("[data-parameter-tools]").isVisible());
        await card.locator('[data-recipe-step="异常值标记"]').click();
        assert.match(await view.locator("[name=input] option:checked").innerText(), /缺失值填补/);
        await view.locator("[name=factor]").fill("2.4");
        await card.locator('[data-recipe-step="等频分箱"]').click();
        await view.locator("[name=bins]").fill("4");
        await card.locator('[data-recipe-step="异常值标记"]').click();
        assert.equal(await view.locator("[name=factor]").inputValue(), "2.4");
        assert.match(await card.locator("[data-recipe-settings]").innerText(), /整行去重 → 缺失值填补 → 异常值标记/);
      }
      if (family === "audio" || family === "video") {
        assert.ok(await view.locator("[data-av-form]").isVisible());
        const step = card.locator("[data-recipe-step]");
        const field = view.locator(family === "audio" ? "[data-av-field=thresholdDb]" : "[data-av-field=count]");
        const value = family === "audio" ? "-40" : "3";
        await step.last().click();
        await field.fill(value);
        await step.first().click();
        await step.last().click();
        assert.equal(await field.inputValue(), value);
      }
      await run.click();
      await card.locator("[data-recipe-run]:enabled").waitFor();
      assert.match(await card.locator("[data-recipe-status]").innerText(), /已运行/);
      if (family === "time") {
        assert.equal(await view.locator(".dbt-decomposition-output").count(), 1);
        assert.match(await view.locator(".dbt-decomposition-output").innerText(), /推荐加性分解.*零值或负值/);
        assert.match(await view.locator(".dbt-result").innerText(), /625 个完整滑动窗口/);
      }
      if (["table","audio","video"].includes(family)) {
        const outputs = view.locator(".recipe-outputs button");
        assert.equal(await outputs.count(), selected);
        if (family === "table") {
          await outputs.filter({ hasText: "异常值标记" }).click();
          assert.match(await view.locator(".dbt-result").innerText(), /2.4 × IQR/);
        }
        await outputs.first().click();
        assert.equal(await outputs.first().getAttribute("aria-pressed"), "true");
        await outputs.last().click();
        assert.equal(await outputs.last().getAttribute("aria-pressed"), "true");
        if (family === "video") assert.equal(await view.locator("[data-av-result] [data-av-download]").count(), 3);
        if (family === "audio") assert.equal(await view.locator("[data-av-field=thresholdDb]").inputValue(), "-40");
      }
      if (family === "table") {
        await generate.click();
        await preview.waitFor();
        const sections = await preview.locator("article > section").allInnerTexts();
        for (const pattern of [/Pearson 相关矩阵/, /等频分箱/, /主成分分析（PCA）/]) {
          const analysis = sections.find(section => pattern.test(section.split("\n")[0]));
          assert.match(analysis, /输入 544 行 × 23 列/);
        }
        await view.getByRole("button", { name: "用结果继续处理" }).click();
        assert.ok(await view.locator(".dbt-form").isVisible());
        assert.equal(await card.locator(":checked").count(), 0);
      }
      console.log(family, "verified reports,", count, "presets and", selected, "combined choices");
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
