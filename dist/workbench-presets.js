(function exposePresets(root) {
  "use strict";
  const core = root.DataBeautyCore || require("./core.js");
  const option = (name, settings, summary, check) => ({ name, settings, summary, check });
  const isMeasure = field => field.type === "number" &&
    !/编号|条码|订单号|序号|手机号|邮编|时间戳|ID$|Id$/u.test(field.name) &&
    !/(?:^|[ _-])(?:id|code|timestamp|time|date|phone|zip)(?:$|[ _-])/i.test(field.name);

  function tableOptions(dataset) {
    const profile = dataset.assets[0]?.profile ?? core.profileTable(dataset.table);
    const fields = profile.columns.map((field, index) => ({ ...field, index }));
    if (!profile.rowCount || !fields.length) return [];
    const numeric = fields.filter(c => isMeasure(c) && c.missing < profile.rowCount);
    const target = numeric.slice().sort((a, b) => b.missing - a.missing)[0];
    const group = fields.find(c => c.type === "text" && c.unique > 1 && c.unique <= Math.min(80, profile.rowCount / 3) &&
      /城市|站点|地区|区域|组别|批次|设备|^group|^city|^site|^device/i.test(c.name));
    const choices = [];
    if (target?.missing) {
      const settings = { operation: "impute", method: "median", column: target.index, indicators: true };
      choices.push(option("缺失值填补", settings, "「" + target.name + "」缺 " + target.missing +
        " 个值。用全表中位数填补，新增缺失标记。", "核对补入数量和原始行号，留意分布是否过度集中。"));
      if (group) choices.push(option("分组插补与验证", { ...settings, groupIndex: group.index, minGroup: 3 },
        "按「" + group.name + "」分组，用组内中位数填补「" + target.name + "」。每组至少 3 个有效值。",
        "看各组剩余缺口，有足够观测时比较遮蔽试验误差。"));
    }
    if (numeric.length) {
      const cols = numeric.slice(0, 12).map(c => c.index);
      const scope = numeric.slice(0, 2).map(c => "「" + c.name + "」").join("、") + (cols.length > 2 ? "等 " + cols.length + " 列" : "");
      choices.push(option("异常值标记", { operation: "outliers", method: "mark", columns: cols },
        scope + "按 1.5 倍四分位距标记，保留原值。", "回查异常行及上下界，再决定是否需要校正。"),
        option("Z-score 标准化", { operation: "scale", method: "zscore", columns: cols },
          scope + "逐列减去均值，再除以标准差。", "比较不同单位的字段，建模时仅用训练集拟合。"));
      if (cols.length >= 2) choices.push(option("相关性矩阵", { operation: "correlation", method: "pearson", columns: cols },
        "用 " + cols.length + " 个数值字段计算 Pearson 线性相关。", "对照各对字段的有效样本数，检查缺失对相关性的影响。"));
      if (target.unique >= 5) choices.push(option("等频分箱", { operation: "discretize", method: "frequency", column: target.index },
        "将「" + target.name + "」按分位点分成 5 档，同值归入同一档。", "观察边界与各档样本量，重复边界会减少实际箱数。"));
      if (cols.length >= 3) {
        let complete = 0;
        for (const row of dataset.table.rows) {
          if (cols.every(i => core.toNumber(row[i]) != null) && ++complete >= 2) break;
        }
        if (complete >= 2) choices.push(option("PCA 降维", { operation: "pca", columns: cols },
          "用 " + cols.length + " 个数值字段的完整行拟合，标准化后保留前 2 个主成分。", "查看累计解释方差和主成分系数，检查未参与拟合的缺失行。"));
      }
    }
    const label = fields.find(c => /^(状态|分类|标签|类别|class|label|target)$/i.test(c.name) && c.unique > 1 && c.unique <= 30);
    if (label) choices.push(option("类别不平衡加权", { operation: "balance", method: "weights", target: label.index },
      "按「" + label.name + "」的逆频率生成样本权重，保留原始记录。", "核对各类频数和新增权重列，训练模型时需显式使用权重。"));
    const check = fields.slice().sort((a, b) => b.missing - a.missing)[0];
    choices.push(option("必填项核查", { operation: "validate", method: "required", column: check.index },
      "核查「" + check.name + "」是否为空，仅输出核查明细。", "查看违规行号，确认这一列是否确实必填。"));
    if (profile.duplicateRows) choices.push(option("整行去重", { operation: "dedupe" },
      "检测到 " + profile.duplicateRows + " 行重复。按整行比较，只在结果中保留首次出现的行。", "对照原始行数和输出行数，确认重复是否来自重传。"));
    return choices;
  }

  function recommendations(dataset) {
    if (!dataset) return [];
    const first = dataset.assets[0];
    if (first?.indexed) return [12, 24].map(bins => option(bins + " 桶分布", { bins },
      "沿用分桶字段和单位，将全量数据划为 " + bins + " 桶。", "比较各桶记录数量和无法纳入的行数。"));
    switch (dataset.family) {
      case "table": return tableOptions(dataset);
      case "time": {
        const station = first?.demoKey === "time", signal = first?.demoKey === "signal";
        const options = [];
        if (station || signal) {
          const period = station ? 48 : 32;
          options.push(option("周期分解", { interval: station ? 1800 : 0, anchor: station ? "zero" : "first",
            imputation: "linear", decomposition: "additive", period },
            (station ? "按半小时取均值，日周期 48 点" : "按原始时刻采样，周期 32 点") + "。线性插值后做加性分解。",
            "比较趋势、季节项和残差。此示例未限制插补跨度，长断采需单独核实。"));
        }
        options.push(option("采样与异常核查", { duplicates: "keep" },
          "保留原始时刻、重复读数和缺失值，按 1.5 倍四分位距标记异常。", "先看无效时刻和采样间隙，核对分组与时间单位。"),
          option("插值与归一化", { imputation: "linear", scaling: "minmax" },
            "重复时刻取均值，线性插补内部缺口，按最小值和最大值缩放。", "查看首尾残留缺失。插补不设跨度上限，只适合离线对照。"));
        const size = Math.min(station ? 48 : 8, dataset.table.rows.length);
        if (size > 1) options.push(option("滑动窗口特征", { windowSize: size, windowStep: 1 },
          "保留原有采样时刻，窗口 " + size + " 点，每次向前移动 1 点。", "对照窗口覆盖范围、均值和波动，避免窗口跨越训练集边界。"));
        return options;
      }
      case "text": return [
        option("清洗与词云", {}, "NFKC 规范化、去重、中英停用词过滤，按词频展示前 50 词。", "点击高频词回看原句，对照词频和覆盖记录数。"),
        option("主题与情感", { keywordWeight: "tfidf", keywordLimit: 35, dedupe: false },
          "保留重复意见，按 TF-IDF 展示 35 个关键词，用词语和否定规则判断情感。", "抽查中性、混合和证据不足的句子，避免把高权重当成高频。"),
        option("长文本分块", { chunkLength: 64, overlap: 12, sequenceLength: 64, keywordWeight: "documents" },
          "每块 64 个词元，重叠 12 个，模型输入长度 64。", "查看分块数和来源行，相邻块共享的文字不重复计为新记录。")
      ];
      case "image": return [
        option("尺寸统一与增强", { denoise: "median", levels: "percentile", normalization: "signed" },
          "等比补边至 256 × 256，中值降噪，按 2% 至 98% 亮度分位拉伸，张量缩放到 [−1, 1]。", "并排查看边缘、近白像素和透明补边比例。"),
        option("暗区分割", { segment: "dark", threshold: 128, channels: "grayscale" },
          "等比补边至 256 × 256，以 128 为阈值提取暗区，输出单通道张量。", "对照掩码与原图，检查阴影是否被误选。"),
        option("翻转与扩增", { flip: true, variants: 1 },
          "统一为 256 × 256，水平翻转，每张另生成 1 个增强版本，随机种子 42。", "检查标签是否仍适用，含文字或方向标记的图片需谨慎。")
      ];
      case "audio": return [
        option("重采样与活动对比", { action: "pipeline", outputRate: 16000, pipelineDenoise: false, pipelineNormalize: true, normalization: "peak", target: -1 },
          "当前录音转为 16 kHz，峰值调至 −1 dBFS，按 −35 dBFS 比较声音活动。", "比较两条能量曲线和活动占比，回听背景声。"),
        option("频谱特征", { action: "features", featureWindow: .25 },
          "按 0.25 秒窗口分析当前录音。", "对照时域能量、主频变化和频谱。"),
        option("静音检测", { action: "activity" },
          "30 毫秒一帧，阈值 −35 dBFS，最短活动 120 毫秒。", "回听活动段边界，检查低音量片段。")
      ];
      case "video": return [
        option("镜头边界检测", { action: "scan" }, "每 0.5 秒采样一次，切点阈值 0.18，最短间隔 0.4 秒。", "回放候选切点，检查黑场、闪光和快速运动。"),
        option("镜头代表帧", { action: "frames", frameMode: "shots", framesPerShot: 1 },
          "每 0.5 秒扫描画面变化，每个镜头取 1 张中点帧。", "查看播放时间和帧内容，检查短镜头是否被跳过。"),
        option("方形画布抽帧", { action: "frames", frameMode: "uniform", count: 6, output: "720x720" },
          "均匀取 6 帧，保留原比例并补边到 720 × 720。", "对照时间清单和画面边缘。")
      ];
      case "multimodal": {
        const shared = dataset.assets.some(a => a.sharedFeatureSpace === "demo-inspection-v1");
        return [
          option("配对核验与融合", { study: true, space: shared ? "shared" : "learned" },
            (shared ? "示例使用同空间特征" : "按独立特征空间估计映射") + "，容差 0.4 秒，检索前 3 名，至少两路参与融合。",
            "先看共同出现与可用配对数，再查错配、留出误差及实际权重。"),
          option("缺失标记与隔离", { strategy: "mask" }, "只标记缺失，隔离重复键、坏引用和时间超差，统一样本代号。", "核对目标特征来源、复核原因和隐私提示。"),
          option("非线性特征补偿", { strategy: "rbf" }, "径向基回归，最多 12 个中心，带宽 1，补偿权重 0.25。", "对照留出误差与线性基线。只能估计数值特征，不能还原原文件。")
        ];
      }
      default: return [];
    }
  }

  function mount(lab, dataset, workbench, navigate) {
    lab.querySelector("[data-recipes]")?.remove();
    if (!dataset || !workbench?.applyPreset) return;
    const options = recommendations(dataset);
    const anchor = lab.querySelector(".dbt-processing > h3, .dbt-processing > h4, .ti-settings, [data-av-form], [data-mm-study]");
    if (!anchor || !options.length) return;
    const ui = document.createElement("section");
    ui.dataset.recipes = dataset.family;
    ui.className = "recommended-presets";
    ui.setAttribute("aria-label", "推荐预设");
    ui.innerHTML = '<div class="recipe-bar"><label>推荐预设<select data-recipe-choice></select></label>' +
      '<div class="actions"><button class="button secondary small" type="button" data-recipe-apply>套用参数</button>' +
      '<button class="button primary small" type="button" data-recipe-run>一键演示</button></div></div>' +
      '<p data-recipe-settings></p><p data-recipe-check></p><p data-recipe-status role="status"></p>';
    if (anchor.matches("h3,h4")) anchor.after(ui);
    else if (anchor.previousElementSibling?.matches("[data-parameter-tools]")) anchor.previousElementSibling.before(ui);
    else anchor.before(ui);
    const get = key => ui.querySelector("[data-recipe-" + key + "]");
    const select = get("choice"), apply = get("apply"), run = get("run"), status = get("status");
    const current = () => options[select.selectedIndex];
    options.forEach((entry, index) => select.add(new Option(entry.name, index)));
    const media = ["audio", "video"].includes(dataset.family);
    const describe = () => {
      const range = media ? " 取当前文件开头最多 30 秒。" :
        dataset.family === "text" ? " 沿用当前正文范围、个人词库和掩码设置。" : "";
      get("settings").textContent = current().summary + range;
      get("check").textContent = current().check;
      status.textContent = "";
    };
    describe();
    // The picker is part of the workbench, never part of a saved parameter set.
    ui.addEventListener("input", event => event.stopPropagation());
    ui.addEventListener("change", event => { event.stopPropagation(); describe(); });
    async function choose(execute) {
      const entry = current();
      select.disabled = apply.disabled = run.disabled = true;
      status.textContent = execute ? "正在运行「" + entry.name + "」…" : "正在套用参数…";
      try {
        lab.querySelector("[data-parameter-tools]")?.dispatchEvent(new Event("reset-filter"));
        const ok = await workbench.applyPreset(entry.settings, execute);
        if (!ui.isConnected) return;
        if (ok === false) {
          status.textContent = "未完成，请核对下方运行提示和数据范围。";
          return;
        }
        status.textContent = execute ? "已运行「" + entry.name + "」，原始数据保持不变。" : "已套用「" + entry.name + "」，可继续调整参数，尚未执行。";
        if (execute && !ui.closest("[hidden]") && ui.getBoundingClientRect().bottom > 0 &&
            ui.getBoundingClientRect().top < innerHeight) navigate("result");
      } catch (error) {
        status.textContent = error.message || "无法套用，请核对输入数据。";
      } finally {
        select.disabled = apply.disabled = run.disabled = false;
      }
    }
    apply.addEventListener("click", () => choose(false));
    run.addEventListener("click", () => choose(true));
  }
  root.DataBeautyPresets = { recommendations, mount, isMeasure };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyPresets;
})(globalThis);
