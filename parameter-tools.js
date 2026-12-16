(function parameterTools(global) {
  "use strict";

  const storagePrefix = "databeauty.parameters.v1.";
  const columnSelects = new Set(["target", "timeIndex", "valueIndex", "groupIndex", "id", "feature-a", "feature-b"]);
  const panels = {
    table: [".dbt-form", "[name=operation]"], time: [".dbt-form"],
    text: [".ti-settings"], image: [".ti-settings"],
    audio: ["[data-av-form]", "[data-av-field=action]"], video: ["[data-av-form]", "[data-av-field=action]"],
    multimodal: [".modal-subsection:has([data-mm-run])", "[data-mm-strategy]"],
  };

  function readSettings(scope) {
    try {
      const saved = JSON.parse(global.localStorage.getItem(storagePrefix + scope));
      return {
        favorites: Array.isArray(saved?.favorites) ? saved.favorites.filter(key => typeof key === "string") : [],
        presets: Array.isArray(saved?.presets) ? saved.presets.filter(preset => typeof preset?.name === "string" && Array.isArray(preset.entries)) : [],
      };
    } catch { return { favorites: [], presets: [] }; }
  }

  function keyOf(input) {
    if (input.name) return input.name;
    if (input.dataset.avField) return input.dataset.avField;
    const attribute = Array.from(input.attributes).find(item => item.name.startsWith("data-mm-"));
    return attribute?.name.slice(8);
  }

  function fieldLabel(label) {
    const title = label.querySelector(":scope > span");
    return title?.textContent.trim() || Array.from(label.childNodes)
      .filter(node => node.nodeType === 3).map(node => node.textContent.trim()).join(" ").trim();
  }

  // The forms own hidden/disabled state. Search only adds a CSS class and never moves a real control.
  function fieldsIn(container, toolbar, operation) {
    const fields = new Map();
    for (const input of container.querySelectorAll("label input, label select, label textarea")) {
      if (toolbar.contains(input) || input === operation || input.type === "file" || input.name === "input") continue;
      const hidden = input.closest("[hidden]");
      if (hidden && container.contains(hidden)) continue;
      const key = keyOf(input);
      if (!key) continue;
      const label = input.closest("label");
      const block = input.closest("fieldset");
      const groupTitle = block?.querySelector(":scope > legend")?.textContent.trim() ||
        input.closest("details")?.querySelector(":scope > summary")?.textContent.trim() || "";
      const title = key === "fields" ? groupTitle || "处理字段" : fieldLabel(label);
      if (!title) continue;
      if (!fields.has(key)) fields.set(key, { key, title, groupTitle, inputs: [], labels: [] });
      fields.get(key).inputs.push(input);
      fields.get(key).labels.push(label);
    }
    return fields;
  }

  function optionLabels(select) {
    return Array.from(select.selectedOptions, option => option.label);
  }

  function snapshot(field, container) {
    const { key, inputs, labels } = field;
    const input = inputs[0];
    if (input.matches(":disabled, [readonly]")) return null;
    if (key === "fields") return { type: "columns", names: labels.flatMap((label, index) => inputs[index].checked
      ? [{ name: label.title || fieldLabel(label), kind: label.querySelector("small")?.textContent || "" }] : []) };
    if (input.tagName === "SELECT" && columnSelects.has(key)) {
      const item = { type: "options", names: optionLabels(input) };
      if (key.startsWith("feature-")) item.modality = container.querySelector("[data-mm-" + key.slice(-1) + "]").value;
      return item;
    }
    if (input.type === "checkbox") return { type: "check", value: input.checked };
    return { type: "value", value: input.value };
  }

  function notifyChange(input) {
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function usableValue(input, value) {
    if (typeof value !== "string") return false;
    if (input.tagName === "SELECT") return Array.from(input.options).some(option => option.value === value && !option.disabled);
    if (input.maxLength >= 0 && value.length > input.maxLength) return false;
    const probe = input.cloneNode(false);
    probe.value = value;
    return probe.value === value && probe.checkValidity();
  }

  function restore(field, saved, container) {
    if (!field || !saved) return false;
    const { key, inputs, labels } = field;
    const input = inputs[0];
    if (input.matches(":disabled, [readonly]")) return false;
    if (saved.type === "columns" && key === "fields" && Array.isArray(saved.names)) {
      const chosen = new Set();
      for (const column of saved.names) {
        const matches = labels.filter(label => (label.title || fieldLabel(label)) === column?.name &&
          (label.querySelector("small")?.textContent || "") === column.kind);
        if (matches.length !== 1) return false;
        chosen.add(matches[0]);
      }
      inputs.forEach((item, index) => {
        const next = chosen.has(labels[index]);
        if (item.checked !== next) { item.checked = next; notifyChange(item); }
      });
      return true;
    }
    if (saved.type === "options" && input.tagName === "SELECT" && Array.isArray(saved.names)) {
      if (saved.modality && saved.modality !== container.querySelector("[data-mm-" + key.slice(-1) + "]")?.value) return false;
      const chosen = new Set();
      for (const name of saved.names) {
        const matches = Array.from(input.options).filter(option => !option.disabled && option.label === name);
        if (matches.length !== 1) return false;
        chosen.add(matches[0]);
      }
      if (!input.multiple && chosen.size !== 1) return false;
      if (Array.from(input.options).some(option => option.selected !== chosen.has(option))) {
        for (const option of input.options) option.selected = chosen.has(option);
        notifyChange(input);
      }
      return true;
    }
    if (saved.type === "check" && input.type === "checkbox" && typeof saved.value === "boolean") {
      if (input.checked !== saved.value) { input.checked = saved.value; notifyChange(input); }
      return true;
    }
    if (saved.type !== "value" || !usableValue(input, saved.value)) return false;
    if (input.value !== saved.value) { input.value = saved.value; notifyChange(input); }
    return true;
  }

  function mount(view, family) {
    const [selector, operationSelector] = panels[family];
    const container = view.querySelector(selector);
    if (!container || view.querySelector("[data-parameter-tools]")) return;
    const operation = operationSelector ? container.querySelector(operationSelector) : null;
    const toolbar = document.createElement("section");
    toolbar.className = "parameter-tools";
    toolbar.dataset.parameterTools = family;
    toolbar.setAttribute("aria-label", "预处理参数工具");
    toolbar.innerHTML = `
      <div class="parameter-search">
        <label><span>查找参数</span><input type="search" data-param-search placeholder="输入参数名或关键词" autocomplete="off"></label>
        <button type="button" class="button ghost small" data-param-only aria-pressed="false">只看收藏</button>
        <span class="muted" data-param-count aria-live="polite"></span>
      </div>
      <div class="parameter-menus">
        <details class="parameter-favorites"><summary>常用参数</summary><div data-param-favorites></div></details>
        <details class="parameter-presets"><summary>我的预设</summary>
          <div class="parameter-preset-row"><label>已存预设<select data-param-preset></select></label>
            <button type="button" class="button secondary small" data-param-apply>应用预设</button>
            <button type="button" class="button ghost small" data-param-delete>删除预设</button></div>
          <div class="parameter-preset-row"><label>预设名称<input type="text" data-param-name maxlength="64" autocomplete="off"></label>
            <button type="button" class="button secondary small" data-param-save>保存预设</button></div>
        </details>
      </div><p data-param-status role="status" aria-live="polite"></p>`;
    const anchor = family === "multimodal" ? container.querySelector(".modal-grid") :
      family === "table" ? container.querySelector(".workflow-method") : container;
    anchor.before(toolbar);
    const get = key => toolbar.querySelector("[data-param-" + key + "]");
    const search = get("search"), only = get("only"), favorites = get("favorites"), select = get("preset"), name = get("name");
    const openedByFilter = new Set();
    let scope = "", settings, managerSignature = "", scheduled = false;

    const currentScope = () => family + "." + (operation?.value || "default");
    const currentFields = () => fieldsIn(container, toolbar, operation);
    const message = value => { get("status").textContent = value; };

    function presetButtons() {
      get("apply").disabled = get("delete").disabled = !select.value;
      const next = name.value.trim();
      get("save").disabled = !next;
      get("save").textContent = settings.presets.some(preset => preset.name === next) ? "更新同名预设" : "保存预设";
    }

    function renderPresets(preferred = select.value) {
      select.replaceChildren(new Option(settings.presets.length ? "选择预设" : "暂无预设", ""),
        ...settings.presets.map(preset => new Option(preset.name, preset.name)));
      select.value = settings.presets.some(preset => preset.name === preferred) ? preferred : "";
      presetButtons();
    }

    function renderFavorites(fields) {
      const signature = JSON.stringify([...fields.values()].map(field => [field.key, field.title, settings.favorites.includes(field.key)]));
      if (signature === managerSignature) return;
      managerSignature = signature;
      const fragment = document.createDocumentFragment();
      for (const field of fields.values()) {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.dataset.paramFavorite = field.key;
        input.checked = settings.favorites.includes(field.key);
        label.append(input, document.createTextNode(field.title));
        fragment.append(label);
      }
      favorites.replaceChildren(fragment);
      if (!fields.size) favorites.textContent = "当前操作没有可收藏的参数。";
    }

    function refresh() {
      if (currentScope() !== scope) {
        scope = currentScope();
        settings = readSettings(scope);
        search.value = name.value = "";
        only.setAttribute("aria-pressed", "false");
        message("");
        renderPresets("");
      }
      const fields = currentFields();
      renderFavorites(fields);
      const normalize = text => text.normalize("NFKC").trim().toLocaleLowerCase();
      const words = normalize(search.value).split(/\s+/).filter(Boolean);
      const filtered = only.getAttribute("aria-pressed") === "true";
      const filtering = filtered || words.length > 0;
      const matches = new Set();
      const details = new Set();
      for (const field of fields.values()) {
        const allowed = !filtered || settings.favorites.includes(field.key);
        field.labels.forEach(label => {
          const text = normalize([field.key, field.title, field.groupTitle, fieldLabel(label), label.title].join(" "));
          if (!allowed || !words.every(word => text.includes(word))) return;
          matches.add(label);
          if (filtering && label.closest("details") && container.contains(label.closest("details"))) details.add(label.closest("details"));
        });
      }
      for (const field of fields.values()) for (const label of field.labels) label.classList.toggle("parameter-filtered-out", !matches.has(label));
      for (const section of container.querySelectorAll("details, fieldset, .dbt-fieldset")) {
        if (toolbar.contains(section)) continue;
        const hasControl = [...fields.values()].some(field => field.labels.some(label => section.contains(label)));
        section.classList.toggle("parameter-empty-group", Boolean(filtering && hasControl && ![...matches].some(label => section.contains(label))));
      }
      for (const section of openedByFilter) if (!details.has(section)) { section.open = false; openedByFilter.delete(section); }
      for (const section of details) if (!section.open) { section.open = true; openedByFilter.add(section); }
      const visible = [...fields.values()].filter(field => field.labels.some(label => matches.has(label))).length;
      get("count").textContent = filtering ? (visible ? "显示 " + visible + " / " + fields.size + " 项参数" : "没有匹配的参数") : "";
    }

    function scheduleRefresh() {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => { scheduled = false; refresh(); });
    }

    function persist(change, success, preferred) {
      const next = readSettings(scope);
      change(next);
      try { global.localStorage.setItem(storagePrefix + scope, JSON.stringify(next)); }
      catch { message("浏览器未能保存此更改，请检查本地存储空间或浏览器权限。"); refresh(); return; }
      settings = next;
      renderPresets(preferred);
      refresh();
      message(success);
    }

    function save() {
      const title = name.value.trim();
      if (!title) return;
      const entries = [];
      for (const field of currentFields().values()) {
        const value = snapshot(field, container);
        if (value !== null) entries.push([field.key, value]);
      }
      if (!entries.length) { message("当前没有可保存的参数。"); return; }
      persist(next => {
        const index = next.presets.findIndex(preset => preset.name === title);
        const preset = { name: title, entries };
        if (index < 0) next.presets.push(preset);
        else next.presets[index] = preset;
      }, "已保存预设「" + title + "」。", title);
    }

    function apply() {
      const preset = readSettings(scope).presets.find(item => item.name === select.value);
      if (!preset) return;
      const entries = new Map(preset.entries);
      const skipped = new Set();
      if (family === "audio" || family === "video") {
        const start = currentFields().get("start")?.inputs[0], end = currentFields().get("end")?.inputs[0];
        if (start && end && entries.has("start") && entries.has("end")) {
          const from = entries.get("start").value, to = entries.get("end").value;
          if (!usableValue(start, from) || !usableValue(end, to) || Number(from) >= Number(to)) {
            skipped.add("start"); skipped.add("end");
          }
        }
      }
      for (const [key, saved] of entries) {
        if (key === "timeUnit" && skipped.has("timeIndex")) skipped.add(key);
        if (skipped.has(key)) continue;
        // A preceding method or modality can synchronously replace the remaining form controls.
        if (!restore(currentFields().get(key), saved, container)) skipped.add(key);
      }
      refresh();
      message("已应用预设「" + preset.name + "」中的 " + (entries.size - skipped.size) + " 项参数。" +
        (skipped.size ? "另有 " + skipped.size + " 项与当前字段或范围不匹配，已保留当前设置。" : ""));
    }

    toolbar.addEventListener("input", event => {
      event.stopPropagation();
      if (event.target === search) refresh();
      if (event.target === name) presetButtons();
    });
    toolbar.addEventListener("change", event => {
      event.stopPropagation();
      if (event.target === select) { name.value = select.value; presetButtons(); }
      const key = event.target.dataset.paramFavorite;
      if (key) persist(next => {
        const keys = new Set(next.favorites);
        if (event.target.checked) keys.add(key); else keys.delete(key);
        next.favorites = [...keys];
      }, event.target.checked ? "已加入常用参数。" : "已移出常用参数。");
    });
    toolbar.addEventListener("keydown", event => {
      if (event.key === "Enter" && (event.target === name || event.target === search)) {
        event.preventDefault();
        if (event.target === name) save();
      }
    });
    only.addEventListener("click", () => {
      only.setAttribute("aria-pressed", String(only.getAttribute("aria-pressed") !== "true"));
      refresh();
    });
    get("save").addEventListener("click", save);
    toolbar.addEventListener("reset-filter", () => {
      search.value = "";
      only.setAttribute("aria-pressed", "false");
      message("");
      refresh();
    });
    get("apply").addEventListener("click", apply);
    get("delete").addEventListener("click", () => {
      const title = select.value;
      if (!title) return;
      persist(next => { next.presets = next.presets.filter(preset => preset.name !== title); }, "已删除预设「" + title + "」。", "");
    });
    container.addEventListener("change", scheduleRefresh);
    container.addEventListener("reset", scheduleRefresh);
    const observer = new MutationObserver(mutations => {
      if (mutations.some(mutation => !toolbar.contains(mutation.target))) scheduleRefresh();
    });
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "disabled"] });
    global.addEventListener("storage", event => {
      if (event.key && event.key !== storagePrefix + scope) return;
      settings = readSettings(scope);
      renderPresets();
      refresh();
    });
    refresh();
  }

  function initialize() {
    for (const family of Object.keys(panels)) {
      const view = document.getElementById("dataset-view-" + family);
      if (view) mount(view, family);
    }
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialize, { once: true });
    else initialize();
  }
})(globalThis);
