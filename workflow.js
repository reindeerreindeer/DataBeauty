(function exposeWorkflow(root) {
  "use strict";

  const core = root.DataBeautyCore || require("./core.js");
  const number = n => n.toLocaleString("zh-CN");
  const methods = { table: "字段统计", time: "时标检查", text: "文本计数", image: "画幅统计", audio: "解码属性", video: "视频规格", multimodal: "配对线索" };
  const starts = {
    table: ["检查表格质量", "导入 Excel 或 CSV，先找缺失和重复，再选择处理字段。用订单示例可练习按城市填补金额、绘制地区分布。"],
    time: ["找出采样中断的时段", "指定时间和读数列，多台设备按编号分组。先确认采样间隔，再补短缺口、分解趋势和周期。"],
    text: ["整理文本并核对分析结果", "导入文档或选择表格正文列，先检查重复和编码。调整停用词后看词云，再逐句核对情感判断。"],
    image: ["统一尺寸和亮度", "可一次导入多张图片。对照原图和亮度分布，再决定是否缩放、降噪或增强，留意边缘和小字。"],
    audio: ["对齐录音规格，定位静音", "试听样本，比较采样率和声道。剪掉低能量片段前，先回听起止点附近的轻声。"],
    video: ["定位镜头变化，选择关键帧", "对照视频时长和画幅，按镜头变化或固定间隔抽帧。查看时间戳，确认短镜头是否遗漏。"],
    multimodal: ["核对图像、声音与文字的对应关系", "导入同名媒体，或上传含 sample_id 和各模态路径或特征的清单。先查缺失与错配，再比较补全和融合方案。"]
  };

  function guidance(dataset) {
    const { family, assets, table } = dataset;
    const first = assets[0];
    const count = assets.length;
    const stats = first?.indexed?.summary;
    if (stats) return {
      title: "已索引 " + number(stats.rowCount) + " 条记录，先看全量分布",
      basis: "原始记录按行号分页显示。全量画像和分桶来自整份文件的扫描，分页条数不代表统计样本量。"
    };
    if (family === "table" || family === "time") {
      const profile = first?.profile ?? core.profileTable(table);
      const n = profile.rowCount;
      if (!n || !profile.columns.length) return { title: "当前表没有可分析的记录", basis: "请检查表头、分隔符和导入范围，再选择数据集。" };
      if (family === "time") {
        const field = profile.columns.find(c => c.type === "time") ??
          profile.columns.find(c => c.type === "number" && /时间|时刻|时间戳|^time|timestamp|^date/i.test(c.name));
        if (!field) return { title: "请先确认时间字段和计量单位", basis: "未找到明确的时间列。按行号只能分析记录顺序，无法据此判断真实断采、采样率或日历周期。" };
        const repeats = n - field.missing - field.unique;
        return { title: "「" + field.name + "」有 " + field.missing + " 个缺失值，重复时间值 " + repeats + " 条",
          basis: "候选时间列按非空原始取值统计，每个取值只保留首次出现计数。不同设备可共享同一时刻，请先指定分组和时间单位，再决定是否合并。时间解析后请以分组结果为准。" };
      }
      const column = profile.columns.reduce((winner, c, i, all) => c.missing > all[winner].missing ? i : winner, 0);
      const field = profile.columns[column];
      if (field.missing) {
        const numeric = field.type === "number";
        const examples = [];
        for (let i = 0; i < n && examples.length < 6; i++) {
          const raw = table.rows[i][column];
          if (core.isProfileMissing(raw, field.type)) examples.push(i + 1);
        }
        const fill = numeric && field.missing < n;
        const formatted = [];
        if (field.groupedNumbers) for (let i = 0; i < n && formatted.length < 6; i++) {
          if (String(table.rows[i][column]).includes(",")) formatted.push(i + 1);
        }
        const notation = formatted.length ? "已按数值读取 " + field.groupedNumbers + " 个含千分位的金额或读数，例如第 " +
          formatted.join("、") + " 行。原表保留原始写法。" : "";
        const reason = fill ? "先用中位数作对照并保留缺失标记。若设备或地区差异较大，在「填补范围」中选分组字段，比较各方案的验证误差。建模时仅使用训练集拟合。" :
          "先核查该列是否必填。缺失可能代表业务上不适用，确认含义后再决定是否填补。";
        return {
          title: "「" + field.name + "」缺失最多，" + number(field.missing) + " / " + number(n) + " 行（" + (field.missing * 100 / n).toFixed(1) + "%）",
          basis: "按各列缺失条数排序。空白计为缺失，数值和日期列还识别 NA、N/A、NaN、NULL、<NA>。数据行从 1 开始，不含表头。示例行号为 " +
            examples.join("、") + "。" + notation + reason,
          examples: formatted.length ? [...examples.slice(0, 3), ...formatted.slice(0, 3)] : examples,
          plan: { operation: fill ? "impute" : "validate", column, method: fill ? "median" : "required" },
          action: fill ? "设置中位数填补" : "核查必填项"
        };
      }
      if (profile.duplicateRows) return {
        title: number(n) + " 行中有 " + number(profile.duplicateRows) + " 行与先前记录完全相同",
        basis: "按全部字段的文本值比较，每组从第二条起计为重复。重复交易也可能是真实事件，请核对业务编号和发生时间后再执行。",
        plan: { operation: "dedupe" }, action: "查看去重设置"
      };
      const idx = profile.columns.findIndex(c => c.outliers > 0);
      if (idx >= 0) return { title: "「" + profile.columns[idx].name + "」发现 " + profile.columns[idx].outliers + " 个极端读数",
        basis: "在非缺失数值中，低于第一四分位数减 1.5 倍四分位距，或高于第三四分位数加 1.5 倍四分位距的值会被标记。先比对原始记录，极端值也可能是有效事件。",
        plan: { operation: "outliers", column: idx, method: "mark" }, action: "设置异常标记" };
      const geo = root.DataBeautyGeoChina || require("./geo-china.js");
      const location = geo.detectFields(table.columns.map((name, index) => [index, name]), table.rows.slice(0, 200));
      if (location.cityHits || location.provinceHits) return {
        title: "已识别地名列，绘图前先核对城市和省份",
        basis: "先用前 200 行以内的地名匹配城市和省份库。运行地名标准化可检查全表，保留原始写法并补充标准名称。保存结果后可到大屏查看各地分布。",
        plan: { operation: "geography" }, action: "检查地名字段"
      };
      return { title: "已检查 " + number(n) + " 行，未发现缺失值或整行重复", basis: "继续核对业务编号是否唯一、金额和日期是否在合理范围。可先运行「业务规则校验」，只核查并保留原行。" };
    }
    if (family === "multimodal") {
      const mm = root.DataBeautyMultimodalWorkbench || require("./dataset-multimodal.js");
      const desc = mm.describeFields(table);
      const found = Object.keys(mm.names).filter(k => desc.declared?.[k] || desc.features[k].length || desc.path[k] >= 0 || desc.caption[k] >= 0 || assets.some(a => a.type === k));
      return {
        title: found.length >= 2 ? "识别到 " + found.length + " 类模态线索，先核对样本归属" : "先指定配对依据，或将两张独立的特征表配对",
        basis: (found.length ? "根据字段名、特征和文件类型识别出" + found.map(k => mm.names[k]).join("、") + "。" : "") +
          "文件齐全不代表内容对应。先查样本键、坏引用和时间偏差，只有同一特征空间的向量才能直接比较余弦相似度。" +
          (first?.sharedFeatureSpace ? "本示例使用预置合成向量，供检验错配和补全策略。" : "")
      };
    }
    if (family === "text") {
      const lines = table ? table.rows.length : assets.reduce((sum, item) => sum + (item.text?.split(/\r\n?|\n/).filter(s => s.trim()).length ?? 0), 0);
      return { title: table ? "表中有 " + number(lines) + " 行，请确认要分析的正文列" : count + " 个文本文件，共 " + number(lines) + " 行非空内容",
        basis: "行数不等同于文档或句子数。先确认文本边界和停用词，再抽查高频词及对应原句。缺乏情感线索的文本应单独复核。" };
    }
    const infos = assets.map(asset => asset.info).filter(Boolean);
    if (family === "audio") {
      const rates = [...new Set(infos.map(item => item.sampleRate).filter(Boolean))].sort((a, b) => a - b);
      return { title: count + " 段音频，解码后有 " + rates.length + " 种采样率",
        basis: (rates.length ? "解码采样率为 " + rates.join("、") + " Hz。" : "") + "浏览器可能在解码时重采样。比较频谱前统一采样率，切除静音前请保留原始时间坐标用于对齐。" };
    }
    const sizes = new Set(infos.filter(item => item.width && item.height).map(item => item.width + " × " + item.height));
    return { title: count + (family === "image" ? " 张图像" : " 段视频") + "，共 " + sizes.size + " 种尺寸",
      basis: "按解码后的宽 × 高统计。前几种尺寸为 " + ([...sizes].slice(0, 4).join("、") || "未知") + "。统一画幅前检查纵横比，避免裁掉边缘内容。" +
        (family === "video" ? "抽帧只覆盖部分时刻，应回看镜头边界。" : "") };
  }

  function trackNavigation(doc) {
    const links = [...doc.querySelectorAll(".main-nav a")];
    const sections = links.map(link => doc.querySelector(link.getAttribute("href")));
    const header = doc.querySelector(".site-header");
    let frame = 0;
    function refresh() {
      frame = 0;
      const top = header.offsetHeight;
      if (doc.documentElement.style.getPropertyValue("--workflow-top") !== top + "px") doc.documentElement.style.setProperty("--workflow-top", top + "px");
      const line = top + 60;
      let current = 0;
      sections.forEach((node, i) => { if (node && node.getBoundingClientRect().top <= line) current = i; });
      if (window.scrollY + window.innerHeight >= doc.documentElement.scrollHeight - 2) current = links.length - 1;
      links.forEach((link, i) => {
        if (i === current) link.setAttribute("aria-current", "location");
        else link.removeAttribute("aria-current");
      });
      const visible = sections[0]?.querySelector(".dataset-view.has-dataset:not([hidden])");
      if (current === 0 && visible && visible.workflowStage) visible.workflowStage(line + 28);
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(refresh); };
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    if (root.ResizeObserver) {
      const reflow = new ResizeObserver(schedule);
      reflow.observe(doc.querySelector("main"));
      reflow.observe(header);
    }
    refresh();
  }

  function showExamples(details, advice, table) {
    details.querySelector(".guide-examples")?.remove();
    if (!advice.examples?.length || !table) return;
    const column = advice.plan.column;
    const id = table.columns.findIndex(name => /编号|记录号|订单号|^id$|^sample_id$/i.test(name));
    const fields = [...new Set([id, column, 0, column - 1, column + 1])].filter(i => i >= 0 && i < table.columns.length).slice(0, 3);
    const owner = details.ownerDocument;
    const wrap = owner.createElement("div");
    wrap.className = "guide-examples table-scroll";
    wrap.tabIndex = 0;
    const grid = owner.createElement("table");
    grid.className = "data-table";
    grid.createCaption().textContent = "原始记录抽查 · 仅显示所列行和部分字段";
    const head = grid.createTHead().insertRow();
    for (const label of ["数据行", ...fields.map(i => table.columns[i])]) {
      const th = owner.createElement("th");
      th.scope = "col";
      th.textContent = label;
      head.append(th);
    }
    const body = grid.createTBody();
    for (const index of advice.examples) {
      const row = body.insertRow();
      row.insertCell().textContent = index;
      for (const field of fields) {
        const cell = row.insertCell();
        const raw = String(table.rows[index - 1][field] ?? "");
        cell.textContent = raw.trim() ? (raw.length > 80 ? raw.slice(0, 80) + "…" : raw) : "（空白）";
        if (field === column) cell.className = "guide-field";
      }
    }
    wrap.append(grid);
    details.append(wrap);
  }

  function mount(view, family, configure) {
    const steps = view.querySelector(".workflow-steps");
    const guide = view.querySelector("[data-guide]");
    const apply = guide.querySelector("[data-guide-apply]");
    const resultButton = steps.querySelector("[data-stage=result]");
    const settings = steps.querySelector("[data-stage=settings]");
    let lab, advice, latestResult;

    function target(stage) {
      if (!lab) return null;
      if (stage === "overview") return guide;
      if (stage === "settings") return lab.querySelector(".dbt-processing, [data-recipes], .ti-settings, [data-av-form], [data-study-main], [data-mm-strategy]") || lab;
      if (stage === "result") {
        const options = lab.querySelectorAll('.dbt-result:not(:empty), [data-ti-results]:not([hidden]), [data-av-result]:not([hidden]), [data-study-content]:not([hidden]), [data-mm-result]:not([hidden]), [data-i="result"]:not(:empty)');
        return options[options.length - 1] || null;
      }
      return null;
    }

    function updateResult(records = []) {
      const fresh = records.map(change => change.target.closest?.("[data-study-content], [data-mm-result]"))
        .filter(node => node && !node.hidden && node.isConnected).at(-1);
      latestResult = fresh || target("result");
      resultButton.disabled = !latestResult;
      resultButton.title = latestResult ? "查看最近一次运行的结果" : "运行处理后可查看结果";
    }
    const observer = new MutationObserver(updateResult);
    view.workflowStage = line => {
      const stage = latestResult && resultAnchor().getBoundingClientRect().top <= line ? "result" :
        (target("settings")?.getBoundingClientRect().top ?? Infinity) <= line ? "settings" : "overview";
      for (const item of steps.querySelectorAll("[data-stage]")) {
        if (item.dataset.stage === stage) item.setAttribute("aria-current", "step");
        else item.removeAttribute("aria-current");
      }
    };
    function resultAnchor() {
      return latestResult?.matches("[data-study-content]") ? lab.querySelector(".study-nav") ?? latestResult : latestResult;
    }
    function go(stage) {
      if (stage === "result") updateResult();
      const node = stage === "result" ? resultAnchor() : target(stage);
      if (!node) return;
      const focus = node.matches("input,select") ? node : node.querySelector("h3,h4,legend") || node;
      if (!focus.matches("input,select,button,a,summary")) focus.tabIndex = -1;
      focus.focus({ preventScroll: true });
      node.scrollIntoView({ block: "start" });
    }
    for (const button of steps.querySelectorAll("[data-stage]")) {
      button.addEventListener("click", () => go(button.dataset.stage));
    }
    apply.addEventListener("click", () => {
      if (!advice?.plan) return;
      configure(advice.plan);
      go("settings");
    });
    return {
      go,
      setDataset(dataset, activeLab) {
        observer.disconnect();
        lab = activeLab;
        guide.hidden = steps.hidden = !dataset;
        if (!dataset) { advice = latestResult = null; return; }
        const indexed = Boolean(dataset.assets[0]?.indexed);
        settings.textContent = indexed ? "全量分桶" : family === "multimodal" ? "配置分析" : "配置处理";
        advice = guidance(dataset);
        guide.querySelector("[data-guide-method]").textContent = indexed ? "全量索引" : methods[family];
        guide.querySelector("[data-guide-title]").textContent = advice.title;
        guide.querySelector("[data-guide-basis]").textContent = advice.basis;
        guide.querySelector("details").open = false;
        showExamples(guide.querySelector("details"), advice, dataset.table);
        apply.hidden = !advice.plan;
        apply.textContent = advice.action || "";
        apply.title = "仅带入建议参数，核对后再手动执行";
        updateResult();
        observer.observe(lab, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
      }
    };
  }

  root.DataBeautyWorkflow = { guidance, starts, trackNavigation, mount };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyWorkflow;
})(globalThis);
