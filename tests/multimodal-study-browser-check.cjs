const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { readFile } = require("node:fs/promises");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const assert = require("node:assert/strict");

async function main() {
  const browser = await chromium.launch({executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"]});
  try {
    const page = await browser.newPage({viewport: { width: 1360, height: 910 }});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(12000);
    await page.goto(pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href);
    const panel = page.locator("#dataset-view-multimodal"), study = panel.locator("[data-mm-study]");
    const control = key => study.locator("[data-study-" + key + "]");
    const step = key => study.locator('[data-study-step="' + key + '"]').click();
    const download = async key => {
      const [task] = await Promise.all([page.waitForEvent("download"), control(key).click()]);
      return readFile(await task.path(), "utf8");
    };
    const file = { name: "study-check.csv", mimeType: "text/csv", buffer: Buffer.from(
      "sample_id,image_f1,image_f2,audio_f1,audio_f2,text_f1,text_f2,text_caption\n" +
      Array.from({length: 18}, (_, i) => ["private-id"+i, i+1, 1, i+1, 1, i+2, 1, "private-caption"].join(",")).join("\n")) };
    await page.locator("#files").setInputFiles(file);
    await page.locator("#asset-list").getByText(file.name, { exact: true }).first().waitFor();
    await page.locator("#dataset-tab-multimodal").click();
    await study.waitFor();
    assert.equal(await control("space").inputValue(), "learned");
    await control("run").click();
    await control("matrix").waitFor();
    assert.match(await control("content").innerText(), /共现/);
    await step("retrieval");
    assert.match(await control("content").innerText(), /Top 1/);
    await step("compare");
    assert.match(await control("content").innerText(), /RMSE/);
    await step("fusion");
    assert.match(await control("content").innerText(), /分块加权拼接/);
    const csv = await download("csv");
    assert.equal(csv.trim().split(/\r?\n/).length, 19);
    assert.doesNotMatch(csv, /private-/);
    const first = JSON.parse(await download("json"));
    assert.equal(first.comparison.testRows.length, 6);
    assert.equal(first.fusion.width, 6);
    assert.doesNotMatch(JSON.stringify(first), /private-/);
    await control("space").selectOption("shared");
    assert.equal(await control("json").isVisible(), false);
    await control("run").click();
    assert.equal(JSON.parse(await download("json")).fusion.width, 2);
    await page.locator("#report-include-processing").check();
    assert.equal(await page.locator("[data-report-chapter-list] .report-chapter").filter({hasText: "跨模态检索、补全与三路融合"}).count(), 1);
    await panel.locator("[data-mm-run]").click();
    await panel.locator("[data-mm-result]").waitFor();
    await panel.locator("[data-dataset-example]").click();
    await page.waitForFunction(() => document.querySelector("[data-study-space]")?.value === "shared" &&
      document.querySelector("[data-mm-study]")?.innerText.includes("预置模拟"), undefined, {timeout: 60000});
    await control("run").click();
    await step("retrieval");
    const demo = JSON.parse(await download("json"));
    await control("lookup").locator(":scope > summary").click();
    await control("query").selectOption("49");
    assert.equal(await control("candidates").locator("tbody tr:first-child td").nth(1).innerText(), "50");
    const review = control("media-review");
    assert.equal(await review.locator("img,video,audio").count(), 0);
    await review.locator("summary").click();
    await page.waitForFunction(() => {
      const grid = document.querySelector("[data-study-review-grid]");
      const tracks = [...grid.querySelectorAll("audio")];
      return grid.querySelector("img")?.naturalWidth > 0 && tracks.length === 2 && tracks.every(track => track.duration > 0);
    });
    assert.equal(await review.locator("img").count(), 1);
    assert.equal(await review.locator("audio").count(), 2);
    assert.match(await review.innerText(), /候选音频 · 第 50 行/);
    assert.ok(await review.locator("img,audio").evaluateAll(nodes => nodes.every(node => node.src.startsWith("blob:"))));
    await control("media-choice").selectOption({ index: 1 });
    assert.doesNotMatch(await review.innerText(), /候选音频 · 第 50 行/);
    await review.locator("summary").click();
    await page.waitForFunction(() => !document.querySelector("[data-study-media-review] audio"));
    await control("query").selectOption("50");
    assert.equal(await control("candidates").locator("tbody tr:first-child td").nth(1).innerText(), "49");
    await control("lookup").locator(":scope > summary").click();
    assert.equal(demo.coverage.total, 60);
    assert.ok(demo.retrieval.suspected >= 1 && demo.fusion.count > 0 && demo.fusion.width === 3);
    assert.ok(demo.comparison.timed && demo.comparison.methods.every(m => Number.isFinite(m.mae)));
    assert.doesNotMatch(JSON.stringify(demo), /dispatch@|sample-0|\.png|\.wav|\.txt/);
    if (process.env.DATABEAUTY_STUDY_SCREEN) await study.screenshot({path: process.env.DATABEAUTY_STUDY_SCREEN});
    await page.setViewportSize({width: 390, height: 844});
    for (const key of ["coverage", "retrieval", "compare", "fusion"]) {
      await step(key);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, key);
    }
    await page.setViewportSize({width: 1360, height: 910});
    await control("settings").locator(":scope > summary").click();
    await panel.locator("[data-mm-offset]").fill("11");
    await panel.locator("[data-mm-pair]").selectOption("filename");
    const cross = key => page.locator("[data-cross-" + key + "]");
    await cross("example").click();
    await cross("left-modality").selectOption("video");
    await cross("right-modality").selectOption("text");
    await cross("run").click();
    await cross("save").click();
    assert.equal(await panel.locator("[data-mm-a]").inputValue(), "video");
    assert.equal(await panel.locator("[data-mm-b]").inputValue(), "text");
    assert.equal(await panel.locator("[data-mm-pair]").inputValue(), "manifest");
    assert.equal(await panel.locator("[data-mm-offset]").inputValue(), "0");
    await control("run").click();
    const paired = JSON.parse(await download("json"));
    assert.equal(paired.config.a, "video");
    assert.equal(paired.config.b, "text");
    assert.equal(paired.coverage.total, 24);
    assert.ok(paired.comparison.trainRows.length > 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({demo: {coverage: demo.coverage.total, retrieval: demo.retrieval.n, top1: demo.retrieval.top1,
      suspect: demo.retrieval.suspected, fused: demo.fusion.count, train: demo.comparison.trainRows.length, holdout: demo.comparison.testRows.length,
      errors: demo.comparison.methods.map(m => [m.key,m.mae])}, custom: {rows: first.coverage.total, holdout: first.comparison.testRows.length},
      reportRepeatedOnce: true, csvLines: 19, mobile: true}));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
