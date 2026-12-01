const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const http = require("node:http");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const { parseDelimited } = require("../dist/core.js");
const dist = path.resolve(__dirname, "../dist");

async function download(page, button) {
  const [item] = await Promise.all([page.waitForEvent("download"), button.click()]);
  return fs.readFile(await item.path());
}

async function main() {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const file = path.resolve(dist, "." + decodeURIComponent(url.pathname.slice("/DataBeauty".length)));
    if (!url.pathname.startsWith("/DataBeauty/") || !file.startsWith(dist + path.sep)) { response.writeHead(404).end(); return; }
    try {
      const bytes = await fs.readFile(file);
      const types = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".png": "image/png" };
      response.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" }).end(bytes);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.DATABEAUTY_BROWSER, args: ["--disable-gpu"] });
    const page = await browser.newPage({ acceptDownloads: true });
    const requests = [];
    page.on("request", request => requests.push([request.method(), request.url()]));
    await page.goto("http://127.0.0.1:" + server.address().port + "/DataBeauty/index.html");
    const texts = ["这次服务让人满意，整体体验很愉快。", "太糟糕了，我非常失望。", "I loved the excellent service.", "I hated this awful experience."];
    await page.locator("#files").setInputFiles({ name: "reviews.txt", mimeType: "text/plain", buffer: Buffer.from(texts.join("\n")) });
    const panel = page.locator("#dataset-view-text");
    await panel.locator("[data-ti-run]").click();
    await panel.locator("[data-ti-sentiment]").waitFor();
    assert.equal(requests.filter(([, url]) => /\/models\/db-/.test(url)).length, 0);
    await panel.locator("[name=sentimentEngine]").selectOption("neural");
    const weightPattern = "**/models/db-review-mlp-v1.js";
    await page.route(weightPattern, route => route.abort(), { times: 1 });
    await panel.locator("[data-ti-run]").click();
    await panel.locator("[data-ti-status].is-error").waitFor();
    await panel.locator("[data-ti-run]").click();
    await panel.locator("[data-ti-sentiment]").waitFor();
    const csv = parseDelimited((await download(page, panel.locator('[data-ti-action="text-csv"]'))).toString("utf8"));
    const labels = csv.rows.map(row => row[csv.columns.indexOf("情感标签")]);
    assert.deepEqual(labels, ["正向", "负向", "正向", "负向"]);
    assert.ok(csv.rows.every(row => row[csv.columns.indexOf("情感模型")] === "db-review-mlp-v1"));
    await panel.locator("[data-dataset-report]").click();
    await page.locator("#report-preview").getByText(/本地模型 db-review-mlp-v1/).first().waitFor();
    assert.match(await page.locator("[data-rh-latest]").textContent(), /文本预处理/);
    console.log("Text CSV and report verified:", labels.join(", "), "default weights absent, failed load retried.");

    const input = [116,132,118,138,105,128,119,133,110];
    const png = await page.evaluate(values => {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 3;
      const ctx = canvas.getContext("2d");
      const pixels = new Uint8ClampedArray(values.flatMap(value => [value, value, value, 255]));
      ctx.putImageData(new ImageData(pixels, 3, 3), 0, 0);
      return canvas.toDataURL().split(",")[1];
    }, input);
    await page.locator("#files").setInputFiles({ name: "noisy.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    const images = page.locator("#dataset-view-image");
    await images.locator("[name=width]").fill("3");
    await images.locator("[name=height]").fill("3");
    await images.locator("[name=denoise]").selectOption("neural");
    await images.locator("[data-ti-run]").click();
    await images.locator("[data-ti-comparison]").waitFor();
    const exported = await download(page, images.locator('[data-ti-action="image"]'));
    const output = await page.evaluate(async data => {
      const image = new Image(); image.src = "data:image/png;base64," + data; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext("2d"); ctx.drawImage(image, 0, 0);
      return [...ctx.getImageData(0, 0, canvas.width, canvas.height).data].filter((_, i) => i % 4 === 0);
    }, exported.toString("base64"));
    const mse = values => values.reduce((sum, value) => sum + (value - 122) ** 2, 0) / values.length;
    assert.equal(output.length, 9);
    assert.ok(mse(output) < mse(input));
    await images.locator("[data-dataset-report]").click();
    await page.locator("#report-preview").getByText(/本地降噪模型 db-patch-denoise-v1/).first().waitFor();
    assert.match(await page.locator("[data-rh-latest]").textContent(), /图像预处理/);
    assert.ok(requests.every(([method]) => method === "GET"));
    console.log("PNG decoded at 3x3:", output.join(","), "MSE", mse(input).toFixed(2), "->", mse(output).toFixed(2), "image report and run candidate verified.");
    await page.goto(pathToFileURL(path.join(dist, "index.html")).href);
    const ids = await page.evaluate(async () => Promise.all(["sentiment", "denoise"].map(async kind => (await DataBeautyLocalInference.load(kind)).id)));
    assert.deepEqual(ids, ["db-review-mlp-v1", "db-patch-denoise-v1"]);
    console.log("Both weight files loaded from file://.");
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
