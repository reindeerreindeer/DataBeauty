(function startDataBeauty() {
  "use strict";

  const Core = globalThis.DataBeautyCore;
  const Media = globalThis.DataBeautyMedia;
  const Charts = globalThis.DataBeautyCharts;
  const DatasetInput = globalThis.DataBeautyDatasetInput;
  const IndexedTable = globalThis.DataBeautyIndexedTable;
  const JsonlStream = globalThis.DataBeautyJsonlStream;
  const CorpusQuality = globalThis.DataBeautyCorpusQuality;
  const CorpusWorkbench = globalThis.DataBeautyCorpusWorkbench;
  const projectJournal = globalThis.DataBeautyProject.createJournal();
  let projectPanel, modelAudit;
  const corpusTableLimit = 32 * 1024 * 1024;
  const $ = (id) => document.getElementById(id);
  const typeNames = { table: "表格", "indexed-table": "索引大表", audio: "音频", video: "视频", text: "文本", image: "图像" };
  const typeMarks = { table: "▦", "indexed-table": "▦", audio: "∿", video: "▸", text: "≡", image: "▧" };
  const typeColors = { series: "#233d68", audio: "#246691", video: "#245377", text: "#2c43a8" };
  const state = {
    assets: [],
    activeAsset: "",
    currentTable: "",
    modelTable: "",
    sequence: 0,
    series: null,
    clock: 0,
    clockStart: 0,
    clockEnd: 0,
    mediaAnimation: null,
    playbackOrigin: 0,
    report: null,
    reportVersion: 0,
    batchSequence: 0,
    demoBusy: false
  };
  const integer = new Intl.NumberFormat("zh-CN");

  function html(input) {
    return String(input ?? "").replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[character]);
  }

  function formatNumber(number) {
    return Charts.number(number);
  }

  function percentage(value) {
    return Number.isFinite(value)
      ? new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 }).format(value)
      : "—";
  }

  function seconds(value) {
    return formatNumber(value) + " s";
  }

  function optionList(select, options, selected = "", placeholder = "") {
    select.replaceChildren();
    if (placeholder) select.append(new Option(placeholder, ""));
    for (const item of options) select.append(new Option(item.label, String(item.value)));
    const choice = String(selected);
    if (Array.from(select.options).some((option) => option.value === choice)) select.value = choice;
  }

  function assetById(id) {
    return state.assets.find((asset) => asset.id === id);
  }

  function notice(id, message, isError = false) {
    const element = $(id);
    element.textContent = message;
    element.classList.toggle("is-error", isError);
    if (id === "import-status" && $("asset-import-status")) {
      const sidebar = $("asset-import-status");
      sidebar.textContent = message;
      sidebar.classList.toggle("is-error", isError);
    }
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function jsonDownload(data, filename) {
    download(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }), filename);
  }

  function stripExtension(filename) {
    return filename.replace(/\.[^.]+$/, "");
  }

  function readableSize(bytes) {
    if (!Number.isFinite(bytes)) return "";
    if (bytes < 1024) return integer.format(bytes) + " B";
    if (bytes < 1024 * 1024) return formatNumber(bytes / 1024) + " KB";
    return formatNumber(bytes / (1024 * 1024)) + " MB";
  }

  function addAsset(asset) {
    const entry = { ...asset, id: "asset-" + ++state.sequence };
    if (entry.type === "table") entry.profile = Core.profileTable(entry.table);
    state.assets.push(entry);
    return entry;
  }

  async function readCorpus(file, base) {
    const info = await JsonlStream.inspect(file);
    let repairs = 0;
    const input = JsonlStream.records(file, { info, onProgress(progress) {
      repairs = progress.repairs ?? 0;
      const percent = progress.totalBytes > 0 ? Math.floor(100 * progress.bytes / progress.totalBytes) : 0;
      notice("import-status", file.name + " · 已扫描 " + integer.format(progress.rows) + " 条 · " + percent + "%");
    } });
    const { records, ...profile } = await CorpusQuality.profile(input, {
      sourceName: file.name, keepRecords: info.expandedBytes <= corpusTableLimit
    });
    if (!profile.rows) throw new Error("文件中没有 JSONL 记录。");
    const summaryOnly = !records;
    const table = summaryOnly ? CorpusWorkbench.domainTable(profile) : DatasetInput.tableFromRecords(records);
    const name = summaryOnly ? file.name + " · 全量分域汇总" : file.name;
    return addAsset({ ...base, name, table, corpus: { info, profile, repairs, summaryOnly } });
  }

  async function readIndexed(file, base) {
    const controller = new AbortController();
    const buttons = ["import-status", "asset-import-status"].map(id => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button secondary small";
      button.dataset.indexedCancelImport = "";
      button.textContent = "取消建立索引";
      button.addEventListener("click", () => controller.abort(), { once: true });
      $(id).after(button);
      return button;
    });
    try {
      const indexed = await IndexedTable.open(file, { signal: controller.signal, onProgress({ bytes, totalBytes, rows }) {
        notice("import-status", file.name + " · 正在建立行索引 " + Math.floor(100 * bytes / totalBytes) + "% · 已读 " +
          integer.format(rows) + " 条");
      } });
      return addAsset({ ...base, type: "indexed-table", indexed });
    } finally { for (const button of buttons) button.remove(); }
  }

  async function readAsset(file, type, demoKey = "", source = {}) {
    const base = { name: file.name, size: file.size, type, demoKey, file, sourcePath: file.name, ...source };
    if (type === "table") {
      if (JsonlStream.isXz(file.name)) return readCorpus(file, base);
      if (IndexedTable.shouldIndex(file)) return readIndexed(file, base);
      const delimiter = /\.tsv$/i.test(file.name) ? "\t" : undefined;
      const text = await DatasetInput.readText(file);
      const lineRecords = /\.(?:jsonl|ndjson)$/i.test(file.name) || file.type === "application/x-ndjson";
      const records = lineRecords || /\.json$/i.test(file.name) || file.type === "application/json";
      const table = records ? DatasetInput.recordsTable(text, lineRecords)
        : Core.parseDelimited(text, delimiter);
      return addAsset({ ...base, table });
    }
    if (type === "text") {
      const text = await DatasetInput.readText(file);
      return addAsset({ ...base, text, info: Media.inspectText(text, file.name) });
    }
    const url = URL.createObjectURL(file);
    try {
      let info;
      if (type === "audio") info = await Media.inspectAudio(file);
      if (type === "video") info = await Media.inspectVideo(url);
      if (type === "image") info = await Media.inspectImage(url);
      return addAsset({ ...base, url, info });
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }

  async function importFiles(files) {
    if (!files.length) return;
    const batchId = "import-" + ++state.batchSequence;
    const added = [];
    const problems = [];
    const folder = files[0].webkitRelativePath?.split("/")[0];
    const batchName = folder || (files.length === 1 ? files[0].name : "导入批次 " + state.batchSequence);
    notice("import-status", "正在读取 " + integer.format(files.length) + " 个文件…");
    async function importOne(file, sourcePath, batch) {
      const type = Media.classifyFile(file.name, file.type);
      const source = { ...batch, sourcePath };
      if (type === "unknown") {
        problems.push(sourcePath + " 的格式无法识别");
        return;
      }
      try {
        if (/\.(?:xlsx|xls|xlsb|xlsm|ods)$/i.test(file.name)) {
          for (const sheet of await DatasetInput.readWorkbook(file)) {
            const entry = addAsset({ ...source, sourcePath: sourcePath + "#" + sheet.sheetName, type: "table", file,
              name: file.name + " · " + sheet.sheetName, table: sheet.table });
            added.push(entry);
          }
        } else {
          added.push(await readAsset(file, type, "", source));
        }
      } catch (error) {
        problems.push(sourcePath + " · " + error.message);
      }
    }
    for (const [index, file] of files.entries()) {
      if (/\.zip$/i.test(file.name)) {
        try {
          const items = await DatasetInput.expandZip(file);
          const archiveBatch = { batchId: batchId + "-zip-" + index, batchName: file.name };
          for (const item of items) await importOne(item.file, item.sourcePath, archiveBatch);
          if (!items.length) problems.push(file.name + " 中没有文件");
        } catch (error) {
          problems.push(file.name + " · " + error.message);
        }
      } else {
        const path = DatasetInput.normalizePath(file.webkitRelativePath || file.name);
        await importOne(file, path, { batchId, batchName });
      }
    }
    const firstCorpus = added.find((asset) => asset.corpus);
    if (added.length) {
      selectImports(added);
      studio.selectFamily(globalThis.DataBeautyDatasetStudio.suggestFamily(added), (firstCorpus || added[0]).id);
      if (firstCorpus) {
        corpus.select(firstCorpus.id);
        markAsset(firstCorpus.id);
      } else corpus.hide();
    }
    const detail = problems.slice(0, 5).join("；");
    const scannedRows = added.reduce((sum, asset) => sum + (asset.indexed?.summary.rowCount ?? asset.corpus?.profile.rows ?? 0), 0);
    const summary = (added.length ? "已导入 " + added.length + " 项数据，可在「已导入数据」中切换。" : "") +
      (scannedRows ? "流式扫描 " + integer.format(scannedRows) + " 条记录。" : "") +
      (problems.length ? "有 " + problems.length + " 项未导入。" + (problems.length > 5 ? "以下为前 5 项。" : "") + detail : "");
    notice("import-status", summary, problems.length > 0);
    if (added.length && !problems.length) $("workspace").scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function selectImports(entries) {
    $("asset-search").value = "";
    const firstTable = entries.find((entry) => entry.type === "table");
    state.activeAsset = (firstTable || entries[0])?.id || state.activeAsset;
    const newTracks = Object.fromEntries(
      ["audio", "video", "text", "image"].map((type) => [
        type, entries.find((entry) => entry.type === type)?.id ||
          (firstTable && selectedTrack(type)?.demoKey ? "" : $(type + "-select").value)
      ])
    );
    renderAssetLists(newTracks);
    if (firstTable) {
      setTable(firstTable.id);
      setModelTable(firstTable.id);
      dashboard.setSources(state.assets.filter((asset) => asset.type === "table"), firstTable.id);
    }
    if (entries.some((entry) => entry.type === "audio")) {
      $("audio-offset").value = "0";
      $("hide-audio").checked = false;
    }
    if (entries.some((entry) => entry.type === "video")) $("video-offset").value = "0";
    renderMedia();
  }

  function loadTableExample(target) {
    let example = state.assets.find((asset) => asset.demoKey === "orders");
    if (!example) {
      example = addAsset({ ...globalThis.DataBeautyExamples.tableExample(), type: "table", demoKey: "orders" });
    }
    selectImports([example]);
    corpus.hide();
    studio.selectFamily("table", example.id);
    notice("import-status", "已载入模拟订单记录，可以清洗数据或配置大屏。");
    $(target).scrollIntoView({ block: "start", behavior: "smooth" });
  }

  async function loadDemo(scope) {
    if (state.demoBusy) return;
    const status = scope === "media" ? "media-status" : scope === "experiment" ? "model-status" : "import-status";
    state.demoBusy = true;
    for (const button of document.querySelectorAll("[data-demo]")) button.disabled = true;
    notice(status, "正在载入设备声振示例…");
    try {
      const demo = Core.makeDemo();
      const source = { batchId: "demo-bearing", batchName: "设备声振 · 模拟案例" };
      const findDemo = (key) => state.assets.find((asset) => asset.demoKey === key);
      const addDemo = (key, details) => findDemo(key) || addAsset({ ...source, ...details, demoKey: key });
      const signal = scope !== "experiment" ? addDemo("signal", { type: "table", name: "设备振动 · 合成时序.csv", table: demo.signal }) : null;
      const samples = scope !== "media" ? addDemo("samples", { type: "table", name: "设备状态 · 多模态训练样本.csv", table: demo.samples }) : null;
      const tracks = {};
      if (signal) {
        const transcript = [
          "WEBVTT", "", "00:00:00.000 --> 00:00:02.000", "轴承开始运转。观察振动的周期变化。", "",
          "00:00:02.500 --> 00:00:04.600", "巡检记录：这段振动可用于模拟连续断采。", "",
          "00:00:05.000 --> 00:00:08.000", "对照音频与振动的位置，校正采集时钟偏移。", "",
          "00:00:08.200 --> 00:00:10.900", "设备切到高负荷，听取约九秒处的短脉冲。", "",
          "00:00:11.600 --> 00:00:13.900", "负荷逐步回落。复核十二秒附近的异响。", "",
          "00:00:14.400 --> 00:00:16.000", "结束前出现一次尾部冲击，可用于检验偏移校正。"
        ].join("\n");
        const textTrack = addDemo("transcript", {
          type: "text",
          name: "设备巡检 · 模拟事件.vtt",
          text: transcript,
          info: Media.inspectText(transcript, "设备巡检.vtt")
        });
        let audio = findDemo("audio");
        if (!audio) {
          const column = demo.signal.columns.findIndex((name) => name.includes("振动"));
          const signalValues = demo.signal.rows.map((row) => Core.toNumber(row[column]));
          const step = Core.toNumber(demo.signal.rows[1][0]) - Core.toNumber(demo.signal.rows[0][0]);
          const wave = Media.createDemoAudio(signalValues, signalValues.length * step);
          audio = await readAsset(new File([wave], "设备声学 · 合成录音.wav", { type: "audio/wav" }), "audio", "audio", source);
        }
        tracks.audio = audio.id;
        tracks.text = textTrack.id;
      }
      if (!scope) tracks.video = tracks.image = "";
      renderAssetLists(tracks);
      if (signal) {
        state.clock = 0;
        $("audio-offset").value = "0.5";
        $("hide-audio").checked = false;
        setTable(signal.id);
        renderMedia();
      }
      if (samples) setModelTable(samples.id);
      if (scope === "media") {
        notice(status, "已载入媒体对齐示例。可拖动时间轴查看振动、录音和字幕，或调整音频偏移。");
      } else if (scope === "experiment") {
        notice(status, "已载入分类示例，并选择状态标签及两组特征。点击「运行比较」开始。");
      } else {
        corpus.hide();
        studio.selectFamily("multimodal", signal.id);
        notice(status, "已载入合成设备案例。时序、录音、事件记录和建模特征均可单独查看。");
        $("workspace").scrollIntoView({ block: "start", behavior: "smooth" });
      }
    } catch (error) {
      renderAssetLists();
      notice(status, "示例载入遇到问题。 " + error.message, true);
    } finally {
      state.demoBusy = false;
      for (const button of document.querySelectorAll("[data-demo]")) button.disabled = false;
    }
  }

  function assetGroupMarkup(key, group, expanded) {
    const folders = new Map();
    for (const asset of group.assets) {
      // File pickers can omit the directory. Keep such selections within their import batch.
      const path = asset.sourcePath || "";
      const folder = path.slice(0, path.lastIndexOf("/") + 1).replace(/\/$/, "");
      const type = asset.corpus ? "语料" : typeNames[asset.type];
      const id = JSON.stringify([key, folder, type]);
      if (!folders.has(id)) folders.set(id, { folder, type, items: [] });
      folders.get(id).items.push(asset);
    }
    const singleLabel = group.assets[0].file?.name || group.assets[0].name;
    const ownTitle = folders.size > 1 || (group.assets.length === 1 && group.label !== singleLabel);
    const heading = ownTitle ? '<h4 class="asset-group-title">' + html(group.label) + '</h4>' : "";
    const contents = Array.from(folders, ([id, { folder, type, items }]) => {
      if (items.length === 1) return assetRow(items[0]);
      const name = ownTitle && folder.startsWith(group.label + "/") ? folder.slice(group.label.length + 1) : folder;
      const title = ownTitle ? (name && name !== group.label ? name : type) :
        (folder && folder !== group.label && !folder.startsWith(group.label + "/") ? group.label + " / " + folder : folder || group.label);
      const unit = { 图像: "张", 音频: "段", 视频: "段" }[type] || "项";
      const count = (title === type ? "" : type + " · ") + integer.format(items.length) + " " + unit;
      return '<details class="asset-folder" data-folder="' + html(id) + '"' + (expanded.has(id) ? " open" : "") + '>' +
        '<summary title="' + html(title) + '"><span class="asset-meta"><strong>' + html(title) + '</strong>' +
        '<span>' + count + '</span></span></summary>' +
        items.map(assetRow).join("") + '</details>';
    }).join("");
    return '<section class="asset-group" data-label="' + html(group.label) + '">' + heading + contents + '</section>';
  }

  function renderAssetLists(trackOverrides = {}) {
    const box = $("asset-list");
    $("asset-count").textContent = String(state.assets.length);
    document.querySelector("[data-open-project]").hidden = !state.assets.length;
    $("media").querySelector(".media-panel").hidden = !state.assets.some(asset => asset.type !== "indexed-table");
    $("experiment").querySelector(".experiment-panel").hidden = !state.assets.some(asset => asset.type === "table");
    box.classList.toggle("has-files", state.assets.length > 0);
    const groups = new Map();
    for (const asset of state.assets) {
      const key = asset.batchId || (asset.demoKey ? "examples" : asset.derivedFrom ? "derived" : "files");
      const label = asset.batchName || (asset.demoKey ? "内置示例" : asset.derivedFrom ? "处理结果" : "文件");
      if (!groups.has(key)) groups.set(key, { label, assets: [] });
      groups.get(key).assets.push(asset);
    }
    const expanded = new Set([...box.querySelectorAll(".asset-folder")]
      .filter(el => (el.dataset.beforeSearch ?? String(el.open)) === "true").map(el => el.dataset.folder));
    box.innerHTML = state.assets.length ? Array.from(groups, ([key, group]) =>
      assetGroupMarkup(key, group, expanded)).join("") : '<p class="empty-note">尚未导入数据</p>';
    filterAssets();

    const tables = state.assets.filter((asset) => asset.type === "table");
    const tableOptions = tables.map((asset) => ({ label: asset.name, value: asset.id }));
    optionList($("table-select"), tableOptions, state.currentTable, "选择数据表");
    optionList($("model-table"), tableOptions, state.modelTable, "选择特征表");
    dashboard.setSources(tables);
    explorer.setSources(tables);
    studio.setSources(state.assets);
    crossSource?.setAssets(state.assets);
    corpus.setSources(state.assets);
    regmix.setSources(state.assets);
    reportTool?.setSources(state.assets);
    projectPanel?.refresh();
    for (const type of ["audio", "video", "text", "image"]) {
      const select = $(type + "-select");
      const selected = trackOverrides[type] ?? select.value;
      optionList(select, state.assets.filter((asset) => asset.type === type)
        .map((asset) => ({ label: asset.name, value: asset.id })), selected, "未选择" + typeNames[type]);
    }
  }

  function assetRow(asset) {
    const label = asset.corpus ? asset.file.name : asset.name;
    const rows = asset.indexed?.summary.rowCount ?? asset.corpus?.profile.rows ?? asset.table?.rows.length;
    const details = [asset.corpus ? "语料" : typeNames[asset.type], readableSize(asset.size),
      rows != null ? integer.format(rows) + " 条" : ""].filter(Boolean).join(" · ");
    const relativePath = asset.sourcePath && asset.sourcePath !== label ? asset.sourcePath : "";
    return '<div class="asset-item">' +
      '<button type="button" class="asset-select" data-view-asset="' + asset.id + '" title="' + html(relativePath || label) +
      '" aria-current="' + String(asset.id === state.activeAsset) + '">' +
      '<span class="asset-icon" aria-hidden="true">' + typeMarks[asset.type] + '</span>' +
      '<span class="asset-meta"><strong>' + html(label) + '</strong><span>' + html(details) + "</span>" +
      (relativePath ? '<small>' + html(relativePath) + '</small>' : "") + "</span></button>" +
      '<button type="button" class="asset-remove" data-remove-asset="' + asset.id + '" aria-label="移除 ' + html(label) + '" title="移除">×</button></div>';
  }

  function filterAssets() {
    const search = $("asset-search");
    search.parentElement.hidden = state.assets.length < 5 && !$("asset-list").querySelector(".asset-folder");
    if (search.parentElement.hidden) search.value = "";
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    for (const group of $("asset-list").querySelectorAll(".asset-group")) {
      const heading = group.dataset.label.toLowerCase();
      const before = visible;
      for (const row of group.querySelectorAll(".asset-item")) {
        row.hidden = !heading.includes(query) && !row.textContent.toLowerCase().includes(query);
        if (!row.hidden) visible++;
      }
      for (const folder of group.querySelectorAll(".asset-folder")) {
        folder.hidden = !folder.querySelector(".asset-item:not([hidden])");
        if (query) {
          folder.dataset.beforeSearch ??= String(folder.open);
          folder.open = !folder.hidden;
        } else if (folder.dataset.beforeSearch != null) {
          folder.open = folder.dataset.beforeSearch === "true";
          delete folder.dataset.beforeSearch;
        }
      }
      group.hidden = visible === before;
    }
    $("asset-search-info").hidden = !query;
    $("asset-search-info").textContent = visible ? "找到 " + visible + " 个文件" : "未找到文件，试试其他关键词。";
  }

  function markAsset(id) {
    state.activeAsset = id;
    for (const button of $("asset-list").querySelectorAll("[data-view-asset]")) {
      button.setAttribute("aria-current", String(button.dataset.viewAsset === id));
    }
  }

  function viewAsset(id) {
    const asset = assetById(id);
    if (!asset) return;
    markAsset(id);
    if (asset.corpus) corpus.select(asset.id);
    else corpus.hide();
    if (asset.type === "indexed-table") {
      studio.selectFamily("table", id);
      $("workspace").scrollIntoView({ block: "start", behavior: "smooth" });
      return;
    }
    studio.selectFamily(asset.type, asset.id);
    if (asset.type === "table") {
      setTable(id);
      dashboard.setSources(state.assets.filter((item) => item.type === "table"), id);
      $("workspace").scrollIntoView({ block: "start", behavior: "smooth" });
      return;
    }
    $(asset.type + "-select").value = id;
    onTrackChanged(asset.type);
    $("workspace").scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function removeAsset(id) {
    const asset = assetById(id);
    if (!asset) return;
    asset.indexed?.close();
    state.assets = state.assets.filter((item) => item.id !== id);
    projectJournal.removeSource(id);
    if (state.activeAsset === id) state.activeAsset = state.assets[0]?.id || "";
    renderAssetLists();
    const firstTable = state.assets.find((item) => item.type === "table");
    if (state.currentTable === id) setTable(firstTable?.id || "");
    if (state.modelTable === id) setModelTable(firstTable?.id || "");
    renderMedia();
    if (asset.url) URL.revokeObjectURL(asset.url);
    notice("import-status", "已从工作区移除 " + asset.name + "。");
  }

  function dataTable(headers, body) {
    const columnNames = headers.map((label) => '<th scope="col">' + html(label) + "</th>").join("");
    return '<table class="data-table"><thead><tr>' + columnNames + "</tr></thead><tbody>" + body + "</tbody></table>";
  }

  function inferTimeUnit(name) {
    return /毫秒|(?:^|[^a-z0-9])ms(?:$|[^a-z0-9])|(?:timestamp|time|date)ms$|millis(?:econds?)?$/i.test(name) ? "ms" : "s";
  }

  function indexOf(id) {
    return $(id).value === "" ? -1 : Number($(id).value);
  }

  function setTable(id) {
    const asset = assetById(id);
    state.currentTable = asset?.id || "";
    $("table-select").value = state.currentTable;
    const columns = asset?.profile.columns || [];
    const timeIndex = columns.findIndex((column) =>
      column.type === "time" || /^(时间|日期|时刻|timestamp|datetime|date|time)/i.test(column.name)
    );
    const numerics = columns.flatMap((column, index) =>
      column.type === "number" ? [{ label: column.name, value: index }] : []
    );
    const firstValue = numerics.find((item) => item.value !== timeIndex)?.value ?? "";
    optionList($("value-column"), numerics, firstValue, "选择数值字段");
    optionList($("time-column"), columns.map((column, index) => ({ label: column.name, value: index })),
      timeIndex < 0 ? "" : timeIndex, "选择时间字段");
    $("time-unit").value = inferTimeUnit(columns[timeIndex]?.name || "");
    for (const id of ["time-column", "value-column", "time-unit"]) $(id).disabled = !asset;
    updateSeries();
  }

  function updateSeries() {
    const table = assetById(state.currentTable)?.table;
    const valueIndex = indexOf("value-column"), timeIndex = indexOf("time-column");
    stopSync();
    state.series = null;
    let issue = "";
    try {
      if (table && valueIndex >= 0 && timeIndex >= 0) {
        state.series = Core.prepareSeries(table, { valueIndex, timeIndex, timeUnit: $("time-unit").value });
        if (!state.series.points.length) issue = "所选轨道没有可用的时间记录。";
      }
    } catch (error) {
      issue = error.message;
    }
    updateClockBounds();
    if (issue) notice("media-status", issue, true);
  }

  function showSeriesValue(time) {
    const node = $("media-series-value");
    const points = state.series?.points;
    node.hidden = !points?.length;
    if (!points?.length) return;
    let low = 0, high = points.length - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (points[middle].time < time) low = middle + 1;
      else high = middle;
    }
    const current = points[low], previous = points[low - 1];
    const point = previous && Math.abs(previous.time - time) <= Math.abs(current.time - time) ? previous : current;
    const name = $("value-column").selectedOptions[0]?.text || "时序读数";
    node.textContent = name + " · " + seconds(point.time) + " · " + formatNumber(point.raw);
  }

  function selectedTrack(type) {
    return assetById($(type + "-select").value);
  }

  function offset(type) {
    return Math.max(-86400, Math.min(86400, Number($(type + "-offset").value) || 0));
  }

  function activeTracks() {
    const audio = selectedTrack("audio");
    const video = selectedTrack("video");
    const text = selectedTrack("text");
    const tracks = [];
    if (state.series?.points.length && indexOf("time-column") >= 0) {
      tracks.push({ name: "时序", type: "series", start: 0, end: state.series.points.at(-1).time });
    }
    if (audio) tracks.push({
      name: "音频", type: "audio", start: offset("audio"), end: offset("audio") + audio.info.duration,
      missing: $("hide-audio").checked
    });
    if (video) tracks.push({
      name: "视频", type: "video", start: offset("video"), end: offset("video") + video.info.duration
    });
    if (text?.info.cues.length) tracks.push({
      name: "字幕", type: "text", start: text.info.cues.reduce((earliest, cue) => Math.min(earliest, cue.start), Infinity),
      end: text.info.cues.reduce((maximum, cue) => Math.max(maximum, cue.end), 0)
    });
    return tracks;
  }

  function reportAlignment() {
    const tracks = activeTracks().map((track) => ({
      ...track,
      source: track.type === "series"
        ? assetById(state.currentTable)?.name || ""
        : selectedTrack(track.type)?.name || ""
    }));
    const present = tracks.filter((track) => !track.missing);
    const starts = present.map((track) => track.start);
    const ends = present.map((track) => track.end);
    const table = assetById(state.currentTable)?.table;
    return {
      tracks,
      timeField: table?.columns[indexOf("time-column")] || "",
      span: present.length ? Math.max(...ends) - Math.min(...starts) : null,
      overlap: present.length >= 2 ? Math.max(0, Math.min(...ends) - Math.max(...starts)) : null
    };
  }

  async function scanAssetVideo(asset) {
    if (!asset.scan) asset.scan = await Media.scanVideo(asset.url, 10);
    renderVideoScan(asset);
    return asset.scan;
  }

  function updateClockBounds() {
    const tracks = activeTracks();
    const visible = tracks.filter((track) => !track.missing);
    state.clockStart = Math.min(0, ...visible.map((track) => track.start));
    state.clockEnd = Math.max(0, ...visible.map((track) => track.end));
    const span = state.clockEnd - state.clockStart || 1;
    state.clock = Math.max(state.clockStart, Math.min(state.clock, state.clockEnd));
    const slider = $("timeline");
    slider.min = String(state.clockStart);
    slider.max = String(state.clockEnd);
    slider.disabled = state.clockEnd <= state.clockStart;
    const play = $("play-sync");
    play.disabled = !visible.some((track) => track.type === "audio" || track.type === "video");
    $("timeline-tracks").innerHTML = tracks.length ? tracks.map((track) => {
      const position = track.missing ? 0 : (track.start - state.clockStart) / span * 100;
      const length = track.missing ? 100 : (track.end - track.start) / span * 100;
      const rangeLabel = track.missing ? "整路缺失" : seconds(track.start) + " 至 " + seconds(track.end);
      return `<div class="timeline-track">
        <span class="track-name">${html(track.name)}</span>
        <span class="track-lane" aria-hidden="true"><span class="track-bar${track.missing ? " missing-track" : ""}"
          style="left:${position}%;width:${length}%;background-color:${track.missing ? "#b4bdcb" : typeColors[track.type]}"></span></span>
        <span class="track-time">${html(rangeLabel)}</span></div>`;
    }).join("") : '<p class="empty-note">选择一份时序、音频、视频或带时间戳的字幕后显示时间轴。</p>';
    updateClockDisplay();
  }

  function mediaCard(title, asset, content) {
    return `<article class="media-card"><div class="media-card-heading"><span class="tag">${html(title)}</span>
      <strong title="${html(asset.name)}">${html(asset.name)}</strong></div>${content}</article>`;
  }

  function metaChips(items) {
    return '<div class="field-pills">' + items.map((item) => '<span class="chip">' + html(item) + "</span>").join("") + "</div>";
  }

  function renderMedia() {
    stopSync();
    const audio = selectedTrack("audio");
    const video = selectedTrack("video");
    const text = selectedTrack("text");
    const image = selectedTrack("image");
    $("audio-offset").disabled = !audio;
    $("video-offset").disabled = !video;
    $("hide-audio").disabled = !audio;
    const cards = [];
    if (audio) {
      const info = audio.info;
      const demoAlign = audio.demoKey === "audio" ? '<button type="button" class="button ghost small" data-media-action="align-demo">按案例时间戳对齐</button>' : "";
      const content = $("hide-audio").checked
        ? '<p class="empty-note">音频在当前时间轴中为缺失状态。取消模拟可恢复。</p>'
        : metaChips([seconds(info.duration), integer.format(info.sampleRate) + " Hz 解码采样率",
          info.channels + " 声道", "近满幅 " + percentage(info.clippedFraction), "静音采样 " + percentage(info.silenceFraction)]) +
          `<canvas class="audio-envelope" id="audio-waveform" role="img" aria-label="音频幅度包络"></canvas>
            <audio id="audio-player" controls preload="metadata" src="${html(audio.url)}"></audio>
            <div class="media-actions"><button type="button" class="button secondary small" data-media-action="normalize-audio" data-asset="${audio.id}">导出峰值归一化 WAV</button>${demoAlign}</div>`;
      cards.push(mediaCard("音频", audio, content));
    }
    if (video) {
      const info = video.info;
      const actions = `<div class="media-actions">
        <button type="button" class="button secondary small" data-media-action="scan-video" data-asset="${video.id}">抽帧检查黑帧</button>
        <button type="button" class="button ghost small" data-media-action="export-frame" data-asset="${video.id}">导出当前帧</button>
      </div><div id="video-scan"></div>`;
      cards.push(mediaCard("视频", video, metaChips([seconds(info.duration), info.width + " × " + info.height + " 像素"]) +
        `<video id="video-player" controls playsinline preload="metadata" src="${html(video.url)}"></video>` + actions));
    }
    if (text) {
      const info = text.info;
      const panel = info.cues.length
        ? '<p class="notice" id="active-cue">将时间轴拖到字幕区间。</p><div class="caption-list">' +
          info.cues.slice(0, 12).map((cue) => `<button class="button ghost small caption-item" type="button" data-seek="${cue.start}"><span>${html(seconds(cue.start))}</span> ${html(cue.text)}</button>`).join("") + "</div>"
        : '<pre class="text-preview">' + html(info.lines.slice(0, 22).join("\n").slice(0, 6500) || "文件没有可显示的文本。") + "</pre>";
      cards.push(mediaCard("文本", text, metaChips([info.lineCount + " 行", info.characterCount + " 字符",
        info.duplicateLines + " 个重复行", ...(info.cues.length ? [info.cues.length + " 条字幕"] : [])]) + panel +
        `<div class="media-actions"><button type="button" class="button secondary small" data-media-action="normalize-text" data-asset="${text.id}">导出规范化文本</button></div>`));
    }
    if (image) {
      cards.push(mediaCard("图像", image, metaChips([
        image.info.width + " × " + image.info.height + " 像素",
        "采样亮度 " + percentage(image.info.luminance),
        "透明像素 " + percentage(image.info.transparentFraction)
      ]) +
        `<img class="image-preview" src="${html(image.url)}" alt="${html(image.name)}" loading="lazy">`));
    }
    $("media-details").innerHTML = cards.length ? cards.join("") :
      '<p class="empty-note">导入音频、视频、文本或图像，即可查看各自的诊断与处理选项。</p>';
    if (video) renderVideoScan(video);
    for (const type of ["audio", "video"]) {
      const player = $(type + "-player");
      player?.addEventListener("timeupdate", () => {
        if (state.mediaAnimation !== null || player.dataset.programmaticSeek) return;
        state.clock = Math.max(state.clockStart, Math.min(state.clockEnd, player.currentTime + offset(type)));
        updateClockDisplay();
      });
      player?.addEventListener("seeked", () => { delete player.dataset.programmaticSeek; });
      player?.addEventListener("loadeddata", () => synchronizePlayers(false));
    }
    updateClockBounds();
    drawAudioChart();
  }

  function drawAudioChart() {
    const waveform = $("audio-waveform");
    const audio = selectedTrack("audio");
    if (waveform && audio) Charts.envelope(waveform, audio.info.envelope);
  }

  function renderVideoScan(asset) {
    const node = $("video-scan");
    if (!node || selectedTrack("video")?.id !== asset.id || !asset.scan) return;
    const canSelect = asset.scan.frames.filter((frame) => frame.black);
    node.innerHTML = '<p class="notice">抽查了 ' + asset.scan.frames.length + ' 帧，发现 ' + asset.scan.blackCount + ' 帧接近全黑。</p>' +
      (canSelect.length ? '<div class="media-actions">' + canSelect.map((frame) =>
        `<button type="button" class="button ghost small" data-seek="${frame.time + offset("video")}">${html(seconds(frame.time))}</button>`
      ).join("") + "</div>" : "");
  }

  function onTrackChanged(type) {
    if (type === "audio") {
      $("audio-offset").value = "0";
      $("hide-audio").checked = false;
    }
    if (type === "video") $("video-offset").value = "0";
    renderMedia();
    notice("media-status", "");
  }

  function updateClockDisplay() {
    $("timeline").value = String(state.clock);
    $("timeline-time").textContent = seconds(state.clock);
    const cueElement = $("active-cue");
    if (cueElement) {
      const text = selectedTrack("text");
      const cue = text?.info.cues.find((item) => item.start <= state.clock && state.clock < item.end);
      cueElement.textContent = cue ? cue.text : "当前时间没有字幕。";
    }
    showSeriesValue(state.clock);
  }

  function seek(time) {
    if (!Number.isFinite(time)) return;
    state.clock = Math.max(state.clockStart, Math.min(time, state.clockEnd));
    if (state.mediaAnimation !== null) state.playbackOrigin = performance.now() - state.clock * 1000;
    synchronizePlayers(state.mediaAnimation !== null, true);
    updateClockDisplay();
  }

  function synchronizePlayers(playing, forceSeek = false) {
    for (const type of ["audio", "video"]) {
      const player = $(type + "-player");
      if (!player || !Number.isFinite(player.duration)) continue;
      const localTime = state.clock - offset(type);
      if (localTime < 0 || localTime >= player.duration) {
        if (!player.paused) player.pause();
        if (forceSeek) setPlayerTime(player, Math.max(0, Math.min(localTime, player.duration)));
        continue;
      }
      if (forceSeek || Math.abs(player.currentTime - localTime) > 0.25) setPlayerTime(player, localTime);
      if (playing && player.paused && !player.dataset.starting) {
        player.dataset.starting = "true";
        player.play().catch((error) => {
          if (error.name !== "AbortError") {
            stopSync();
            notice("media-status", "浏览器未能同步播放。 " + error.message, true);
          }
        }).finally(() => { delete player.dataset.starting; });
      }
      if (!playing && !player.paused) player.pause();
    }
  }

  function setPlayerTime(player, time) {
    if (Math.abs(player.currentTime - time) < 0.002) return;
    player.dataset.programmaticSeek = "true";
    player.currentTime = time;
  }

  function stopSync() {
    if (state.mediaAnimation !== null) cancelAnimationFrame(state.mediaAnimation);
    state.mediaAnimation = null;
    for (const type of ["audio", "video"]) {
      const player = $(type + "-player");
      if (player && !player.paused) player.pause();
    }
    $("play-sync").textContent = "同步播放";
    $("play-sync").setAttribute("aria-pressed", "false");
  }

  function toggleSync() {
    if (state.mediaAnimation !== null) {
      stopSync();
      return;
    }
    if ($("play-sync").disabled) return;
    if (state.clock >= state.clockEnd) state.clock = state.clockStart;
    state.playbackOrigin = performance.now() - state.clock * 1000;
    $("play-sync").textContent = "暂停";
    $("play-sync").setAttribute("aria-pressed", "true");

    function tick(now) {
      state.clock = Math.min(state.clockEnd, (now - state.playbackOrigin) / 1000);
      updateClockDisplay();
      if (state.clock >= state.clockEnd) {
        stopSync();
        return;
      }
      synchronizePlayers(true);
      state.mediaAnimation = requestAnimationFrame(tick);
    }
    synchronizePlayers(true);
    state.mediaAnimation = requestAnimationFrame(tick);
  }

  async function handleMediaAction(button) {
    const action = button.dataset.mediaAction;
    const asset = assetById(button.dataset.asset);
    button.disabled = true;
    try {
      if (action === "align-demo") {
        $("audio-offset").value = "0";
        refreshOffsets();
        notice("media-status", "已按案例时间戳消除模拟时钟偏移。");
      } else if (action === "normalize-audio" && asset) {
        const normalized = Media.normalizedAudio(asset.info, -1);
        download(normalized, stripExtension(asset.name) + " · 峰值归一化.wav");
        notice("media-status", "已生成峰值调整到 −1 dBFS 的 WAV。");
      } else if (action === "normalize-text" && asset) {
        const normalized = Media.normalizeText(asset.text);
        const extension = asset.name.match(/\.[^.]+$/)?.[0] || ".txt";
        download(new Blob([normalized], { type: "text/plain;charset=utf-8" }), stripExtension(asset.name) + " · 规范化" + extension);
        notice("media-status", "已生成统一换行及 Unicode 字符形式的文本。");
      } else if (action === "scan-video" && asset) {
        notice("media-status", "正在抽取 10 帧检查亮度…");
        await scanAssetVideo(asset);
        notice("media-status", "视频抽帧分析已完成。");
      } else if (action === "export-frame" && asset) {
        const player = $("video-player");
        if (!player) return;
        const frame = await Media.captureFrame(player);
        download(frame, stripExtension(asset.name) + "-" + player.currentTime.toFixed(2) + "s.png");
        notice("media-status", "已导出当前视频帧。");
      }
    } catch (error) {
      notice("media-status", error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  function refreshOffsets() {
    updateClockBounds();
    seek(state.clock);
    const video = selectedTrack("video");
    if (video) renderVideoScan(video);
  }

  function setModelTable(id) {
    const entry = assetById(id);
    state.modelTable = entry?.id || "";
    modelAudit?.setTable(entry?.table || null);
    $("model-table").value = state.modelTable;
    const columns = (entry?.table.columns || []).map((name, index) => ({ value: index, label: name }));
    const labelIndex = columns.findIndex((column) => /^(状态|标签|类别|目标|label|target|class|status)$/i.test(column.label));
    const orderIndex = columns.findIndex((column) => /^(时间|日期|时刻|time|date)/i.test(column.label));
    optionList($("label-column"), columns, labelIndex >= 0 ? labelIndex : "", "选择二分类标签");
    optionList($("order-column"), columns, orderIndex >= 0 ? orderIndex : "", "按原始行序");
    $("label-column").disabled = !entry;
    $("order-column").disabled = !entry;
    for (const group of ["primary", "auxiliary"]) {
      const container = $(group + "-features");
      const autoPattern = group === "primary" ? /^(振动|vibration)[_ -]/i : /^(音频|声学|audio)[_ -]/i;
      const features = (entry?.profile.columns || []).flatMap((column, index) => {
        if (column.type !== "number") return [];
        const checked = entry.demoKey === "samples" && autoPattern.test(column.name);
        return [`<label class="feature-option chip"><input type="checkbox" value="${index}"${checked ? " checked" : ""}>
          <span title="${html(column.name)}">${html(column.name)}</span></label>`];
      });
      container.innerHTML = features.length ? features.join("") : '<span class="muted">从特征表中选择数值字段。</span>';
    }
    refreshFeatureAvailability();
    if (entry?.demoKey === "samples") {
      const index = (name) => entry.table.columns.indexOf(name);
      modelAudit?.applySettings({
        cutoffIndex: index("预测时点（秒）"),
        primaryAvailableIndex: index("振动记录入库（秒）"),
        auxiliaryAvailableIndex: index("音频记录入库（秒）"),
        labelAvailableIndex: index("标签确认（秒）"),
        timeUnit: "s", isolationSeconds: 60,
        featureAvailableIndices: { [index("维修结论码")]: index("维修记录入库（秒）") },
      });
    }
  }

  function refreshFeatureAvailability() {
    const labelIndex = indexOf("label-column");
    const order = indexOf("order-column");
    const containers = [$("primary-features"), $("auxiliary-features")];
    const ownInputs = containers.map((container) => [...container.querySelectorAll("input")]);
    for (const inputs of ownInputs) {
      for (const input of inputs) {
        if ([order, labelIndex].includes(Number(input.value))) {
          input.checked = false;
          input.disabled = true;
        } else {
          input.disabled = false;
        }
      }
    }
    clearReport();
  }

  function modelSettings() {
    function checked(id) {
      return [...$(id).querySelectorAll("input:checked")].map((input) => Number(input.value));
    }
    const timeIndex = indexOf("order-column");
    const entry = assetById(state.modelTable);
    const timeName = entry?.table.columns[timeIndex] || "";
    return {
      labelIndex: indexOf("label-column"),
      primaryIndices: checked("primary-features"),
      auxiliaryIndices: checked("auxiliary-features"),
      timeIndex,
      timeUnit: inferTimeUnit(timeName),
      trainFraction: 0.7,
      ...modelAudit?.settings()
    };
  }

  function clearReport() {
    state.reportVersion++;
    state.report = null;
    $("model-results").innerHTML = "";
    $("export-model").disabled = true;
    modelAudit?.refresh();
    modelAudit?.renderAudit(null);
    const settings = modelSettings();
    const canTrain = Boolean(state.modelTable && settings.labelIndex >= 0 &&
      settings.primaryIndices.length && settings.auxiliaryIndices.length);
    $("run-model").disabled = !canTrain;
    if (canTrain) notice("model-status", "已选择标签及两组特征，可以运行对照实验。");
    else notice("model-status", "选择二分类标签以及两组数值特征后运行。");
  }

  function runExperiment() {
    const asset = assetById(state.modelTable);
    if (!asset) return;
    const settings = modelSettings();
    const version = ++state.reportVersion;
    state.report = null;
    $("model-results").innerHTML = "";
    $("run-model").disabled = true;
    $("export-model").disabled = true;
    notice("model-status", "正在拟合训练窗口的缩放参数并训练模型…");
    setTimeout(() => {
      if (version !== state.reportVersion) return;
      try {
        const result = Core.evaluateModalExperiment(asset.table, settings);
        const stepId = recordStep({ sourceId: asset.id, kind: "experiment", title: "分类实验", settings,
          summary: experimentSummary(result) });
        state.report = { app: "DataBeauty", kind: "missing-modality-comparison", source: asset.name, settings, result, stepId };
        renderReport(result);
        modelAudit?.renderAudit(result);
        $("export-model").disabled = false;
        notice("model-status", "实验完成。前三个模型使用同一批留出样本，辅助模态均已遮蔽。");
      } catch (error) {
        modelAudit?.renderAudit(error);
        notice("model-status", error.message, true);
      } finally {
        $("run-model").disabled = false;
      }
    }, 35);
  }

  function renderReport(result) {
    const names = { baseline: "主模态基线", completion: "跨模态补全与融合", distilled: "教师蒸馏学生", teacher: "完整模态教师 · 参考" };
    const descriptions = {
      baseline: "主模态直接训练与推理",
      completion: "从主模态估计辅助特征，再做分类",
      distilled: "训练时学习教师的概率，推理时使用主模态",
      teacher: "仅在原始模态配对齐全的留出子集评估"
    };
    const notes = metaChips([
      "配对训练 " + result.trainCount + " 条",
      "主模态留出 " + result.testCount + " 条",
      "配对留出 " + result.pairedTestCount + " 条",
      "主模态缺失 " + result.missingPrimary + " 条",
      "辅助模态缺失 " + result.missingAuxiliary + " 条",
      "未纳入比较 " + result.droppedCount + " 条"
    ]);
    const methods = result.methods.map((method) => {
      const width = Number.isFinite(method.macroF1) ? Math.min(100, Math.max(0, 100 * method.macroF1)) : 0;
      const confusion = method.n > 0
        ? dataTable(["实际 ＼ 预测", ...result.classes],
          method.confusion.map((row, index) => "<tr><th scope='row'>" + html(result.classes[index]) + "</th>" +
            row.map((count) => "<td>" + html(count) + "</td>").join("") + "</tr>").join(""))
        : "<p>当前没有可用于教师参考的配对留出样本。</p>";
      return `<article class="result-row">
        <div><strong>${html(names[method.id] || method.id)}</strong><p class="muted">${html(descriptions[method.id] || "")}</p></div>
        <div><div class="score-label"><span>宏平均 F1</span><strong>${percentage(method.macroF1)}</strong></div>
          <div class="score-bar" aria-hidden="true"><div class="score-fill" style="width:${width}%"></div></div>
          <p class="muted">准确率 ${percentage(method.accuracy)} · n = ${method.n}</p></div>
        <details class="result-confusion"><summary>混淆矩阵</summary>${confusion}</details>
      </article>`;
    }).join("");
    const reconstruction = Number.isFinite(result.reconstructionMAE)
      ? '<p class="notice">配对留出样本上的辅助特征补全 MAE（训练标准化尺度）为 ' +
        html(formatNumber(result.reconstructionMAE)) + "。</p>" : "";
    $("model-results").innerHTML = notes + methods + reconstruction;
  }

  function exportReport() {
    if (state.report) jsonDownload(state.report, "DataBeauty-缺失模态实验.json");
  }

  function bindInputs() {
    const files = $("files");
    const directories = $("directories");
    let pendingImports = Promise.resolve();
    function queueImport(selection) {
      if (!selection.length) return;
      pendingImports = pendingImports.then(() => importFiles(selection))
        .catch((error) => notice("import-status", "导入遇到问题。 " + error.message, true));
    }
    for (const input of [files, directories]) input.addEventListener("change", () => {
      const selection = [...input.files];
      input.value = "";
      queueImport(selection);
    });
    const zone = $("drop-zone");
    zone.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      zone.classList.add("is-dragover");
    });
    zone.addEventListener("dragleave", (event) => {
      if (!event.relatedTarget || !zone.contains(event.relatedTarget)) zone.classList.remove("is-dragover");
    });
    zone.addEventListener("drop", (event) => {
      event.preventDefault();
      zone.classList.remove("is-dragover");
      queueImport([...(event.dataTransfer?.files || [])]);
    });
    $("table-select").addEventListener("change", (event) => setTable(event.target.value));
    $("value-column").addEventListener("change", updateSeries);
    $("time-unit").addEventListener("change", updateSeries);
    $("time-column").addEventListener("change", () => {
      const column = assetById(state.currentTable)?.table.columns[indexOf("time-column")] || "";
      $("time-unit").value = inferTimeUnit(column);
      updateSeries();
    });
    for (const type of ["audio", "video", "text", "image"]) {
      $(type + "-select").addEventListener("change", () => onTrackChanged(type));
    }
    for (const type of ["audio", "video"]) $(type + "-offset").addEventListener("change", refreshOffsets);
    $("hide-audio").addEventListener("change", renderMedia);
    $("timeline").addEventListener("input", (event) => seek(Number(event.target.value)));
    $("play-sync").addEventListener("click", toggleSync);

    $("model-table").addEventListener("change", (event) => setModelTable(event.target.value));
    $("label-column").addEventListener("change", refreshFeatureAvailability);
    $("order-column").addEventListener("change", refreshFeatureAvailability);
    for (const group of ["primary", "auxiliary"]) {
      const otherGroup = group === "primary" ? "auxiliary" : "primary";
      $(group + "-features").addEventListener("change", (event) => {
        const input = event.target;
        if (input.checked) {
          const equivalent = $(otherGroup + "-features").querySelector('input[value="' + input.value + '"]');
          if (equivalent) equivalent.checked = false;
        }
        clearReport();
      });
    }
    $("run-model").addEventListener("click", runExperiment);
    $("export-model").addEventListener("click", exportReport);

    document.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) return;
      const target = event.target.closest("button");
      if (!target) return;
      if (target.hasAttribute("data-import")) files.click();
      if (target.hasAttribute("data-import-directory")) directories.click();
      if (target.hasAttribute("data-demo")) loadDemo(target.dataset.demo);
      if (target.dataset.tableDemo) loadTableExample(target.dataset.tableDemo);
      if (target.dataset.viewAsset) viewAsset(target.dataset.viewAsset);
      if (target.dataset.removeAsset) removeAsset(target.dataset.removeAsset);
      if (target.dataset.mediaAction) handleMediaAction(target);
      if (target.hasAttribute("data-seek")) seek(Number(target.dataset.seek));
    });
    window.addEventListener("resize", () => {
      drawAudioChart();
    });
  }

  async function loadDatasetExample(family) {
    if (family === "table") { loadTableExample("workspace"); return; }
    const batch = { batchId: "demo-" + family, batchName: globalThis.DataBeautyExamples.names[family] };
    let items = state.assets.filter((asset) => asset.batchId === batch.batchId);
    try {
      if (!items.length) {
        const example = await globalThis.DataBeautyExamples.create(family);
        for (const item of example) {
          const asset = item.table
            ? addAsset({ ...batch, ...item, type: "table", demoKey: family })
            : await readAsset(item.file, item.type, family, { ...batch, sourcePath: item.sourcePath || item.file.name });
          items.push(asset);
        }
      }
      if (items.length) selectImports(items);
      if (family === "corpus" && items[0]) corpus.select(items[0].id);
      else corpus.hide();
      const view = family === "corpus" || family === "regmix" ? "table" : family;
      studio.selectFamily(view, items[0]?.id);
      notice("import-status", "已载入" + batch.batchName + "。");
    } catch (error) {
      if (items.length) selectImports(items);
      notice("import-status", "示例载入遇到问题。 " + error.message, true);
    }
  }

  function addDatasetTable(name, table, sourceId, project) {
    const base = String(name || "").replace(/\.csv$/i, "") || "处理结果";
    let filename = base + ".csv";
    let revision = 2;
    while (state.assets.some((asset) => asset.name === filename)) filename = base + " " + revision++ + ".csv";
    return addAsset({ type: "table", name: filename, table, derivedFrom: sourceId, project });
  }

  function saveDatasetTable(name, table, sourceId, project) {
    const entry = addDatasetTable(name, table, sourceId, project);
    renderAssetLists();
    setTable(entry.id);
    dashboard.setSources(state.assets.filter((asset) => asset.type === "table"), entry.id);
    markAsset(entry.id);
    return entry;
  }

  const dashboard = globalThis.DataBeautyDashboard.mount($("dashboard-app"));
  const explorer = globalThis.DataBeautyExplorer.mount($("dashboard-explorer"));
  const reportTool = globalThis.DataBeautyReports?.mount($("report-tools"), {
    getReview: () => studio.activeReview(),
    getAlignment: reportAlignment,
    getExperiment: () => state.report,
    scanVideo: scanAssetVideo,
    toWord: globalThis.DataBeautyReportWord.createWord,
    onEvidence: projectTrial,
    openWorkbench(family, id) {
      if (family === "corpus") {
        viewAsset(id);
        return;
      }
      studio.selectFamily(family, id);
      $("dataset-view-" + family).scrollIntoView({ block: "start", behavior: "smooth" });
    }
  });
  async function openReport(ids, workspace) {
    const sources = ids.flatMap(id => [id, ...(assetById(id)?.pairedSources || [])]);
    reportTool?.selectSources([...new Set(sources)], workspace);
    $("reports").scrollIntoView({ block: "start" });
    await reportTool?.generateReport();
    if (!$("report-preview").hidden) {
      $("report-tools").querySelector(".report-actions").scrollIntoView({ block: "start" });
      $("report-preview").setAttribute("tabindex", "-1");
      $("report-preview").focus({ preventScroll: true });
    }
  }

  function recordStep(step) {
    const id = projectJournal.record(step);
    const asset = assetById(step.sourceId);
    if (id && asset) {
      projectPanel?.offer({ assets: [asset], title: step.title, kind: step.kind, settings: step.settings,
        metrics: { ...step.summary, ...step.metrics }, table: step.outputTable, inputTable: step.inputTable });
    }
    projectPanel?.refresh();
    return id;
  }

  function attachEvidence(asset, evidence, stepId, family) {
    if (!asset || !evidence) return;
    reportTool?.addEvidence({ id: asset.id, family, assets: asset.assets ?? [asset] }, { ...evidence, stepId });
  }

  function projectTrial(asset, evidence) {
    const stepId = evidence.replay ? recordStep({ sourceId: asset.id, kind: "trial", settings: evidence.replay,
      title: evidence.title }) : undefined;
    attachEvidence(asset, evidence, stepId, "quality");
  }

  function captureDashboard() {
    const view = explorer.getView?.();
    if (!view) return false;
    const { sourceId, ...settings } = view;
    return Boolean(recordStep({ kind: "dashboard", sourceId, settings, title: "数据大屏视图" }));
  }

  function experimentContext() {
    const asset = assetById(state.modelTable);
    return { table: asset?.table || null, settings: modelSettings(), sourceName: asset?.name || "" };
  }

  function experimentSummary(result) {
    return { trainCount: result.trainCount, testCount: result.testCount,
      methods: result.methods.map(({ id, n, macroF1 }) => ({ id, n, macroF1 })) };
  }

  function pressureEvidence(result, sourceName) {
    const names = {
      baseline: "配对样本主模态", "all-primary": "全部可用主模态",
      "fallback-baseline": "观测融合／基线回退", "fallback-completion": "观测融合／补全回退",
      "fallback-distilled": "观测融合／蒸馏回退", teacher: "教师配对参考",
    };
    const { scenarios, pressure, audit } = result;
    return {
      title: sourceName + " · 缺失模态与时间错位压力测试",
      findings: [
        "在同一批 " + result.testCount + " 条留出记录上比较 " + scenarios.length + " 个模拟场景。",
        "随机种子 " + pressure.seed + "，" + (pressure.pattern === "contiguous" ? "连续遮蔽" : "随机遮蔽") +
          "。配对训练 " + result.trainCount + " 条，主模态可用训练 " + result.allPrimaryTrainCount + " 条。",
        ...(audit?.warnings || []),
      ],
      suggestions: ["偏移施加在特征表留出段，数值反映这批样本中的模拟表现。教师只在仍可配对的子集评估。",
        "用不同种子、设备和独立时段复验收益和退化场景。"],
      tables: [{ caption: "各场景的实际缺失与 Macro-F1",
        headers: ["模拟偏移（秒）", "模拟遮蔽", "实际缺失", "方法", "有效数", "Macro-F1"],
        rows: scenarios.flatMap((scenario) => scenario.methods.map((method) => [scenario.shiftSeconds,
          percentage(scenario.missingRate), scenario.actualMissingCount + " / " + result.testCount,
          names[method.id] || method.id, method.n, percentage(method.macroF1)])) }],
      plots: [{ title: "各场景补全回退 Macro-F1", type: "bar", unit: "%",
        labels: scenarios.map((scenario) => scenario.shiftSeconds + " s · " + percentage(scenario.missingRate)),
        values: scenarios.map((scenario) => {
          const value = scenario.methods.find((method) => method.id === "fallback-completion")?.macroF1;
          return Number.isFinite(value) ? 100 * value : null;
        }) }],
    };
  }

  function stressEvidence(payload) {
    const asset = assetById(state.modelTable);
    if (!asset || asset.name !== payload.sourceName) return;
    const settings = { model: payload.settings, pressure: payload.pressure };
    const stepId = recordStep({ sourceId: asset.id, kind: "stress", settings, title: "缺失模态与时间错位压力测试",
      summary: { testCount: payload.result.testCount } });
    attachEvidence(asset, pressureEvidence(payload.result, asset.name), stepId, "pressure");
  }

  function restoreExperimentControls(asset, settings) {
    setModelTable(asset.id);
    $("label-column").value = String(settings.labelIndex);
    $("order-column").value = settings.timeIndex >= 0 ? String(settings.timeIndex) : "";
    refreshFeatureAvailability();
    for (const [group, key] of [["primary", "primaryIndices"], ["auxiliary", "auxiliaryIndices"]]) {
      for (const input of $(group + "-features").querySelectorAll("input")) {
        input.checked = settings[key].includes(Number(input.value));
      }
    }
    modelAudit?.applySettings?.(settings.audit);
    clearReport();
  }

  function restoreExperiment(asset, step, result, stepId) {
    restoreExperimentControls(asset, step.settings);
    state.report = { app: "DataBeauty", kind: "missing-modality-comparison", source: asset.name,
      settings: step.settings, result, stepId };
    renderReport(result);
    modelAudit?.renderAudit(result);
    $("export-model").disabled = false;
    notice("model-status", "已按项目清单重算分类实验。");
  }

  async function applyProject(manifest, replay) {
    const restored = new Map();
    const needed = new Map();
    const toReport = new Set();
    const pendingEvidence = [];
    let lastTable, lastModel, lastChart;
    if ([...replay.bindings.values()].some((asset) => !assetById(asset.id))) {
      throw new Error("重跑期间源数据已移除，请重新导入后重试。");
    }
    for (const { input } of manifest.steps) if (input.step) {
      if (!needed.has(input.step)) needed.set(input.step, new Set());
      needed.get(input.step).add(input.output);
    }
    for (const step of manifest.steps) {
      const result = replay.results.get(step.id);
      const asset = step.input.source ? replay.bindings.get(step.input.source) : restored.get(step.input.step)?.[step.input.output];
      const stepId = recordStep({ id: step.id, kind: step.kind, title: step.title, sourceId: asset.id, settings: step.settings,
        outputTable: result.table, summary: step.summary });
      if (result.table) {
        const outputs = [];
        for (const index of new Set([0, ...(needed.get(step.id) || [])])) {
          const item = index === 0 ? { name: step.title, table: result.table } : result.extras[index - 1];
          outputs[index] = addDatasetTable(stripExtension(asset.name) + " · " + item.name, item.table, asset.id,
            { step: stepId, output: index });
        }
        restored.set(step.id, outputs);
        lastTable = outputs[0];
      }
      if (result.evidence) {
        const evidence = { ...result.evidence };
        if (result.table) evidence.title = asset.name + " · " + evidence.title;
        pendingEvidence.push({ asset, evidence, stepId, family: step.kind });
        toReport.add(asset.id);
      }
      if (step.kind === "experiment") lastModel = { asset, step, result: result.experiment, stepId };
      if (step.kind === "stress") lastModel = { asset, step, pressure: result.pressure, stepId };
      if (step.kind === "dashboard") lastChart = { ...step.settings, sourceId: asset.id };
    }
    renderAssetLists();
    for (const item of pendingEvidence) attachEvidence(item.asset, item.evidence, item.stepId, item.family);
    if (toReport.size) reportTool?.selectSources([...toReport]);
    if (lastTable) {
      markAsset(lastTable.id);
      studio.selectFamily("table", lastTable.id);
    }
    if (lastModel?.pressure) {
      restoreExperimentControls(lastModel.asset, lastModel.step.settings.model);
      modelAudit?.renderPressure(lastModel.pressure);
    } else if (lastModel) restoreExperiment(lastModel.asset, lastModel.step, lastModel.result, lastModel.stepId);
    if (lastChart) explorer.restoreView?.(lastChart);
  }

  const replayHandlers = {
    table: (asset, step) => globalThis.DataBeautyTabularWorkbench.runTable(asset.table, step.settings),
    time: (asset, step) => globalThis.DataBeautyTabularWorkbench.runTime(asset.table, step.settings),
    experiment: (asset, step) => {
      const experiment = Core.evaluateModalExperiment(asset.table, step.settings);
      return { experiment, summary: experimentSummary(experiment) };
    },
    stress: (asset, step) => {
      const result = Core.runModalPressureExperiment(asset.table, step.settings.model, step.settings.pressure);
      return { pressure: result, evidence: pressureEvidence(result, asset.name) };
    },
    trial: async (asset, step) => {
      const { kind, config } = step.settings;
      const evidence = kind === "corpus-thresholds" ? await CorpusWorkbench.compareEvidence(asset, config) :
        globalThis.DataBeautyQualityWorkbench.materializeEvidence(asset, step.settings);
      return { evidence };
    },
    dashboard: () => ({}),
  };

  modelAudit = globalThis.DataBeautyModelAudit?.mount($("model-audit"), {
    onChange: clearReport, getContext: experimentContext, onEvidence: stressEvidence,
  });
  projectPanel = globalThis.DataBeautyProject.mount($("project-workbench"), {
    journal: projectJournal, download, getAssets: () => state.assets,
    apply: applyProject, handlers: replayHandlers, captureDashboard,
  });
  const corpus = CorpusWorkbench.mount($("corpus-workbench"), {
    download, saveTable: saveDatasetTable, openReport, onEvidence: projectTrial,
    onSelect(id) {
      markAsset(id);
      studio.selectFamily("table", id);
    }
  });
  const regmix = globalThis.DataBeautyRegMixWorkbench.mount($("regmix-workbench"), {
    download, saveTable: saveDatasetTable,
    onDiagnostic: (assets, evidence) => {
      const id = assets.map((asset) => asset.id).join("-");
      reportTool?.addEvidence({ id, family: "regmix", assets }, evidence);
    }
  });
  const studio = globalThis.DataBeautyDatasetStudio.mount($("dataset-workbench"), {
    download,
    onSelect(dataset) {
      if (!dataset?.assets.length) return;
      const selected = dataset.assets.find(item => item.id === state.activeAsset) || dataset.assets[0];
      if (selected.id !== state.activeAsset) markAsset(selected.id);
      if (!selected.corpus) corpus.hide();
    },
    downloadZip: async (name, items) => download(await DatasetInput.makeZip(items), name),
    saveTable: saveDatasetTable,
    onDiagnostic: (dataset, evidence) => reportTool?.addEvidence(dataset, evidence),
    onRecord: recordStep,
    onRun: (dataset, run) => {
      const assets = run.sourceId ? dataset.assets.filter(asset => asset.id === run.sourceId) : dataset.assets;
      for (const asset of assets) if (asset.indexed) reportTool?.sourceChanged?.(asset.id);
      projectPanel?.offer({ ...run, kind: dataset.family, assets });
    },
    openReport,
    openDashboard: (id) => {
      explorer.openSource(id, "time");
      $("dashboard").scrollIntoView({ block: "start", behavior: "smooth" });
    },
    loadExample: loadDatasetExample
  });
  const crossSource = globalThis.DataBeautyCrossSource?.mount?.($("cross-source"), {
    download, openReport,
    onExample() {
      const items = globalThis.DataBeautyCrossSource.examples().map((item, index) => {
        const demoKey = "join-" + index;
        return state.assets.find(asset => asset.demoKey === demoKey) ||
          addAsset({ ...item, type: "table", demoKey, batchId: "demo-pair", batchName: "跨表配对 · 合成示例" });
      });
      selectImports(items);
      return { leftId: items[0].id, rightId: items[1].id };
    },
    saveTable(name, table, sourceIds) {
      const entry = addDatasetTable(name, table, sourceIds[0]);
      entry.pairedSources = [...sourceIds];
      selectImports([entry]);
      corpus.hide();
      studio.selectFamily("multimodal", entry.id);
      $("workspace").scrollIntoView({ block: "start" });
      return entry;
    },
    onDiagnostic(assets, evidence) {
      reportTool?.addEvidence({ id: assets.map(asset => asset.id).join("-"), family: "cross-source", assets }, evidence);
    },
    onRun(assets, run) { projectPanel?.offer({ ...run, kind: "multimodal", assets }); }
  });
  $("asset-search").addEventListener("input", filterAssets);
  document.querySelector("[data-open-project]").addEventListener("click", () => {
    $("project-workbench").open = true;
    $("project-workbench").scrollIntoView({ block: "start" });
    $("project-workbench").querySelector("summary")?.focus({ preventScroll: true });
  });
  document.querySelector("[data-paired-workbench]").addEventListener("click", () => {
    corpus.hide();
    studio.selectFamily("multimodal");
    $("dataset-workbench").scrollIntoView({ block: "start" });
    $("dataset-tab-multimodal").focus({ preventScroll: true });
  });
  globalThis.DataBeautyWorkflow?.trackNavigation(document);
  renderAssetLists();
  setTable("");
  setModelTable("");
  renderMedia();
  bindInputs();
})();
