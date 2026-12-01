const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");

const address = pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href;
const csv = (name, text) => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
const source = csv("首批读数.csv", "place,metric,tag\nA,2,alpha\nB,,beta\nC,8,beta");
const view = (page, family) => page.locator("#dataset-view-" + family);
const tools = panel => panel.locator("[data-parameter-tools]");

async function importFile(page, file) {
  await page.locator("#files").setInputFiles(file);
  await page.locator("#asset-list").getByText(file.name, { exact: true }).first().waitFor();
}

async function openDetails(locator) {
  if (!await locator.evaluate(element => element.open)) await locator.locator(":scope > summary").click();
}

async function save(panel, name) {
  const bar = tools(panel);
  await openDetails(bar.locator(".parameter-presets"));
  await bar.locator("[data-param-name]").fill(name);
  await bar.locator("[data-param-save]").click();
  assert.equal(await bar.locator("[data-param-preset]").inputValue(), name);
}

async function apply(panel, name) {
  const bar = tools(panel);
  await openDetails(bar.locator(".parameter-presets"));
  await bar.locator("[data-param-preset]").selectOption(name);
  await bar.locator("[data-param-apply]").click();
}

async function checkParameters(page) {
  await page.goto(address);
  assert.equal(await page.locator("[data-parameter-tools]").count(), 7);
  await importFile(page, source);
  const table = view(page, "table"), bar = tools(table);
  const method = table.locator(".dbt-form [name=method]");
  await method.selectOption("constant");
  await table.locator("[name=value]").fill("37");
  await bar.locator("[data-param-search]").fill("常量");
  assert.equal(await table.locator("[name=value]").isVisible(), true);
  assert.equal(await table.locator("[name=indicators]").isVisible(), false);
  await bar.locator("[data-param-search]").fill("没有这个参数");
  assert.equal(await table.locator(".dbt-form button[type=submit]").isVisible(), true);
  assert.equal(await table.locator("[name=operation]").isVisible(), true);
  await bar.locator("[data-param-search]").fill("");
  await openDetails(bar.locator(".parameter-favorites"));
  await bar.locator("[data-param-favorite=value]").check();
  await bar.locator("[data-param-only]").click();
  assert.equal(await table.locator("[name=value]").isVisible(), true);
  assert.equal(await method.isVisible(), false);
  await save(table, "常量填补");
  await bar.locator("[data-param-only]").click();
  await method.selectOption("median");
  assert.equal(await table.locator("[name=value]").count(), 0);
  await apply(table, "常量填补");
  assert.equal(await method.inputValue(), "constant");
  assert.equal(await table.locator("[name=value]").inputValue(), "37");
  await table.locator(".dbt-form button[type=submit]").click();
  await table.locator(".dbt-result h3").waitFor();
  await table.locator("[name=operation]").selectOption("discretize");
  assert.equal(await bar.locator("[data-param-preset] option").count(), 1);
  await table.locator("[name=operation]").selectOption("impute");

  const reordered = csv("重新排列.csv", "tag,place,metric\nz,S,22\ny,E,24");
  await importFile(page, reordered);
  await apply(table, "常量填补");
  assert.deepEqual(await table.locator("[name=fields]:checked").evaluateAll(inputs => inputs.map(input => input.closest("label").title)), ["metric"]);
  const renamed = csv("另一组字段.csv", "tag,flow\na,12\nb,14");
  await importFile(page, renamed);
  await apply(table, "常量填补");
  assert.deepEqual(await table.locator("[name=fields]:checked").evaluateAll(inputs => inputs.map(input => input.closest("label").title)), ["flow"]);
  assert.match(await bar.locator("[data-param-status]").innerText(), /不匹配/);

  await page.reload();
  await importFile(page, source);
  await apply(table, "常量填补");
  await openDetails(bar.locator(".parameter-favorites"));
  assert.equal(await bar.locator("[data-param-favorite=value]").isChecked(), true);
  await bar.locator("[data-param-delete]").click();
  assert.equal(await bar.locator("[data-param-preset] option").count(), 1);
  await page.locator("#dataset-tab-time").click();
  const time = view(page, "time");
  await time.locator("[name=windowSize]").fill("3");
  await time.locator("[name=windowStep]").fill("2");
  await save(time, "窗口");
  await time.locator("[name=windowSize]").fill("0");
  assert.equal(await time.locator("[name=windowStep]").isDisabled(), true);
  await apply(time, "窗口");
  assert.equal(await time.locator("[name=windowStep]").isDisabled(), false);
  assert.equal(await time.locator("[name=windowStep]").inputValue(), "2");

  await page.locator("#dataset-tab-text").click();
  const text = view(page, "text"), textBar = tools(text);
  await textBar.locator("[data-param-search]").fill("随机种子");
  assert.equal(await text.locator("[name=seed]").isVisible(), true);
  await text.locator("[name=seed]").fill("26");
  await save(text, "文本种子");
  await text.locator("[name=seed]").fill("12");
  await apply(text, "文本种子");
  assert.equal(await text.locator("[name=seed]").inputValue(), "26");

  for (const [family, keyword, selector] of [
    ["image", "输出宽度", "[name=width]"], ["video", "扫描间隔", "[data-av-field=scanStep]"],
  ]) {
    await page.locator("#dataset-tab-" + family).click();
    const panel = view(page, family);
    await panel.locator("[data-dataset-example]").click();
    await tools(panel).locator("[data-param-search]").fill(keyword);
    assert.equal(await panel.locator(selector).isVisible(), true);
    assert.equal(await panel.locator(family === "image" ? "[data-ti-run]" : "[data-av-run]").isVisible(), true);
  }

  const audio = view(page, "audio");
  await page.locator("#dataset-tab-audio").click();
  await audio.locator("[data-dataset-example]").click();
  const audioField = key => audio.locator("[data-av-field=" + key + "]");
  await audioField("action").selectOption("split");
  await audioField("splitMethod").selectOption("frequency");
  await audioField("crossover").fill("750");
  await save(audio, "分频");
  await audioField("splitMethod").selectOption("hpss");
  assert.equal(await audioField("crossover").isVisible(), false);
  await apply(audio, "分频");
  assert.equal(await audioField("crossover").isVisible(), true);
  assert.equal(await audioField("crossover").inputValue(), "750");
  await audioField("action").selectOption("features");
  assert.equal(await tools(audio).locator("[data-param-preset] option").count(), 1);

  const manifest = csv("配对清单.csv", "sample_id,image_f1,audio_f1,image_f2,audio_f2\nA,1,2,3,4\nB,2,4,6,8\nC,3,6,9,12");
  await importFile(page, manifest);
  await page.locator("#dataset-tab-multimodal").click();
  const multi = view(page, "multimodal");
  await multi.locator("[data-dataset-source]").selectOption({ label: manifest.name });
  await openDetails(multi.locator("details:has([data-mm-feature-a])"));
  await multi.locator("[data-mm-feature-a]").selectOption({ label: "image_f2" });
  await multi.locator("[data-mm-tolerance]").fill("0.75");
  await save(multi, "图像配对");
  await multi.locator("[data-mm-feature-a]").selectOption({ label: "image_f1" });
  await apply(multi, "图像配对");
  assert.equal(await multi.locator("[data-mm-feature-a] option:checked").innerText(), "image_f2");
  await multi.locator("[data-mm-strategy]").selectOption("mask");
  assert.equal(await tools(multi).locator("[data-param-preset] option").count(), 1);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
}

