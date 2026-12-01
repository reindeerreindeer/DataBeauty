(function (root) {
  "use strict";

  const integer = new Intl.NumberFormat("zh-CN");
  const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 5 });
  const memoryDownloadLimit = 256 * 1024 * 1024;
  const html = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
  const display = (value) => Number.isFinite(value) ? decimal.format(value) : value ?? "—";

  function domainTable(profile, field = "") {
    const metrics = new Map(profile.domainSignals.filter((signal) => signal.field === field)
      .map((entry) => [entry.domain, entry]));
    const columns = ["来源域", "记录数", "正文条数", "平均字符数", "最长字符数"];
    if (field) columns.push(field + " 有效数", field + " 均值", field + " 最小值", field + " 最大值");
    const rows = profile.domains.map((domain) => {
      const row = [domain.domain, domain.rows, domain.textRows, domain.meanChars ?? "", domain.maxChars ?? ""];
      if (field) {
        const signal = metrics.get(domain.domain);
        row.push(signal?.count ?? 0, signal?.mean ?? "", signal?.min ?? "", signal?.max ?? "");
      }
      return row;
    });
    return { columns, rows };
  }

  function evidence(asset) {
    const { profile, info, repairs, summaryOnly } = asset.corpus;
    const domains = domainTable(profile);
    const findings = [
      "全量扫描 " + integer.format(profile.rows) + " 条记录，展开 " + integer.format(info.expandedBytes) + " 字节。",
      "覆盖 " + integer.format(profile.domains.length) + " 个来源域，有正文的记录 " + integer.format(profile.textRows) + " 条。",
    ];
    if (profile.signals.length) findings.push("质量信号按原始字段和数组分量统计，有效数指对应分量的有限数值数。");
    if (profile.domainSources?.filename) findings.push(integer.format(profile.domainSources.filename) + " 条记录的来源域推断自文件名。");
    if (repairs) findings.push("读取时有 " + integer.format(repairs) + " 个非标准非有限数值记为缺失值。");
    if (summaryOnly) findings.push("普通表格区展示全量分域汇总，可在语料工作台按原文件重读并导出记录。");
    const tables = [{ caption: "来源域分布与正文长度", headers: domains.columns, rows: domains.rows.map((row) => row.map(display)) }];
    if (profile.signals.length) tables.push({
      caption: "质量信号概况",
      headers: ["质量信号", "有效数", "缺失数", "均值", "最小值", "最大值"],
      rows: profile.signals.map((signal) => [signal.field, signal.count, profile.rows - signal.count, signal.mean, signal.min, signal.max].map(display)),
    });
    return {
      title: asset.file.name + " · 语料全量诊断",
      findings,
      suggestions: ["各域样本量和正文长度可能不同。比较质量信号时同时查看有效数、分量含义和取值尺度。"],
      tables,
      plots: [
        { title: "各来源域记录数", type: "bar", labels: profile.domains.map((domain) => domain.domain), values: profile.domains.map((domain) => domain.rows), unit: "条" },
        ...(profile.textRows ? [{
          title: "正文长度分布", type: "bar", labels: profile.lengthBins.map((bin) => bin.label),
          values: profile.lengthBins.map((bin) => bin.count), unit: "条",
        }] : []),
      ],
    };
  }

  function markupTable(columns, rows) {
    const tableHeader = columns.map((column) => "<th scope=\"col\">" + html(column) + "</th>").join("");
    const tableRows = rows.map((row) => "<tr>" + row.map((value) => "<td>" + html(display(value)) + "</td>").join("") + "</tr>").join("");
    return '<div class="table-scroll"><table class="data-table"><thead><tr>' + tableHeader +
      "</tr></thead><tbody>" + tableRows + "</tbody></table></div>";
  }

  async function compareEvidence(asset, config, options = {}) {
    const entries = root.DataBeautyJsonlStream.records(asset.file, { info: asset.corpus.info, ...options });
    const result = await root.DataBeautyCorpusQuality.compareThresholds(entries, { ...config, sourceName: asset.file.name });
    const labels = result.scenarios.map(({ cutoff }) => cutoff === null ? "全部" : (result.direction === "above" ? "≥ " : "≤ ") + cutoff);
    const ratio = (part, total) => total ? part / total * 100 : null;
    const tables = [
      { caption: "阈值与语料保留情况", headers: ["方案", "保留记录", "保留率（%）", "正文条数", "重复正文", "正文重复率（%）", "估算词元"],
        rows: result.scenarios.map((item, index) => [labels[index], item.kept, ratio(item.kept, result.rows),
          item.textRows, item.duplicate, ratio(item.duplicate, item.textRows), item.tokens]) },
      { caption: "分域保留率（%）", headers: ["来源域", "原始记录数", "信号有效数", ...labels],
        rows: result.domains.map((item) => [item.domain, item.total, item.valid, ...item.kept.map((amount) => ratio(amount, item.total))]) },
    ];
    return {
      title: asset.file.name + " · 质量阈值与来源保留",
      findings: ["同一遍全量扫描对比质量信号 " + result.field + " 的 " + (labels.length - 1) + " 种阈值。",
        "原始记录 " + integer.format(result.rows) + " 条，信号缺失 " + integer.format(result.rows - result.valid) + " 条。阈值方案按有限数值筛选。"],
      suggestions: ["重复率以方案中的非空正文为分母，按正文指纹识别。估算词元按汉字逐字、其他按非空白片段计数。",
        "结合各域保留率检查阈值是否集中删去某类语料。"],
      tables, plots: [{ title: "质量阈值与整体保留率", type: "bar", labels,
        values: result.scenarios.map((item) => ratio(item.kept, result.rows)), unit: "%" }],
      replay: { kind: "corpus-thresholds", config },
    };
  }

  async function exportTarget(filename, gzip) {
    if (typeof root.showSaveFilePicker === "function") {
      try {
        const handle = await root.showSaveFilePicker({ suggestedName: filename });
        return { writable: await handle.createWritable(), parts: null };
      } catch (error) {
        if (!["SecurityError", "NotSupportedError"].includes(error.name)) throw error;
      }
    }
    const parts = [];
    let bytes = 0;
    const writable = new WritableStream({
      write(chunk) {
        bytes += chunk.byteLength;
        if (bytes > memoryDownloadLimit) throw new Error("当前浏览器的下载缓冲已达到 256 MiB。可按来源域分批导出或选用压缩 JSONL。");
        parts.push(chunk);
      }
    });
    return { writable, parts, mime: gzip ? "application/gzip" : "application/x-ndjson;charset=utf-8" };
  }

  function mount(host, { download, saveTable, openReport, onSelect, onEvidence }) {
    host.innerHTML = '<div class="corpus-head"><div><h3>语料与质量分析</h3><p data-corpus-coverage></p></div>' +
      '<button type="button" class="button ghost small" data-corpus-report>生成诊断报告</button></div>' +
      '<div class="corpus-content"><div class="corpus-controls">' +
      '<label class="field">语料文件<select data-corpus-source></select></label>' +
      '<label class="field">分域比较<select data-corpus-metric></select></label></div>' +
      '<div class="corpus-view"><section><h4>全量分域汇总</h4><div data-corpus-domains></div></section>' +
      '<section><h4>分布</h4><div data-corpus-distribution></div></section></div>' +
      '<div class="actions"><button type="button" class="button secondary small" data-corpus-table>将汇总加入工作台</button>' +
      '<button type="button" class="button ghost small" data-corpus-csv>下载汇总 CSV</button></div>' +
      '<details class="corpus-details"><summary>质量分量概况</summary><div data-corpus-signals></div></details>' +
      '<details class="corpus-details"><summary>记录预览</summary><div data-corpus-sample></div></details>' +
      '<details class="corpus-details"><summary>比较阈值与各域保留率</summary>' +
      '<div class="corpus-controls"><label class="field">质量信号<select data-corpus-threshold-field></select></label>' +
      '<label class="field">保留方向<select data-corpus-threshold-direction><option value="above">大于等于阈值</option>' +
      '<option value="below">小于等于阈值</option></select></label>' +
      '<label class="field">阈值（逗号分隔）<input type="text" data-corpus-thresholds></label></div>' +
      '<div class="actions"><button type="button" class="button primary small" data-corpus-threshold-run>比较阈值</button>' +
      '<button type="button" class="button ghost small" data-corpus-threshold-cancel hidden>取消</button>' +
      '<button type="button" class="button secondary small" data-corpus-threshold-report disabled>将对比加入报告</button></div>' +
      '<p class="notice" role="status" data-corpus-threshold-status></p><div data-corpus-threshold-result></div></details>' +
      '<details class="corpus-details corpus-preprocess"><summary>预处理与导出全量记录</summary>' +
      '<div class="corpus-controls corpus-filters">' +
      '<label class="field">来源域<select data-corpus-domain><option value="">全部来源域</option></select></label>' +
      '<label class="field">最短正文（字符）<input type="number" min="0" step="1" data-corpus-min placeholder="不限"></label>' +
      '<label class="field">最长正文（字符）<input type="number" min="0" step="1" data-corpus-max placeholder="不限"></label>' +
      '<label class="field">质量信号<select data-corpus-signal></select></label>' +
      '<label class="field">信号下限<input type="number" step="any" data-corpus-low placeholder="不限"></label>' +
      '<label class="field">信号上限<input type="number" step="any" data-corpus-high placeholder="不限"></label>' +
      '<label class="field">导出格式<select data-corpus-format><option value="jsonl">JSONL</option><option value="gzip">压缩 JSONL (.jsonl.gz)</option></select></label></div>' +
      '<div class="corpus-options"><label><input type="checkbox" data-corpus-normalize>规范 Unicode、换行和首尾空白</label>' +
      '<label><input type="checkbox" data-corpus-dedupe>按 ID 或正文指纹去重</label>' +
      '<label><input type="checkbox" data-corpus-flatten>展开质量向量分量</label>' +
      '<label><input type="checkbox" data-corpus-metadata>只导出元数据与信号</label></div>' +
      '<div class="actions"><button type="button" class="button primary" data-corpus-export>导出处理结果</button>' +
      '<button type="button" class="button ghost small" data-corpus-cancel hidden>取消</button></div>' +
      '<p class="notice" role="status" data-corpus-status></p></details></div>';
    host.classList.add("panel", "corpus-workbench");
    const node = (name) => host.querySelector("[data-corpus-" + name + "]");
    const source = node("source");
    const metric = node("metric");
    let assets = [];
    let active = null;
    let job = null;
    let comparison = null;

    function resetComparison() {
      comparison = null;
      node("threshold-result").replaceChildren();
      node("threshold-report").disabled = true;
      node("threshold-status").textContent = "";
    }

    function suggestThresholds() {
      const signal = active?.corpus.profile.signals.find((item) => item.field === node("threshold-field").value);
      node("thresholds").value = signal ? [...new Set([signal.min, signal.mean, signal.max].map((value) => Number(value.toPrecision(6))))].join(", ") : "";
      resetComparison();
    }

    function renderDomains() {
      const profile = active.corpus.profile;
      const table = domainTable(profile, metric.value);
      node("domains").innerHTML = markupTable(table.columns, table.rows);
      const bins = profile.textRows ? profile.lengthBins : profile.domains.map((entry) => ({ label: entry.domain, count: entry.rows }));
      const max = bins.reduce((largest, bin) => Math.max(largest, bin.count), 1);
      node("distribution").innerHTML = "<p>" + (profile.textRows ? "正文字符数" : "各来源域记录数") + '</p><ul class="corpus-bars">' +
        bins.map((bin) => '<li><span>' + html(bin.label) + '</span><progress max="' + max + '" value="' + bin.count +
          '" aria-label="' + html(bin.label) + '"></progress><span>' + integer.format(bin.count) + "</span></li>").join("") + "</ul>";
    }

    function rebuildChoices() {
      const { profile, repairs } = active.corpus;
      const signalOptions = () => profile.signals.map((signal) => new Option(signal.field, signal.field));
      metric.replaceChildren(new Option("记录数与正文长度", ""), ...signalOptions());
      node("signal").replaceChildren(new Option("不按质量信号筛选", ""), ...signalOptions());
      node("threshold-field").replaceChildren(...(profile.signals.length ? signalOptions() : [new Option("暂无数值质量信号", "")]));
      node("threshold-run").disabled = !profile.signals.length;
      suggestThresholds();
      node("domain").replaceChildren(new Option("全部来源域", ""), ...profile.domains.map((entry) => new Option(entry.domain, entry.domain)));
      node("format").value = active.corpus.summaryOnly && typeof CompressionStream === "function" ? "gzip" : "jsonl";
      for (const name of ["min", "max", "low", "high"]) node(name).value = "";
      for (const name of ["normalize", "dedupe", "flatten", "metadata"]) node(name).checked = false;
      for (const name of ["min", "max", "normalize"]) node(name).disabled = !profile.textRows;
      node("status").textContent = "";
      node("coverage").textContent = "全量扫描 " + integer.format(profile.rows) + " 条 · " +
        profile.domains.length + " 个来源域 · " + integer.format(profile.textRows) + " 条有正文" +
        (profile.domainSources?.filename ? " · " + integer.format(profile.domainSources.filename) + " 条来源域按文件名推断" : "") +
        (repairs ? " · " + integer.format(repairs) + " 个非有限值记为缺失" : "");
      const stats = profile.signals.map((signal) => [signal.field, signal.count, profile.rows - signal.count, signal.mean, signal.min, signal.max]);
      node("signals").innerHTML = stats.length ? markupTable(["信号", "有效数", "缺失数", "均值", "最小值", "最大值"], stats) :
        '<p class="muted">当前文件未检测到数值质量信号。</p>';
      const excerptRows = profile.preview.map((record) => [record.line, record.domain, record.length, record.excerpt]);
      node("sample").innerHTML = '<p class="muted">预览保留原行号，长正文显示节选。</p>' +
        markupTable(["原行号", "来源域", "字符数", "正文节选"], excerptRows);
      renderDomains();
    }

    function select(id) {
      const next = assets.find((asset) => asset.id === id) || assets[0] || null;
      if (active?.id !== next?.id) job?.abort();
      source.value = next?.id || "";
      host.hidden = !next;
      if (next && active?.id !== next.id) {
        active = next;
        rebuildChoices();
      } else {
        active = next;
      }
    }

    function setSources(next) {
      const wasHidden = host.hidden;
      assets = next.filter((asset) => asset.corpus);
      source.replaceChildren(...assets.map((asset) => new Option(asset.file.name, asset.id)));
      select(active?.id);
      if (wasHidden) host.hidden = true;
    }

    function settings() {
      const number = (field) => {
        const value = node(field).value;
        if (value === "") return undefined;
        if (!node(field).checkValidity() || !Number.isFinite(Number(value))) throw new Error("请填写有效的数值范围。");
        return Number(value);
      };
      const minChars = number("min"), maxChars = number("max"), minSignal = number("low"), maxSignal = number("high");
      const signalField = node("signal").value;
      if (minChars > maxChars || minSignal > maxSignal) throw new Error("下限须小于或等于上限。");
      if ((minSignal !== undefined || maxSignal !== undefined) && !signalField) throw new Error("请先选择要筛选的质量信号。");
      return {
        sourceName: active.file.name,
        domains: node("domain").value ? [node("domain").value] : [],
        minChars, maxChars, minSignal, maxSignal, signalField,
        normalize: node("normalize").checked, dedupe: node("dedupe").checked,
        flatten: node("flatten").checked, metadataOnly: node("metadata").checked,
      };
    }

    async function exportCorpus() {
      if (!active || job) return;
      const { file, corpus } = active;
      const status = node("status");
      let options;
      try { options = settings(); }
      catch (error) { status.textContent = error.message; return; }
      const gzip = node("format").value === "gzip";
      if (gzip && typeof CompressionStream !== "function") {
        status.textContent = "当前浏览器不支持生成 GZIP，可选择 JSONL。";
        return;
      }
      const filename = file.name.replace(/\.(?:jsonl|ndjson)(?:\.xz)?$/i, "") + "-处理后.jsonl" + (gzip ? ".gz" : "");
      const controller = new AbortController();
      job = controller;
      source.disabled = node("export").disabled = true;
      node("cancel").hidden = false;
      status.textContent = "准备写入处理结果…";
      let writer, drained;
      try {
        const target = await exportTarget(filename, gzip);
        const compressor = gzip ? new CompressionStream("gzip") : null;
        drained = compressor?.readable.pipeTo(target.writable, { signal: controller.signal });
        drained?.catch(() => {});
        writer = (compressor?.writable || target.writable).getWriter();
        const stats = { seen: 0, kept: 0, rejected: 0, duplicates: 0 };
        const encoder = new TextEncoder();
        const input = root.DataBeautyJsonlStream.records(file, {
          info: corpus.info, signal: controller.signal,
          onProgress({ rows }) { status.textContent = "已扫描 " + integer.format(rows) + " / " + integer.format(corpus.profile.rows) + " 条…"; }
        });
        let lines = [], characters = 0;
        for await (const record of root.DataBeautyCorpusQuality.preprocess(input, options, stats)) {
          const line = JSON.stringify(record) + "\n";
          lines.push(line);
          characters += line.length;
          if (characters >= 192 * 1024) {
            await writer.write(encoder.encode(lines.join("")));
            lines = [];
            characters = 0;
          }
        }
        if (lines.length) await writer.write(encoder.encode(lines.join("")));
        controller.signal.throwIfAborted();
        await writer.close();
        await drained;
        if (target.parts) download(new Blob(target.parts, { type: target.mime }), filename);
        status.textContent = "已导出 " + integer.format(stats.kept) + " 条，筛除 " + integer.format(stats.rejected) +
          " 条，去重 " + integer.format(stats.duplicates) + " 条。";
      } catch (error) {
        await writer?.abort(error).catch(() => {});
        await drained?.catch(() => {});
        status.textContent = error.name === "AbortError" ? "导出已取消。" : error.message;
      } finally {
        writer?.releaseLock();
        job = null;
        source.disabled = node("export").disabled = false;
        node("cancel").hidden = true;
      }
    }

    source.addEventListener("change", () => { select(source.value); if (active) onSelect?.(active.id); });
    metric.addEventListener("change", renderDomains);
    node("report").addEventListener("click", () => { if (active) openReport([active.id]); });
    node("table").addEventListener("click", () => {
      if (active) saveTable(active.file.name + " · 分域统计", domainTable(active.corpus.profile, metric.value), active.id);
    });
    node("csv").addEventListener("click", () => {
      if (!active) return;
      const table = domainTable(active.corpus.profile, metric.value);
      const safe = (value) => /^[\s]*[=@+−-]/.test(String(value)) && typeof value !== "number" ? "'" + value : value;
      const csv = root.DataBeautyCore.stringifyCsv(table.columns.map(safe), table.rows.map((row) => row.map(safe)));
      download(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }), "语料分域统计.csv");
    });
    node("export").addEventListener("click", exportCorpus);
    node("cancel").addEventListener("click", () => job?.abort());
    node("threshold-field").addEventListener("change", suggestThresholds);
    node("threshold-direction").addEventListener("change", resetComparison);
    node("thresholds").addEventListener("input", resetComparison);
    node("threshold-cancel").addEventListener("click", () => job?.abort());
    node("threshold-report").addEventListener("click", () => {
      if (!active || !comparison) return;
      onEvidence?.(active, comparison);
      node("threshold-status").textContent = "对比已加入报告。";
    });
    node("threshold-run").addEventListener("click", async () => {
      if (!active || job) return;
      resetComparison();
      const asset = active;
      const status = node("threshold-status");
      const thresholds = node("thresholds").value.trim().split(/[,，\s]+/).filter(Boolean).map(Number);
      const config = { field: node("threshold-field").value, levels: thresholds, direction: node("threshold-direction").value };
      const controller = new AbortController();
      job = controller;
      const controls = [source, node("export"), node("threshold-run"), node("threshold-field"), node("threshold-direction"), node("thresholds")];
      controls.forEach((control) => { control.disabled = true; });
      node("threshold-cancel").hidden = false;
      status.textContent = "正在全量比较阈值…";
      try {
        const output = await compareEvidence(asset, config, { signal: controller.signal,
          onProgress({ rows }) { if (active === asset) status.textContent = "已扫描 " + integer.format(rows) + " 条…"; } });
        if (active !== asset) return;
        comparison = output;
        node("threshold-result").innerHTML = output.tables.map((table) =>
          "<h4>" + html(table.caption) + "</h4>" + markupTable(table.headers, table.rows)).join("") +
          output.suggestions.map((line) => '<p class="muted">' + html(line) + "</p>").join("");
        node("threshold-report").disabled = typeof onEvidence !== "function";
        status.textContent = output.findings.join(" ");
      } catch (error) {
        if (active === asset) status.textContent = error.name === "AbortError" ? "阈值比较已取消。" : error.message;
      } finally {
        job = null;
        controls.forEach((control) => { control.disabled = false; });
        node("threshold-run").disabled = !active?.corpus.profile.signals.length;
        node("threshold-cancel").hidden = true;
      }
    });
    return { setSources, select, hide() { host.hidden = true; } };
  }

  root.DataBeautyCorpusWorkbench = { mount, domainTable, evidence, compareEvidence };
  if (typeof module === "object" && module.exports) module.exports = root.DataBeautyCorpusWorkbench;
})(globalThis);
