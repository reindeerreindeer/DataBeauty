(function (global) {
  'use strict';

  const methods = {
    'baseline': '主模态 · 配对训练',
    'all-primary': '主模态 · 全部可用训练',
    'fallback-baseline': '有辅助用教师 · 缺失用配对基线',
    'fallback-completion': '有辅助用教师 · 缺失用补全融合',
    'fallback-distilled': '有辅助用教师 · 缺失用蒸馏学生',
    'teacher': '仅可用配对子集 · 教师参考',
  };
  const chronology = {
    'prediction-cutoff': '按预测时点切分',
    'time-column': '按排序字段切分',
    'row-order': '按原始行序切分',
  };
  const columnFields = {
    cutoffIndex: '未配置预测时点',
    primaryAvailableIndex: '未配置组级时点',
    auxiliaryAvailableIndex: '未配置组级时点',
    labelAvailableIndex: '未配置确认时点',
  };
  const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
  const percentFormat = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
  const percent = value => Number.isFinite(value) ? percentFormat.format(value) : '—';
  const number = value => {
    if (!Number.isFinite(value)) return '—';
    return value !== 0 && Math.abs(value) < 0.001 ? value.toPrecision(3) : numberFormat.format(value);
  };

  function mount(host, { onChange, getContext = () => ({}), onEvidence } = {}) {
    const doc = host.ownerDocument;
    const root = doc.createElement('div');
    root.className = 'db-model-audit';
    root.innerHTML = `
      <details class="db-ma-block" data-audit-controls>
        <summary>预测时点与字段可用性 <span class="db-ma-badge" data-audit-badge>待配置</span></summary>
        <div class="db-ma-body">
          <p class="muted">为每行指定模型作出预测的时点。特征须在当时可用，训练标签须在留出段开始前扣除隔离间隔的时点确认。各时点列使用同一时间原点。</p>
          <div class="db-ma-grid">
            <label class="field">预测时点<select data-audit-field="cutoffIndex"></select></label>
            <label class="field">主模态可用时点<select data-audit-field="primaryAvailableIndex"></select></label>
            <label class="field">辅助模态可用时点<select data-audit-field="auxiliaryAvailableIndex"></select></label>
            <label class="field">标签确认时点<select data-audit-field="labelAvailableIndex"></select></label>
            <label class="field">数字时点单位<select data-audit-field="timeUnit"><option value="s">秒</option><option value="ms">毫秒</option></select></label>
            <label class="field">隔离间隔（秒）<input data-audit-field="isolationSeconds" type="number" step="any" min="0" value="0"></label>
          </div>
          <div class="db-ma-grid db-ma-override">
            <label class="field">逐列覆盖的特征<select data-audit-feature></select></label>
            <label class="field">该特征的可用时点<select data-audit-override></select></label>
          </div>
          <p class="muted" data-audit-overrides hidden></p>
        </div>
      </details>
      <section class="db-ma-audit-result" aria-label="时点核验结果" data-audit-result hidden></section>
      <details class="db-ma-block" data-pressure-controls>
        <summary>缺失 × 时间错位压力实验</summary>
        <div class="db-ma-body">
          <p class="muted">正滞后先从目标时点减去给定秒数，再取该时点或之前最近留出行的辅助特征。同一随机种子遮蔽同一批目标行，并保留原有缺失。模拟作用于特征表。</p>
          <div class="db-ma-grid">
            <label class="field">缺失比例（%）<input data-pressure-field="missingRates" type="text" maxlength="90" value="0, 25, 50, 75, 100"></label>
            <label class="field">滞后（秒）<input data-pressure-field="shiftsSeconds" type="text" maxlength="90" value="0, 1, 3"></label>
            <label class="field">遮蔽方式<select data-pressure-field="pattern"><option value="random">随机</option><option value="contiguous">连续窗口</option></select></label>
            <label class="field">随机种子<input data-pressure-field="seed" type="number" min="0" max="4294967295" step="1" value="20261120"></label>
          </div>
          <p class="muted">每个输入支持最多五个用逗号分隔的值。只有原始行序时，滞后设为 0 秒。</p>
          <div class="actions"><button class="button secondary" type="button" data-pressure-run disabled>运行压力实验</button></div>
          <p class="empty-note" role="status" aria-live="polite" data-pressure-status></p>
          <div data-pressure-result></div>
        </div>
      </details>`;
    host.replaceChildren(root);

    const find = selector => root.querySelector(selector);
    const auditFields = Object.fromEntries([...root.querySelectorAll('[data-audit-field]')].map(input => [input.dataset.auditField, input]));
    const pressureFields = Object.fromEntries([...root.querySelectorAll('[data-pressure-field]')].map(input => [input.dataset.pressureField, input]));
    const featureSelect = find('[data-audit-feature]');
    const overrideSelect = find('[data-audit-override]');
    const overridesLabel = find('[data-audit-overrides]');
    const auditBadge = find('[data-audit-badge]');
    const auditResult = find('[data-audit-result]');
    const pressureButton = find('[data-pressure-run]');
    const pressureStatus = find('[data-pressure-status]');
    const pressureResult = find('[data-pressure-result]');
    let table = null;
    let activeFeatures = [];
    const overrides = new Map();
    let pressureVersion = 0;
    let canRun = false;

    function element(tag, content, className) {
      const node = doc.createElement(tag);
      if (content != null) node.textContent = content;
      if (className) node.className = className;
      return node;
    }

    function selectIndex(input) {
      return input.value === '' ? -1 : Number(input.value);
    }

    function option(label, value) {
      const node = element('option', label);
      node.value = String(value);
      return node;
    }

    function columnOptions(input, placeholder) {
      input.replaceChildren(option(placeholder, -1), ...(table?.columns || []).map((name, index) => option(name, index)));
      input.disabled = !table;
    }

    function setSelectIndex(input, value) {
      input.value = Number.isInteger(value) && value >= 0 && value < (table?.columns.length || 0) ? String(value) : '-1';
    }

    function syncOverride() {
      const index = selectIndex(featureSelect);
      overrideSelect.disabled = !table || index < 0;
      setSelectIndex(overrideSelect, overrides.get(index));
      const list = activeFeatures.filter(feature => overrides.has(feature));
      overridesLabel.hidden = !list.length;
      overridesLabel.textContent = list.map(feature => `${table.columns[feature]} → ${table.columns[overrides.get(feature)]}`).join(' · ');
    }

    function settings() {
      return { audit: {
        ...Object.fromEntries(Object.keys(columnFields).map(field => [field, selectIndex(auditFields[field])])),
        timeUnit: auditFields.timeUnit.value,
        isolationSeconds: auditFields.isolationSeconds.validity.badInput ? NaN : Number(auditFields.isolationSeconds.value),
        featureAvailableIndices: Object.fromEntries(activeFeatures.filter(index => overrides.has(index)).map(index => [index, overrides.get(index)])),
      } };
    }

    function clearPressure() {
      pressureVersion++;
      pressureButton.disabled = !canRun;
      pressureStatus.textContent = '';
      pressureStatus.classList.remove('error');
      pressureResult.replaceChildren();
    }

    function refresh() {
      const model = getContext()?.settings || {};
      const primary = model.primaryIndices || [];
      const auxiliary = model.auxiliaryIndices || [];
      const next = table ? [...new Set(primary.concat(auxiliary))].filter(index => index >= 0 && index < table.columns.length) : [];
      if (next.length !== activeFeatures.length || next.some((index, position) => activeFeatures[position] !== index)) {
        const selectedFeature = selectIndex(featureSelect);
        activeFeatures = next;
        featureSelect.replaceChildren(option('选择已勾选的特征', -1), ...next.map(index => option(table.columns[index], index)));
        featureSelect.value = next.includes(selectedFeature) ? String(selectedFeature) : '-1';
      }
      featureSelect.disabled = !next.length;
      syncOverride();
      canRun = Boolean(table && Number.isInteger(model.labelIndex) && model.labelIndex >= 0 && primary.length && auxiliary.length);
      renderAudit(null);
      clearPressure();
    }

    function setTable(next) {
      if (table === next) return;
      table = next;
      activeFeatures = [];
      overrides.clear();
      for (const [field, placeholder] of Object.entries(columnFields)) columnOptions(auditFields[field], placeholder);
      columnOptions(overrideSelect, '沿用组级配置');
      featureSelect.replaceChildren(option('选择已勾选的特征', -1));
      auditFields.timeUnit.value = getContext()?.settings?.timeUnit === 'ms' ? 'ms' : 's';
      auditFields.isolationSeconds.value = '0';
      refresh();
    }

    function applySettings(audit = {}) {
      audit ??= {};
      for (const field of Object.keys(columnFields)) setSelectIndex(auditFields[field], audit[field]);
      auditFields.timeUnit.value = audit.timeUnit === 'ms' ? 'ms' : 's';
      auditFields.isolationSeconds.value = Number.isFinite(audit.isolationSeconds) ? String(audit.isolationSeconds) : '0';
      overrides.clear();
      for (const [feature, index] of Object.entries(audit.featureAvailableIndices || {})) {
        const length = table?.columns.length || 0;
        if (Number.isInteger(Number(feature)) && Number(feature) >= 0 && Number(feature) < length && Number.isInteger(index) && index >= 0 && index < length) {
          overrides.set(Number(feature), index);
        }
      }
      refresh();
    }

    function makeTable(headers, rows, className) {
      const wrapper = element('div', null, 'db-ma-scroll');
      const output = element('table', null, className ? `data-table ${className}` : 'data-table');
      const head = output.createTHead().insertRow();
      for (const header of headers) {
        const cell = element('th', header);
        cell.scope = 'col';
        head.append(cell);
      }
      const body = output.createTBody();
      for (const row of rows) {
        const tr = body.insertRow();
        row.forEach((value, index) => {
          const cell = element(index === 0 ? 'th' : 'td');
          if (index === 0) cell.scope = 'row';
          cell.append(value);
          tr.append(cell);
        });
      }
      wrapper.append(output);
      return wrapper;
    }

    function renderAudit(result) {
      const report = result?.audit;
      auditResult.replaceChildren();
      auditResult.hidden = !report;
      if (!report) {
        auditBadge.textContent = selectIndex(auditFields.cutoffIndex) < 0 ? '待配置 · 探索性' : '待运行核验';
        return;
      }
      auditBadge.textContent = report.status === 'checked' ? '已核对声明时点' : '探索性 · 时点信息不全';
      const counts = report.counts;
      const headline = [chronology[report.chronology]];
      if (report.anchor) headline.push(`时间字段 ${report.anchor.name}`);
      if (report.trainingCutoff !== null) headline.push(`训练标签截止 ${number(report.trainingCutoff)} 秒`);
      headline.push(`剔除 ${report.excludedColumns.length} 列`);
      auditResult.append(element('strong', headline.join(' · ')));
      auditResult.append(element('p', `较晚的特征值 ${number(counts.lateFeatureValues)} · 时点无效的特征值 ${number(counts.invalidFeatureAvailability)} · 涉及 ${number(counts.unavailableFeatureRows)} 行`, 'muted'));
      auditResult.append(element('p', `无效排序时点 ${number(counts.invalidTimeRows)} 行 · 隔离 ${number(counts.isolatedTrainRows)} 行 · 训练标签晚于截止 ${number(counts.lateTrainLabels)} 行 · 标签时点无效（训练/留出）${number(counts.invalidTrainLabels)}/${number(counts.invalidTestLabels)} 行`, 'muted'));
      if (result.allPrimaryBaseline) {
        const baseline = result.allPrimaryBaseline;
        auditResult.append(element('p', `全部可用主模态基线 · 训练 ${number(result.allPrimaryTrainCount)} 条 · 留出 n = ${number(baseline.n)} · 宏 F1 ${percent(baseline.macroF1)} · 准确率 ${percent(baseline.accuracy)}`, 'muted'));
      }
      if (report.warnings.length) auditResult.append(element('p', report.warnings.join(' '), 'db-ma-warning'));
      const excluded = new Map(report.excludedColumns.map(column => [column.index, column.reason]));
      const checkRows = report.featureChecks.map(check => [check.name, check.group === 'primary' ? '主模态' : '辅助模态',
        table?.columns[check.availabilityIndex] || '未配置', String(check.late), String(check.invalid),
        excluded.has(check.index) ? '训练期无可用值，已剔除' : check.availabilityIndex < 0 ? '探索性' : '参与核验']);
      report.excludedColumns.filter(column => column.reason === 'time-metadata').forEach(column => {
        checkRows.push([column.name, column.group === 'primary' ? '主模态' : '辅助模态', '—', '—', '—', '时点元数据，已剔除']);
      });
      if (checkRows.length) {
        const details = element('details', null, 'db-ma-feature-checks');
        const headers = ['特征', '分组', '可用时点字段', '较晚', '时点无效', '处理'];
        details.append(element('summary', '逐列核验'), makeTable(headers, checkRows));
        auditResult.append(details);
      }
    }

    function applyPressureSettings(pressure = {}) {
      if (Array.isArray(pressure.missingRates)) pressureFields.missingRates.value = pressure.missingRates.map(rate => rate * 100).join(', ');
      if (Array.isArray(pressure.shiftsSeconds)) pressureFields.shiftsSeconds.value = pressure.shiftsSeconds.join(', ');
      if (pressure.pattern) pressureFields.pattern.value = pressure.pattern;
      if (Number.isInteger(pressure.seed)) pressureFields.seed.value = String(pressure.seed);
      clearPressure();
    }

    function renderPressure(result) {
      applyPressureSettings(result.pressure);
      find('[data-pressure-controls]').open = true;
      if (auditResult.hidden) renderAudit(result);
      const classLine = (counts) => result.classes.map((name, index) => `${name} ${number(counts[index])}`).join(' · ');
      pressureStatus.textContent = `${chronology[result.audit.chronology]} · 固定留出 ${number(result.testCount)} 条（${classLine(result.testClassCounts)}）。`;
      const training = element('p', `配对训练 ${number(result.trainCount)} 条（${classLine(result.pairedTrainClassCounts)}） · 全部可用主模态训练 ${number(result.allPrimaryTrainCount)} 条（${classLine(result.allPrimaryTrainClassCounts)}）。`, 'muted');
      if (result.audit.warnings.length) {
        pressureResult.append(element('p', `探索性实验。${result.audit.warnings.join(' ')}`, 'db-ma-warning'));
      }
      const matrixMethod = element('select');
      Object.entries(methods).forEach(([key, name]) => matrixMethod.append(option(name, key)));
      matrixMethod.value = 'fallback-completion';
      const matrixLabel = element('label', '矩阵显示方法', 'field db-ma-method');
      matrixLabel.append(matrixMethod);
      const matrix = element('div');
      const comparison = element('div', null, 'db-ma-comparison');
      let selected = 0;
      const pairedOnly = '教师参考按每格中辅助特征可用的子集评分。请核对 n 及类别分布再解读分数。';

      function showComparison(index) {
        selected = index;
        const condition = result.scenarios[selected];
        const counts = `实际缺失 ${number(condition.actualMissingCount)} / ${number(result.testCount)}（原有缺失 ${number(condition.naturalMissingCount)}，施加遮蔽 ${number(condition.appliedMaskCount)}，无更早的锚点 ${number(condition.noDonorCount)}，来源行无辅助 ${number(condition.donorMissingCount)}）。`;
        const lag = condition.actualLag
          ? `可用配对的实际滞后为 ${number(condition.actualLag.min)}–${number(condition.actualLag.max)} 秒，中位数 ${number(condition.actualLag.median)} 秒。`
          : '';
        const paired = `教师子集 ${number(condition.availableAuxiliaryCount)} 条（${classLine(condition.teacherClassCounts)}）。`;
        const title = element('h4', `遮蔽 ${percent(condition.missingRate)} · 滞后 ${number(condition.shiftSeconds)} 秒`);
        const scores = condition.methods.map(method => [methods[method.id], percent(method.macroF1), percent(method.accuracy), number(method.n),
          method.scores ? [method.scores.p10, method.scores.median, method.scores.p90].map(percent).join(' / ') : '—']);
        const metrics = makeTable(['方法', '宏 F1', '准确率', 'n', `预测「${result.classes[1]}」概率 P10 / P50 / P90`], scores);
        comparison.replaceChildren(title, element('p', `${counts}${lag}${paired}`, 'muted'), metrics);
        for (const button of matrix.querySelectorAll('[data-scenario]')) {
          button.setAttribute('aria-pressed', String(Number(button.dataset.scenario) === selected));
        }
      }

      function showMatrix() {
        const rows = result.pressure.missingRates.map(missingRate => [percent(missingRate), ...result.pressure.shiftsSeconds.map(shiftSeconds => {
          const index = result.scenarios.findIndex(condition => condition.missingRate === missingRate && condition.shiftSeconds === shiftSeconds);
          const metric = result.scenarios[index].methods.find(method => method.id === matrixMethod.value);
          const button = element('button', null, 'db-ma-cell');
          button.type = 'button';
          button.dataset.scenario = String(index);
          button.setAttribute('aria-pressed', String(index === selected));
          button.setAttribute('aria-label', `遮蔽 ${percent(missingRate)}，滞后 ${number(shiftSeconds)} 秒，宏 F1 ${percent(metric.macroF1)}，n = ${metric.n}`);
          button.append(element('strong', percent(metric.macroF1)), element('small', `n = ${number(metric.n)}`));
          button.addEventListener('click', () => showComparison(index));
          return button;
        })]);
        const headers = ['遮蔽比例', ...result.pressure.shiftsSeconds.map(shift => `${number(shift)} 秒`)];
        matrix.replaceChildren(makeTable(headers, rows, 'db-ma-matrix'));
      }

      matrixMethod.addEventListener('change', showMatrix);
      pressureResult.append(training, matrixLabel, element('p', `点击宏 F1 查看该格的比较。${pairedOnly}`, 'muted'), matrix, comparison);
      showMatrix();
      showComparison(selected);
    }

    function auditChanged() {
      refresh();
      onChange?.();
    }

    for (const input of Object.values(auditFields)) input.addEventListener('change', auditChanged);
    featureSelect.addEventListener('change', syncOverride);
    overrideSelect.addEventListener('change', () => {
      const index = selectIndex(featureSelect);
      const time = selectIndex(overrideSelect);
      if (index < 0) return;
      if (time < 0) overrides.delete(index);
      else overrides.set(index, time);
      auditChanged();
    });
    for (const input of Object.values(pressureFields)) input.addEventListener('change', clearPressure);
    pressureButton.addEventListener('click', () => {
      const context = getContext();
      if (!context?.table || !canRun) return;
      const version = ++pressureVersion;
      pressureButton.disabled = true;
      pressureResult.replaceChildren();
      pressureStatus.classList.remove('error');
      pressureStatus.textContent = '正在训练并计算固定留出样本的压力矩阵…';
      const read = input => input.value.trim().split(/[,，\s]+/).map(value => global.DataBeautyCore.toNumber(value) ?? NaN);
      const pressure = {
        missingRates: read(pressureFields.missingRates).map(value => value / 100),
        shiftsSeconds: read(pressureFields.shiftsSeconds),
        pattern: pressureFields.pattern.value,
        seed: global.DataBeautyCore.toNumber(pressureFields.seed.value),
      };
      global.setTimeout(() => {
        if (version !== pressureVersion) return;
        let result;
        try {
          const calculated = global.DataBeautyCore.runModalPressureExperiment(context.table, context.settings, pressure);
          renderPressure(calculated);
          result = calculated;
        } catch (error) {
          pressureStatus.classList.add('error');
          pressureStatus.textContent = error.message;
          if (error.audit) renderAudit(error);
        } finally {
          pressureButton.disabled = !canRun;
        }
        if (result) onEvidence?.({ sourceName: context.sourceName, settings: context.settings, pressure: result.pressure, result });
      }, 25);
    });

    for (const [field, placeholder] of Object.entries(columnFields)) columnOptions(auditFields[field], placeholder);
    columnOptions(overrideSelect, '沿用组级配置');
    featureSelect.replaceChildren(option('选择已勾选的特征', -1));
    featureSelect.disabled = true;
    return { setTable, settings, refresh, renderAudit, applySettings, renderPressure, applyPressureSettings };
  }

  global.DataBeautyModelAudit = { mount };
})(globalThis);
