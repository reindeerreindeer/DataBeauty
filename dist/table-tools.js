(function exposeTableTools(global) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const Core = commonJS ? require("./core.js") : global.DataBeautyCore;
  const types = { number: "数值", time: "日期时间", text: "文本" };
  const operations = [
    ["dedupe", "删除完全重复的行"],
    ["normalize", "去首尾空白并统一 NFC"],
    ["fill", "填充缺失值"],
    ["drop", "删除字段缺失的行"],
    ["filter", "按条件保留行"],
  ];
  const fillMethods = [["constant", "指定常量"], ["median", "中位数"], ["mode", "众数"]];
  const comparisons = [
    ["equals", "文本等于"], ["contains", "文本包含"],
    ["gt", "数值 >"], ["gte", "数值 ≥"], ["lt", "数值 <"], ["lte", "数值 ≤"],
  ];
  const numericComparison = new Map([
    ["gt", (left, right) => left > right],
    ["gte", (left, right) => left >= right],
    ["lt", (left, right) => left < right],
    ["lte", (left, right) => left <= right],
  ]);

  function isMissing(value, type) {
    if (type === "number") return Core.toNumber(value) === null;
    if (type === "time") return Core.toTime(value) === null;
    return !value.trim();
  }

  function frequencies(rows, index, type) {
    const counts = new Map();
    for (const row of rows) {
      const value = String(row[index] ?? "");
      if (!isMissing(value, type)) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return counts;
  }

  function profileColumn(table, index, profile = Core.profileTable(table)) {
    const column = profile.columns[index];
    if (!column) throw new Error("请选择有效字段。");
    const topValues = column.type !== "number"
      ? Array.from(frequencies(table.rows, index, column.type), ([value, count]) => ({ value, count }))
        .sort((left, right) => right.count - left.count).slice(0, 6)
      : [];
    return { ...column, topValues };
  }

  function median(rows, index) {
    const values = rows.map(row => Core.toNumber(row[index]))
      .filter(value => value !== null).sort((left, right) => left - right);
    if (values.length === 0) return null;
    const center = Math.floor(values.length / 2);
    if (values.length % 2) return values[center];
    const lower = values[center - 1];
    const upper = values[center];
    return lower < 0 && upper > 0 ? lower / 2 + upper / 2 : lower + (upper - lower) / 2;
  }

  function mode(rows, index, type) {
    let chosen = null;
    let highest = 0;
    for (const [value, count] of frequencies(rows, index, type)) {
      if (count > highest) {
        chosen = value;
        highest = count;
      }
    }
    return chosen;
  }

  function editColumn(rows, index, convert) {
    let changedCells = 0;
    const edited = rows.map(row => {
      const original = row[index];
      const value = convert(original);
      if (value === original) return row;
      const copy = row.slice();
      copy[index] = value;
      changedCells++;
      return copy;
    });
    return { rows: edited, changedCells };
  }

  function fillMissing(rows, index, type, { method, value }) {
    if (method === "constant") {
      if (typeof value !== "string" || !value.trim()) throw new Error("请输入填充内容。");
      if (type === "number" && Core.toNumber(value) === null) throw new Error("数值字段需要使用有效数字填充。");
      if (type === "time" && Core.toTime(value) === null) throw new Error("日期时间字段需要有效的 ISO 日期、日期时间或数字。");
    } else if (method === "median") {
      if (type !== "number") throw new Error("中位数填充只适用于数值字段。");
      if (rows.length === 0) return { rows };
      value = median(rows, index);
      if (value === null) throw new Error("当前预览中没有可计算中位数的数值。");
      value = String(value);
    } else if (method === "mode") {
      if (rows.length === 0) return { rows };
      value = mode(rows, index, type);
      if (value === null) throw new Error("当前预览中没有可计算众数的有效值。");
    } else {
      throw new Error("请选择填充方式。");
    }
    return editColumn(rows, index, cell => isMissing(cell, type) ? value : cell);
  }

  function filterRows(rows, index, { comparator, value }) {
    if (typeof value !== "string") throw new Error("请输入条件值。");
    if (comparator === "equals") return { rows: rows.filter(row => row[index] === value) };
    if (comparator === "contains") {
      if (!value.length) throw new Error("请输入要查找的文本。");
      return { rows: rows.filter(row => row[index].includes(value)) };
    }
    const compare = numericComparison.get(comparator);
    if (!compare) throw new Error("请选择比较方式。");
    const target = Core.toNumber(value);
    if (target === null) throw new Error("请输入有效数字作为比较值。");
    return {
      rows: rows.filter(row => {
        const actual = Core.toNumber(row[index]);
        return actual !== null && compare(actual, target);
      }),
    };
  }

  function applyStep(rows, rule, columns) {
    const { operation, column } = rule;
    if (operation === "dedupe") {
      const keys = new Set();
      return {
        rows: rows.filter(row => {
          const key = JSON.stringify(row);
          if (keys.has(key)) return false;
          keys.add(key);
          return true;
        }),
      };
    }
    if (!Number.isInteger(column) || !columns[column]) throw new Error("请选择有效字段。");
    const type = columns[column].type;
    if (operation === "normalize") return editColumn(rows, column, cell => cell.trim().normalize("NFC"));
    if (operation === "drop") return { rows: rows.filter(row => !isMissing(row[column], type)) };
    if (operation === "fill") return fillMissing(rows, column, type, rule);
    if (operation === "filter") return filterRows(rows, column, rule);
    throw new Error("请选择清洗操作。");
  }

  function applyRecipe(table, recipe, profile = Core.profileTable(table)) {
    const columns = table.columns.slice();
    let rows = table.rows.map(row => columns.map((_, index) => String(row[index] ?? "")));
    const steps = [];
    let error = null;
    for (const [index, rule] of recipe.entries()) {
      try {
        const next = applyStep(rows, rule, profile.columns);
        steps.push({ rowsBefore: rows.length, rowsAfter: next.rows.length, changedCells: next.changedCells ?? 0 });
        rows = next.rows;
      } catch (failure) {
        error = { index, message: failure.message };
        break;
      }
    }
    return { table: { columns, rows }, steps, error };
  }

  function mount(host, { onCommit }) {
    const document = host.ownerDocument;
    const pageSize = 12;
    const integer = new Intl.NumberFormat("zh-CN");
    let source = null;
    let profile = null;
    let recipe = [];
    let page = 0;
    let result = null;
    let updateTimer = null;
    let ruleEffects = [];
    let columnOptions = [];

    host.classList.add("table-tools");
    host.innerHTML = `
      <p data-table-empty class="muted">选择数据表以查看字段并预览清洗结果。</p>
      <div data-table-workspace class="table-tools-workspace" hidden>
        <section class="table-tools-card">
          <div class="table-tools-heading table-tools-heading-quality">
            <h4>字段概况</h4>
            <span class="table-tools-source" data-table-source-name></span>
          </div>
          <div class="table-scroll table-tools-profile" role="region" aria-label="字段质量统计" tabindex="0" data-table-profile></div>
          <div class="table-tools-inspector">
            <label class="field">查看字段<select data-table-profile-column></select></label>
            <div data-table-details></div>
          </div>
        </section>
        <section class="table-tools-card">
          <div class="table-tools-heading table-tools-heading-recipe">
            <h4>清洗规则</h4>
            <button type="button" class="button secondary small" data-table-add-rule>添加规则</button>
          </div>
          <div class="table-tools-body">
            <p class="muted" data-table-recipe-hint>添加规则可查看清洗前后的变化。</p>
            <div class="table-tools-rules" data-table-rules></div>
            <button type="button" class="button secondary small" data-table-reset-rules hidden>清空规则</button>
          </div>
        </section>
        <section class="table-tools-card">
          <div class="table-tools-heading table-tools-heading-preview">
            <h4>数据预览</h4>
            <span class="table-tools-count" data-table-preview-count aria-live="polite"></span>
          </div>
          <div class="table-scroll table-tools-preview" role="region" aria-label="预览表格" tabindex="0" data-table-clean-preview></div>
          <div class="table-tools-footer">
            <div class="table-tools-pages" data-table-pages hidden>
              <button type="button" class="button secondary small" data-table-prev>上一页</button>
              <output data-table-range></output>
              <button type="button" class="button secondary small" data-table-next>下一页</button>
            </div>
            <button type="button" class="button primary small" data-table-commit disabled>应用为新表</button>
          </div>
          <p class="table-tools-feedback" data-table-feedback role="status" hidden></p>
        </section>
      </div>`;
    const node = name => host.querySelector("[data-table-" + name + "]");
    const commit = node("commit");
    const profileSelect = node("profile-column");
    const ruleList = node("rules");
    const preview = node("clean-preview");
    const feedback = node("feedback");

    function element(tag, text, className) {
      const item = document.createElement(tag);
      if (text != null) item.textContent = text;
      if (className) item.className = className;
      return item;
    }

    function fillOptions(select, choices, value) {
      for (const [id, name] of choices) {
        const option = element("option", name);
        option.value = id;
        select.append(option);
      }
      select.value = value;
    }

    function dataTable(headers, rows) {
      const table = element("table", null, "data-table");
      const heading = table.createTHead().insertRow();
      for (const header of headers) {
        const cell = element("th", header);
        cell.scope = "col";
        cell.title = header;
        heading.append(cell);
      }
      const body = table.createTBody();
      for (const row of rows) {
        const target = body.insertRow();
        for (const value of row) {
          const cell = element("td", value === "" ? "—" : value);
          cell.title = value === "" ? "空值" : value;
          target.append(cell);
        }
      }
      return table;
    }

    function renderDetails() {
      const details = node("details");
      const index = Number(profileSelect.value);
      details.replaceChildren();
      if (!profile.columns[index]) return;
      const column = profileColumn(source.table, index, profile);
      if (column.type === "number") {
        const summaries = [["最小值", column.min], ["中位数", column.median], ["最大值", column.max], ["离群值数（IQR）", column.outliers]];
        const list = element("dl", null, "table-tools-details");
        for (const [label, value] of summaries) {
          const item = element("div");
          item.append(element("dt", label), element("dd", value ?? "—"));
          list.append(item);
        }
        details.append(list);
      } else if (column.topValues.length) {
        const list = element("ul", null, "table-tools-values");
        for (const { value, count } of column.topValues) {
          const label = element("span", value);
          label.title = value;
          const item = element("li");
          item.append(label, element("strong", integer.format(count)));
          list.append(item);
        }
        details.append(element("p", "常见取值与次数", "muted"), list);
      } else {
        details.append(element("p", "此列暂无有效值。", "muted"));
      }
    }

    function renderProfile() {
      const names = ["字段", "推断类型", "缺失", "不同值"];
      const rows = profile.columns.map(column => {
        const share = profile.rowCount ? (100 * column.missing / profile.rowCount).toFixed(1) + "%" : "—";
        return [column.name, types[column.type], integer.format(column.missing) + " · " + share, integer.format(column.unique)];
      });
      node("profile").replaceChildren(dataTable(names, rows));
      profileSelect.replaceChildren();
      fillOptions(profileSelect, columnOptions, 0);
      renderDetails();
    }

    function setFeedback(message) {
      feedback.textContent = message;
      feedback.hidden = !message;
    }

    function renderPreview() {
      const { columns, rows } = result.table;
      const first = page * pageSize;
      const visible = rows.slice(first, first + pageSize);
      const previewRows = visible.map((row, index) => [integer.format(first + index + 1), ...row]);
      preview.replaceChildren(dataTable(["行", ...columns], previewRows));
      if (!rows.length) preview.append(element("p", "当前预览没有数据行。", "muted"));
      const count = node("preview-count");
      count.dataset.rowCount = rows.length;
      count.textContent = recipe.length
        ? integer.format(source.table.rows.length) + " → " + integer.format(rows.length) + " 行"
        : integer.format(rows.length) + " 行";
      node("pages").hidden = rows.length <= pageSize;
      node("prev").disabled = page === 0;
      node("next").disabled = first + visible.length >= rows.length;
      node("range").textContent = (first + 1) + "–" + (first + visible.length);
    }

    function refresh() {
      clearTimeout(updateTimer);
      updateTimer = null;
      page = 0;
      result = recipe.length
        ? applyRecipe(source.table, recipe, profile)
        : { table: source.table, steps: [], error: null };
      const { steps, error } = result;
      ruleEffects.forEach((effect, index) => {
        const step = steps[index];
        effect.classList.toggle("is-error", index === error?.index);
        if (!step) {
          effect.textContent = index === error.index ? error.message : "等待前面的规则完成";
          return;
        }
        const removed = step.rowsBefore - step.rowsAfter;
        effect.textContent = removed ? "减少 " + integer.format(removed) + " 行"
          : step.changedCells ? "修改 " + integer.format(step.changedCells) + " 个单元格"
            : "本步没有变化";
      });
      commit.disabled = !recipe.length || Boolean(error);
      setFeedback(error ? "第 " + (error.index + 1) + " 条规则有误，预览显示此前已执行的结果。" : "");
      renderPreview();
    }

    function buildRule(rule, index, focus) {
      const step = element("fieldset", null, "table-tools-rule");
      step.append(element("legend", "规则 " + (index + 1)));
      const fields = element("div", null, "table-tools-fields");
      const actions = element("div", null, "table-tools-step-actions");
      const effect = element("span", "", "table-tools-effect");
      const remove = element("button", "移除", "button secondary small");
      remove.type = "button";
      remove.dataset.tableRemoveRule = "";
      remove.setAttribute("aria-label", "移除规则 " + (index + 1));
      remove.addEventListener("click", () => {
        recipe.splice(index, 1);
        renderRules(Math.min(index, recipe.length - 1), "operation");
        refresh();
        if (!recipe.length) node("add-rule").focus();
      });
      actions.append(effect, remove);
      step.append(fields, actions);
      ruleEffects.push(effect);

      function select(property, label, choices, reshape) {
        const input = element("select");
        input.setAttribute("data-table-rule-" + property, "");
        fillOptions(input, choices, rule[property]);
        input.addEventListener("change", () => {
          rule[property] = property === "column" ? Number(input.value) : input.value;
          if (reshape) renderRules(index, property);
          refresh();
        });
        const wrapper = element("label", label, "field");
        wrapper.append(input);
        fields.append(wrapper);
        if (focus === property) input.dataset.tableFocus = "";
      }

      select("operation", "操作", operations, true);
      if (rule.operation !== "dedupe") select("column", "字段", columnOptions, false);
      if (rule.operation === "fill") select("method", "填充方式", fillMethods, true);
      if (rule.operation === "filter") select("comparator", "比较方式", comparisons, true);
      const isConstant = rule.operation === "fill" && rule.method === "constant";
      if (rule.operation === "filter" || isConstant) {
        const input = element("textarea");
        input.rows = 1;
        input.value = rule.value;
        input.dataset.tableRuleValue = "";
        input.placeholder = isConstant ? "输入填充内容"
          : rule.comparator === "equals" ? "留空匹配空字符串"
            : rule.comparator === "contains" ? "输入要查找的文本" : "输入数字，如 0";
        input.addEventListener("input", () => {
          rule.value = input.value;
          clearTimeout(updateTimer);
          updateTimer = setTimeout(refresh, 120);
        });
        input.addEventListener("change", () => {
          rule.value = input.value;
          refresh();
        });
        const wrapper = element("label", isConstant ? "填充值" : "条件值", "field");
        wrapper.append(input);
        fields.append(wrapper);
      }
      if (rule.operation === "drop" || rule.operation === "fill") {
        const hint = rule.operation === "fill" && rule.method === "mode"
          ? "众数按原值统计，并列时取最先出现的值。"
          : "空白计为缺失，数值和日期时间字段也识别 NA 等标记。";
        step.append(element("p", hint, "muted table-tools-rule-hint"));
      }
      return step;
    }

    function renderRules(focusIndex, focusProperty) {
      ruleEffects = [];
      ruleList.replaceChildren(...recipe.map((rule, index) => buildRule(rule, index, index === focusIndex ? focusProperty : "")));
      ruleList.querySelector("[data-table-focus]")?.focus();
      node("reset-rules").hidden = !recipe.length;
      node("recipe-hint").textContent = recipe.length
        ? "规则依次处理上一步的结果。"
        : "添加规则可查看清洗前后的变化。";
    }

    profileSelect.addEventListener("change", renderDetails);
    node("add-rule").addEventListener("click", () => {
      recipe.push({ operation: "dedupe", column: 0, method: "constant", comparator: "equals", value: "" });
      renderRules(recipe.length - 1, "operation");
      refresh();
    });
    node("reset-rules").addEventListener("click", () => {
      recipe = [];
      renderRules();
      refresh();
      node("add-rule").focus();
    });
    node("prev").addEventListener("click", () => {
      page--;
      renderPreview();
    });
    node("next").addEventListener("click", () => {
      page++;
      renderPreview();
    });
    commit.addEventListener("click", () => {
      if (updateTimer !== null) refresh();
      if (!recipe.length || result.error) return;
      onCommit(result.table, source);
    });

    function setSource(next) {
      if (source?.id === next?.id && source?.table === next?.table && source?.name === next?.name) return;
      clearTimeout(updateTimer);
      updateTimer = null;
      source = next;
      recipe = [];
      node("workspace").hidden = !source;
      node("empty").hidden = Boolean(source);
      const name = node("source-name");
      name.textContent = source?.name ?? "";
      name.title = name.textContent;
      if (!source) {
        result = profile = null;
        columnOptions = [];
        const count = node("preview-count");
        delete count.dataset.rowCount;
        count.textContent = "";
        node("profile").replaceChildren();
        node("details").replaceChildren();
        profileSelect.replaceChildren();
        preview.replaceChildren();
        renderRules();
        setFeedback("");
        commit.disabled = true;
        return;
      }
      profile = source.profile ?? Core.profileTable(source.table);
      columnOptions = source.table.columns.map((columnName, index) => [index, columnName]);
      renderProfile();
      renderRules();
      refresh();
    }

    return { setSource };
  }

  const api = { applyRecipe, mount, profileColumn };
  if (commonJS) module.exports = api;
  else global.DataBeautyTableTools = api;
})(globalThis);
