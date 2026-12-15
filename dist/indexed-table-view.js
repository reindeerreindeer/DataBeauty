(function exposeIndexedTableView(root) {
  "use strict";
  const count = new Intl.NumberFormat("zh-CN");
  const metric = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 12 });

  function renderTable(host, caption, headers, rows) {
    const doc = host.ownerDocument;
    const table = doc.createElement("table");
    table.className = "data-table";
    table.setAttribute("aria-label", caption);
    const names = table.createTHead().insertRow();
    for (const name of headers) {
      const cell = doc.createElement("th");
      cell.scope = "col"; cell.textContent = name; names.append(cell);
    }
    const body = table.createTBody();
    for (const row of rows) {
      const tr = body.insertRow();
      for (const value of row) {
        const cell = tr.insertCell();
        cell.textContent = value == null ? "—" : typeof value === "number" ? metric.format(value) : value;
        if (typeof value === "number") cell.title = String(value);
      }
    }
    host.replaceChildren(table);
  }

  function mount(host, { family, download, saveTable, onRun }) {
    const doc = host.ownerDocument;
    host.innerHTML = [
      '<div class="dbt-workbench"><section class="dbt-section"><h3>全量索引工作台</h3>',
      '<dl class="dbt-metrics"><div><dt>原始记录</dt><dd data-i="rows"></dd></div><div><dt>字段</dt><dd data-i="columns"></dd></div>',
      '<div><dt>缺失单元格</dt><dd data-i="missing"></dd></div><div><dt>行定位点</dt><dd data-i="checkpoints"></dd></div></dl>',
      '<p class="muted" data-i="source"></p>',
      '<details class="dbt-details"><summary>全量字段画像</summary><div class="dbt-section">',
      '<div class="dbt-actionbar"><button class="button ghost small" type="button" data-i="prev-field">上一组字段</button>',
      '<button class="button ghost small" type="button" data-i="next-field">下一组字段</button><small data-i="field-range"></small></div>',
      '<div class="table-scroll dbt-grid-scroll" tabindex="0" data-i="profile"></div></div></details></section>',
      '<section class="dbt-section"><h4>按行号查看原始记录</h4><div class="dbt-actionbar">',
      '<label class="field">起始行号<input data-i="row" type="number" min="1" step="1" value="1"></label>',
      '<label class="field" data-i="column-label">起始列号<input data-i="column" type="number" min="1" step="1" value="1"></label>',
      '<button type="button" class="button secondary small" data-i="jump">定位记录</button>',
      '<button type="button" class="button ghost small" data-i="previous">上一页</button>',
      '<button type="button" class="button ghost small" data-i="next">下一页</button></div>',
      '<p class="muted" role="status" data-i="page-status"></p><div class="table-scroll dbt-grid-scroll" tabindex="0" data-i="page"></div></section>',
      '<section class="dbt-section dbt-processing"><h4>全量分桶</h4><div class="dbt-actionbar">',
      '<label class="field">分桶方式<select data-i="kind"><option value="number">数值等宽</option><option value="date">ISO 日期时间</option>',
      '<option value="seconds">数值时间（秒）</option><option value="milliseconds">数值时间（毫秒）</option></select></label>',
      '<label class="field">分桶字段<select data-i="axis"></select></label>',
      '<label class="field">桶数<input type="number" min="1" max="128" step="1" value="12" data-i="bins"></label>',
      '<label class="field">桶内统计字段<select data-i="measure"></select></label></div>',
      '<div class="dbt-actionbar"><button type="button" class="button primary small" data-i="calculate">扫描全量并分桶</button>',
      '<button type="button" class="button ghost small" data-i="cancel" hidden>取消分桶</button></div>',
      '<p class="muted" role="status" data-i="bin-status"></p><div class="table-scroll dbt-grid-scroll" tabindex="0" data-i="result"></div>',
      '<div class="dbt-actionbar" data-i="exports" hidden><button type="button" class="button secondary small" data-i="export">下载分桶 CSV</button>',
      '<button type="button" class="button ghost small" data-i="save">将分桶结果加入工作台</button></div></section></div>'
    ].join("");
    const nodes = Object.fromEntries(Array.from(host.querySelectorAll("[data-i]"), node => [node.dataset.i, node]));
    const pageSize = 20, columnWindow = 12, fieldPage = 24;
    let active = null, pageJob, binJob, pageStart = 0, pageLength = 0, fieldStart = 0;

    function setSources(select, options, preferred) {
      select.replaceChildren(...options.map(([value, text]) => new Option(text, String(value))));
      if (options.some(([value]) => String(value) === String(preferred))) select.value = String(preferred);
    }

    function showFields() {
      const columns = active.indexed.summary.columns;
      const shown = columns.slice(fieldStart, fieldStart + fieldPage);
      const iso = time => time === null ? null : new Date(time).toISOString();
      renderTable(nodes.profile, "全量字段画像", ["字段", "缺失", "有效数值", "最小值", "最大值", "均值", "ISO 时间", "最早 UTC", "最晚 UTC"],
        shown.map(c => [c.name, c.missing, c.numericCount, c.min, c.max, c.mean, c.dateCount, iso(c.dateMin), iso(c.dateMax)]));
      nodes["prev-field"].disabled = fieldStart === 0;
      nodes["next-field"].disabled = fieldStart + shown.length >= columns.length;
      nodes["field-range"].textContent = "第 " + (fieldStart + 1) + "–" + (fieldStart + shown.length) + " 列，共 " + columns.length + " 列";
    }

    async function showPage(start) {
      pageJob?.abort();
      if (!active) return;
      const firstColumn = nodes.column.valueAsNumber - 1;
      const { summary } = active.indexed;
      if (!Number.isInteger(start) || start < 0 || start >= summary.rowCount ||
          !Number.isInteger(firstColumn) || firstColumn < 0 || firstColumn >= summary.columnCount) {
        nodes["page-status"].textContent = summary.rowCount ? "请输入范围内的整数行号和列号。" : "文件仅包含表头。";
        return;
      }
      const job = new AbortController(); pageJob = job;
      nodes["page-status"].textContent = "正在定位原始文件…";
      try {
        const data = await active.indexed.page(start, pageSize, { firstColumn, width: columnWindow, signal: job.signal });
        if (job.signal.aborted) return;
        pageStart = start; pageLength = data.rows.length;
        nodes.row.value = String(start + 1);
        renderTable(nodes.page, "原始记录", ["原始行号", ...data.columns],
          data.rows.map((row, i) => [String(start + i + 1), ...row]));
        nodes["page-status"].textContent = "第 " + count.format(start + 1) + "–" + count.format(start + pageLength) +
          " 行，共 " + count.format(summary.rowCount) + " 行。显示第 " + (firstColumn + 1) + "–" + (firstColumn + data.columns.length) + " 列。";
        nodes.previous.disabled = start === 0;
        nodes.next.disabled = start + pageLength >= summary.rowCount;
      } catch (error) { if (!job.signal.aborted) nodes["page-status"].textContent = error.message; }
    }

    function setupAxis(preferred) {
      const date = nodes.kind.value === "date";
      const fields = active.indexed.summary.columns.flatMap((c, i) =>
        (date ? c.dateCount : c.numericCount) > 0 ? [[i, c.name]] : []);
      setSources(nodes.axis, fields, preferred);
      nodes.calculate.disabled = !fields.length;
      if (!fields.length) nodes["bin-status"].textContent = "没有与此分桶方式匹配的字段。";
    }

    function showBins(result) {
      const table = root.DataBeautyIndexedTable.binTable(result);
      renderTable(nodes.result, table.caption, table.headers, table.rows);
      nodes.exports.hidden = false;
      nodes["bin-status"].textContent = table.caption + "。共纳入 " + count.format(result.included) + " 行，排除 " +
        count.format(result.excluded) + " 行。区间左闭右开，末桶含上限。";
    }

    function changed() {
      binJob?.abort();
      if (!active) return;
      nodes.cancel.hidden = true;
      nodes.calculate.disabled = !nodes.axis.options.length;
      nodes.result.replaceChildren();
      nodes.exports.hidden = true;
      nodes["bin-status"].textContent = "选择参数后扫描完整文件。";
    }

    async function calculate() {
      if (!active) return;
      const settings = { axis: Number(nodes.axis.value), kind: nodes.kind.value,
        count: nodes.bins.valueAsNumber, measure: Number(nodes.measure.value) };
      if (!Number.isInteger(settings.count) || settings.count < 1 || settings.count > 128) {
        nodes["bin-status"].textContent = "桶数应为 1 至 128 的整数。"; return;
      }
      changed();
      const job = new AbortController(); binJob = job;
      const asset = active;
      nodes.calculate.disabled = true; nodes.cancel.hidden = false;
      nodes["bin-status"].textContent = "正在启动后台扫描…";
      try {
        const result = await asset.indexed.bins(settings, { signal: job.signal, onProgress({ bytes, totalBytes, rows }) {
          if (!job.signal.aborted) nodes["bin-status"].textContent = "正在扫描完整文件 " + Math.floor(bytes * 100 / totalBytes) +
            "%，已读 " + count.format(rows) + " 行。";
        } });
        if (job.signal.aborted) return;
        asset.indexed.lastBins = result;
        showBins(result);
        onRun?.({ title: result.axisName + " · 全量分桶", settings: { ...settings, axisName: result.axisName, measureName: result.measureName },
          metrics: { 原始行数: asset.indexed.summary.rowCount, 纳入行数: result.included, 排除行数: result.excluded, 分桶数: result.buckets.length } });
      } catch (error) {
        if (!job.signal.aborted) nodes["bin-status"].textContent = error.message;
      } finally {
        if (job === binJob && active === asset) { nodes.cancel.hidden = true; nodes.calculate.disabled = !nodes.axis.options.length; }
      }
    }

    nodes.jump.addEventListener("click", () => showPage(nodes.row.valueAsNumber - 1));
    for (const input of [nodes.row, nodes.column]) input.addEventListener("keydown", e => { if (e.key === "Enter") nodes.jump.click(); });
    nodes.previous.addEventListener("click", () => showPage(Math.max(0, pageStart - pageSize)));
    nodes.next.addEventListener("click", () => showPage(pageStart + pageLength));
    nodes["prev-field"].addEventListener("click", () => { fieldStart = Math.max(0, fieldStart - fieldPage); showFields(); });
    nodes["next-field"].addEventListener("click", () => { fieldStart += fieldPage; showFields(); });
    nodes.kind.addEventListener("change", () => { changed(); setupAxis(nodes.axis.value); });
    for (const field of [nodes.axis, nodes.measure, nodes.bins]) field.addEventListener("input", changed);
    nodes.cancel.addEventListener("click", () => { changed(); nodes["bin-status"].textContent = "分桶已取消。"; });
    nodes.calculate.addEventListener("click", calculate);
    nodes.export.addEventListener("click", () => {
      const table = root.DataBeautyIndexedTable.binTable(active.indexed.lastBins);
      const csv = root.DataBeautyCore.stringifyCsv(table.headers, table.rows);
      download(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }), active.name + " · 全量分桶.csv");
    });
    nodes.save.addEventListener("click", () => {
      const result = active.indexed.lastBins;
      const table = root.DataBeautyIndexedTable.binTable(result);
      const entry = saveTable(active.name + " · " + table.caption, { columns: table.headers, rows: table.rows });
      nodes["bin-status"].textContent = "已加入工作台「" + entry.name + "」，每行代表一个分桶，可在数据大屏选择该表。";
    });

    return { applyPreset(plan) {
      if (!active || nodes.calculate.disabled || !nodes.axis.value) throw new Error("请先选择可分桶字段并等待上一轮完成。");
      nodes.bins.value = plan.bins;
      changed();
    }, async runPreset() {
      if (!active || nodes.calculate.disabled) return false;
      await calculate();
      return Boolean(active?.indexed.lastBins);
    }, setDataset(asset) {
      pageJob?.abort(); binJob?.abort();
      active = asset; fieldStart = 0; pageStart = 0; pageLength = 0;
      nodes.page.replaceChildren(); nodes.result.replaceChildren(); nodes.profile.replaceChildren();
      nodes["page-status"].textContent = ""; nodes["bin-status"].textContent = "";
      nodes.exports.hidden = true; nodes.cancel.hidden = true;
      if (!asset) return;
      const { summary, lastBins } = asset.indexed;
      nodes.rows.textContent = count.format(summary.rowCount); nodes.columns.textContent = count.format(summary.columnCount);
      nodes.missing.textContent = count.format(summary.missingCells); nodes.checkpoints.textContent = count.format(summary.checkpointCount);
      nodes.source.textContent = summary.format.toUpperCase() + " · " + summary.encoding.toUpperCase() + " · 每 " +
        count.format(summary.stride) + " 行记录一个文件位置。均值仅使用可解析数值，空白、JSON null 和缺少字段计为缺失。";
      nodes.row.max = summary.rowCount; nodes.row.value = "1"; nodes.column.max = summary.columnCount; nodes.column.value = "1";
      nodes["column-label"].hidden = summary.columnCount <= columnWindow;
      nodes.previous.disabled = true; nodes.next.disabled = true;
      nodes.jump.disabled = !summary.rowCount;
      showFields(); showPage(0);
      const columns = summary.columns;
      const time = columns.findIndex(c => c.dateCount > 0);
      const namedTime = columns.findIndex(c => c.numericCount && /时间|时刻|timestamp|date|time/i.test(c.name));
      let kind = family === "time" && time >= 0 ? "date" : family === "time" ? "seconds" : "number";
      if (family === "time" && time < 0 && /毫秒|millis|(?:^|_)ms(?:$|_)/i.test(columns[namedTime]?.name || "")) kind = "milliseconds";
      if (time >= 0 && !columns.some(c => c.numericCount)) kind = "date";
      nodes.kind.value = lastBins?.settings.kind ?? kind;
      setupAxis(lastBins?.settings.axis ?? (kind === "date" ? time : family === "time" ? namedTime : -1));
      const numbers = columns.flatMap((c, i) => c.numericCount > 0 ? [[i, c.name]] : []);
      const defaultMeasure = family === "time" ? numbers.find(([i]) => i !== Number(nodes.axis.value))?.[0] : -1;
      setSources(nodes.measure, [[-1, "仅计数"], ...numbers], lastBins?.settings.measure ?? defaultMeasure ?? -1);
      nodes.bins.value = String(lastBins?.settings.count ?? 12);
      if (lastBins) showBins(lastBins);
    } };
  }
  root.DataBeautyIndexedTableView = { mount };
})(globalThis);
