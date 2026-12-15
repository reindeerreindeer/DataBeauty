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
    if (family === "table" || family === "time") return assets.filter(asset => asset.type === "table" || asset.type === "indexed-table").map(single);
    const ordinary = assets.filter(asset => asset.type !== "indexed-table");
    const tables = ordinary.filter(asset => asset.type === "table");
    const datasets = [];
    const admitted = new Set();
    for (const [id, items] of groupAssets(ordinary)) {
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
    const media = ordinary.filter((asset) => asset.type !== "table");
    if (family === "multimodal" && new Set(media.map((asset) => asset.type)).size > 1 &&
        new Set(media.map((asset) => asset.batchId || asset.id)).size > 1) {
      datasets.push({ id: "all-media", name: "工作区全部媒体 · " + media.length + " 个文件", family, assets: media, table: null });
    }
    return datasets;
  }

  function suggestFamily(assets) {
    const unique = [...new Set(assets.filter(asset => asset.type !== "indexed-table").map(asset => asset.type))];
    if (unique.length > 1) return "multimodal";
    if (assets.some(asset => asset.type === "indexed-table")) return "table";
    return keys.includes(unique[0]) ? unique[0] : "table";
  }

  function mount(host, { download, downloadZip, saveTable, onDiagnostic, onRecord, onRun, onSelect, openReport, openDashboard, loadExample }) {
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
      const [question, task] = root.DataBeautyWorkflow.starts[family];
      view.innerHTML = [
        '<header class="dataset-view-controls">',
        '<div class="dataset-empty" data-dataset-empty><h3>' + question + '</h3><p>' + task + '</p></div>',
        '<label class="field"><span>数据集</span><select data-dataset-source></select></label>',
        '<div class="actions">',
        family === "table" ? '<label class="field dataset-example-choice">示例类型<select data-dataset-example-choice>' +
          '<option value="table">订单与履约</option><option value="corpus">XZ 压缩语料</option>' +
          '<option value="regmix">语料配比与损失</option></select></label>' : "",
        '<button type="button" class="button secondary small" data-dataset-example>' + demoLabel + '</button>',
        family === "time" ? '<button type="button" class="button ghost small" data-dataset-play>在大屏播放</button>' : "",
        '</div></header>',
        '<div class="workflow-links" data-start-links><span>多份数据</span><a href="#cross-source">按编号或时间配对两张表</a>',
        '<a href="#media">同步音视频与字幕</a>',
        family === "multimodal" ? '<a href="#experiment">比较分类与蒸馏</a>' : '<button type="button" data-go-modal>检查图、声、文配对</button>',
        '</div>',
        '<nav class="workflow-steps" aria-label="' + config.label + '操作步骤" hidden>',
        '<button type="button" data-stage="overview">样本概览</button>',
        '<button type="button" data-stage="settings">配置处理</button>',
        '<button type="button" data-stage="result" disabled>核对结果</button>',
        '<button type="button" data-dataset-report>生成诊断报告</button></nav>',
        '<div class="workflow-guide" data-guide hidden><div><div class="guide-lead"><span data-guide-method></span><strong data-guide-title></strong></div>',
        '<details><summary>查看判断依据与注意事项</summary><p data-guide-basis></p>',
        family === "text" || family === "image" ? '<p>概览来自本地统计。选用模型时，可查阅<a href="./models/MODELS.html" target="_blank" rel="noopener">训练数据与模型适用范围</a>。</p>' : "",
        '</details></div>',
        '<button type="button" class="button small secondary" data-guide-apply hidden></button>',
        '<a href="#cross-source" data-guide-join hidden>两张表分别存放？去配对</a></div>',
        '<div data-dataset-lab class="dataset-lab"></div>'
      ].join("");
      host.append(view);
      const state = { tab, view, select: view.querySelector("select"), dataset: null, signature: null };
      const lab = view.querySelector("[data-dataset-lab]");
      state.lab = lab;
      state.navigator = root.DataBeautyWorkflow.mount(view, family, plan => state.workbench?.configure?.(plan));
      if (family === "table" || family === "time") {
        state.indexedLab = document.createElement("div");
        state.indexedLab.className = "dataset-lab";
        state.indexedLab.dataset.indexedWorkbench = family;
        state.indexedLab.hidden = true;
        view.append(state.indexedLab);
        state.indexedView = root.DataBeautyIndexedTableView.mount(state.indexedLab, {
          family, download, saveTable: (name, table) => saveTable(name, table, state.dataset?.assets[0]?.id),
          onRun: run => { if (state.dataset) onRun?.(state.dataset, run); }
        });
      }
      state.workbench = root[config.module]?.mount(lab, {
        family, download, downloadZip,
        saveTable: (name, table, project) => saveTable(name, table, state.dataset?.assets[0]?.id, project),
        onRecord: (step) => onRecord?.({ ...step, sourceId: state.dataset?.assets[0]?.id }),
        onRun: run => { if (state.dataset) onRun?.(state.dataset, run); },
        onDiagnostic: (evidence) => {
          if (state.dataset) onDiagnostic(state.dataset, evidence);
        }
      });
      if (!state.workbench) lab.textContent = "数据处理组件加载失败，请刷新页面。";
      views.set(family, state);
      tab.addEventListener("click", () => selectFamily(family));
      view.querySelector("[data-go-modal]")?.addEventListener("click", () => {
        selectFamily("multimodal");
        views.get("multimodal").tab.focus({ preventScroll: true });
      });
      state.select.addEventListener("change", () => {
        display(family, state.select.value);
        onSelect?.(state.dataset);
      });
      const demo = view.querySelector("[data-dataset-example]");
      demo.addEventListener("click", async () => {
        demo.disabled = true;
        try { await loadExample(view.querySelector("[data-dataset-example-choice]")?.value ?? family); }
        finally { demo.disabled = false; }
      });
      const reportButton = view.querySelector("[data-dataset-report]");
      reportButton.title = "处理前直接生成完整的原始数据分析，运行后可随报告核对处理结果";
      reportButton.addEventListener("click", async () => {
        if (!state.dataset) return;
        const dataset = state.dataset;
        const rawReview = activeReview();
        if (!rawReview) {
          const evidence = state.workbench?.getReportEvidence?.();
          if (evidence) onDiagnostic?.(dataset, evidence);
        }
        reportButton.disabled = true;
        try { await openReport(dataset.assets.map(asset => asset.id), { rawReview }); }
        finally { reportButton.disabled = !state.dataset; }
      });
      view.querySelector("[data-dataset-play]")?.addEventListener("click", () => {
        if (state.dataset) openDashboard(state.dataset.id);
      });
    }

    function activeReview() {
      const state = views.get(current);
      const dataset = state.dataset;
      if (!dataset || !state.view.querySelector("[data-stage=result]").disabled) return null;
      const signature = state.signature;
      return {
        dataset,
        read: async () => {
          if (signature !== state.signature) throw new Error("当前工作台的数据已变化，请重新选择数据后生成。");
          return dataset.assets[0]?.indexed ? {} : await state.workbench.reviewInput?.() ?? {};
        },
        back() {
          selectFamily(dataset.family, dataset.id);
          state.navigator.go("settings");
        }
      };
    }

    function display(family, preference = "") {
      const state = views.get(family);
      const datasets = buildDatasets(sources, family);
      const selected = datasets.find((entry) => entry.id === preference || entry.assets.some((asset) => asset.id === preference)) ||
        datasets.find((entry) => entry.id === state.dataset?.id) || datasets[0] || null;
      state.select.replaceChildren(...(datasets.length ? datasets.map((entry) => new Option(entry.name, entry.id)) : [new Option("尚无数据", "")]));
      state.select.value = selected?.id || "";
      state.select.disabled = !datasets.length;
      state.select.parentElement.hidden = !selected;
      state.dataset = selected;
      const indexed = selected?.assets[0]?.indexed;
      state.view.querySelector("[data-dataset-report]").disabled = !selected;
      const play = state.view.querySelector("[data-dataset-play]");
      if (play) play.hidden = !selected || Boolean(indexed);
      if (play) play.disabled = !selected || Boolean(indexed);
      state.view.querySelector("[data-dataset-empty]").hidden = Boolean(selected);
      state.view.querySelector("[data-start-links]").hidden = Boolean(selected);
      state.view.classList.toggle("has-dataset", Boolean(selected));
      state.view.querySelector("[data-guide-join]").hidden = family !== "multimodal" &&
        !(family === "table" && sources.filter(asset => asset.type === "table").length >= 2);
      state.lab.hidden = !selected || Boolean(indexed);
      if (state.indexedLab) state.indexedLab.hidden = !indexed;
      const signature = selected ? selected.id + "|" + selected.assets.map((asset) => asset.id).join("|") : null;
      if (signature !== state.signature) {
        state.signature = signature;
        state.workbench?.setDataset(indexed ? null : selected);
        state.indexedView?.setDataset(indexed ? selected.assets[0] : null);
        const activeLab = indexed ? state.indexedLab : state.lab;
        root.DataBeautyPresets.mount(activeLab, selected, indexed ? state.indexedView : state.workbench, state.navigator.go);
        state.navigator.setDataset(selected, activeLab);
      }
    }

    function selectFamily(family, preferred = "") {
      if (!views.has(family)) return;
      current = family;
      for (const [key, state] of views) {
        const selected = key === family;
        if (!state.view.hidden && !selected) {
          for (const media of state.view.querySelectorAll("audio,video")) media.pause();
        }
        state.tab.setAttribute("aria-selected", String(selected));
        state.tab.tabIndex = selected ? 0 : -1;
        state.view.hidden = !selected;
        if (!selected && state.dataset?.assets[0]?.indexed) {
          state.indexedView?.setDataset(null);
          state.navigator.setDataset(null);
          state.dataset = null;
          state.signature = null;
        }
      }
      display(family, preferred);
      onSelect?.(views.get(family).dataset);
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
      activeReview,
      selectFamily
    };
  }

  root.DataBeautyDatasetStudio = { mount, buildDatasets, suggestFamily };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyDatasetStudio;
})(globalThis);
