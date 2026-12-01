(function exposeDashboard(global) {
  'use strict';

  const isNode = typeof module === 'object' && module.exports;
  const Core = isNode ? require('./core.js') : global.DataBeautyCore;
  const methods = {
    count: '记录计数', sum: '求和', mean: '平均值', min: '最小值', max: '最大值',
  };
  const missingNumeric = /^(?:na|n\/a|nan|null|<na>)$/i;
  const chartLimit = 8;
  const pageSize = 8;
  const integer = new Intl.NumberFormat('zh-CN');
  const exact = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 16 });
  const scientific = new Intl.NumberFormat('zh-CN', { notation: 'scientific', maximumSignificantDigits: 16 });
  const short = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 5 });
  const shortScientific = new Intl.NumberFormat('zh-CN', { notation: 'scientific', maximumSignificantDigits: 4 });
  const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
  const collator = new Intl.Collator('zh-CN', { numeric: true });

  function groupKey(value) {
    return String(value ?? '').trim() || null;
  }

  function groupLabel(key, grouped = true) {
    if (!grouped) return '全部记录';
    if (key === null) return '（空白）';
    return key === '（空白）' ? '“（空白）”' : key;
  }

  function bucket() {
    return { rows: 0, numericRows: 0, sum: 0, correction: 0, mean: 0, min: Infinity, max: -Infinity };
  }

  function addNumber(stats, value) {
    const count = ++stats.numericRows;
    const next = stats.sum + value;
    if (Number.isFinite(next)) {
      // Compensate rounding from adding values with very different magnitudes.
      stats.correction += Math.abs(stats.sum) >= Math.abs(value)
        ? (stats.sum - next) + value
        : (value - next) + stats.sum;
    }
    stats.sum = next;
    stats.mean = stats.mean * ((count - 1) / count) + value / count;
    stats.min = Math.min(stats.min, value);
    stats.max = Math.max(stats.max, value);
  }

  function aggregate(stats, method) {
    if (method === 'count') return stats.rows;
    if (!stats.numericRows) return null;
    if (method === 'min' || method === 'max') return stats[method];
    const sum = stats.sum + stats.correction;
    const result = method === 'mean'
      ? (Number.isFinite(sum) ? sum / stats.numericRows : stats.mean)
      : (Number.isFinite(sum) ? sum : stats.mean * stats.numericRows);
    return Number.isFinite(result) ? result : null;
  }

  function summarizeTable(table, { dimension = -1, metric = -1, aggregation = 'count', category } = {}) {
    const grouped = dimension >= 0;
    const numeric = aggregation !== 'count';
    const coverage = { valid: 0, missing: 0, invalid: 0, unit: numeric || grouped ? '行' : '格' };
    const total = bucket();
    const groups = new Map();

    for (const row of table.rows) {
      const key = grouped ? groupKey(row[dimension]) : null;
      if (grouped && category !== undefined && key !== category) continue;
      if (!groups.has(key)) groups.set(key, bucket());
      const group = groups.get(key);
      group.rows++;
      total.rows++;

      if (numeric) {
        const value = Core.toNumber(row[metric]);
        if (value !== null) {
          coverage.valid++;
          addNumber(group, value);
          addNumber(total, value);
        } else {
          const text = groupKey(row[metric]);
          if (text === null || missingNumeric.test(text)) coverage.missing++;
          else coverage.invalid++;
        }
      } else if (grouped) {
        coverage[key === null ? 'missing' : 'valid']++;
      } else {
        for (let column = 0; column < table.columns.length; column++) {
          coverage[groupKey(row[column]) === null ? 'missing' : 'valid']++;
        }
      }
    }

    return {
      totalRows: table.rows.length,
      rowCount: total.rows,
      value: aggregate(total, aggregation),
      coverage,
      groups: Array.from(groups, ([key, stats]) => ({
        key, rows: stats.rows, numericRows: stats.numericRows, value: aggregate(stats, aggregation),
      })),
    };
  }

  function comparisonAxis(values) {
    let start = 0;
    let end = 0;
    for (const value of values) {
      if (Number.isFinite(value)) {
        start = Math.min(start, value);
        end = Math.max(end, value);
      }
    }
    const largest = Math.max(-start, end);
    const lower = largest ? start / largest : 0;
    const span = largest ? end / largest - lower : 1;
    return { start, end, position: value => largest ? (value / largest - lower) / span : 0 };
  }

  function formatNumber(value, compact = false) {
    if (!Number.isFinite(value)) return '—';
    const magnitude = Math.abs(value);
    const exponent = magnitude !== 0 && (magnitude < 0.0001 || magnitude >= (compact ? 1e6 : 1e15));
    if (exponent) return (compact ? shortScientific : scientific).format(value);
    return (compact ? short : exact).format(value === 0 ? 0 : value);
  }

  function describeColumns(table) {
    const columns = table.columns.map((name, index) => ({ name, index }));
    const metrics = columns.filter(({ index }) => table.rows.some(row => Core.toNumber(row[index]) !== null));
    const numericIndices = new Set(metrics.map(({ index }) => index));
    const preferredDimension = columns.find(({ index }) =>
      !numericIndices.has(index) && table.rows.some(row => groupKey(row[index]) !== null),
    ) ?? columns[0];
    return { columns, metrics, preferredDimension };
  }

  function mount(host) {
    const document = host.ownerDocument;
    host.innerHTML = `
      <div class="dashboard-controls" hidden>
        <label class="field" for="dashboard-source">数据源<select id="dashboard-source"></select></label>
        <label class="field" for="dashboard-dimension">分组字段<select id="dashboard-dimension"></select></label>
        <label class="field" for="dashboard-aggregation">统计方式<select id="dashboard-aggregation"></select></label>
        <label class="field" for="dashboard-metric">数值字段<select id="dashboard-metric"></select></label>
        <label class="field" for="dashboard-category">类别筛选<select id="dashboard-category"></select></label>
      </div>
      <section class="dashboard-board" aria-labelledby="dashboard-board-title">
        <header class="dashboard-masthead">
          <div class="dashboard-title-group">
            <h3 id="dashboard-board-title"></h3>
            <p class="dashboard-board-detail"></p>
          </div>
          <button class="button secondary dashboard-fullscreen" type="button" data-dashboard-fullscreen aria-pressed="false">
            <span class="dashboard-fullscreen-icon" aria-hidden="true">⛶</span><span class="dashboard-fullscreen-label">全屏展示</span>
          </button>
        </header>
        <div class="dashboard-content">
          <dl class="dashboard-kpis" aria-label="关键指标" hidden></dl>
          <div class="dashboard-empty">
            <span class="dashboard-empty-icon" aria-hidden="true"><i></i><i></i><i></i></span>
            <p role="status"></p>
            <button type="button" class="button primary" data-dashboard-clear>清除筛选</button>
          </div>
          <div class="dashboard-visuals" hidden>
            <section class="dashboard-panel dashboard-comparison" aria-labelledby="dashboard-comparison-title">
              <div class="dashboard-panel-head"><h4 id="dashboard-comparison-title">分组对比</h4><p class="dashboard-comparison-caption"></p></div>
              <ul class="dashboard-bars" aria-label="各分组的统计值"></ul>
              <div class="dashboard-axis" aria-hidden="true"></div>
            </section>
            <section class="dashboard-panel dashboard-quality" aria-labelledby="dashboard-quality-title">
              <div class="dashboard-panel-head"><h4 id="dashboard-quality-title">数据质量</h4><p class="dashboard-quality-caption"></p></div>
              <div class="dashboard-quality-body">
                <div class="dashboard-ring" aria-hidden="true"><span></span></div>
                <dl class="dashboard-quality-legend"></dl>
              </div>
            </section>
          </div>
          <section class="dashboard-panel dashboard-details" aria-labelledby="dashboard-breakdown-title" hidden>
            <div class="dashboard-panel-head"><h4 id="dashboard-breakdown-title">分组明细</h4><p class="dashboard-detail-caption"></p></div>
            <div class="dashboard-table-scroll" role="region" tabindex="0" aria-labelledby="dashboard-breakdown-title">
              <table class="data-table" id="dashboard-breakdown" aria-labelledby="dashboard-breakdown-title"><thead></thead><tbody></tbody></table>
            </div>
            <div class="dashboard-pagination" hidden>
              <button type="button" class="button secondary small" data-dashboard-previous>上一页</button>
              <span class="dashboard-page-number" role="status"></span>
              <button type="button" class="button secondary small" data-dashboard-next>下一页</button>
            </div>
          </section>
        </div>
      </section>`;

    const find = selector => host.querySelector(selector);
    const selects = Object.fromEntries(['source', 'dimension', 'aggregation', 'metric', 'category']
      .map(name => [name, find('#dashboard-' + name)]));
    const board = find('.dashboard-board');
    const fullscreenButton = find('[data-dashboard-fullscreen]');
    const previous = find('[data-dashboard-previous]');
    const next = find('[data-dashboard-next]');
    const empty = find('.dashboard-empty');
    const clearButton = find('[data-dashboard-clear]');
    const configs = new Map();
    let sources = new Map();
    let sourceId = '';
    let source;
    let catalog;
    let config;
    let visibleGroups = [];
    let model;
    let page = 0;
    let fallback = false;
    let entering = false;

    function node(tag, className, text) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    }

    function options(select, entries, selected, placeholder) {
      const fragment = document.createDocumentFragment();
      for (const [value, text, disabled] of placeholder ? [['', placeholder], ...entries] : entries) {
        const option = node('option', '', text);
        option.value = value;
        option.disabled = Boolean(disabled);
        fragment.append(option);
      }
      select.replaceChildren(fragment);
      select.value = selected;
    }

    function dimensionColumn() {
      return catalog.columns.find(item => item.name === config.dimension);
    }

    function metricColumn() {
      return catalog.metrics.find(item => item.name === config.metric);
    }

    function renderCategories() {
      const dimension = dimensionColumn();
      const keys = new Set();
      if (dimension) {
        for (const row of source.table.rows) keys.add(groupKey(row[dimension.index]));
      }
      const categories = Array.from(keys).sort((left, right) =>
        Number(left === null) - Number(right === null) || collator.compare(left, right),
      );
      const entries = categories.map(key => [JSON.stringify(key), groupLabel(key)]);
      if (config.category !== undefined && !keys.has(config.category)) {
        entries.push([JSON.stringify(config.category), groupLabel(config.category) + ' · 无记录']);
      }
      options(selects.category, entries, JSON.stringify(config.category) ?? '', '全部类别');
      selects.category.disabled = !entries.length;
    }

    function activate(id) {
      if (sourceId !== id) page = 0;
      sourceId = id;
      source = sources.get(id);
      selects.source.value = id;
      find('.dashboard-controls').hidden = !source;
      if (source) {
        catalog = describeColumns(source.table);
        config = configs.get(id) ?? { dimension: null, metric: null, aggregation: 'count', category: undefined };
        if (!configs.has(id) || (config.dimension !== null && !dimensionColumn())) {
          config.dimension = catalog.preferredDimension?.name ?? null;
          config.category = undefined;
        }
        const savedMetric = catalog.columns.find(item => item.name === config.metric);
        if (savedMetric && !metricColumn()) catalog.metrics.push(savedMetric);
        if (!metricColumn()) config.metric = catalog.metrics[0]?.name ?? null;
        if (!catalog.metrics.length) config.aggregation = 'count';
        configs.set(id, config);

        options(selects.dimension, catalog.columns.map(({ index, name }) => [index, name || '（空列名）']),
          dimensionColumn()?.index ?? '', '不分组');
        options(selects.aggregation, Object.entries(methods).map(([method, label]) => [
          method, label, method !== 'count' && !catalog.metrics.length,
        ]), config.aggregation);
        options(selects.metric, catalog.metrics.map(({ index, name }) => [index, name || '（空列名）']),
          metricColumn()?.index ?? '', catalog.metrics.length ? undefined : '无数值字段');
        renderCategories();
      }
      renderResults();
    }

    function renderKpis(numeric, dimension, metric, coverageRate) {
      const leadingGroup = visibleGroups[0];
      let main = ['字段数量', formatNumber(source.table.columns.length)];
      if (numeric) {
        let hint = metric?.name;
        if (model.value === null) hint = model.coverage.valid ? '超出数值范围' : '无有效数值';
        main = [methods[config.aggregation], formatNumber(model.value), hint];
      } else if (dimension) {
        main = ['最大分组', formatNumber(leadingGroup?.rows), leadingGroup && groupLabel(leadingGroup.key)];
      }
      const summaries = [
        main,
        ['匹配记录', integer.format(model.rowCount), model.rowCount !== model.totalRows && '原表 ' + integer.format(model.totalRows) + ' 行'],
        ['分组数量', integer.format(visibleGroups.length), dimension?.name],
        [numeric ? '数值有效率' : '填充率', coverageRate === null ? '—' : percent.format(coverageRate),
          model.coverage.unit === '格' ? '按单元格计算' : '按匹配行计算'],
      ];
      const cards = summaries.map(([label, value, hint]) => {
        const card = node('div', 'dashboard-kpi');
        const number = node('dd', 'dashboard-kpi-value');
        number.append(node('span', '', value));
        if (hint) number.append(node('small', '', hint));
        card.append(node('dt', '', label), number);
        return card;
      });
      find('.dashboard-kpis').replaceChildren(...cards);
    }

    function renderComparison(numeric, dimension, metric) {
      const plotted = visibleGroups.filter(group => group.value !== null).slice(0, chartLimit);
      const caption = find('.dashboard-comparison-caption');
      const bars = find('.dashboard-bars');
      const axisLabels = find('.dashboard-axis');
      bars.hidden = !plotted.length;
      axisLabels.hidden = !plotted.length;
      if (!plotted.length) {
        caption.textContent = '没有可绘制的有效汇总值。';
        bars.replaceChildren();
        axisLabels.replaceChildren();
        return;
      }
      const measure = numeric ? (metric?.name || '数值字段') + ' · ' + methods[config.aggregation] : '记录计数';
      caption.textContent = visibleGroups.length > plotted.length
        ? measure + ' · 显示 ' + plotted.length + ' / ' + integer.format(visibleGroups.length) + ' 组'
        : measure;

      const axis = comparisonAxis(plotted.map(group => group.value));
      const origin = axis.position(0);
      bars.replaceChildren(...plotted.map(({ key, value }) => {
        const label = groupLabel(key, Boolean(dimension));
        const row = node('li', 'dashboard-bar-row');
        const name = node('span', 'dashboard-bar-name', label);
        name.title = label;
        const track = node('span', 'dashboard-bar-track');
        track.setAttribute('aria-hidden', 'true');
        track.style.setProperty('--dashboard-zero', origin * 100 + '%');
        const tip = axis.position(value);
        const bar = node('i', value < 0 ? 'dashboard-bar dashboard-bar-negative' : 'dashboard-bar');
        bar.style.left = Math.min(origin, tip) * 100 + '%';
        bar.style.width = Math.abs(origin - tip) * 100 + '%';
        if (tip !== origin) track.append(bar);
        const number = node('strong', 'dashboard-bar-value', formatNumber(value, true));
        number.title = formatNumber(value);
        row.append(name, track, number);
        return row;
      }));

      const ticks = node('div', 'dashboard-ticks');
      ticks.append(node('span', 'dashboard-first-tick', formatNumber(axis.start, true)));
      if (origin > 0.18 && origin < 0.82) {
        const zero = node('span', 'dashboard-zero-tick', '0');
        zero.style.left = origin * 100 + '%';
        ticks.append(zero);
      }
      if (axis.start !== axis.end) ticks.append(node('span', 'dashboard-last-tick', formatNumber(axis.end, true)));
      axisLabels.replaceChildren(ticks);
    }

    function renderQuality(numeric, dimension, metric, coverageRate) {
      const { valid, missing, invalid, unit } = model.coverage;
      const size = valid + missing + invalid;
      find('.dashboard-quality-caption').textContent = numeric
        ? (metric?.name || '数值字段') + ' · 匹配行'
        : dimension ? (dimension.name || '空列名字段') + ' · 匹配行' : '筛选范围内的单元格';
      const ring = find('.dashboard-ring');
      ring.style.setProperty('--dashboard-valid', (coverageRate ?? 0) * 100 + '%');
      ring.style.setProperty('--dashboard-known', (size ? (valid + missing) / size : 1) * 100 + '%');
      ring.firstElementChild.textContent = coverageRate === null ? '—' : percent.format(coverageRate);
      const counts = [
        ['valid', numeric ? '有效数值' : '已填写', valid],
        ['missing', numeric ? '空白或缺失' : '空白', missing],
      ];
      if (numeric) counts.push(['invalid', '无法解析为数值', invalid]);
      find('.dashboard-quality-legend').replaceChildren(...counts.map(([id, label, count]) => {
        const line = node('div', 'dashboard-quality-line is-' + id);
        line.append(node('dt', '', label), node('dd', '', integer.format(count) + ' ' + unit));
        return line;
      }));
    }

    function renderTable() {
      const numeric = config.aggregation !== 'count';
      const dimension = dimensionColumn();
      const pageCount = Math.max(1, Math.ceil(visibleGroups.length / pageSize));
      page = Math.min(page, pageCount - 1);
      find('.dashboard-pagination').hidden = pageCount === 1;
      previous.disabled = page === 0;
      next.disabled = page === pageCount - 1;
      find('.dashboard-page-number').textContent = (page + 1) + ' / ' + pageCount;
      find('.dashboard-detail-caption').textContent = integer.format(visibleGroups.length) + ' 组';

      const head = node('tr');
      const labels = numeric ? ['行数', '有效数值', methods[config.aggregation]] : ['行数', '记录占比'];
      for (const label of [dimension?.name || '分组', ...labels]) {
        const cell = node('th', '', label);
        cell.scope = 'col';
        head.append(cell);
      }
      find('#dashboard-breakdown thead').replaceChildren(head);
      find('#dashboard-breakdown tbody').replaceChildren(...visibleGroups.slice(page * pageSize, (page + 1) * pageSize).map(group => {
        const row = node('tr');
        const label = groupLabel(group.key, Boolean(dimension));
        const name = node('th', '', label);
        name.scope = 'row';
        name.title = label;
        row.append(name, node('td', '', integer.format(group.rows)));
        if (numeric) {
          const measure = node('td', '', formatNumber(group.value));
          if (group.value === null) measure.title = group.numericRows ? '超出数值范围' : '无有效数值';
          row.append(node('td', '', integer.format(group.numericRows)), measure);
        } else {
          row.append(node('td', '', percent.format(group.rows / model.rowCount)));
        }
        return row;
      }));
    }

    function renderResults() {
      fullscreenButton.disabled = !source && !presenting();
      find('#dashboard-board-title').textContent = source?.name || '等待数据表';
      find('.dashboard-board-detail').textContent = source
        ? integer.format(source.table.rows.length) + ' 行 · ' + integer.format(source.table.columns.length) + ' 列' +
          (config.category === undefined ? '' : ' · 已筛选 ' + groupLabel(config.category))
        : '';
      find('.dashboard-kpis').hidden = !source;
      const numeric = Boolean(source && config.aggregation !== 'count');
      const dimension = source && dimensionColumn();
      const metric = source && metricColumn();
      model = source && summarizeTable(source.table, {
        dimension: dimension?.index, metric: metric?.index, aggregation: config.aggregation, category: config.category,
      });
      const hasRows = Boolean(model?.rowCount);
      empty.hidden = hasRows;
      find('.dashboard-visuals').hidden = !hasRows;
      find('.dashboard-details').hidden = !hasRows;
      if (!hasRows) {
        empty.querySelector('p').textContent = !source ? '导入 CSV、TSV 或 JSON 表格，开始制作大屏。' :
          config.category !== undefined ? '当前类别没有匹配的记录。' : '这张表只有列名，请选择含有记录的数据源。';
        clearButton.hidden = !source || config.category === undefined;
      }
      if (!source) return;

      selects.metric.disabled = !numeric || !catalog.metrics.length;
      visibleGroups = model.groups.sort((left, right) =>
        (Math.abs(right.value ?? 0) - Math.abs(left.value ?? 0)) ||
        (Number(left.value === null) - Number(right.value === null)) ||
        (right.rows - left.rows) || collator.compare(groupLabel(left.key), groupLabel(right.key)),
      );
      const { valid, missing, invalid } = model.coverage;
      const size = valid + missing + invalid;
      const rate = size ? valid / size : null;
      renderKpis(numeric, dimension, metric, rate);
      if (hasRows) {
        renderComparison(numeric, dimension, metric);
        renderQuality(numeric, dimension, metric, rate);
        renderTable();
      }
    }

    function setSources(list, preferredId) {
      sources = new Map(list.map(item => [String(item.id), item]));
      for (const id of configs.keys()) if (!sources.has(id)) configs.delete(id);
      let selected = sourceId;
      if (preferredId !== undefined && sources.has(String(preferredId))) selected = String(preferredId);
      else if (!sources.has(selected)) selected = sources.keys().next().value ?? '';
      options(selects.source, Array.from(sources, ([id, item]) => [id, item.name]), selected,
        sources.size ? undefined : '尚无数据表');
      activate(selected);
    }

    function update() {
      page = 0;
      renderResults();
    }

    function presenting() {
      return fallback || document.fullscreenElement === board;
    }

    function syncPresentation() {
      const active = presenting();
      board.classList.toggle('is-presenting', active);
      board.classList.toggle('is-overlay', fallback);
      document.body.classList.toggle('dashboard-presentation-open', fallback);
      if (active) {
        board.setAttribute('role', 'dialog');
        board.setAttribute('aria-modal', 'true');
      } else {
        board.removeAttribute('role');
        board.removeAttribute('aria-modal');
      }
      fullscreenButton.disabled = !source && !active;
      fullscreenButton.setAttribute('aria-pressed', String(active));
      find('.dashboard-fullscreen-label').textContent = active ? '退出全屏' : '全屏展示';
    }

    async function togglePresentation() {
      if (entering) return;
      if (fallback) fallback = false;
      else if (document.fullscreenElement === board) {
        await document.exitFullscreen().catch(() => {});
      } else {
        entering = true;
        try {
          await board.requestFullscreen?.();
          fallback = document.fullscreenElement !== board;
        } catch {
          fallback = true;
        } finally {
          entering = false;
        }
      }
      syncPresentation();
      fullscreenButton.focus({ preventScroll: true });
    }

    selects.source.addEventListener('change', () => activate(selects.source.value));
    selects.dimension.addEventListener('change', () => {
      config.dimension = selects.dimension.value ? catalog.columns[Number(selects.dimension.value)].name : null;
      config.category = undefined;
      renderCategories();
      update();
    });
    selects.aggregation.addEventListener('change', () => {
      config.aggregation = selects.aggregation.value;
      update();
    });
    selects.metric.addEventListener('change', () => {
      config.metric = catalog.columns[Number(selects.metric.value)].name;
      update();
    });
    selects.category.addEventListener('change', () => {
      config.category = selects.category.value ? JSON.parse(selects.category.value) : undefined;
      update();
    });
    clearButton.addEventListener('click', () => {
      config.category = undefined;
      renderCategories();
      update();
      (presenting() ? fullscreenButton : selects.category).focus();
    });
    previous.addEventListener('click', () => { page--; renderTable(); });
    next.addEventListener('click', () => { page++; renderTable(); });
    fullscreenButton.addEventListener('click', togglePresentation);
    document.addEventListener('fullscreenchange', syncPresentation);
    document.addEventListener('keydown', event => {
      if (!presenting()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        void togglePresentation();
      }
      if (event.key !== 'Tab') return;
      const visible = Array.from(board.querySelectorAll('button:not(:disabled), [tabindex="0"]'))
        .filter(element => element.getClientRects().length);
      const first = visible[0];
      const last = visible[visible.length - 1];
      const boundary = event.shiftKey ? first : last;
      if (document.activeElement === boundary || !board.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    });

    setSources([]);
    return { setSources };
  }

  if (isNode) module.exports = { summarizeTable, comparisonAxis };
  else global.DataBeautyDashboard = { mount };
})(globalThis);
