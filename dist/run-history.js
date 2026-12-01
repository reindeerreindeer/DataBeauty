(function expose(root) {
  "use strict";
  const format = "databeauty.runs";
  const prefix = "databeauty.run.v1.";
  const digestPattern = /^[a-f0-9]{64}$/;
  const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const idPattern = /^[a-zA-Z0-9_-]{1,90}$/;
  const families = { table: "表格", time: "时序", experiment: "分类实验", stress: "压力测试", trial: "数据诊断",
    image: "图像", text: "文本", audio: "音频", video: "视频", multimodal: "多模态", dashboard: "数据大屏" };
  const uid = () => (root.crypto?.randomUUID?.() || Date.now().toString(36) + "-" + Math.random().toString(36).slice(2));
  const sourceKey = source => JSON.stringify([source.method, source.fingerprint, source.selection || ""]);

  function check(record) {
    if (!plain(record) || typeof record.id !== "string" || !idPattern.test(record.id) || typeof record.name !== "string" || !record.name.trim() ||
        typeof record.kind !== "string" || typeof record.title !== "string" || !Number.isFinite(Date.parse(record.at)) ||
        !plain(record.settings) || !plain(record.metrics) || !Array.isArray(record.sources) || !record.sources.length ||
        !record.sources.every(item => plain(item) && typeof item.name === "string" && typeof item.method === "string" && digestPattern.test(item.fingerprint)) ||
        (record.output != null && !digestPattern.test(record.output))) throw new Error("运行版本缺少有效的数据指纹、参数或结果摘要。");
    return record;
  }

  function unpack(bundle) {
    if (bundle?.format !== format || bundle.version !== 1 || !Array.isArray(bundle.records) || !bundle.records.length)
      throw new Error("请选择 DataBeauty 运行记录或包含运行版本的项目清单。");
    return bundle.records.map(check);
  }
  const pack = records => ({ format, version: 1, records: records.map(check) });

  function tableMetrics(table) {
    const columns = table.columns.map(() => ({ n: 0, mean: 0, low: Infinity, high: -Infinity, mixed: false }));
    let blanks = 0;
    for (const row of table.rows) for (let i = 0; i < columns.length; i++) {
      const raw = String(row[i] ?? "").trim();
      if (!raw) { blanks++; continue; }
      if (/^(?:na|n\/a|nan|null|<na>)$/i.test(raw)) continue;
      const value = Number(raw), column = columns[i];
      if (!Number.isFinite(value)) { column.mixed = true; continue; }
      column.n++;
      column.mean = column.mean * ((column.n - 1) / column.n) + value / column.n;
      column.low = Math.min(column.low, value);
      column.high = Math.max(column.high, value);
    }
    return { 输出行数: table.rows.length, 输出字段数: columns.length, 输出空白单元格: blanks,
      数值字段: Object.fromEntries(columns.flatMap((column, i) => column.n && !column.mixed ?
        [["第" + (i + 1) + "列 " + table.columns[i], { 有效数: column.n, 均值: column.mean, 最小值: column.low, 最大值: column.high }]] : [])) };
  }

  async function snapshot(candidate, name, describe, digestTable) {
    const sources = [];
    for (const asset of candidate.assets) {
      const descriptor = await describe(asset);
      if (!descriptor) throw new Error("缺少可校验的源数据指纹，请重新导入 " + asset.name);
      const { name, method, fingerprint, selection } = descriptor;
      sources.push({ name, method, fingerprint, ...(selection ? { selection } : {}) });
    }
    const output = candidate.table ? await digestTable(candidate.table) : null;
    if (candidate.inputTable) sources.push({ name: "上一步处理结果", method: "table-sha256-chunks", fingerprint: await digestTable(candidate.inputTable) });
    return check({ id: uid(), at: candidate.at, name: name.trim() || candidate.title, kind: candidate.kind,
      title: candidate.title, sources, settings: structuredClone(candidate.settings),
      metrics: { ...structuredClone(candidate.metrics), ...(candidate.table ? tableMetrics(candidate.table) : {}) }, output });
  }

  function leaves(value, path = [], output = new Map()) {
    const entries = Array.isArray(value) ? value.map((item, i) => [i, item]) : plain(value) ? Object.entries(value) : null;
    if (entries?.length) {
      for (const [key, item] of entries) leaves(item, [...path, key], output);
    } else if (path.length) output.set(JSON.stringify(path), value);
    return output;
  }

  function compare(left, right) {
    check(left); check(right);
    function changes(a, b) {
      const before = leaves(a), after = leaves(b);
      const rows = [];
      for (const key of new Set([...before.keys(), ...after.keys()])) {
        const oldValue = before.get(key), newValue = after.get(key);
        if (before.has(key) && after.has(key) && JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
        const delta = typeof oldValue === "number" && typeof newValue === "number" ? newValue - oldValue : null;
        rows.push({ field: JSON.parse(key).map(part => typeof part === "number" ? "[" + (part + 1) + "]" : part).join(" › "),
          change: !before.has(key) ? "新增" : !after.has(key) ? "移除" : "变更",
          before: oldValue, after: newValue, delta: Number.isFinite(delta) ? delta : null });
      }
      return rows;
    }
    const identity = record => record.sources.map(sourceKey).sort();
    const settings = changes(left.settings, right.settings), metrics = changes(left.metrics, right.metrics);
    return { baseline: left.name, candidate: right.name, sameSources: JSON.stringify(identity(left)) === JSON.stringify(identity(right)),
      sameOperation: left.kind === right.kind && (left.settings.operation ?? left.settings.action ?? left.title) ===
        (right.settings.operation ?? right.settings.action ?? right.title),
      outputMatch: left.output && right.output ? left.output === right.output : null, settings, metrics };
  }

  function fromManifest(manifest) {
    if (manifest.runs) return unpack(manifest.runs);
    const checked = root.DataBeautyProject.read(manifest);
    const sourceMap = new Map(checked.sources.map(item => [item.id, item.descriptor]));
    const previous = new Map();
    return checked.steps.map(step => {
      const descriptor = step.input.source ? sourceMap.get(step.input.source) : previous.get(step.input.step);
      previous.set(step.id, descriptor);
      return check({ id: uid(), at: manifest.savedAt, name: step.title, kind: step.kind, title: step.title,
        sources: [{ name: descriptor.name, method: descriptor.method, fingerprint: descriptor.fingerprint, selection: descriptor.selection || "" }],
        settings: step.settings, metrics: plain(step.summary) ? step.summary : {}, output: step.expectedFingerprint || null });
    });
  }

  function mount(host, { describe, digestTable, download }) {
    host.innerHTML = '<h3>运行版本与比较</h3><p>完成一次处理后保存版本，再换一组参数运行。版本包含源数据指纹、参数和结果摘要，可下载给协作者比较。</p>' +
      '<div class="run-save"><label class="field">版本名称<input data-rh-name maxlength="100" placeholder="例如：标准化基线"></label>' +
      '<button class="button secondary small" data-rh-save type="button">保存本次运行</button></div><p data-rh-latest></p>' +
      '<div class="run-pair"><label class="field">基准版本<select data-rh-left></select></label>' +
      '<label class="field">对照版本<select data-rh-right></select></label></div><div class="actions">' +
      '<button class="button ghost small" data-rh-export type="button">下载所选版本</button>' +
      '<button class="button ghost small" data-rh-import type="button">导入运行记录</button>' +
      '<button class="button ghost small" data-rh-diff type="button">下载差异摘要</button></div>' +
      '<input data-rh-file hidden type="file" accept=".json,application/json">' +
      '<label class="run-attach"><input data-rh-attach type="checkbox"> 将所选版本附入项目清单</label>' +
      '<p role="status" data-rh-status></p><div aria-live="polite" data-rh-output></div>';
    const el = key => host.querySelector("[data-rh-" + key + "]");
    const node = (tag, text) => {
      const element = host.ownerDocument.createElement(tag);
      if (text !== undefined) element.textContent = text;
      return element;
    };
    const records = new Map();
    let candidate, saving = false, storage;
    const show = error => { el("status").textContent = error.message || String(error); };
    try {
      storage = root.localStorage;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        try { const record = check(JSON.parse(storage.getItem(key))); records.set(record.id, record); }
        catch { show("部分本地运行记录无法读取，请从已下载的版本文件恢复。"); }
      }
    } catch { show("当前浏览器仅在此页面保留运行版本，可下载保存。"); }
    const selected = () => [...new Set([el("left").value, el("right").value])].map(id => records.get(id)).filter(Boolean);
    const downloadJSON = (name, value) => download(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }), name);
    const display = value => value === undefined ? "—" : value === null ? "空值" : typeof value === "number" ?
      Number(value.toPrecision(7)).toLocaleString("zh-CN", { maximumSignificantDigits: 7 }) :
      typeof value === "object" ? JSON.stringify(value) : String(value);

    function table(title, rows, isMetric) {
      if (!rows.length) return null;
      const box = node("div"); box.className = "table-scroll";
      const grid = node("table"); grid.className = "data-table";
      grid.append(node("caption", title));
      const head = grid.createTHead().insertRow();
      for (const label of ["字段", "变化", "基准", "对照", ...(isMetric ? ["差值（对照 − 基准）"] : [])]) head.append(node("th", label));
      const body = grid.createTBody();
      for (const item of rows) {
        const tr = body.insertRow();
        for (const value of [item.field, item.change, display(item.before), display(item.after)]) tr.append(node("td", value));
        if (isMetric) {
          const cell = node("td", item.delta === null ? "—" : (item.delta > 0 ? "+" : "") + display(item.delta));
          if (item.delta !== null && item.delta !== 0) {
            const bar = node("span"); bar.className = "run-delta " + (item.delta < 0 ? "negative" : "positive");
            bar.setAttribute("aria-hidden", "true");
            bar.style.setProperty("--run-size", Math.min(100, 100 * Math.abs(item.delta) / Math.max(Math.abs(item.before), Math.abs(item.after), Math.abs(item.delta))) + "%");
            cell.append(bar);
          }
          tr.append(cell);
        }
      }
      box.append(grid); return box;
    }

    function render() {
      const pair = selected(), panel = el("output");
      panel.replaceChildren();
      el("save").disabled = !candidate || saving;
      el("export").disabled = !pair.length;
      el("diff").disabled = pair.length !== 2;
      el("attach").disabled = !pair.length;
      el("latest").textContent = candidate ? "可保存 · " + candidate.title : "运行数据处理后，可在此保存版本。";
      if (pair.length !== 2) { if (records.size) panel.append(node("p", "选择两个不同版本以查看差异。")); return; }
      const [a, b] = pair, difference = compare(a, b);
      const intro = node("p", (difference.sameSources ? "源数据指纹相同" : "源数据指纹不同") + " · " +
        (difference.sameOperation ? "同一处理操作" : "处理操作不同") + " · " + difference.settings.length + " 项参数变化 · " +
        difference.metrics.length + " 项指标变化" + (difference.outputMatch === null ? "" : difference.outputMatch ? " · 输出表指纹相同" : " · 输出表指纹不同"));
      panel.append(intro);
      if (!difference.sameSources || !difference.sameOperation) panel.append(node("p", "数据或操作有变化，指标差异可能同时受到这些变化影响。"));
      const details = node("details"), summary = node("summary", "核对源文件与处理时间"); details.append(summary);
      for (const record of pair) details.append(node("p", record.name + " · " + new Date(record.at).toLocaleString("zh-CN") + " · " +
        record.sources.map(s => s.name + "（" + s.fingerprint.slice(0, 12) + "）").join("、")));
      panel.append(details);
      for (const grid of [table("结果指标", difference.metrics, true), table("处理参数", difference.settings, false)]) if (grid) panel.append(grid);
    }

    function refresh(prefer) {
      const baseline = el("left").value, comparison = el("right").value;
      const sorted = [...records.values()].sort((a, b) => a.at.localeCompare(b.at));
      for (const key of ["left", "right"]) {
        const select = el(key);
        select.replaceChildren(...sorted.map(item => {
          const option = node("option", item.name + " · " + (families[item.kind] || item.kind) + " · " + new Date(item.at).toLocaleTimeString("zh-CN"));
          option.value = item.id; return option;
        }));
      }
      el("left").value = baseline || sorted.at(-2)?.id || sorted[0]?.id || "";
      el("right").value = prefer || comparison || sorted.at(-1)?.id || "";
      render();
      host.dispatchEvent(new Event("change", { bubbles: true }));
    }
    function add(items) {
      const batch = new Map(records);
      for (const record of items.map(check)) {
        if (batch.has(record.id) && JSON.stringify(batch.get(record.id)) !== JSON.stringify(record)) throw new Error("运行版本 ID 相同但内容不同，请检查文件。");
        batch.set(record.id, record);
      }
      let persisted = Boolean(storage);
      for (const record of items) {
        records.set(record.id, record);
        try { storage?.setItem(prefix + record.id, JSON.stringify(record)); } catch { persisted = false; }
      }
      refresh(items.at(-1)?.id);
      show("共 " + records.size + " 个运行版本。" + (persisted ? " 已保存在此浏览器。" : " 当前仅保存在页面中，请下载备份。"));
    }
    el("save").addEventListener("click", async () => {
      if (!candidate || saving) return;
      saving = true; render();
      try { add([await snapshot(candidate, el("name").value, describe, digestTable)]); el("name").value = ""; }
      catch (error) { show(error); } finally { saving = false; render(); }
    });
    for (const field of ["left", "right"]) el(field).addEventListener("change", render);
    el("import").addEventListener("click", () => el("file").click());
    el("file").addEventListener("change", async () => {
      const file = el("file").files[0]; el("file").value = ""; if (!file) return;
      try {
        const bundle = JSON.parse(await file.text());
        const items = bundle.format === "databeauty.project" ? fromManifest(bundle) : unpack(bundle);
        if (!items.length) throw new Error("文件中没有可比较的运行步骤。");
        add(items);
      } catch (error) { show(error); }
    });
    el("export").addEventListener("click", () => downloadJSON("DataBeauty-运行版本.json", pack(selected())));
    el("diff").addEventListener("click", () => {
      const [a, b] = selected(); if (!a || !b) return;
      downloadJSON("DataBeauty-运行差异.json", { format: "databeauty.run-diff", version: 1, ids: [a.id, b.id], ...compare(a, b) });
    });
    refresh();
    return {
      offer(data) {
        if (!data.assets?.length || !data.title) return;
        candidate = { ...data, assets: [...data.assets], settings: structuredClone(data.settings || {}),
          metrics: structuredClone(data.metrics || {}), at: new Date().toISOString() };
        render();
      },
      attachment: () => el("attach").checked && selected().length ? pack(selected()) : null,
      importAttachment: bundle => add(unpack(bundle))
    };
  }
  const api = { check, compare, snapshot, pack, unpack, mount };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.DataBeautyRunHistory = api;
})(globalThis);
