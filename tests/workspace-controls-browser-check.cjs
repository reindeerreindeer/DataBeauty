const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { unzipSync, strFromU8 } = require("../dist/vendor/fflate-0.8.2.js");
const { parseDelimited } = require("../dist/core.js");
const url = process.env.DATABEAUTY_URL || pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href;

async function folders(page) {
  await page.goto(url);
  const list = page.locator("#asset-list"), search = page.locator("#asset-search");
  await page.locator("#dataset-tab-image").click();
  await page.locator("#dataset-view-image [data-dataset-example]").click();
  const summary = list.locator(".asset-folder > summary");
  await summary.waitFor();
  assert.match(await summary.innerText(), /图像 · 8 张/);
  assert.equal(await list.locator(".asset-item:visible").count(), 0);
  await search.fill("印刷样张-04");
  const match = list.locator(".asset-item:visible");
  assert.equal(await match.count(), 1);
  await match.locator("[data-view-asset]").click();
  assert.match(await match.locator("[aria-current=true]").innerText(), /04\.png/);
  await search.clear();
  assert.equal(await match.count(), 0);
  await summary.click();
  assert.equal(await match.count(), 8);
  await search.fill("印刷样张-06");
  await match.locator("[data-remove-asset]").click();
  await search.clear();
  assert.equal(await match.count(), 7);
  assert.match(await summary.innerText(), /图像 · 7 张/);
  await page.reload();
  // Real directory picker, sibling directories, duplicate filenames and mixed file types.
  const temp = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(temp, "databeauty-folder-"));
  try {
    const png = Buffer.from(await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]), "base64");
    for (const folder of ["北区", "南区"]) {
      await fs.mkdir(path.join(directory, folder));
      for (let i = 1; i <= 8; i++) await fs.writeFile(path.join(directory, folder, i + ".png"), png);
    }
    await fs.writeFile(path.join(directory, "北区", "备注.txt"), "test");
    await page.locator("#directories").setInputFiles(directory);
    await summary.nth(1).waitFor();
    assert.equal(await summary.count(), 2);
    assert.equal(await match.count(), 1);
    assert.match(await match.innerText(), /备注/);
    await search.fill("南区/5.png");
    assert.equal(await match.count(), 1);
    assert.match(await match.locator("[data-view-asset]").getAttribute("title"), /南区\/5\.png/);
    await search.clear();
    assert.equal(await match.count(), 1);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.setViewportSize({ width: 1340, height: 820 });
  } finally {
    const folder = await fs.realpath(directory);
    if (path.dirname(folder) === temp && path.basename(folder).startsWith("databeauty-folder-")) {
      await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  console.log("Image group, search, removal, native folder paths, mixed types and mobile width verified.");
}

async function seasonality(page) {
  await page.goto(url);
  const rows = Array.from({ length: 48 }, (_, i) => {
    const level = 30 + 3 * i, wave = [0, .3, 0, -.3][i % 4];
    return [i, level * (1 + wave), level + 20 * wave].join(",");
  });
  await page.locator("#files").setInputFiles({ name: "季节性.csv", mimeType: "text/csv",
    buffer: Buffer.from(["时间,比例,固定", ...rows].join("\n")) });
  await page.locator("#asset-list [data-view-asset]").waitFor();
  await page.locator("#dataset-tab-time").click();
  const panel = page.locator("#dataset-view-time"), form = panel.locator(".dbt-form");
  const select = (key, value) => form.locator("[name=" + key + "]").selectOption(value);
  const choice = form.locator("[data-decomposition-recommendation]");
  const output = panel.locator(".dbt-decomposition-output");
  const run = () => form.locator("button[type=submit]").click();
  await select("valueIndex", "1");
  await form.locator("[name=period]").fill("4");
  await choice.filter({ hasText: "推荐乘性分解" }).waitFor();
  await select("valueIndex", "2");
  await choice.filter({ hasText: "推荐加性分解" }).waitFor();
  await select("decomposition", "multiplicative");
  await run();
  assert.match(await output.innerText(), /推荐加性分解。手动选择乘性分解/);
  await select("valueIndex", "1");
  await select("decomposition", "auto");
  await run();
  assert.match(await output.innerText(), /趋势项 × 季节因子 × 残差因子/);
  const [csv] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", { name: "下载 CSV", exact: true }).click()]);
  const result = parseDelimited(await fs.readFile(await csv.path(), "utf8"));
  const value = name => result.rows[8][result.columns.indexOf(name)];
  assert.equal(value("分解方式"), "乘性分解");
  assert.ok(Math.abs(value("趋势项") * value("季节因子") * value("残差因子") - Number(result.rows[8][2])) < 1e-7);
  await panel.locator("[data-dataset-report]").click();
  await page.locator("#report-preview").filter({ hasText: "推荐乘性分解" }).waitFor();
  const [word] = await Promise.all([page.waitForEvent("download"), page.locator("#report-download-word").click()]);
  const xml = strFromU8(unzipSync(await fs.readFile(await word.path()))["word/document.xml"]);
  assert.match(xml, /推荐乘性分解/);
  assert.match(xml, /季节因子/);
  await page.locator("#dataset-tab-time").click();
  await select("scaling", "minmax");
  await choice.filter({ hasText: "含零值或负值" }).waitFor();
  await select("decomposition", "multiplicative");
  await run();
  assert.equal(await output.count(), 0);
  assert.match(await panel.locator(".dbt-result").innerText(), /严格大于 0/);
  await select("decomposition", "none");
  assert.ok(await form.locator("[name=period]").isDisabled());
  assert.ok(await choice.isHidden());
  console.log("Automatic fit, manual choice, live reasoning, CSV reconstruction, Word report and nonpositive input verified.");
}

async function check() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(15000);
    await folders(page);
    await seasonality(page);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
