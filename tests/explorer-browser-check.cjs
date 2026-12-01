const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1250, height: 960 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
    await page.goto(pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href);
    await page.evaluate(() => {
      const host = document.createElement("main");
      host.id = "explorer-check";
      document.body.prepend(host);
      window.explorerCheck = DataBeautyExplorer.mount(host);
      explorerCheck.setSources([{ id: "orders", name: "订单", table: {
        columns: ["城市", "省份", "销量（件）", "日期", "批次", "相对时间（毫秒）"],
        rows: [["杭州", "浙江", 10, "2026-11-02", "新", 0], ["宁波", "浙江", 20, "2026-11-02", "新", 10],
          ["广州", "广东", 40, "2026-11-02", "新", 20], ["武汉", "湖北", 20, "2026-11-03", "旧", 30]],
      } }]);
    });
    const control = (selector) => page.locator("#explorer-check " + selector);
    const set = async (selector, value) => {
      const input = control(selector);
      await input.fill(value);
      await input.press("Tab");
    };
    const drawn = (type) => control(`.explorer-plot[data-chart-type=${type}]`).waitFor({ timeout: 8000 });
    const view = () => page.evaluate(() => explorerCheck.getView());
    const visual = () => page.evaluate(() => {
      const engine = echarts.getInstanceByDom(document.querySelector("#explorer-check .explorer-plot"));
      const model = engine.getModel().getSeriesByIndex(0);
      const data = model.getData();
      const index = data.indexOfName("浙江省");
      return { color: data.getItemVisual(index, "style").fill, value: data.get("value", index), pieces: engine.getOption().visualMap[0].pieces };
    });
    await control("[data-plot-type]").selectOption("geoheat");
    await control('[data-plot-field="weight"]').selectOption("2");
    await drawn("geoheat");
    await control("[data-plot-legend-mode]").selectOption("lock", { timeout: 2500 });
    await drawn("geoheat");
    const original = await visual();
    assert.equal(original.value, 30);
    assert.ok(original.color);
    assert.deepEqual((await view()).legend.domain, [20, 40]);

    await control("[data-plot-filters] > summary").click();
    await control("[data-plot-category-field]").selectOption("4");
    await set("[data-plot-category-value]", "新");
    await control("[data-plot-time-field]").selectOption("3");
    await control("[data-plot-time-mode]").selectOption("calendar");
    await set("[data-plot-time-start]", "2026-11-02");
    await set("[data-plot-time-end]", "2026-11-02");
    await set("[data-plot-rows]", "1-3");
    await control("[data-plot-redraw]").click();
    await drawn("geoheat");
    assert.deepEqual(await visual(), original);
    assert.match(await control("[data-plot-status]").textContent(), /筛选后 3 \/ 4 行/);

    const position = await page.evaluate(() => {
      const engine = echarts.getInstanceByDom(document.querySelector("#explorer-check .explorer-plot"));
      const region = engine.getModel().getSeriesByIndex(0).coordinateSystem.getRegion("浙江省");
      const [x, y] = engine.convertToPixel({ seriesIndex: 0 }, region.getCenter());
      return { x, y };
    });
    await control(".explorer-plot").click({ position });
    await control("[data-plot-province-detail]").waitFor();
    assert.match(await control("[data-plot-province-detail]").textContent(), /浙江省.*销量（件）.*30.*匹配 2 条/s);
    assert.deepEqual(await control("[data-plot-province-detail] tbody tr td:first-child").allTextContents(), ["杭州市", "宁波市", "1", "2"]);

    const saved = await view();
    await control('[data-plot-field="method"]').selectOption("mean");
    await drawn("geoheat");
    assert.deepEqual((await view()).legend.domain, [15, 40]);
    assert.equal(await page.evaluate((snapshot) => explorerCheck.restoreView(snapshot), saved), true);
    await drawn("geoheat");
    assert.deepEqual(await view(), saved);
    assert.deepEqual(await visual(), original);

    await control("[data-plot-time-field]").selectOption("5");
    assert.equal(await control("[data-plot-time-mode]").inputValue(), "numeric");
    await set("[data-plot-time-end]", "10");
    await drawn("geoheat");
    assert.match(await control("[data-plot-status]").textContent(), /筛选后 2 \/ 4 行/);
    assert.deepEqual(await visual(), original);
    await set("[data-plot-category-value]", "无匹配");
    assert.equal(await control(".explorer-plot").isHidden(), true);
    assert.match(await control("[data-plot-status]").textContent(), /筛选后 0 \/ 4 行/);
    assert.deepEqual((await view()).legend, saved.legend);
    assert.equal(await page.evaluate((snapshot) => explorerCheck.restoreView(snapshot), saved), true);
    await drawn("geoheat");

    await control("[data-plot-legend-mode]").selectOption("follow");
    await drawn("geoheat");
    assert.notEqual((await visual()).color, original.color);
    const downloaded = page.waitForEvent("download");
    await control("[data-plot-png]").click();
    assert.match((await downloaded).suggestedFilename(), /\.png$/);

    await control("[data-plot-type]").selectOption("time");
    await drawn("time");
    assert.equal(await control("[data-plot-playback]").isVisible(), true);
    assert.equal(await control("[data-plot-position]").getAttribute("max"), "2");
    assert.match(await control("[data-plot-clock]").textContent(), /原表第 3 行/);
    await control("[data-plot-fullscreen]").click();
    await control('[data-plot-fullscreen]:text("退出全屏")').waitFor();
    await control("[data-plot-fullscreen]").click();
    await control('[data-plot-fullscreen]:text("全屏展示")').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate((snapshot) => explorerCheck.restoreView(snapshot), saved), true);
    await drawn("geoheat");
    assert.equal(await control("[data-plot-province-detail]").isVisible(), true);
    assert.equal(await page.evaluate(() => document.querySelector("#explorer-check").scrollWidth <= innerWidth + 1), true);
    await page.evaluate(() => explorerCheck.openSource("orders", "geoheat"));
    await drawn("geoheat");
    assert.deepEqual((await view()).legend, { mode: "follow", domain: null });
    assert.equal((await view()).filters.category.field, -1);
    assert.deepEqual(errors, []);
    console.log("Explorer browser verified: locked and following colors, composed filters, province click, restore, PNG, playback, fullscreen and mobile layout.");
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