async function checkReport(page) {
  await page.goto(address);
  await importFile(page, source);
  const table = view(page, "table");
  await table.getByRole("button", { name: "将原始概况加入报告" }).click();
  const report = page.locator("#report-tools"), chapters = report.locator("[data-report-chapter-list]");
  await report.locator("#report-include-alignment").check();
  await report.locator("#report-include-experiment").check();
  assert.equal(await chapters.getByRole("group", { name: "多模态时间轴", exact: true }).count(), 1);
  assert.equal(await chapters.getByRole("group", { name: "缺失模态分类实验", exact: true }).count(), 1);
  const evidence = chapters.locator(".report-chapter").filter({ hasText: /首批读数.csv ·/ });
  assert.equal(await evidence.count(), 1);
  const evidenceTitle = await evidence.locator(".report-chapter-title").innerText();
  await report.locator("[data-report-chapters-clear]").click();
  assert.equal(await report.locator("#report-generate").isDisabled(), true);
  const raw = chapters.getByRole("group", { name: source.name, exact: true });
  await raw.getByLabel("指标与明细表", { exact: true }).check();
  await evidence.getByLabel("诊断发现", { exact: true }).check();
  await report.locator("#report-generate").click();
  const preview = report.locator("#report-preview");
  await preview.waitFor();
  assert.deepEqual(await preview.locator("h4").allInnerTexts(), [source.name, evidenceTitle]);
  assert.equal(await preview.locator("section").first().locator("table").count() > 0, true);
  assert.equal(await preview.locator("section").last().locator("table,figure").count(), 0);
  const downloads = [];
  for (const format of ["html", "word"]) {
    const completed = page.waitForEvent("download");
    await report.locator("#report-download-" + format).click();
    downloads.push(await readFile(await (await completed).path()));
  }
  const html = downloads[0].toString("utf8");
  const xml = strFromU8(unzipSync(downloads[1])["word/document.xml"]);
  const headings = await page.evaluate(html => [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("article > section > h2")].map(item => item.textContent), html);
  assert.deepEqual(headings, [source.name, evidenceTitle]);
  for (const output of [html, xml]) {
    assert.ok(output.includes(source.name) && output.includes(evidenceTitle));
    assert.match(output, /字段质量/);
    assert.doesNotMatch(output, /诊断范围|处理建议|多模态时间轴|缺失模态分类实验/);
  }
  await report.locator("#report-include-processing").uncheck();
  assert.equal(await chapters.getByRole("group", { name: evidenceTitle, exact: true }).count(), 0);
  assert.equal(await preview.isVisible(), false);
  assert.equal(await report.locator("#report-download-word").isDisabled(), true);
  await report.locator("[data-report-clear]").click();
  assert.equal(await chapters.locator(".report-chapter").count(), 0);
  assert.equal(await report.locator("#report-generate").isDisabled(), true);
  await report.locator("[data-report-select-all]").click();
  assert.equal(await raw.getByLabel("指标与明细表", { exact: true }).isChecked(), true);
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 880 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await checkParameters(page);
    await checkReport(page);
    assert.deepEqual(errors, []);
    console.log("Verified seven modality forms, persistent favorites and presets, regenerated controls, schema changes, chapter selection, HTML and DOCX.");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
