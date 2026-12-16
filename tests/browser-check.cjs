const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { parseDelimited } = require("../dist/core.js");

const { chromium } = require(process.env.DATABEAUTY_PLAYWRIGHT || "playwright");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = [];

async function until(check, description, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(85);
  }
  throw new Error(description);
}

async function checkWebsite(directory, page) {
  const js = async (expression) => {
    const result = await page.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception.description);
    return result.result.value;
  };
  const setField = (selector, value, event = "change") => js(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    input[input.type === "checkbox" ? "checked" : "value"] = ${JSON.stringify(value)};
    input.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
  })();`);
  const set = (id, value, event) => setField("#" + id, value, event);
  const upload = async (files) => {
    const { root } = await page.command("DOM.getDocument");
    const { nodeId } = await page.command("DOM.querySelector", { nodeId: root.nodeId, selector: "#files" });
    await page.command("DOM.setFileInputFiles", { nodeId, files });
  };
  const selectAsset = async (filename) => {
    const id = await js(`Array.from(document.querySelectorAll('#asset-list [data-view-asset]'))
      .find(button => button.querySelector('strong')?.textContent === ${JSON.stringify(filename)})?.dataset.viewAsset`);
    assert.ok(id, "The workspace asset list omitted " + filename);
    await js(`document.querySelector('#asset-list [data-view-asset="${id}"]').closest('details:not([open])')?.querySelector('summary').click()`);
    await page.click(`#asset-list [data-view-asset=${JSON.stringify(id)}]`);
    assert.equal(await js("document.querySelector('#asset-list [aria-current=true] strong')?.textContent"), filename);
    return id;
  };

  await page.command("Runtime.enable");
  await page.command("Page.enable");
  await page.command("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1050, deviceScaleFactor: 1, mobile: false });
  await page.command("Page.navigate", { url: pathToFileURL(path.resolve(__dirname, "../dist/index.html")).href });
  await until(() => js("document.readyState === 'complete' && Boolean(document.querySelector('[data-demo]'))"), "The DataBeauty page did not load");
  assert.match(await js("document.title"), /DataBeauty/);
  assert.equal(await js("document.querySelector('#dataset-view-table [data-dataset-lab]').hidden"), true);
  assert.equal(await js("document.querySelector('.hero-visual') === null"), true,
    "The hero should not show the dashboard card");
  assert.equal(await js("document.querySelector('.main-nav .nav-dashboard')?.getAttribute('href')"), "#dashboard");
  assert.equal(await js("document.querySelector('.hero [data-demo]')?.textContent.trim()"), "导入示例数据");
  assert.equal(await js("document.querySelector('#workspace-assets #asset-count')?.textContent"), "0");
  assert.equal(await js("Boolean(document.querySelector('#workspace-assets #asset-list'))"), true);
  assert.equal(await js(`(() => {
    const left = document.querySelector('#workspace-assets').getBoundingClientRect();
    const right = document.querySelector('.workspace-main').getBoundingClientRect();
    return left.width > 0 && left.right <= right.left;
  })()`), true, "The asset list should sit to the left of the desktop workbench");
  const heroBackground = await js("getComputedStyle(document.querySelector('.hero')).backgroundImage");
  assert.match(heroBackground, /blue-hour-snow\.webp/);
  assert.ok(await js("(async () => { const image = new Image(); image.src = './assets/blue-hour-snow.webp'; await image.decode(); return image.naturalWidth >= 1200; })()"));
  const brandFonts = await js("document.fonts.ready.then(() => [...document.fonts].filter(font => font.status === 'loaded').map(font => font.family))");
  assert.ok(brandFonts.includes("Allura") && brandFonts.includes("Pinyon Script"), "The two wordmark fonts should load locally");
  assert.notEqual(await js("getComputedStyle(document.querySelector('.brand-data')).fontFamily"),
    await js("getComputedStyle(document.querySelector('.brand-beauty')).fontFamily"));

  if (process.env.DATABEAUTY_SCREENSHOT) {
    await js("document.fonts.ready.then(() => true)");
    const picture = await page.command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await fs.writeFile(process.env.DATABEAUTY_SCREENSHOT, Buffer.from(picture.data, "base64"));
  }
  assert.equal(await js("document.querySelector('.quick-file-view') === null"), true,
    "The table and time-series tabs should be the workbench entry points");

  const normal = path.join(directory, "store-data.csv");
  await fs.writeFile(normal, "区域,营收,客户状态\n北区,10,活跃\n西区,15,活跃\n西区,15,活跃\n东区,,待核对\n");
  await upload([normal]);
  await until(() => js("document.querySelector('#dataset-view-table [data-dataset-source]').selectedOptions[0]?.textContent === 'store-data.csv' && !document.getElementById('dataset-view-table').hidden"),
    "A plain tabular import should open the normal data workbench");
  assert.equal(await js("document.getElementById('asset-count').textContent"), "1");
  assert.equal(await js("document.querySelector('#asset-list .asset-group [aria-current=true] strong')?.textContent"), "store-data.csv");
  assert.equal(await js("document.querySelectorAll('#dataset-view-table .dbt-source-preview tbody tr').length"), 4);
  await setField("#dataset-view-table .dbt-selectors label:first-child select", "dedupe");
  await page.click("#dataset-view-table .dbt-form button[type=submit]");
  assert.equal(await js("document.querySelectorAll('#dataset-view-table .dbt-comparison > :last-child tbody tr').length"), 3,
    "Duplicate removal should change the table preview to three records");
  await page.click('#dataset-view-table .dbt-exports button:has-text("保存为工作区数据集")');
  const derived = await until(() => js(`Array.from(document.getElementById('dashboard-source').options)
    .find(option => option.textContent.includes('store-data') && option.textContent.includes('重复'))?.value`),
    "Saving the processed table should make it available as a dashboard source");
  assert.equal(await js("document.querySelector('.dashboard-summary').open"), false);
  await page.click(".dashboard-summary > summary");
  await set("dashboard-source", derived);
  await until(() => js("document.getElementById('dashboard-breakdown')?.innerText.includes('西区')"),
    "The dashboard should aggregate the derived table");
  for (const selector of ["#dataset-view-table .dbt-metrics dd", ".dashboard-kpi-value span"]) {
    const font = await js("getComputedStyle(document.querySelector(" + JSON.stringify(selector) + ")).fontFamily");
    assert.match(font, /Segoe UI/, "Statistic cards should use the standard numeric font");
  }
  await set("dashboard-aggregation", "sum");
  const west = await js("Array.from(document.getElementById('dashboard-category').options).find(option => option.textContent.includes('西区')).value");
  await set("dashboard-category", west);
  const breakdown = await js("Array.from(document.querySelectorAll('#dashboard-breakdown tbody tr')).map(row => row.innerText)");
  assert.equal(breakdown.length, 1);
  assert.match(breakdown[0], /西区[\s\S]*15/);
  const all = await js("document.getElementById('dashboard-category').options[0].value");
  await set("dashboard-category", all);
  await page.click("[data-dashboard-fullscreen]");
  await until(() => js("Boolean(document.fullscreenElement) || document.querySelector('[data-dashboard-fullscreen]')?.textContent.includes('退出全屏')"),
    "The data screen should enter native or in-page full screen");
  if (process.env.DATABEAUTY_DASHBOARD_SCREENSHOT) {
    const picture = await page.command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await fs.writeFile(process.env.DATABEAUTY_DASHBOARD_SCREENSHOT, Buffer.from(picture.data, "base64"));
  }
  await page.click("[data-dashboard-fullscreen]");
  await until(() => js("!document.fullscreenElement && !document.querySelector('[data-dashboard-fullscreen]')?.textContent.includes('退出全屏')"),
    "The data screen should exit presentation mode");

  assert.equal(await js("document.querySelector('#media [data-demo=media]')?.textContent.trim()"), "导入示例数据");
  assert.equal(await js("document.querySelector('#experiment [data-demo=experiment]')?.textContent.trim()"), "导入示例数据");
  const assetCount = () => js("Number(document.getElementById('asset-count').textContent)");
  const mediaSelection = () => js(`["table-select", "audio-select", "text-select", "audio-offset", "timeline"]
    .map(id => document.getElementById(id).value)`);
  const initialCount = await assetCount();
  const initialMedia = await mediaSelection();
  const initialModel = await js("document.getElementById('model-table').value");

  await page.click("#experiment [data-demo=experiment]");
  await until(() => js("document.getElementById('model-status').textContent.includes('已载入分类示例')"),
    "The classification section should load its example feature table");
  assert.equal(await assetCount(), initialCount + 1);
  assert.deepEqual(await mediaSelection(), initialMedia);
  assert.match(await js("document.getElementById('model-table').selectedOptions[0].textContent"), /多模态训练样本/);
  assert.equal(await js("document.getElementById('label-column').selectedOptions[0].textContent"), "状态");
  assert.equal(await js("document.getElementById('run-model').disabled"), false);
  assert.equal(await js("document.querySelectorAll('#model-results .result-row').length"), 0);

  await set("model-table", initialModel);
  await page.click("#media [data-demo=media]");
  await until(() => js("document.getElementById('media-status').textContent.includes('已载入媒体对齐示例')"),
    "The media section should load the vibration, audio, and subtitle tracks");
  assert.equal(await assetCount(), initialCount + 4);
  assert.equal(await js("document.getElementById('model-table').value"), initialModel);
  assert.deepEqual(await js(`["table-select", "audio-select", "text-select"]
    .map(id => document.getElementById(id).selectedOptions[0].textContent)`), [
    "设备振动 · 合成时序.csv", "设备声学 · 合成录音.wav", "设备巡检 · 模拟事件.vtt",
  ]);
  assert.equal(await js("document.getElementById('time-column').disabled || document.getElementById('value-column').disabled"), false);
  assert.ok(await js("Boolean(document.querySelector('#media-details audio')) && Boolean(document.querySelector('#active-cue'))"));
  const demoMedia = await mediaSelection();
  await page.click("#media [data-demo=media]");
  assert.equal(await assetCount(), initialCount + 4);
  assert.deepEqual(await mediaSelection(), demoMedia);
  assert.equal(await js("document.getElementById('model-table').value"), initialModel);

  await set("audio-offset", "0.75");
  await set("timeline", "2", "input");
  const adjustedMedia = await mediaSelection();
  await js("window.checkedMediaPlayer = document.getElementById('audio-player')");
  await page.click("#experiment [data-demo=experiment]");
  assert.equal(await assetCount(), initialCount + 4);
  assert.deepEqual(await mediaSelection(), adjustedMedia);
  assert.equal(await js("window.checkedMediaPlayer === document.getElementById('audio-player')"), true);
  assert.match(await js("document.getElementById('model-table').selectedOptions[0].textContent"), /多模态训练样本/);
  console.log("Browser verified: independent media and classification example buttons, existing selections, and no duplicated assets.");

  await page.click(".hero [data-demo]");
  await until(() => js("!document.getElementById('dataset-view-multimodal').hidden && document.querySelector('#dataset-view-multimodal [data-dataset-source]').selectedOptions[0]?.textContent.includes('设备声振')"),
    "Loading the embedded case did not populate the multimodal workbench");
  await until(() => js("Boolean(document.getElementById('audio-select').value) && Boolean(document.querySelector('#media-details audio'))"), "The case did not load its audio track");
  assert.equal(await assetCount(), initialCount + 4);
  await set("hide-audio", true);
  assert.equal(await js("document.getElementById('play-sync').disabled"), true);
  assert.match(await js("document.getElementById('timeline-tracks').innerText"), /缺失/);
  await set("hide-audio", false);
  await set("audio-offset", "0.6");
  assert.match(await js("document.getElementById('timeline-tracks').innerText"), /0\.6/);
  await set("timeline", "2", "input");
  await until(() => js("Math.abs(document.querySelector('#media-details audio').currentTime - 1.4) < 0.04"), "Audio time did not respect the media offset");
  await set("timeline", "0.2", "input");
  await delay(180);
  assert.equal(await js("Number(document.getElementById('timeline').value)"), 0.2, "A programmatic seek must preserve time outside the selected audio track");

  await page.click("#dataset-tab-time");
  const demoTimeId = await js(`Array.from(document.querySelector('#dataset-view-time [data-dataset-source]').options)
    .find(option => option.textContent.includes('设备振动'))?.value`);
  assert.ok(demoTimeId, "The time-series workbench should list the embedded vibration data");
  await setField("#dataset-view-time [data-dataset-source]", demoTimeId);
  await setField("#dataset-view-time [name=scaling]", "zscore");
  await setField("#dataset-view-time [name=decomposition]", "additive");
  await setField("#dataset-view-time [name=period]", "32");
  await page.click("#dataset-view-time .dbt-form button[type=submit]");
  const demoResult = await js("document.querySelector('#dataset-view-time .dbt-result').innerText");
  assert.match(demoResult, /缩放量纲/);
  assert.match(demoResult, /加性季节分解/);

  await js("document.getElementById('run-model').click()");
  await until(() => js("document.querySelectorAll('#model-results .result-row').length >= 3"), "The browser did not train and evaluate the demo models");
  await js("document.querySelector('#primary-features input:checked').click()");
  assert.equal(await js("document.querySelectorAll('#model-results .result-row').length"), 0);

  const own = path.join(directory, "own.csv");
  const transcript = path.join(directory, "transcript.vtt");
  const records = path.join(directory, "records.json");
  const featureTable = path.join(directory, "paired-features.csv");
  await fs.writeFile(own, "timestamp_ms,value,comment,value_处理值\n0,1,=1+1,first\n1000,NA,<img src=x>,old\n2000,3,last,third\n3000,4,stable,fourth\n");
  await fs.writeFile(transcript, "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nLocal sample text\n");
  await fs.writeFile(records, JSON.stringify([{ index: 0, value: 5 }, { index: 1, value: 6, status: "ready" }]));
  const externalRows = Array.from({ length: 46 }, (_, i) =>
    [i, i % 2 + i / 100, i > 39 ? "" : i % 2 * 2 + i / 150, i % 2 ? "fault" : "normal"].join(","));
  await fs.writeFile(featureTable, ["time,primary,auxiliary,label", ...externalRows].join("\n"));
  const beforeBatch = Number(await js("document.getElementById('asset-count').textContent"));
  await upload([own, transcript, records, featureTable]);
  await until(() => js("Array.from(document.querySelectorAll('#asset-list [data-view-asset] strong')).some(name => name.textContent === 'own.csv')"),
    "Importing a real CSV did not make it available");
  assert.equal(Number(await js("document.getElementById('asset-count').textContent")), beforeBatch + 4);
  assert.deepEqual(await js(`Array.from(document.querySelectorAll('#asset-list .asset-group'))
    .map(group => Array.from(group.querySelectorAll('[data-view-asset] strong'), name => name.textContent))
    .find(names => names.includes('own.csv')).sort()`), ["own.csv", "paired-features.csv", "records.json", "transcript.vtt"]);
  const jsonId = await selectAsset("records.json");
  assert.equal(await js("document.querySelector('#dataset-view-table [data-dataset-source]').value"), jsonId);
  assert.match(await js("document.querySelector('#dataset-view-table .dbt-source-preview').innerText"), /ready/);
  const transcriptId = await js("Array.from(document.querySelectorAll('#text-select option')).find(option => option.textContent === 'transcript.vtt').value");
  await set("text-select", transcriptId);
  assert.match(await js("document.getElementById('media-details').innerText"), /Local sample text/);
  const ownId = await selectAsset("own.csv");
  assert.equal(await js("document.querySelector('#dataset-view-table .dbt-source-preview img') === null"), true);
  await page.click("#dataset-tab-time");
  await setField("#dataset-view-time [data-dataset-source]", ownId);
  await setField("#dataset-view-time [name=imputation]", "linear");
  assert.equal(await js("document.querySelector('#dataset-view-time [name=timeUnit]').value"), "ms");
  await page.click("#dataset-view-time .dbt-form button[type=submit]");
  assert.match(await js("document.querySelector('#dataset-view-time .dbt-status').textContent"), /输出 4 行/);

  await js(`(() => {
    const create = URL.createObjectURL.bind(URL);
    const click = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = (blob) => { window.checkedDownload = blob; return create(blob); };
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.checkedDownloadName = this.download;
      else click.call(this);
    };
  })();`);
  await page.click('#dataset-view-time .dbt-exports button:text-is("下载 CSV")');
  assert.match(await js("window.checkedDownloadName"), /\.csv$/);
  const exported = await js("window.checkedDownload.text()");
  const csv = parseDelimited(exported);
  const col = (name) => csv.columns.indexOf(name);
  assert.equal(csv.rows[1][col("value · 处理值")], "2");
  assert.equal(csv.rows[1][col("已插补")], "1");
  assert.equal(csv.rows[1][col("value_处理值")], "old");
  assert.equal(csv.rows[1][col("comment")], "<img src=x>");
  assert.equal(csv.rows[0][col("comment")], "'=1+1");
  await page.click('#dataset-view-time .dbt-exports button:text-is("下载 JSON")');
  const jsonResult = JSON.parse(await js("window.checkedDownload.text()"));
  assert.equal(jsonResult[0].comment, "=1+1");
  assert.equal(jsonResult[1].value, "NA");

  const featureId = await js("Array.from(document.querySelectorAll('#model-table option')).find(option => option.textContent === 'paired-features.csv').value");
  await set("model-table", featureId);
  await js("document.querySelector('#primary-features input[value=\"1\"]').click(); document.querySelector('#auxiliary-features input[value=\"2\"]').click(); document.getElementById('run-model').click()");
  await until(() => js("document.querySelectorAll('#model-results .result-row').length === 4"), "Custom paired features did not train all models");
  assert.match(await js("document.getElementById('model-results').innerText"), /辅助模态缺失 6 条/);
  await js("document.getElementById('export-model').click()");
  const report = JSON.parse(await js("window.checkedDownload.text()"));
  assert.equal(report.source, "paired-features.csv");
  assert.equal(report.app, "DataBeauty");
  assert.ok(report.result.pairedTestCount < report.result.testCount);

  if (process.env.DATABEAUTY_FFMPEG) {
    const jpeg = await js(`(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 90;
      const context = canvas.getContext("2d");
      return ["#000", "#ddd"].map(color => {
        context.fillStyle = color;
        context.fillRect(0, 0, 160, 90);
        return canvas.toDataURL("image/jpeg", 0.95).split(",")[1];
      });
    })();`);
    const frames = jpeg.flatMap((encoded) => Array(4).fill(Buffer.from(encoded, "base64")));
    const video = path.join(directory, "media-test.webm");
    const encoded = spawnSync(process.env.DATABEAUTY_FFMPEG, ["-framerate", "4", "-c:v", "mjpeg", "-f", "image2pipe",
      "-i", "pipe:0", "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", video],
    { input: Buffer.concat(frames), windowsHide: true });
    assert.equal(encoded.status, 0, encoded.stderr?.toString());
    await upload([video]);
    await until(() => js("Boolean(document.querySelector('#media-details video'))"), "The user video was not imported");
    await js("document.querySelector('[data-media-action=scan-video]').click()");
    await until(() => js("document.getElementById('video-scan').innerText.includes('发现 5 帧')"), "The sampled black frames were not identified");
    await set("timeline", "1.4", "input");
    await until(() => js("document.getElementById('video-player').readyState >= 2"), "The video did not decode a visible frame");
    await js("document.querySelector('[data-media-action=export-frame]').click()");
    await until(() => js("window.checkedDownloadName.endsWith('.png')"), "The current video frame did not export");
    assert.equal(await js("window.checkedDownload.type"), "image/png");
    console.log("Browser verified: video import, real black-frame sampling, and PNG frame export.");
  }

  const png = path.join(directory, "report-image.png");
  const imageData = await js(`(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 20;
    canvas.height = 10;
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, 10, 10);
    return canvas.toDataURL("image/png").split(",")[1];
  })();`);
  await fs.writeFile(png, Buffer.from(imageData, "base64"));
  await upload([png]);
  await until(() => js("Array.from(document.getElementById('image-select').options).some(option => option.textContent === 'report-image.png')"),
    "The report image was not imported");
  const chosenNames = ["own.csv", "transcript.vtt", "合成录音.wav", "report-image.png", "media-test.webm"];
  assert.equal(await js("document.getElementById('report-download-word')?.disabled"), true);
  await js(`(() => {
    for (const box of document.querySelectorAll('[data-report-source]')) {
      const label = box.closest('label')?.textContent || "";
      const selected = ${JSON.stringify(chosenNames)}.some((name) => label.includes(name));
      if (box.checked !== selected) box.click();
    }
  })();`);
  await set("report-include-alignment", true);
  await js("document.getElementById('report-generate').click()");
  await until(() => js("document.getElementById('report-preview')?.innerText.includes('report-image.png') && !document.getElementById('report-download-word').disabled"),
    "Generating a report must include selected image, table, text, and media assets");
  const reportText = await js("document.getElementById('report-preview').innerText");
  assert.match(reportText, /诊断发现/);
  assert.match(reportText, /处理建议/);
  assert.ok(await js("document.querySelectorAll('#report-preview img[src^=\"data:image/png\"]').length >= 4"));
  for (const name of chosenNames) {
    if (name.endsWith(".webm") && !process.env.DATABEAUTY_FFMPEG) continue;
    assert.ok(reportText.includes(name), "Report omitted " + name);
  }
  await js("document.getElementById('report-download-word').click()");
  assert.match(await js("window.checkedDownloadName"), /\.docx$/);
  const docx = Buffer.from(await js("window.checkedDownload.arrayBuffer().then(bytes => [...new Uint8Array(bytes)])"));
  assert.equal(docx.readUInt32LE(0), 0x04034b50);
  assert.match(docx.toString("utf8"), /report-image\.png/);
  assert.match(docx.toString("utf8"), /word\/media\/chart-1\.png/);
  if (process.env.DATABEAUTY_WORD_FIXTURE) await fs.writeFile(process.env.DATABEAUTY_WORD_FIXTURE, docx);
  await js("document.getElementById('report-download-html').click()");
  assert.match(await js("window.checkedDownloadName"), /\.html$/);
  assert.match(await js("window.checkedDownload.text()"), /transcript\.vtt/);
  assert.match(await js("window.checkedDownload.text()"), /data:image\/png;base64,/);
  console.log("Browser verified: a selected multimodal diagnostic report and real Word/HTML downloads.");

  const corpusName = "corpus-fixture.jsonl.xz";
  const corpusPath = path.join(directory, corpusName);
  // Two real XZ streams with CRC64 and CRC32, UTF-8 with BOM, a blank line,
  // quoted long ID, decomposed accent and bare NaN in a quality vector.
  const corpusParts = [
    Buffer.from("/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4AB6AHldAHeu0+dzkW2QMXJdIOKn8ZeemLFFVyLTarulkd2JzMdblabYv5yW23fxMV+MlTYR/ooW/fPcqNwAcX7U4uPEuV14aMpdDr8s5E1l0DGsQW5zfuTpb6/r6EKC7sRGupalCDejKaHKbM6ZBxX2wcgfftOi+zPqjz8ibgAAAAAApHKgFlmQorkAAZUBewAAAABdoA+xxGf7AgAAAAAEWVo=", "base64"),
    Buffer.alloc(4),
    Buffer.from("/Td6WFoAAAFpIt42AgAhARYAAAB0L+Wj4AC2AHVdAD2IiSaBk1OFtspWOz+c9d1VmkpG6ctAR4IfixYMSl5owwyZl1EvOpkBtCJLyB6cvbqOj6ksDkdcMRcyXKBJsDPpGbspxF/JbOVd1YPZvzf/ZgEYed9sLmXz59r1CS5gP13dtnBHl0FvEH24gt9bTp+MGtErAAAAAABN6lkYAAGNAbcBAAB/5nzdPjANiwIAAAAAAVla", "base64"),
  ];
  await fs.writeFile(corpusPath, Buffer.concat(corpusParts));
  await upload([corpusPath]);
  await until(() => js(`!document.getElementById('corpus-workbench').hidden &&
    document.querySelector('[data-corpus-source]').selectedOptions[0]?.textContent === ${JSON.stringify(corpusName)}`),
  "Importing a real XZ file should open the corpus workbench");
  const corpusId = await selectAsset(corpusName);
  assert.equal(await js("document.querySelector('[data-corpus-source]').value"), corpusId);
  assert.match(await js("document.querySelector('[data-corpus-coverage]').textContent"), /全量扫描 3 条 · 2 个来源域 · 3 条有正文 · 1 个非有限值/);
  assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-corpus-domains] tbody tr'),
    row => Array.from(row.cells, cell => cell.textContent).slice(0, 3))`), [["Books", "2", "2"], ["GitHub", "1", "1"]]);
  await page.click("#corpus-workbench details:has([data-corpus-sample]) > summary");
  assert.deepEqual(await js("Array.from(document.querySelectorAll('[data-corpus-sample] tbody tr'), row => row.cells[0].textContent)"), ["1", "3", "4"]);
  assert.match(await js("document.querySelector('[data-corpus-sample]').innerText"), /雪🙂/);
  await page.click("#corpus-workbench details:has([data-corpus-signals]) > summary");
  const signal = await js(`Array.from(document.querySelectorAll('[data-corpus-signals] tbody tr'),
    row => Array.from(row.cells, cell => cell.textContent)).find(row => row[0] === 'modernbert_readability[1]')`);
  assert.deepEqual(signal, ["modernbert_readability[1]", "2", "1", "0.5", "0.4", "0.6"]);

  await page.click("#corpus-workbench [data-corpus-report]");
  await until(() => js("document.getElementById('report-preview').innerText.includes('corpus-fixture.jsonl.xz · 语料全量诊断')"),
    "The corpus workbench should generate a report for the selected XZ file");
  const corpusReport = await js("document.getElementById('report-preview').innerText");
  assert.match(corpusReport, /全量扫描 3 条记录，展开 306 字节/);
  assert.match(corpusReport, /1 个非标准非有限数值记为缺失值/);
  assert.match(corpusReport, /modernbert_readability\[1\]/);

  await js("window.showSaveFilePicker = undefined; window.checkedDownloadName = '';");
  await page.click("#corpus-workbench .corpus-preprocess > summary");
  await setField("#corpus-workbench [data-corpus-domain]", "Books");
  await setField("#corpus-workbench [data-corpus-signal]", "modernbert_readability[0]");
  await setField("#corpus-workbench [data-corpus-low]", "0.8");
  await setField("#corpus-workbench [data-corpus-normalize]", true);
  await setField("#corpus-workbench [data-corpus-flatten]", true);
  await page.click("#corpus-workbench [data-corpus-export]");
  await until(() => js("window.checkedDownloadName === 'corpus-fixture-处理后.jsonl'"),
    "The filtered corpus should download a JSONL file");
  assert.match(await js("document.querySelector('[data-corpus-status]').textContent"), /已导出 1 条，筛除 2 条/);
  const corpusOutput = await js("window.checkedDownload.text()");
  assert.deepEqual(corpusOutput.split("\n").slice(1), [""]);
  assert.deepEqual(JSON.parse(corpusOutput), {
    id: "9007199254740993", _source_domain: "Books", content: "é\n雪🙂",
    "modernbert_readability[0]": 0.9, "modernbert_readability[1]": null,
  });
  console.log("Browser verified: concatenated XZ import, full corpus aggregates, physical line numbers, repair reporting, and filtered JSONL bytes.");

  if (process.env.DATABEAUTY_CORPUS_DIR) {
    const corpusDir = process.env.DATABEAUTY_CORPUS_DIR;
    const samples = [
      ["regmix_domain_sample.jsonl.xz", /全量扫描 138,034 条 · 17 个来源域/, 17],
      ["slimpajama_quality_signal_sample.jsonl.xz", /全量扫描 51,230 条.*108 个非有限值/, null],
    ];
    const mixName = "test_mixture_1m.csv";
    const lossName = "test_pile_loss_1m.csv";
    const actualPaths = [
      ...samples.map(([name]) => path.join(corpusDir, name)),
      path.join(corpusDir, "regmix_tables", mixName),
      path.join(corpusDir, "regmix_tables", lossName),
      path.join(corpusDir, "domain_mapping_guide.csv"),
    ];
    await Promise.all(actualPaths.map((name) => fs.access(name)));
    await upload(actualPaths);
    await until(async () => {
      const status = await js("document.getElementById('import-status').textContent");
      if (/项未导入/.test(status)) throw new Error(status);
      return /已导入 5 项数据.*189,264 条记录/.test(status);
    }, "The attached RegMix and SlimPajama corpora did not finish scanning", 240_000);
    for (const [name, coverage, expectedDomains] of samples) {
      await selectAsset(name);
      assert.match(await js("document.querySelector('[data-corpus-coverage]').textContent"), coverage);
      if (expectedDomains) assert.equal(await js("document.querySelectorAll('[data-corpus-domains] tbody tr').length"), expectedDomains);
      assert.ok(await js("document.querySelectorAll('[data-corpus-sample] tbody tr').length > 0"));
    }
    assert.equal(await js("document.querySelector('[data-regmix-mixture]').selectedOptions[0]?.textContent"), mixName);
    assert.equal(await js("document.querySelector('[data-regmix-loss]').selectedOptions[0]?.textContent"), lossName);
    await page.click("#regmix-workbench [data-regmix-run]");
    const regmix = await js("document.querySelector('[data-regmix-result]').innerText");
    assert.match(regmix, /index 对齐检查[\s\S]*配比表\s+256\s+256/);
    assert.match(regmix, /Pearson r/);
    assert.match(regmix, /domain_mapping_guide\.csv/);
    console.log("Browser verified: all 189,264 attached corpus records, 108 repaired SlimPajama values, and 256 aligned RegMix mixture/loss pairs with the supplied domain mapping.");
  }

  await js("document.querySelector('#dataset-tab-time').click(); document.querySelector('#dataset-view-time [data-dataset-example]').click()");
  await until(() => js("!document.querySelector('[data-dataset-play]').disabled && document.querySelector('#dataset-view-time select').selectedOptions[0]?.textContent.includes('站点温度')"),
    "The time-series workbench should provide its own sample table");
  assert.equal(await js("document.querySelector('#dataset-view-time [name=decomposition]').value"), "auto");
  assert.equal(await js("document.querySelector('#dataset-view-time [name=period]').value"), "48");
  await page.click("#dataset-view-time .dbt-form button[type=submit]");
  const components = await js("Array.from(document.querySelectorAll('#dataset-view-time .dbt-decomposition-output figcaption'), node => node.textContent)");
  assert.equal(components.length, 3);
  for (const title of ["趋势", "季节", "残差"]) assert.ok(components.some((caption) => caption.includes(title)));
  await js("document.querySelector('[data-dataset-play]').click()");
  await until(() => js("document.querySelector('[data-plot-type]').value === 'time' && !document.querySelector('[data-plot-playback]').hidden"),
    "The workbench must send the selected time series to the playable dashboard");
  await js("document.querySelector('[data-plot-rate]').value = '4'; document.querySelector('[data-plot-play]').click()");
  await until(() => js("Number(document.querySelector('[data-plot-position]').value) > 2 && document.querySelector('[data-plot-play]').textContent === '暂停'"),
    "Playback should advance on the timestamp axis");
  await js("document.querySelector('[data-plot-play]').click()");
  const stopped = await js("document.querySelector('[data-plot-position]').value");
  await delay(200);
  assert.equal(await js("document.querySelector('[data-plot-position]').value"), stopped, "Pausing should freeze the playhead");
  await js("const seek = document.querySelector('[data-plot-position]'); seek.value = '20'; seek.dispatchEvent(new Event('input', { bubbles: true }));");
  assert.match(await js("document.querySelector('[data-plot-clock]').textContent"), /UTC.*原表第/);
  console.log("Browser verified: time workbench handoff, time series playback, speed, pause, and seek.");

  await page.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await delay(150);
  assert.equal(await js("document.documentElement.scrollWidth <= innerWidth + 1"), true, "The mobile page has a horizontal page overflow");
  if (process.env.DATABEAUTY_MOBILE_SCREENSHOT) {
    await js("window.scrollTo({top: 0, behavior: 'instant'})");
    const picture = await page.command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await fs.writeFile(process.env.DATABEAUTY_MOBILE_SCREENSHOT, Buffer.from(picture.data, "base64"));
  }
  assert.deepEqual(errors, []);
  console.log("Browser verified: ordinary data cleaning, derived-table dashboard, filters and full screen, optional demo, media alignment, series analysis, custom model training, exports, and mobile layout.");
}

async function main() {
  const root = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(root, "databeauty-check-"));
  const browser = await chromium.launch({
    executablePath: process.env.DATABEAUTY_BROWSER,
    headless: true,
    args: ["--disable-gpu", "--log-file=" + path.join(directory, "chromium.log")]
  });
  try {
    const browserPage = await browser.newPage();
    browserPage.on("pageerror", (error) => errors.push(error.message));
    const session = await browserPage.context().newCDPSession(browserPage);
    await checkWebsite(directory, { command: session.send.bind(session), click: (selector) => browserPage.locator(selector).click() });
  } finally {
    await browser.close();
    const verified = await fs.realpath(directory);
    if (path.dirname(verified) === root && path.basename(verified).startsWith("databeauty-check-")) {
      await fs.rm(verified, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
