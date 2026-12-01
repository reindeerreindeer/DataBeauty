(function exposeDatasetStudio(root) {
  "use strict";

  const families = {
    table: { label: "表格", mark: "▦", module: "DataBeautyTabularWorkbench" },
    time: { label: "时序", mark: "↝", module: "DataBeautyTabularWorkbench" },
    text: { label: "文本", mark: "Aa", module: "DataBeautyTextImageWorkbench" },
    image: { label: "图像", mark: "▧", module: "DataBeautyTextImageWorkbench" },
    audio: { label: "音频", mark: "∿", module: "DataBeautyAVWorkbench" },
    video: { label: "视频", mark: "▷", module: "DataBeautyAVWorkbench" },
    multimodal: { label: "多模态", mark: "⊞", module: "DataBeautyMultimodalWorkbench" }
  };
  const keys = Object.keys(families);

  function groupAssets(assets) {
    const batches = new Map();
    for (const asset of assets) {
      const id = asset.batchId || asset.id;
      if (!batches.has(id)) batches.set(id, []);
      batches.get(id).push(asset);
    }
    return batches;
  }

  function buildDatasets(assets, family) {
    const single = (asset) => ({ id: asset.id, name: asset.name, family, assets: [asset], table: asset.table || null });
    const tables = assets.filter((asset) => asset.type === "table");
    if (family === "table" || family === "time") return tables.map(single);
    const datasets = [];
    const admitted = new Set();
    for (const [id, items] of groupAssets(assets)) {
      const picked = family === "multimodal" ? items : items.filter((asset) => asset.type === family);
      const distinct = new Set(picked.map((asset) => asset.type));
      if (!picked.length || (family === "multimodal" && distinct.size < 2)) continue;
      const tableAsset = picked.find((asset) => asset.type === "table" && /manifest|samples|清单|配对|训练样本/i.test(asset.name)) ||
        picked.find((asset) => asset.type === "table");
      const name = picked.length === 1 ? picked[0].name : (items[0].batchName || items[0].name) + " · " + picked.length + " 个文件";
      datasets.push({ id, name, family, assets: picked, table: tableAsset?.table || null });
      for (const asset of picked) admitted.add(asset.id);
    }
    if (family === "text" || family === "multimodal") {
      datasets.push(...tables.filter((asset) => !admitted.has(asset.id) &&
        (family !== "text" || !asset.corpus?.summaryOnly)).map(single));
    }
    const media = assets.filter((asset) => asset.type !== "table");
    if (family === "multimodal" && new Set(media.map((asset) => asset.type)).size > 1 &&
        new Set(media.map((asset) => asset.batchId || asset.id)).size > 1) {
      datasets.push({ id: "all-media", name: "工作区全部媒体 · " + media.length + " 个文件", family, assets: media, table: null });
    }
    return datasets;
  }

  function suggestFamily(assets) {
    const unique = [...new Set(assets.map((asset) => asset.type))];
    if (unique.length > 1) return "multimodal";
    return keys.includes(unique[0]) ? unique[0] : "table";
  }

  function mount(host, { download, downloadZip, saveTable, onDiagnostic, onRecord, openReport, openDashboard, loadExample }) {
    host.innerHTML = '<div class="dataset-tabs" role="tablist" aria-label="数据类型"></div>';
    const tabs = host.firstElementChild;
    const views = new Map();
    let sources = [];
    let current = "table";

    for (const [family, config] of Object.entries(families)) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.id = "dataset-tab-" + family;
      tab.dataset.family = family;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", "dataset-view-" + family);
      tab.innerHTML = '<span aria-hidden="true">' + config.mark + '</span><strong>' + config.label + '</strong>';
      tabs.append(tab);

      const view = document.createElement("section");
      view.id = "dataset-view-" + family;
      view.className = "dataset-view panel";
      view.setAttribute("role", "tabpanel");
      view.setAttribute("aria-labelledby", tab.id);
      const demoLabel = family === "time" ? "导入温度断采示例" : family === "table" ? "导入示例" : "载入" + config.label + "示例";
      view.innerHTML = [
        '<header class="dataset-view-controls">',
        '<label class="field"><span>数据集</span><select data-dataset-source></select></label>',
        '<div class="actions">',
        family === "table" ? '<label class="field dataset-example-choice">示例类型<select data-dataset-example-choice>' +
          '<option value="table">订单与履约</option><option value="corpus">XZ 压缩语料</option>' +
          '<option value="regmix">语料配比与损失</option></select></label>' : "",
        '<button type="button" class="button secondary small" data-dataset-example>' + demoLabel + '</button>',
        '<button type="button" class="button ghost small" data-dataset-report>生成诊断报告</button>',
        family === "time" ? '<button type="button" class="button ghost small" data-dataset-play>在大屏播放</button>' : "",
        '</div></header>',
        '<div class="dataset-empty" data-dataset-empty><p>从左侧导入' + config.label + '数据，或载入示例查看分析与处理步骤。</p></div>',
        '<div data-dataset-lab class="dataset-lab"></div>'
      ].join("");
      host.append(view);
      const state = { tab, view, select: view.querySelector("select"), dataset: null, signature: null };
      const lab = view.querySelector("[data-dataset-lab]");
      state.lab = lab;
      state.workbench = root[config.module]?.mount(lab, {
        family, download, downloadZip,
        saveTable: (name, table, project) => saveTable(name, table, state.dataset?.assets[0]?.id, project),
        onRecord: (step) => onRecord?.({ ...step, sourceId: state.dataset?.assets[0]?.id }),
        onDiagnostic: (evidence) => {
          if (state.dataset) onDiagnostic(state.dataset, evidence);
        }
      });
      if (!state.workbench) lab.textContent = "数据处理组件加载失败，请刷新页面。";
      views.set(family, state);
      tab.addEventListener("click", () => selectFamily(family));
      state.select.addEventListener("change", () => display(family, state.select.value));
      const demo = view.querySelector("[data-dataset-example]");
      demo.addEventListener("click", async () => {
        demo.disabled = true;
        try { await loadExample(view.querySelector("[data-dataset-example-choice]")?.value ?? family); }
        finally { demo.disabled = false; }
      });
      view.querySelector("[data-dataset-report]").addEventListener("click", () => {
        if (state.dataset) openReport(state.dataset.assets.map((asset) => asset.id));
      });
      view.querySelector("[data-dataset-play]")?.addEventListener("click", () => {
        if (state.dataset) openDashboard(state.dataset.id);
      });
    }

    function display(family, preference = "") {
      const state = views.get(family);
      const datasets = buildDatasets(sources, family);
      const selected = datasets.find((entry) => entry.id === preference || entry.assets.some((asset) => asset.id === preference)) ||
        datasets.find((entry) => entry.id === state.dataset?.id) || datasets[0] || null;
      state.select.replaceChildren(...(datasets.length ? datasets.map((entry) => new Option(entry.name, entry.id)) : [new Option("尚无数据", "")]));
      state.select.value = selected?.id || "";
      state.select.disabled = !datasets.length;
      state.dataset = selected;
      state.view.querySelector("[data-dataset-report]").disabled = !selected;
      const play = state.view.querySelector("[data-dataset-play]");
      if (play) play.disabled = !selected;
      state.view.querySelector("[data-dataset-empty]").hidden = Boolean(selected);
      state.lab.hidden = !selected;
      const signature = selected ? selected.id + "|" + selected.assets.map((asset) => asset.id).join("|") : null;
      if (signature !== state.signature) {
        state.signature = signature;
        state.workbench?.setDataset(selected);
      }
    }

    function selectFamily(family, preferred = "") {
      if (!views.has(family)) return;
      current = family;
      for (const [key, state] of views) {
        const selected = key === family;
        state.tab.setAttribute("aria-selected", String(selected));
        state.tab.tabIndex = selected ? 0 : -1;
        state.view.hidden = !selected;
      }
      display(family, preferred);
    }

    tabs.addEventListener("keydown", (event) => {
      const position = keys.indexOf(current);
      const next = { ArrowLeft: keys[(position + keys.length - 1) % keys.length], ArrowRight: keys[(position + 1) % keys.length], Home: keys[0], End: keys.at(-1) }[event.key];
      if (!next) return;
      event.preventDefault();
      selectFamily(next);
      views.get(next).tab.focus();
    });

    selectFamily(current);
    return {
      setSources(next) { sources = next; display(current); },
      selectFamily
    };
  }

  root.DataBeautyDatasetStudio = { mount, buildDatasets, suggestFamily };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyDatasetStudio;
})(globalThis);
