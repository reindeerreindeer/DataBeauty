(function exposeCore(global) {
  'use strict';

  const ISO_TIME = /^(\d{4}-\d{2}-(\d{2}))(?:[Tt ](\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?)?$/;
  const MISSING_NUMERIC_TEXT = /^(?:na|n\/a|nan|null|<na>)$/i;
  const IMPUTATION_METHODS = ['none', 'linear', 'forward', 'median'];
  const SCALING_METHODS = ['none', 'minmax', 'zscore', 'robust'];

  function detectDelimiter(text) {
    let quoted = false;
    const start = text.search(/[^\r\n]/);
    for (let i = Math.max(start, 0); i < text.length; i++) {
      const char = text[i];
      if (char === '"') {
        if (quoted && text[i + 1] === '"') i++;
        else quoted = !quoted;
      } else if (!quoted) {
        if (char === '\t') return '\t';
        if (char === '\n' || char === '\r') break;
      }
    }
    return ',';
  }

  function distinctColumns(header) {
    const names = header.map(cell => cell.trim());
    const reserved = new Set(names);
    const used = new Set();
    return names.map((name, index) => {
      const base = name || '列' + (index + 1);
      let column = base;
      let suffix = 2;
      if ((!name && reserved.has(base)) || used.has(base)) {
        do {
          column = base + '_' + suffix++;
        } while (reserved.has(column) || used.has(column));
      }
      used.add(column);
      return column;
    });
  }

  function parseDelimited(text, delimiter) {
    if (typeof text !== 'string') throw new Error('请输入 CSV 或 TSV 文本。');
    const source = text.replace(/^\uFEFF/, '');
    const separator = delimiter ?? detectDelimiter(source);
    if (typeof separator !== 'string' || separator.length !== 1 || /["\r\n]/.test(separator)) {
      throw new Error('分隔符必须是一个字符，且不能是引号或换行。');
    }

    const records = [];
    let row = [];
    let cell = '';
    let state = 'start';
    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (state === 'quoted') {
        if (char !== '"') cell += char;
        else if (source[i + 1] === '"') {
          cell += '"';
          i++;
        } else state = 'closed';
      } else if (char === separator) {
        row.push(cell);
        cell = '';
        state = 'start';
      } else if (char === '\n' || char === '\r') {
        if (row.length || state !== 'start' || records[0]?.length === 1) records.push([...row, cell]);
        row = [];
        cell = '';
        state = 'start';
        if (char === '\r' && source[i + 1] === '\n') i++;
      } else if (state === 'closed') {
        if (!/[ \t]/.test(char)) throw new Error('引号后应是分隔符或换行。');
      } else if (state === 'start' && char === '"') {
        state = 'quoted';
      } else {
        cell += char;
        state = 'plain';
      }
    }
    if (state === 'quoted') throw new Error('文件包含未闭合的引号。');
    if (row.length || state !== 'start') records.push([...row, cell]);
    if (!records.length) throw new Error('文件为空，需要一行列名。');

    const columns = distinctColumns(records.shift());
    const rows = records.map((record, index) => {
      if (record.length > columns.length) {
        throw new Error('第 ' + (index + 1) + ' 条数据的列比表头多，请检查分隔符和引号。');
      }
      while (record.length < columns.length) record.push('');
      return record;
    });
    return { columns, rows };
  }

  function stringifyCsv(columns, rows) {
    return [columns, ...rows].map(row => columns.map((_, index) => {
      const text = String(row[index] ?? '');
      return text === '' || /[",\t\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }).join(',')).join('\r\n');
  }

  // This function is also serialized into the local indexing worker. Keep it self-contained.
  function toNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    let text = value.trim();
    if (text.includes(',')) {
      if (!/^[+-]?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(text)) return null;
      text = text.replace(/,/g, '');
    } else if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
    const number = Number(text);
    return Number.isFinite(number) ? number : null;
  }

  function toTime(value, unit = 's') {
    if (unit !== 's' && unit !== 'ms') return null;
    const numeric = toNumber(value);
    if (numeric !== null) return unit === 'ms' ? numeric / 1000 : numeric;
    if (typeof value !== 'string') return null;

    const match = ISO_TIME.exec(value.trim());
    if (!match) return null;
    const [, date, day, clock = '00:00', seconds = '00', fraction = '', zone = 'Z'] = match;
    if (new Date(date + 'T00:00:00Z').getUTCDate() !== Number(day)) return null;
    const milliseconds = Date.parse(date + 'T' + clock + ':' + seconds + fraction + zone.toUpperCase());
    return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
  }

  function ascending(a, b) {
    return a - b;
  }

  function blend(a, b, fraction) {
    return (1 - fraction) * a + fraction * b;
  }

  function quantile(sorted, fraction) {
    const position = fraction * (sorted.length - 1);
    const lower = Math.floor(position);
    return blend(sorted[lower], sorted[Math.ceil(position)], position - lower);
  }

  function mean(values) {
    if (!values.length) return null;
    return values.reduce((sum, value) => sum + value / values.length, 0);
  }

  function validateTable(table) {
    if (!Array.isArray(table?.columns) || !Array.isArray(table?.rows) || !table.rows.every(Array.isArray)) {
      throw new Error('需要含有列名和数据行的表格。');
    }
  }

  function columnExists(table, index) {
    return Number.isInteger(index) && index >= 0 && index < table.columns.length;
  }

  function isProfileMissing(value, type) {
    const text = String(value ?? '').trim();
    return !text || ((type === 'number' || type === 'time') && MISSING_NUMERIC_TEXT.test(text));
  }

  function profileTable(table) {
    validateTable(table);
    const seenRows = new Set();
    const valuesByColumn = table.columns.map(() => []);
    for (const row of table.rows) {
      const key = table.columns.map((_, i) => {
        const text = String(row[i] ?? '');
        if (text.trim()) valuesByColumn[i].push(text);
        return text;
      });
      seenRows.add(JSON.stringify(key));
    }

    const columns = table.columns.map((name, index) => {
      const values = valuesByColumn[index];
      const stats = {
        name,
        type: 'text',
        missing: table.rows.length - values.length,
        unique: new Set(values).size,
        min: null,
        max: null,
        median: null,
        outliers: 0,
      };
      if (!values.length) return stats;

      const known = values.filter(value => !isProfileMissing(value, 'number'));
      if (!known.length) return stats;
      const numeric = known.map(toNumber);
      if (numeric.some(value => value === null)) {
        if (known.every(value => toTime(value) !== null)) {
          stats.type = 'time';
          stats.missing = table.rows.length - known.length;
          stats.unique = new Set(known).size;
        }
        return stats;
      }
      numeric.sort(ascending);
      const q1 = quantile(numeric, 0.25);
      const q3 = quantile(numeric, 0.75);
      const margin = 1.5 * (q3 - q1);
      stats.type = 'number';
      stats.missing = table.rows.length - known.length;
      const grouped = known.reduce((count, text) => count + Number(text.includes(',')), 0);
      if (grouped) stats.groupedNumbers = grouped;
      stats.unique = grouped ? new Set(numeric).size : new Set(known).size;
      stats.min = numeric[0];
      stats.max = numeric[numeric.length - 1];
      stats.median = quantile(numeric, 0.5);
      stats.outliers = numeric.filter(value => value < q1 - margin || value > q3 + margin).length;
      return stats;
    });

    return {
      rowCount: table.rows.length,
      columnCount: columns.length,
      missingCells: columns.reduce((sum, column) => sum + column.missing, 0),
      duplicateRows: table.rows.length - seenRows.size,
      columns,
    };
  }

  function orderedRows(table, timeIndex, timeUnit) {
    if (timeIndex !== -1 && !columnExists(table, timeIndex)) throw new Error('请选择有效的时间列。');
    if (timeUnit !== 's' && timeUnit !== 'ms') throw new Error('时间单位应为秒或毫秒。');
    const rows = [];
    let invalidTime = 0;
    for (let row = 0; row < table.rows.length; row++) {
      const time = timeIndex === -1 ? row : toTime(table.rows[row][timeIndex], timeUnit);
      if (time === null) invalidTime++;
      else rows.push({ row, time });
    }
    if (timeIndex !== -1) rows.sort((a, b) => a.time - b.time || a.row - b.row);
    return { rows, invalidTime };
  }

  function impute(points, method) {
    if (method === 'forward') {
      let last = null;
      for (const point of points) {
        if (point.raw !== null) last = point.raw;
        else point.filled = last;
      }
    } else if (method === 'median') {
      const known = points.map(point => point.raw).filter(value => value !== null).sort(ascending);
      if (!known.length) return;
      const median = quantile(known, 0.5);
      for (const point of points) {
        if (point.raw === null) point.filled = median;
      }
    } else if (method === 'linear') {
      let left = -1;
      for (let right = 0; right < points.length; right++) {
        if (points[right].raw === null) continue;
        if (left !== -1 && right - left > 1 && points[right].time > points[left].time) {
          const start = points[left];
          const end = points[right];
          for (let i = left + 1; i < right; i++) {
            const fraction = (points[i].time - start.time) / (end.time - start.time);
            points[i].filled = blend(start.raw, end.raw, fraction);
          }
        }
        left = right;
      }
    }
  }

  function fitScale(values, method) {
    let center = 0;
    let scale = 1;
    if (values.length && method === 'zscore') {
      const magnitude = values.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
      let location = 0;
      let squaredDeviation = 0;
      values.forEach((value, index) => {
        const normalized = value / magnitude;
        const delta = normalized - location;
        location += delta / (index + 1);
        squaredDeviation += delta * (normalized - location);
      });
      center = location * magnitude;
      scale = Math.sqrt(Math.max(0, squaredDeviation / values.length)) * magnitude || 1;
    } else if (values.length && (method === 'minmax' || method === 'robust')) {
      const sorted = values.slice().sort(ascending);
      if (method === 'minmax') {
        center = sorted[0];
        scale = sorted[sorted.length - 1] - center || 1;
      } else {
        center = quantile(sorted, 0.5);
        scale = quantile(sorted, 0.75) - quantile(sorted, 0.25) || 1;
      }
    }
    if (!Number.isFinite(center) || !Number.isFinite(scale)) {
      throw new Error('数值跨度过大，无法执行所选缩放。');
    }
    return { method, center, scale };
  }

  function scaledValue(value, { center, scale }) {
    const difference = value - center;
    const scaled = Number.isFinite(difference) ? difference / scale : value / scale - center / scale;
    if (!Number.isFinite(scaled)) throw new Error('缩放后存在超出计算范围的数值，请检查数据单位或异常值。');
    return scaled;
  }

  // Compare trend + season and trend × season on the same observations and scale.
  // These are descriptive fit errors, not forecast errors or a test of seasonality.
  function chooseSeasonality(values, trend, offsets, factors) {
    const additive = { recommended: 'additive' };
    if (values.some(x => x <= 0)) return { ...additive, reason: '处理后含零值或负值。乘性分解要求所有读数严格大于 0。' };
    if (!factors) return { ...additive, reason: '趋势接近零或数值跨度过大，无法稳定估计季节因子。' };
    let base = 0, add = 0, multiply = 0, count = 0;
    for (let i = 0; i < values.length; i++) {
      if (trend[i] === null) continue;
      const phase = i % offsets.length;
      const deviation = values[i] - trend[i];
      base += Math.abs(deviation);
      add += Math.abs(deviation - offsets[phase]);
      multiply += Math.abs(values[i] - trend[i] * factors[phase]);
      count++;
    }
    if (count < 2 * offsets.length) return { ...additive, reason: '去掉两端不完整的窗口后，不足两个周期可供比较，优先用加性分解。' };
    if (base <= count * 1e-12 || Math.min(add, multiply) >= base * 0.9) {
      return { ...additive, reason: '在当前周期下，季节项对趋势拟合的改善较小，建议复核周期。' };
    }
    if (add > count * 1e-12 && multiply <= add * 0.9) {
      return { recommended: 'multiplicative', reason: '读数均为正，季节波动更接近按比例变化。乘性拟合的平均绝对误差比加性低 ' +
        ((1 - multiply / add) * 100).toFixed(1) + '%。' };
    }
    return { ...additive, reason: multiply > count * 1e-12 && add <= multiply * 0.9 ?
      '季节波动更接近固定幅度。加性拟合的平均绝对误差比乘性低 ' + ((1 - add / multiply) * 100).toFixed(1) + '%。' :
      '两种方法的拟合误差接近，优先用加性分解，便于按读数单位解释。' };
  }

  function decompose(points, period, timeOrigin, selection) {
    if (!Number.isInteger(period) || period < 2) return '季节周期应是至少为 2 的整数采样点数。';
    if (points.length < 2 * period) return '序列太短，季节分解至少需要两个完整周期。';
    if (points.some(point => point.value === null)) return '序列中仍有缺失值，补全后可进行季节分解。';

    const steps = points.slice(1).map((point, index) => point.time - points[index].time);
    const typicalStep = quantile(steps.slice().sort(ascending), 0.5);
    const timeMagnitude = Math.max(Math.abs(timeOrigin), points[points.length - 1].time);
    const tolerance = Math.max(typicalStep * 0.001, 4 * Number.EPSILON * timeMagnitude);
    if (steps.some(step => step <= 0 || Math.abs(step - typicalStep) > tolerance)) {
      return '采样间隔不一致。季节分解需要等间隔且无重复时间的序列。';
    }

    const magnitude = points.reduce((max, point) => Math.max(max, Math.abs(point.value)), 0) || 1;
    const values = points.map(point => point.value / magnitude);
    const windows = [mean(values.slice(0, period))];
    for (let end = period; end < values.length; end++) {
      windows.push(windows[windows.length - 1] + (values[end] - values[end - period]) / period);
    }

    const radius = Math.floor(period / 2);
    const trend = new Array(values.length).fill(null);
    const phaseSums = new Array(period).fill(0);
    const ratios = new Array(period).fill(0);
    let canMultiply = points.every(point => point.value > 0);
    const phaseCounts = new Array(period).fill(0);
    for (let i = radius; i < values.length - radius; i++) {
      // Even windows are centered between samples, so average adjacent windows.
      trend[i] = period % 2 ? windows[i - radius] : (windows[i - radius] + windows[i - radius + 1]) / 2;
      phaseSums[i % period] += values[i] - trend[i];
      if (canMultiply && trend[i] > 0 && values[i] > 0) ratios[i % period] += values[i] / trend[i];
      else canMultiply = false;
      phaseCounts[i % period]++;
    }
    const phaseMeans = phaseSums.map((total, phase) => total / phaseCounts[phase]);
    const seasonalCenter = mean(phaseMeans);
    const offsets = phaseMeans.map(x => x - seasonalCenter);
    let factors = null;
    if (canMultiply) {
      const averages = ratios.map((total, phase) => total / phaseCounts[phase]);
      const center = mean(averages);
      const normalized = averages.map(x => x / center);
      if (normalized.every(x => x > 0 && Number.isFinite(x))) factors = normalized;
    }
    Object.assign(selection, chooseSeasonality(values, trend, offsets, factors));
    const method = selection.requested === 'auto' ? selection.recommended : selection.requested;
    const multiplicative = method === 'multiplicative';
    if (multiplicative && !factors) {
      return selection.reason + '请改选加性分解，或检查缩放方式与原始读数。';
    }
    const components = values.map((value, index) => {
      const seasonal = (multiplicative ? factors : offsets)[index % period];
      const location = trend[index];
      return {
        trend: location === null ? null : location * magnitude,
        seasonal: multiplicative ? seasonal : seasonal * magnitude,
        residual: location === null ? null : multiplicative ? (value / location) / seasonal : (value - location - seasonal) * magnitude,
      };
    });
    if (components.some(component => Object.values(component).some(value => value !== null && !Number.isFinite(value)))) {
      return '数值跨度过大，无法计算季节分解。';
    }
    selection.method = method;
    points.forEach((point, index) => Object.assign(point, components[index]));
    return null;
  }

  function prepareSeries(table, {
    valueIndex,
    timeIndex = -1,
    timeUnit = 's',
    imputation = 'none',
    scaling = 'none',
    period = 0,
    decomposition = Number(period) === 0 ? 'none' : 'additive',
    maskRange = null,
  } = {}) {
    validateTable(table);
    if (!columnExists(table, valueIndex)) throw new Error('请选择要处理的数值列。');
    if (!IMPUTATION_METHODS.includes(imputation)) throw new Error('请选择有效的缺失值补全方法。');
    if (!SCALING_METHODS.includes(scaling)) throw new Error('请选择有效的数值缩放方法。');
    if (maskRange && (!Number.isFinite(maskRange.start) || !Number.isFinite(maskRange.end) || maskRange.start > maskRange.end)) {
      throw new Error('遮盖区间需包含有效的起止时间，且起点不能晚于终点。');
    }

    const { rows, invalidTime } = orderedRows(table, timeIndex, timeUnit);
    const timeOrigin = timeIndex === -1 ? 0 : rows[0]?.time ?? null;
    const points = rows.map(({ row, time: absoluteTime }) => {
      const time = absoluteTime - timeOrigin;
      if (!Number.isFinite(time)) throw new Error('时间跨度超出计算范围。');
      const original = toNumber(table.rows[row][valueIndex]);
      const masked = maskRange && time >= maskRange.start && time <= maskRange.end;
      const raw = masked ? null : original;
      return { row, time, original, raw, filled: raw, value: raw, imputed: false, trend: null, seasonal: null, residual: null };
    });

    impute(points, imputation);
    const fit = fitScale(points.map(point => point.filled).filter(value => value !== null), scaling);
    let missingCount = 0;
    let imputedCount = 0;
    const absoluteErrors = [];
    for (const point of points) {
      point.value = point.filled === null ? null : scaledValue(point.filled, fit);
      if (point.raw === null) {
        missingCount++;
        if (point.filled !== null) {
          point.imputed = true;
          imputedCount++;
          if (point.original !== null) absoluteErrors.push(Math.abs(point.original - point.filled));
        }
      }
    }
    const mae = mean(absoluteErrors);
    if (mae !== null && !Number.isFinite(mae)) throw new Error('补全误差超出计算范围。');
    if (!['none', 'auto', 'additive', 'multiplicative'].includes(decomposition)) throw new Error('请选择有效的时序分解模式。');
    const selection = decomposition === 'none' ? null : { requested: decomposition, recommended: null, method: null, reason: '' };
    const decompositionError = selection ? decompose(points, Number(period), timeOrigin, selection) : null;
    return { points, invalidTime, missingCount, imputedCount, fit, mae, decompositionError, decomposition: selection, timeOrigin };
  }

  function splitRows(rows, trainFraction) {
    if (rows.length < 2) throw new Error('至少需要两行有效时间的数据才能切分训练与测试。');
    const index = Math.floor(rows.length * trainFraction);
    if (index <= 0 || index >= rows.length) throw new Error('当前比例无法保留训练和测试数据。');
    if (rows[index - 1].time !== rows[index].time) return index;

    const tiedTime = rows[index].time;
    let left = index - 1;
    let right = index + 1;
    while (left > 0 && rows[left - 1].time === tiedTime) left--;
    while (right < rows.length && rows[right].time === tiedTime) right++;
    if (left === 0 && right === rows.length) throw new Error('所有有效时间相同，无法按时间切分。');
    if (left === 0) return right;
    if (right === rows.length) return left;
    return index - left <= right - index ? left : right;
  }

  function completeValues(row, indices) {
    const values = indices.map(index => toNumber(row[index]));
    return values.includes(null) ? null : values;
  }

  function transpose(rows) {
    return rows[0].map((_, column) => rows.map(row => row[column]));
  }

  function dot(left, right) {
    let result = 0;
    for (let i = 0; i < left.length; i++) result += left[i] * right[i];
    return result;
  }

  function probability(logit) {
    if (Number.isNaN(logit)) throw new Error('特征数值跨度过大，无法稳定比较模型。');
    return 1 / (1 + Math.exp(-logit));
  }

  function fitLogistic(rows, targets) {
    const penalty = 0.02;
    const norm = mean(rows.map(row => dot(row, row)));
    const rate = 1 / Math.max(1, (1 + norm) / 4 + penalty);
    const weights = new Array(rows[0].length).fill(0);
    const count = rows.length;
    let intercept = 0;

    for (let step = 0; step < 240; step++) {
      const gradient = new Array(weights.length).fill(0);
      let interceptGradient = 0;
      for (let i = 0; i < count; i++) {
        const row = rows[i];
        const error = probability(intercept + dot(weights, row)) - targets[i];
        interceptGradient += error;
        for (let j = 0; j < weights.length; j++) gradient[j] += error * row[j];
      }
      interceptGradient /= count;
      intercept -= rate * interceptGradient;
      let maxGradient = Math.abs(interceptGradient);
      for (let j = 0; j < weights.length; j++) {
        const derivative = gradient[j] / count + penalty * weights[j];
        weights[j] -= rate * derivative;
        maxGradient = Math.max(maxGradient, Math.abs(derivative));
      }
      if (maxGradient < 1e-6) break;
    }

    return row => probability(intercept + dot(weights, row));
  }

  function factorPositiveMatrix(matrix) {
    for (let row = 0; row < matrix.length; row++) {
      for (let column = 0; column <= row; column++) {
        let value = matrix[row][column];
        for (let k = 0; k < column; k++) value -= matrix[row][k] * matrix[column][k];
        matrix[row][column] = row === column ? Math.sqrt(value) : value / matrix[column][column];
      }
    }
    return matrix;
  }

  function solveFactoredSystem(factor, target) {
    const solution = target.slice();
    for (let i = 0; i < solution.length; i++) {
      for (let j = 0; j < i; j++) solution[i] -= factor[i][j] * solution[j];
      solution[i] /= factor[i][i];
    }
    for (let i = solution.length - 1; i >= 0; i--) {
      for (let j = i + 1; j < solution.length; j++) solution[i] -= factor[j][i] * solution[j];
      solution[i] /= factor[i][i];
    }
    return solution;
  }

  function fitRidge(primary, auxiliary) {
    const features = transpose(primary);
    // Use the smaller ridge system when there are more features than samples.
    const byFeature = features.length <= primary.length;
    const basis = byFeature ? features : primary;
    const penalty = 0.12 * primary.length;
    const gram = basis.map((row, i) => Array.from({ length: i + 1 }, (_, j) =>
      dot(row, basis[j]) + (i === j ? penalty : 0)));
    const factor = factorPositiveMatrix(gram);
    const coefficients = transpose(auxiliary).map(target => {
      const rightHandSide = byFeature ? features.map(column => dot(column, target)) : target;
      const solution = solveFactoredSystem(factor, rightHandSide);
      return byFeature ? solution : features.map(column => dot(column, solution));
    });
    return row => coefficients.map(coefficient => dot(coefficient, row));
  }

  function standardizeRow(row, fits) {
    return row.map((value, index) => scaledValue(value, fits[index]));
  }

  function measure(id, confusion) {
    const [[trueFirst, secondPredicted], [firstPredicted, trueSecond]] = confusion;
    const n = trueFirst + secondPredicted + firstPredicted + trueSecond;
    if (!n) return { id, accuracy: null, macroF1: null, confusion, n };
    const mistakes = secondPredicted + firstPredicted;
    const f1 = correct => correct === 0 ? 0 : 2 * correct / (2 * correct + mistakes);
    return {
      id,
      accuracy: (trueFirst + trueSecond) / n,
      macroF1: (f1(trueFirst) + f1(trueSecond)) / 2,
      confusion,
      n,
    };
  }

  function modalAuditConfig(table, audit, labelIndex, primaryIndices, auxiliaryIndices, timeIndex, timeUnit) {
    if (audit == null) return null;
    if (typeof audit !== 'object' || Array.isArray(audit)) throw new Error('请检查时点可用性配置。');
    const {
      cutoffIndex = -1,
      labelAvailableIndex = -1,
      primaryAvailableIndex = -1,
      auxiliaryAvailableIndex = -1,
      featureAvailableIndices = {},
      timeUnit: auditUnit = timeUnit,
      isolationSeconds = 0,
    } = audit;
    if (auditUnit !== 's' && auditUnit !== 'ms') throw new Error('核验的数字时间单位须为秒或毫秒。');
    if (!Number.isFinite(isolationSeconds) || isolationSeconds < 0) throw new Error('隔离间隔须为非负秒数。');
    if (!featureAvailableIndices || typeof featureAvailableIndices !== 'object' || Array.isArray(featureAvailableIndices)) {
      throw new Error('请检查逐列可用时点配置。');
    }
    const features = new Set(primaryIndices.concat(auxiliaryIndices));
    const overrides = new Map(Object.entries(featureAvailableIndices).map(([key, index]) => {
      const feature = Number(key);
      if (!features.has(feature) || !columnExists(table, index)) throw new Error('逐列可用时点配置包含无效列。');
      return [feature, index];
    }));
    const timing = [cutoffIndex, labelAvailableIndex, primaryAvailableIndex, auxiliaryAvailableIndex, ...overrides.values()];
    if (timing.some(index => index !== -1 && !columnExists(table, index))) throw new Error('请选择有效的时点列。');
    if (timing.includes(labelIndex) || timeIndex === labelIndex) {
      throw new Error('分类标签不能同时作为时间字段。');
    }
    if (cutoffIndex === -1 && (timing.some(index => index !== -1) || isolationSeconds > 0)) {
      throw new Error('请先配置预测时点列，再启用可用时点检查或隔离间隔。');
    }
    return {
      cutoffIndex, labelAvailableIndex, primaryAvailableIndex, auxiliaryAvailableIndex,
      overrides, auditUnit, isolationSeconds, timeColumns: new Set([timeIndex, ...timing]),
    };
  }

  function applyModalAudit(table, rows, split, config, { labelIndex, primaryIndices, auxiliaryIndices, timeIndex, timeUnit }, invalidTime) {
    const { cutoffIndex, labelAvailableIndex, overrides, auditUnit, isolationSeconds, timeColumns } = config;
    const trainingCutoff = cutoffIndex === -1 ? null : rows[split].time - isolationSeconds;
    const anchorIndex = cutoffIndex === -1 ? timeIndex : cutoffIndex;
    const report = {
      status: 'checked',
      chronology: cutoffIndex !== -1 ? 'prediction-cutoff' : timeIndex !== -1 ? 'time-column' : 'row-order',
      anchor: anchorIndex === -1 ? null : { index: anchorIndex, name: table.columns[anchorIndex], unit: cutoffIndex === -1 ? timeUnit : auditUnit },
      cutoffIndex, labelAvailableIndex, timeUnit: auditUnit, isolationSeconds, trainingCutoff,
      counts: {
        invalidTimeRows: invalidTime, isolatedTrainRows: 0, lateTrainLabels: 0,
        invalidTrainLabels: 0, invalidTestLabels: 0, lateFeatureValues: 0,
        invalidFeatureAvailability: 0, unavailableFeatureRows: 0,
      },
      excludedColumns: [], featureChecks: [], warnings: [],
    };
    const cache = new Map();
    const columnTimes = index => {
      if (!cache.has(index)) cache.set(index, rows.map(({ row }) => toTime(table.rows[row][index], auditUnit)));
      return cache.get(index);
    };
    const labelTimes = labelAvailableIndex === -1 ? null : columnTimes(labelAvailableIndex);
    const prepared = rows.map(({ row, time }, position) => {
      const label = String(table.rows[row][labelIndex] ?? '').trim();
      const training = position < split;
      const counts = report.counts;
      let eligible = Boolean(label);
      if (training && trainingCutoff !== null && time >= trainingCutoff) {
        counts.isolatedTrainRows++;
        eligible = false;
      } else if (eligible && labelTimes && labelTimes[position] === null) {
        if (training) counts.invalidTrainLabels++;
        else counts.invalidTestLabels++;
        eligible = false;
      } else if (eligible && training && labelTimes && labelTimes[position] > trainingCutoff) {
        counts.lateTrainLabels++;
        eligible = false;
      }
      return { row, time, label, eligible, primary: null, auxiliary: null };
    });
    const affected = new Set();
    const effectiveFeatures = {};
    for (const [group, indices, defaultIndex] of [
      ['primary', primaryIndices, config.primaryAvailableIndex], ['auxiliary', auxiliaryIndices, config.auxiliaryAvailableIndex],
    ]) {
      const columns = [];
      for (const index of indices) {
        const name = table.columns[index];
        if (timeColumns.has(index)) {
          report.excludedColumns.push({ index, name, group, reason: 'time-metadata' });
          continue;
        }
        const availabilityIndex = overrides.get(index) ?? defaultIndex;
        const times = availabilityIndex === -1 ? null : columnTimes(availabilityIndex);
        const check = { index, name, group, availabilityIndex, late: 0, invalid: 0 };
        let observedInTraining = 0;
        let usableInTraining = 0;
        const values = prepared.map(({ row, time, eligible }, position) => {
          const value = toNumber(table.rows[row][index]);
          if (value === null) return null;
          const inTraining = eligible && position < split;
          if (inTraining) observedInTraining++;
          if (times && (times[position] === null || times[position] > time)) {
            if (times[position] === null) check.invalid++;
            else check.late++;
            affected.add(position);
            return null;
          }
          if (inTraining) usableInTraining++;
          return value;
        });
        report.counts.lateFeatureValues += check.late;
        report.counts.invalidFeatureAvailability += check.invalid;
        report.featureChecks.push(check);
        if (observedInTraining > 0 && !usableInTraining) {
          report.excludedColumns.push({ index, name, group, reason: 'unavailable-in-training' });
        } else {
          columns.push({ index, values });
        }
      }
      effectiveFeatures[group + 'Indices'] = columns.map(column => column.index);
      if (columns.length) prepared.forEach((record, position) => {
        const values = columns.map(column => column.values[position]);
        if (!values.includes(null)) record[group] = values;
      });
    }
    report.counts.unavailableFeatureRows = affected.size;
    report.effectiveFeatures = effectiveFeatures;
    if (cutoffIndex === -1) {
      report.warnings.push(report.chronology === 'row-order'
        ? '当前按原始行序切分。配置预测时点列以核对真实时间顺序和字段可用性。'
        : '当前按排序字段切分。配置预测时点列以核对预测时可用信息。');
    }
    if (labelAvailableIndex === -1) report.warnings.push('配置标签可用时点列，以核对训练时已经确认的标签。');
    const unchecked = report.featureChecks.filter(check => check.availabilityIndex === -1).length;
    if (unchecked) report.warnings.push(`有 ${unchecked} 个特征未配置可用时点。请设置组级时点或逐列配置。`);
    if (report.warnings.length) report.status = 'exploratory';
    return { prepared, report, effectiveFeatures };
  }

  function prepareModalExperiment(table, {
    labelIndex,
    primaryIndices,
    auxiliaryIndices,
    timeIndex = -1,
    timeUnit = 's',
    trainFraction = 0.7,
    audit,
  } = {}) {
    validateTable(table);
    if (!columnExists(table, labelIndex)) throw new Error('请选择有效的二分类标签列。');
    if (!Array.isArray(primaryIndices) || !Array.isArray(auxiliaryIndices) || !primaryIndices.length || !auxiliaryIndices.length) {
      throw new Error('主模态和辅助模态各需至少一列数值特征。');
    }
    const selected = [labelIndex, ...primaryIndices, ...auxiliaryIndices];
    if (!selected.every(index => columnExists(table, index))) throw new Error('所选标签、时间或特征列无效。');
    if (timeIndex !== -1 && !columnExists(table, timeIndex)) throw new Error('所选标签、时间或特征列无效。');
    if (new Set(selected).size !== selected.length || (audit == null && selected.includes(timeIndex))) {
      throw new Error('时间、标签、主模态和辅助模态所选列不能重叠。');
    }
    if (!Number.isFinite(trainFraction) || trainFraction <= 0 || trainFraction >= 1) {
      throw new Error('训练比例须大于 0 且小于 1。');
    }

    const config = modalAuditConfig(table, audit, labelIndex, primaryIndices, auxiliaryIndices, timeIndex, timeUnit);
    const useCutoff = config && config.cutoffIndex !== -1;
    const { rows, invalidTime } = useCutoff
      ? orderedRows(table, config.cutoffIndex, config.auditUnit)
      : orderedRows(table, timeIndex, timeUnit);
    if (useCutoff && rows.length < 2) {
      throw new Error(`预测时点仅有 ${rows.length} 行可解析，另有 ${invalidTime} 行无效。请检查时点格式和单位。`);
    }
    const split = splitRows(rows, trainFraction);
    const audited = config && applyModalAudit(table, rows, split, config, { labelIndex, primaryIndices, auxiliaryIndices, timeIndex, timeUnit }, invalidTime);
    const prepared = audited ? audited.prepared : rows.map(({ row, time }) => {
      const record = table.rows[row];
      const label = String(record[labelIndex] ?? '').trim();
      return {
        row, time, label, eligible: Boolean(label),
        primary: completeValues(record, primaryIndices),
        auxiliary: completeValues(record, auxiliaryIndices),
      };
    });

    const allPrimaryTrain = prepared.slice(0, split).filter(row => row.eligible && row.primary);
    const train = allPrimaryTrain.filter(row => row.auxiliary);
    const test = prepared.slice(split).filter(row => row.eligible && row.primary);
    const report = audited?.report;
    function fail(message) {
      const error = new Error(message);
      if (report) error.audit = report;
      throw error;
    }
    if (audited && (!audited.effectiveFeatures.primaryIndices.length || !audited.effectiveFeatures.auxiliaryIndices.length)) {
      fail('时点核验后至少有一组特征为空。请为每组选择预测时可获得的数值特征。');
    }
    const labelCandidates = audited ? allPrimaryTrain.concat(test) : prepared;
    const labels = new Set(labelCandidates.map(row => row.label).filter(Boolean));
    if (labels.size > 2) fail('标签列包含多于两种类别，请选择二分类标签。');
    const classes = [...new Set(train.map(row => row.label))].sort();
    if (classes.length !== 2) fail('训练段的成对样本须覆盖两种标签，请检查时点、训练比例和缺失值。');
    if (!test.length) fail('测试段至少需要一行标签与主模态齐全的有效数据。');
    return {
      split, splitTime: rows[split].time, invalidTime, prepared, train, allPrimaryTrain, test, classes,
      auxiliaryIndices: audited?.effectiveFeatures.auxiliaryIndices ?? auxiliaryIndices,
      chronology: report?.chronology ?? (timeIndex === -1 ? 'row-order' : 'time-column'), audit: report,
    };
  }

  function fitModalPredictors({ train, allPrimaryTrain, classes }, includeAllPrimary) {
    const trainPrimary = train.map(row => row.primary);
    const trainAuxiliary = train.map(row => row.auxiliary);
    const primaryFits = transpose(trainPrimary).map(column => fitScale(column, 'zscore'));
    const auxiliaryFits = transpose(trainAuxiliary).map(column => fitScale(column, 'zscore'));
    const primaryInputs = trainPrimary.map(row => standardizeRow(row, primaryFits));
    const auxiliaryInputs = trainAuxiliary.map(row => standardizeRow(row, auxiliaryFits));
    const jointInputs = primaryInputs.map((row, index) => row.concat(auxiliaryInputs[index]));
    const targets = train.map(row => classes.indexOf(row.label));
    const baseline = fitLogistic(primaryInputs, targets);
    const teacher = fitLogistic(jointInputs, targets);
    const reconstruct = fitRidge(primaryInputs, auxiliaryInputs);
    const softTargets = targets.map((label, index) => (label + teacher(jointInputs[index])) / 2);
    const distilled = fitLogistic(primaryInputs, softTargets);
    let allPrimaryBaseline = null;
    if (includeAllPrimary) {
      if (allPrimaryTrain.length === train.length) {
        allPrimaryBaseline = row => baseline(standardizeRow(row, primaryFits));
      } else {
        const inputs = allPrimaryTrain.map(row => row.primary);
        const fits = transpose(inputs).map(column => fitScale(column, 'zscore'));
        const fit = fitLogistic(inputs.map(row => standardizeRow(row, fits)), allPrimaryTrain.map(row => classes.indexOf(row.label)));
        allPrimaryBaseline = row => fit(standardizeRow(row, fits));
      }
    }
    return { primaryFits, auxiliaryFits, baseline, teacher, reconstruct, distilled, allPrimaryBaseline };
  }

  function inferModalRow(row, predictors) {
    const { primaryFits, baseline, teacher, reconstruct, distilled } = predictors;
    const primary = standardizeRow(row.primary, primaryFits);
    const estimate = reconstruct(primary);
    if (estimate.some(value => !Number.isFinite(value))) {
      throw new Error('辅助特征补全值超出计算范围，请检查特征单位或异常值。');
    }
    return { primary, estimate, baseline: baseline(primary), completion: teacher(primary.concat(estimate)), distilled: distilled(primary) };
  }

  function evaluateModalExperiment(table, options) {
    const design = prepareModalExperiment(table, options);
    const { split, splitTime, invalidTime, prepared, train, allPrimaryTrain, test, classes, auxiliaryIndices, audit } = design;
    const predictors = fitModalPredictors(design, Boolean(audit));
    const { auxiliaryFits, teacher, allPrimaryBaseline } = predictors;

    const methodIds = ['baseline', 'completion', 'distilled', 'teacher'];
    const matrices = methodIds.map(() => [[0, 0], [0, 0]]);
    const allPrimaryMatrix = [[0, 0], [0, 0]];
    const pairedTestCount = test.filter(row => row.auxiliary).length;
    const rawErrors = auxiliaryIndices.map(() => 0);
    let reconstructionError = 0;
    for (const row of test) {
      const actual = classes.indexOf(row.label);
      const inferred = inferModalRow(row, predictors);
      matrices[0][actual][Number(inferred.baseline >= 0.5)]++;
      matrices[1][actual][Number(inferred.completion >= 0.5)]++;
      matrices[2][actual][Number(inferred.distilled >= 0.5)]++;
      if (allPrimaryBaseline) allPrimaryMatrix[actual][Number(allPrimaryBaseline(row.primary) >= 0.5)]++;

      if (!row.auxiliary) continue;
      const auxiliary = standardizeRow(row.auxiliary, auxiliaryFits);
      matrices[3][actual][Number(teacher(inferred.primary.concat(auxiliary)) >= 0.5)]++;
      for (let i = 0; i < auxiliary.length; i++) {
        const error = Math.abs(auxiliary[i] - inferred.estimate[i]);
        reconstructionError += error / (pairedTestCount * auxiliary.length);
        rawErrors[i] += error / pairedTestCount * auxiliaryFits[i].scale;
      }
    }
    if (!Number.isFinite(reconstructionError)) throw new Error('辅助特征补全误差超出计算范围。');

    return {
      trainCount: train.length,
      testCount: test.length,
      droppedCount: table.rows.length - train.length - test.length,
      invalidTime,
      trainCandidateCount: split,
      testCandidateCount: prepared.length - split,
      excludedTrainCount: split - train.length,
      excludedTestCount: prepared.length - split - test.length,
      missingLabel: prepared.filter(row => !row.label).length,
      missingPrimary: prepared.filter(row => !row.primary).length,
      missingAuxiliary: prepared.filter(row => !row.auxiliary).length,
      splitTime,
      pairedTestCount,
      classes,
      methods: methodIds.map((id, i) => measure(id, matrices[i])),
      reconstructionMAE: pairedTestCount ? reconstructionError : null,
      reconstructionByFeature: auxiliaryIndices.map((index, i) => ({
        index,
        name: table.columns[index],
        mae: pairedTestCount && Number.isFinite(rawErrors[i]) ? rawErrors[i] : null,
      })),
      ...(audit ? { audit, allPrimaryTrainCount: allPrimaryTrain.length, allPrimaryBaseline: measure('all-primary', allPrimaryMatrix) } : {}),
    };
  }

  function pressureAxis(values, limit, inRange, label) {
    if (!Array.isArray(values) || !values.length || values.length > limit || values.some(value => !Number.isFinite(value) || !inRange(value))) {
      throw new Error(`${label}每次支持 1–${limit} 个有效值。`);
    }
    return [...new Set(values)].sort(ascending);
  }

  function maskOrder(count, pattern, seed) {
    function random() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    if (pattern === 'contiguous') {
      let left = Math.floor(random() * count);
      let right = left;
      const order = [left];
      while (order.length < count) {
        if (left > 0 && (right === count - 1 || order.length % 2 === 1)) order.push(--left);
        else order.push(++right);
      }
      return order;
    }
    const order = Array.from({ length: count }, (_, index) => index);
    for (let index = count - 1; index > 0; index--) {
      const swap = Math.floor(random() * (index + 1));
      [order[index], order[swap]] = [order[swap], order[index]];
    }
    return order;
  }

  function pressureDonors(test, shift) {
    if (shift === 0) return test.map(row => row);
    let cursor = -1;
    return test.map(target => {
      const limit = target.time - shift;
      while (cursor + 1 < test.length && test[cursor + 1].time < target.time && test[cursor + 1].time <= limit) cursor++;
      return cursor >= 0 ? test[cursor] : null;
    });
  }

  function pressureScenario(samples, donors, shiftSeconds, missingRate, mask, teacher, chronology) {
    const methodIds = ['baseline', 'all-primary', 'fallback-baseline', 'fallback-completion', 'fallback-distilled', 'teacher'];
    const metrics = methodIds.map(() => ({ confusion: [[0, 0], [0, 0]], scores: [] }));
    let naturalMissingCount = 0;
    let appliedMaskCount = 0;
    let noDonorCount = 0;
    let donorMissingCount = 0;
    const lags = [];
    for (let index = 0; index < samples.length; index++) {
      const row = samples[index];
      const donor = donors[index];
      let joint = null;
      if (!row.auxiliary) naturalMissingCount++;
      else if (mask.has(index)) appliedMaskCount++;
      else if (!donor) noDonorCount++;
      else if (!donor.auxiliary) donorMissingCount++;
      else {
        joint = teacher(row.primary.concat(donor.auxiliary));
        lags.push(row.time - donor.time);
      }
      const scores = [row.baseline, row.allPrimary, joint ?? row.baseline, joint ?? row.completion, joint ?? row.distilled, joint];
      scores.forEach((score, method) => {
        if (score === null) return;
        metrics[method].confusion[row.actual][Number(score >= 0.5)]++;
        metrics[method].scores.push(score);
      });
    }
    const methods = metrics.map(({ confusion, scores }, index) => {
      const sorted = scores.sort(ascending);
      return {
        ...measure(methodIds[index], confusion),
        scores: sorted.length ? { p10: quantile(sorted, 0.1), median: quantile(sorted, 0.5), p90: quantile(sorted, 0.9) } : null,
      };
    });
    const teacherMethod = methods.at(-1);
    const sortedLags = lags.sort(ascending);
    return {
      missingRate, shiftSeconds, maskedCount: mask.size, naturalMissingCount, appliedMaskCount, noDonorCount, donorMissingCount,
      availableAuxiliaryCount: teacherMethod.n,
      actualMissingCount: samples.length - teacherMethod.n,
      teacherClassCounts: teacherMethod.confusion.map(row => row[0] + row[1]),
      actualLag: chronology !== 'row-order' && sortedLags.length ? {
        min: sortedLags[0], median: quantile(sortedLags, 0.5), max: sortedLags.at(-1),
      } : null,
      methods,
    };
  }

  function runModalPressureExperiment(table, modelSettings = {}, {
    missingRates = [0, 0.25, 0.5, 0.75, 1], shiftsSeconds = [0, 1, 3], pattern = 'random', seed = 20261120,
  } = {}) {
    const rates = pressureAxis(missingRates, 5, value => value >= 0 && value <= 1, '缺失比例（0–100%）');
    const shifts = pressureAxis(shiftsSeconds, 5, value => value >= 0, '错位秒数（非负）');
    if (pattern !== 'random' && pattern !== 'contiguous') throw new Error('请选择随机或连续窗口遮蔽。');
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('随机种子须为 0–4294967295 的整数。');
    const featureCount = (modelSettings.primaryIndices?.length || 0) + (modelSettings.auxiliaryIndices?.length || 0);
    if (table?.rows?.length > 10000 || featureCount > 48) {
      throw new Error('浏览器压力实验每次最多支持 10,000 行及 48 个特征。请缩小时间段或字段范围。');
    }
    const design = prepareModalExperiment(table, { ...modelSettings, audit: modelSettings.audit ?? {} });
    const { chronology, classes, train, allPrimaryTrain, test, audit, splitTime } = design;
    if (chronology === 'row-order' && shifts.some(shift => shift > 0)) {
      throw new Error('请为错位实验选择可解析的时间列或预测时点列。原始行序可运行 0 秒缺失模拟。');
    }
    const predictors = fitModalPredictors(design, true);
    const { auxiliaryFits, allPrimaryBaseline, teacher } = predictors;
    const testSamples = test.map(row => ({
      ...inferModalRow(row, predictors), row: row.row, time: row.time, actual: classes.indexOf(row.label),
      allPrimary: allPrimaryBaseline(row.primary),
      auxiliary: row.auxiliary ? standardizeRow(row.auxiliary, auxiliaryFits) : null,
    }));
    const order = maskOrder(test.length, pattern, seed);
    const masks = rates.map(missingRate => new Set(order.slice(0, Math.round(missingRate * test.length))));
    const scenarios = shifts.flatMap(shiftSeconds => {
      const donors = pressureDonors(testSamples, shiftSeconds);
      return rates.map((missingRate, index) => pressureScenario(testSamples, donors, shiftSeconds, missingRate, masks[index], teacher, chronology));
    });
    const classCounts = rows => classes.map(label => rows.filter(row => row.label === label).length);
    return {
      pressure: { missingRates: rates, shiftsSeconds: shifts, pattern, seed },
      testCount: test.length, trainCount: train.length, allPrimaryTrainCount: allPrimaryTrain.length, splitTime,
      pairedTestCount: testSamples.filter(row => row.auxiliary).length,
      classes, testClassCounts: classCounts(test), pairedTrainClassCounts: classCounts(train),
      allPrimaryTrainClassCounts: classCounts(allPrimaryTrain),
      audit,
      masks: masks.map((mask, index) => ({ missingRate: rates[index], rows: [...mask].map(position => testSamples[position].row) })),
      scenarios,
    };
  }

  function makeDemo() {
    let seed = 20261120;
    function random() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    function noise() {
      return (random() + random() + random() + random() - 2) * Math.sqrt(3);
    }

    const impulses = [
      { time: 2.17, amplitude: 1.40, width: 0.065 },
      { time: 4.46, amplitude: -1.13, width: 0.065 },
      { time: 6.23, amplitude: 1.05, width: 0.08 },
      { time: 9.31, amplitude: 1.65, width: 0.062 },
      { time: 12.14, amplitude: -1.28, width: 0.055 },
      { time: 14.75, amplitude: 1.2, width: 0.1 },
    ];
    const signal = {
      columns: ['时间（秒）', '振动（g）', '转速（rpm）', '工况'],
      rows: Array.from({ length: 512 }, (_, index) => {
        const time = index / 32;
        const phase = 2 * Math.PI * time;
        const periodic = 0.43 * Math.sin(phase) + 0.11 * Math.sin(2 * phase + 0.4);
        const impact = impulses.reduce((total, { time: center, amplitude, width }) =>
          total + amplitude * Math.exp(-Math.pow((time - center) / width, 2)), 0);
        const loaded = time >= 8.2 && time < 11.6;
        const vibration = 0.05 + 0.009 * time + periodic * (loaded ? 1.26 : 1) + impact + 0.033 * noise();
        return [String(time), vibration.toFixed(5), Math.round(1370 + (loaded ? 190 : 0) + 12 * noise()), loaded ? '高负荷' : '常规巡检'];
      }),
    };
    const samples = {
      columns: [
        '时间（秒）', '振动_均方根', '振动_峭度', '振动_主频能量',
        '音频_均方根', '音频_高频能量', '音频_谱质心', '状态',
        '设备', '班次', '预测时点（秒）', '振动记录入库（秒）', '音频记录入库（秒）', '标签确认（秒）',
        '维修记录入库（秒）', '维修结论码',
      ],
      rows: Array.from({ length: 720 }, (_, index) => {
        const branch = Math.floor(index / 180);
        const abnormal = random() < [0.25, 0.37, 0.33, 0.46][branch];
        const state = abnormal ? 1 : -1;
        const health = 0.62 * state + 0.82 * noise();
        const load = Math.sin(index / 25) + 0.72 * noise() + branch * .15;
        const jitter = index / 719 - 0.5;
        const features = [
          0.58 + 0.08 * health + 0.05 * load + 0.065 * noise(),
          3.58 + 0.21 * state + 0.38 * health - 0.2 * load + 0.45 * noise(),
          12.3 + 0.5 * health + 0.23 * state + 0.64 * load + 0.9 * noise(),
          0.60 + 0.11 * state + 0.07 * health + 0.04 * load + 0.11 * noise(),
          0.44 + 0.13 * state + 0.065 * health + 0.035 * jitter + 0.14 * noise(),
          1250 + 80 * state + 35 * health + 20 * load + 98 * noise(),
        ];
        const time = index * 30;
        const missingAudio = index % 17 === 4 || (index >= 106 && index < 127) || (index >= 528 && index < 557);
        const values = features.map((feature, column) => missingAudio && column >= 3 ? '' : feature.toFixed(5));
        if (index % 107 === 48) values[1] = '';
        return [String(time), ...values, abnormal ? '异常' : '正常',
          ['风机 A-02', '压缩机 B-04', '循环泵 C-07', '风机 D-03'][branch], index % 48 < 24 ? '白班' : '夜班',
          time, time - 2, missingAudio ? '' : time + (index % 29 === 13 ? 11 : -1),
          time + 25 + (index % 43 === 3 ? 210 : 0), time + 110, abnormal ? 940 : 120];
      }),
    };
    return { signal, samples };
  }

  const api = {
    parseDelimited,
    stringifyCsv,
    toNumber,
    toTime,
    isProfileMissing,
    profileTable,
    prepareSeries,
    evaluateModalExperiment,
    runModalPressureExperiment,
    makeDemo,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else global.DataBeautyCore = api;
})(globalThis);
