(function exposeProject(root) {
  "use strict";

  const format = "databeauty.project";
  const engine = "2026-11-23.1";
  const operationKinds = new Set(["table", "time", "experiment", "stress", "trial", "dashboard"]);
  const encoder = new TextEncoder();
  const chunkBytes = 4 * 1024 * 1024;
  const fileHashes = new WeakMap();

  async function digest(value) {
    const subtle = root.crypto?.subtle || (typeof require === "function" && require("node:crypto").webcrypto.subtle);
    if (!subtle) throw new Error("此浏览器无法校验文件指纹，请从 HTTPS 站点打开项目。");
    return Array.from(new Uint8Array(await subtle.digest("SHA-256", value)),
      (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  async function digestBlob(blob) {
    if (fileHashes.has(blob)) return fileHashes.get(blob);
    const task = (async () => {
      const parts = [];
      for (let offset = 0; offset < blob.size; offset += chunkBytes) {
        parts.push(await digest(await blob.slice(offset, offset + chunkBytes).arrayBuffer()));
      }
      return digest(encoder.encode(JSON.stringify([blob.size, ...parts])));
    })();
    fileHashes.set(blob, task);
    try { return await task; }
    catch (error) {
      fileHashes.delete(blob);
      throw error;
    }
  }

  async function digestTable(table) {
    const parts = [await digest(encoder.encode(JSON.stringify(table.columns)))];
    for (let index = 0; index < table.rows.length; index += 2048) {
      const rows = table.rows.slice(index, index + 2048).map((row) => row.map((cell) => String(cell ?? "")));
      parts.push(await digest(encoder.encode(JSON.stringify(rows))));
    }
    return digest(encoder.encode(JSON.stringify([table.rows.length, ...parts])));
  }

  function tableSchema(asset) {
    return (asset.table?.columns || []).map((name, index) => ({
      name: String(name),
      type: asset.profile?.columns?.[index]?.type || "未指定",
    }));
  }

  function selection(asset) {
    return /\.(?:xlsx|xls|xlsb|xlsm|ods)$/i.test(asset.file?.name || "") && asset.name.startsWith(asset.file.name + " · ")
      ? asset.name.slice(asset.file.name.length + 3) : "";
  }

  async function describe(asset, method) {
    const common = { name: asset.name, type: asset.type, path: asset.sourcePath || asset.name,
      demo: asset.demoKey || "", selection: selection(asset), schema: tableSchema(asset) };
    if ((!method || method === "file-sha256-chunks") && asset.file) return {
      ...common, method: "file-sha256-chunks", bytes: asset.file.size, fingerprint: await digestBlob(asset.file),
    };
    if ((!method || method === "table-sha256-chunks") && asset.table) return {
      ...common, method: "table-sha256-chunks", fingerprint: await digestTable(asset.table),
    };
    if ((!method || method === "text-sha256") && typeof asset.text === "string") return {
      ...common, method: "text-sha256", fingerprint: await digest(encoder.encode(asset.text)),
    };
    return null;
  }

  function createJournal() {
    let number = 0;
    const changes = [];

    function record({ kind, title, sourceId, previous, settings, outputTable, summary, id: preferred }) {
      if (!sourceId || !operationKinds.has(kind)) return undefined;
      const existingNumber = /^step-(\d{4,9})$/.exec(preferred || "")?.[1];
      const reuse = existingNumber !== undefined && !changes.some((step) => step.id === preferred);
      if (reuse) number = Math.max(number, Number(existingNumber));
      const id = reuse ? preferred : "step-" + String(++number).padStart(4, "0");
      const expected = outputTable ? digestTable(outputTable).catch(() => null) : Promise.resolve(null);
      changes.push({ id, kind, title: String(title), sourceId, previous,
        settings: structuredClone(settings || {}), expected, summary: structuredClone(summary ?? null) });
      return id;
    }

    function removeSource(id) {
      const removed = new Set();
      for (const step of changes) {
        if (step.sourceId === id || removed.has(step.previous)) removed.add(step.id);
      }
      for (let index = changes.length - 1; index >= 0; index--) {
        if (removed.has(changes[index].id)) changes.splice(index, 1);
      }
    }

    async function build(assets) {
      const available = new Map(assets.map((asset) => [asset.id, asset]));
      const sources = new Map();
      const completed = new Set();
      const steps = [];
      for (const step of [...changes]) {
        const asset = available.get(step.sourceId);
        const parent = step.previous ? { step: step.previous, output: 0 } : asset?.project;
        let input;
        if (parent && completed.has(parent.step)) {
          input = { step: parent.step, output: parent.output };
        } else {
          if (!asset) continue;
          if (!sources.has(asset.id)) {
            const descriptor = await describe(asset);
            if (!descriptor) throw new Error("无法记录源数据 " + asset.name + " 的指纹。");
            sources.set(asset.id, { id: "source-" + (sources.size + 1), descriptor });
          }
          input = { source: sources.get(asset.id).id };
        }
        completed.add(step.id);
        steps.push({ id: step.id, kind: step.kind, title: step.title, input, settings: step.settings,
          expectedFingerprint: await step.expected, summary: step.summary });
      }
      return { format, version: 1, engine, savedAt: new Date().toISOString(), sources: [...sources.values()], steps };
    }

    return { record, build, removeSource, count: () => changes.length };
  }

  function read(manifest) {
    if (!manifest || manifest.format !== format || manifest.version !== 1 ||
        !Array.isArray(manifest.sources) || !Array.isArray(manifest.steps)) {
      throw new Error("请选择有效的 DataBeauty 项目清单。");
    }
    if (manifest.engine !== engine) throw new Error("项目使用 " + manifest.engine + " 版处理引擎。请在该版本复跑。");
    const sourceIds = new Set();
    const stepIds = new Set();
    const fingerprint = /^[a-f0-9]{64}$/;
    for (const item of manifest.sources) {
      if (!item?.id || sourceIds.has(item.id) || typeof item.descriptor?.name !== "string" ||
          !fingerprint.test(item.descriptor?.fingerprint) ||
          !["file-sha256-chunks", "table-sha256-chunks", "text-sha256"].includes(item.descriptor.method)) {
        throw new Error("项目包含无效的源数据指纹。");
      }
      sourceIds.add(item.id);
    }
    for (const step of manifest.steps) {
      if (!step?.id || stepIds.has(step.id) || !operationKinds.has(step.kind) || typeof step.title !== "string" ||
          !step.settings || typeof step.settings !== "object" || Array.isArray(step.settings) ||
          (step.expectedFingerprint != null && !fingerprint.test(step.expectedFingerprint))) {
        throw new Error("项目包含无效的处理步骤。");
      }
      const input = step.input;
      if (input?.source ? !sourceIds.has(input.source) : !stepIds.has(input?.step) ||
          !Number.isInteger(input?.output) || input.output < 0) {
        throw new Error("处理步骤「" + step.title + "」的依赖不存在或顺序错误。");
      }
      stepIds.add(step.id);
    }
    return manifest;
  }

  async function replay(rawManifest, assets, handlers) {
    const manifest = read(rawManifest);
    const bindings = new Map();
    const results = new Map();
    const unavailable = [];
    for (const { id, descriptor } of manifest.sources) {
      const candidates = assets.filter((asset) => asset.type === descriptor.type &&
        selection(asset) === (descriptor.selection || "") &&
        (descriptor.method !== "file-sha256-chunks" || asset.file?.size === descriptor.bytes));
      candidates.sort((a, b) => Number(b.sourcePath === descriptor.path) - Number(a.sourcePath === descriptor.path) ||
        Number(b.name === descriptor.name) - Number(a.name === descriptor.name));
      for (const asset of candidates) {
        if ((await describe(asset, descriptor.method))?.fingerprint !== descriptor.fingerprint) continue;
        bindings.set(id, asset);
        break;
      }
      if (!bindings.has(id)) unavailable.push(descriptor.name);
    }
    if (unavailable.length) throw new Error("请导入指纹匹配的源数据：" + unavailable.join("、"));

    for (const step of manifest.steps) {
      try {
        const input = step.input;
        let asset = bindings.get(input.source);
        if (!asset) {
          const parent = results.get(input.step);
          const table = input.output === 0 ? parent?.table : parent?.extras?.[input.output - 1]?.table;
          if (!table) throw new Error("前置步骤没有对应的结果表。");
          asset = { name: parent.source.name, type: "table", table };
        }
        const handler = Object.hasOwn(handlers, step.kind) && handlers[step.kind];
        if (typeof handler !== "function") throw new Error("当前页面无法重跑此操作。");
        const result = await handler(asset, step);
        if (step.expectedFingerprint && (!result?.table || await digestTable(result.table) !== step.expectedFingerprint)) {
          throw new Error("重算后的结果指纹与原记录不同。");
        }
        if (step.summary && result.summary && JSON.stringify(step.summary) !== JSON.stringify(result.summary)) {
          throw new Error("重算后的实验摘要与原记录不同。");
        }
        results.set(step.id, { ...result, source: asset });
      } catch (error) {
        throw new Error("「" + step.title + "」：" + error.message);
      }
    }
    return { bindings, results };
  }

  function mount(host, { journal, getAssets, download, apply, handlers, captureDashboard }) {
    host.innerHTML = `
      <summary>项目记录</summary>
      <div class="project-body">
        <p>保存处理步骤和源文件指纹。打开项目后重新选取源数据，即可校验并重跑。</p>
        <div class="actions">
          <button type="button" class="button secondary small" data-project-export>下载项目清单</button>
          <button type="button" class="button ghost small" data-project-open>打开项目清单</button>
          <button type="button" class="button ghost small" data-project-chart>记录当前大屏</button>
        </div>
        <input type="file" accept=".json,application/json" data-project-file hidden>
        <div class="project-pending" hidden>
          <p data-project-summary></p>
          <ul data-project-sources></ul>
          <div class="actions">
            <button type="button" class="button ghost small" data-import>导入源文件</button>
            <button type="button" class="button primary small" data-project-replay>校验并重跑</button>
          </div>
        </div>
        <p role="status" class="project-status" data-project-status></p>
        <section class="run-history" data-project-history></section>
      </div>`;
    const find = (name) => host.querySelector("[data-project-" + name + "]");
    const open = find("open"), file = find("file"), save = find("export"), chart = find("chart");
    const run = find("replay"), status = find("status"), pending = host.querySelector(".project-pending");
    let imported = null;
    let busy = false;
    const history = root.DataBeautyRunHistory?.mount(find("history"), { describe, digestTable, download });
    find("history").addEventListener("change", refresh);
    function notice(message, error = false) {
      status.textContent = message;
      status.classList.toggle("is-error", error);
    }
    function refresh() {
      for (const button of [open, save, chart, run]) button.disabled = busy;
      save.disabled ||= !journal.count() && !history?.attachment();
      run.disabled ||= !imported?.steps.length;
    }
    async function action(work) {
      if (busy) return;
      busy = true;
      refresh();
      try { await work(); } catch (error) { notice(error.message, true); }
      finally { busy = false; refresh(); }
    }
    open.addEventListener("click", () => file.click());
    file.addEventListener("change", () => {
      const chosen = file.files?.[0];
      file.value = "";
      if (!chosen) return;
      action(async () => {
        const next = read(JSON.parse(await chosen.text()));
        if (next.runs) history?.importAttachment(next.runs);
        imported = next;
        find("summary").textContent = imported.sources.length + " 份源数据 · " + imported.steps.length + " 个步骤";
        find("sources").replaceChildren(...imported.sources.map(({ descriptor }) => {
          const item = host.ownerDocument.createElement("li");
          item.textContent = descriptor.name + (descriptor.demo ? "（内置示例）" : "");
          return item;
        }));
        pending.hidden = false;
        notice(imported.steps.length ? "清单已载入。匹配源数据后可以重跑。" : "已载入项目的运行版本，可在下方比较。");
      });
    });
    save.addEventListener("click", () => action(async () => {
      notice("正在计算源文件指纹…");
      const manifest = await journal.build(getAssets());
      const runs = history?.attachment();
      if (runs) manifest.runs = runs;
      download(new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" }), "DataBeauty.databeauty.json");
      notice("已导出 " + manifest.steps.length + " 个步骤和源文件指纹。");
    }));
    chart.addEventListener("click", () => action(async () => {
      if (!captureDashboard()) throw new Error("请先在数据大屏选择数据并绘图。");
      notice("已记录当前大屏的字段、筛选和图例。");
    }));
    run.addEventListener("click", () => action(async () => {
      notice("正在核对文件指纹并重跑…");
      const output = await replay(imported, [...getAssets()], handlers);
      await apply(imported, output);
      notice("已重跑 " + imported.steps.length + " 个步骤，结果和报告证据已恢复。");
    }));
    refresh();
    return { refresh, offer: data => history?.offer(data) };
  }

  const api = { createJournal, digestTable, mount, read, replay };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DataBeautyProject = api;
})(globalThis);
