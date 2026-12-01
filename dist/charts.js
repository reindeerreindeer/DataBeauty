(function registerCharts() {
  "use strict";

  const tint = {
    observed: "#246691",
    processed: "#233d68",
    inserted: "#2c43a8",
    seasonal: "#245377",
    residual: "#47569a",
    grid: "#dbdfe5",
    text: "#4b5564",
    cursor: "#192936"
  };
  const geometry = new WeakMap();

  function number(value) {
    if (!Number.isFinite(value)) return "—";
    if (Math.abs(value) >= 100000 || (value !== 0 && Math.abs(value) < 0.001)) return value.toExponential(1);
    return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 }).format(value);
  }

  function begin(canvas) {
    const bounds = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(bounds.width || 540));
    const height = Math.max(1, Math.round(bounds.height || 260));
    const ratio = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (canvas.width !== width * ratio || canvas.height !== height * ratio) {
      canvas.width = width * ratio;
      canvas.height = height * ratio;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = '12px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    geometry.delete(canvas);
    return { ctx, width, height };
  }

  function range(rows, columns, padding = 0.09) {
    let low = Infinity;
    let high = -Infinity;
    for (const item of rows) {
      for (const column of columns) {
        const value = item[column];
        if (!Number.isFinite(value)) continue;
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    }
    if (!Number.isFinite(low)) return [0, 1];
    const extra = low === high ? Math.max(0.3, Math.abs(low) * 0.12) : (high - low) * padding;
    return [low - extra, high + extra];
  }

  function axes(ctx, area, domainX, domainY, options = {}) {
    const [timeStart, timeEnd] = domainX;
    const [low, high] = domainY;
    const x = (value) => area.x + (value - timeStart) / (timeEnd - timeStart) * area.width;
    const y = (value) => area.y + area.height - (value - low) / (high - low) * area.height;
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    ctx.fillStyle = tint.text;
    ctx.strokeStyle = tint.grid;
    ctx.lineWidth = 1;
    const bands = options.bands || 4;
    for (let row = 0; row <= bands; row++) {
      const value = high - (high - low) * row / bands;
      const lineY = y(value);
      ctx.beginPath();
      ctx.moveTo(area.x, lineY);
      ctx.lineTo(area.x + area.width, lineY);
      ctx.stroke();
      ctx.fillText(number(value), area.x - 7, lineY);
    }
    if (options.labels !== false) {
      ctx.textBaseline = "top";
      ctx.textAlign = "center";
      const steps = area.width < 350 ? 4 : 6;
      for (let step = 0; step <= steps; step++) {
        const labelValue = timeStart + (timeEnd - timeStart) * step / steps;
        ctx.fillText(number(labelValue), x(labelValue), area.y + area.height + 10);
      }
      if (options.unit) {
        ctx.textAlign = "right";
        ctx.fillText(options.unit, area.x + area.width, area.y + area.height + 27);
      }
    }
    return { x, y };
  }

  function plotLine(ctx, rows, convert, column, color, lineWidth, dashed = false) {
    const step = Math.max(1, Math.floor(rows.length / 4000));
    let open = false;
    let runLength = 0;
    let runStart = null;
    const isolated = [];
    ctx.beginPath();
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (!Number.isFinite(row[column])) {
        if (runLength === 1) isolated.push(runStart);
        runLength = 0;
        open = false;
        continue;
      }
      if (open && index % step && index !== rows.length - 1) continue;
      const x = convert.x(row.time);
      const y = convert.y(row[column]);
      if (open) {
        ctx.lineTo(x, y);
      } else {
        ctx.moveTo(x, y);
        runStart = { x, y };
      }
      runLength++;
      open = true;
    }
    if (runLength === 1) isolated.push(runStart);
    ctx.lineWidth = lineWidth;
    ctx.strokeStyle = color;
    ctx.setLineDash(dashed ? [4, 5] : []);
    ctx.stroke();
    ctx.setLineDash([]);
    const radius = 2.75;
    ctx.beginPath();
    for (const point of isolated) {
      ctx.moveTo(point.x + radius, point.y);
      ctx.arc(point.x, point.y, radius, 0, 2 * Math.PI);
    }
    ctx.fillStyle = color;
    ctx.fill();
  }

  function showMessage(canvas, message) {
    const { ctx, width, height } = begin(canvas);
    ctx.fillStyle = tint.text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(message, width / 2, height / 2, Math.max(1, width - 28));
  }

  function boundsOf(points) {
    const first = points[0].time;
    const last = points.at(-1).time;
    return [first, last > first ? last : first + 1];
  }

  function series(canvas, data, options) {
    if (!data.points.length || !data.points.some((point) => Number.isFinite(point.value))) {
      showMessage(canvas, "该字段没有可绘制的数值");
      return;
    }
    const { ctx, width, height } = begin(canvas);
    const domain = boundsOf(data.points);
    const fit = data.fit || { center: 0, scale: 1 };
    const rows = data.points.map((point) => ({
      ...point,
      displayedRaw: Number.isFinite(point.raw) ? (point.raw - fit.center) / fit.scale : null
    }));
    const area = { x: 56, y: 15, width: Math.max(10, width - 77), height: Math.max(25, height - 64) };
    const graph = axes(ctx, area, domain, range(rows, ["value", "displayedRaw"]), { unit: options.unit });
    geometry.set(canvas, { area, domain });
    plotLine(ctx, rows, graph, "value", tint.processed, 2.2);
    if (rows.some((row) => row.imputed)) {
      plotLine(ctx, rows, graph, "displayedRaw", tint.observed, 1.8);
      ctx.fillStyle = tint.inserted;
      const step = Math.max(1, Math.ceil(rows.length / 380));
      let count = 0;
      for (const point of rows) {
        if (!point.imputed || !Number.isFinite(point.value)) continue;
        if (count++ % step) continue;
        ctx.beginPath();
        ctx.arc(graph.x(point.time), graph.y(point.value), 2.6, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    if (Number.isFinite(options.cursor)) {
      const x = graph.x(options.cursor);
      if (x >= area.x && x <= area.x + area.width) {
        ctx.beginPath();
        ctx.setLineDash([3, 5]);
        ctx.strokeStyle = tint.cursor;
        ctx.lineWidth = 1.2;
        ctx.moveTo(x, area.y);
        ctx.lineTo(x, area.y + area.height);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }

  function histogram(values, low, high) {
    const bins = Array(12).fill(0);
    for (const value of values) {
      const bin = Math.min(bins.length - 1, Math.floor((value - low) / (high - low) * bins.length));
      bins[Math.max(0, bin)]++;
    }
    return bins;
  }

  function distribution(canvas, data) {
    const raw = data.points.map((point) => point.raw).filter(Number.isFinite);
    const processed = data.points.map((point) => point.value).filter(Number.isFinite);
    if (!raw.length && !processed.length) {
      showMessage(canvas, "该字段没有可比较的分布");
      return;
    }
    const { ctx, width, height } = begin(canvas);
    const rawRange = range(data.points, ["raw"], 0);
    const valueRange = data.fit?.method && data.fit.method !== "none"
      ? range(data.points, ["value"], 0)
      : range(data.points, ["raw", "value"], 0);
    const beforeRange = data.fit?.method && data.fit.method !== "none" ? rawRange : valueRange;
    const before = histogram(raw, ...beforeRange);
    const after = histogram(processed, ...valueRange);
    const ceiling = Math.max(4, Math.ceil(Math.max(...before, ...after) / 4) * 4);
    const stacked = width < 520;
    const cellWidth = stacked ? width : width / 2;
    const cellHeight = stacked ? height / 2 : height;

    function panel(index, label, count, values, bins, color) {
      const left = stacked ? 0 : index * cellWidth;
      const top = stacked ? index * cellHeight : 0;
      const area = {
        x: left + 45,
        y: top + 27,
        width: Math.max(12, cellWidth - 65),
        height: Math.max(23, cellHeight - 53)
      };
      ctx.fillStyle = tint.text;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label + " · " + count + " 条", area.x, top + 10);
      const graph = axes(ctx, area, values, [0, ceiling], { bands: stacked ? 2 : 4 });
      const barWidth = area.width / bins.length;
      ctx.fillStyle = color;
      bins.forEach((value, item) => {
        const barY = graph.y(value);
        ctx.fillRect(area.x + item * barWidth + 1, barY, Math.max(1, barWidth - 2), graph.y(0) - barY);
      });
    }
    panel(0, "观测值", raw.length, beforeRange, before, tint.observed);
    panel(1, "处理值", processed.length, valueRange, after, tint.processed);
  }

  function decomposition(canvas, data, unit) {
    if (!data.points.some((point) => Number.isFinite(point.trend))) {
      showMessage(canvas, data.decompositionError || "设置周期点数后查看分解");
      return;
    }
    const { ctx, width, height } = begin(canvas);
    const domain = boundsOf(data.points);
    const panels = [
      ["趋势", "trend", tint.processed],
      ["季节项", "seasonal", tint.seasonal],
      ["残差", "residual", tint.residual]
    ];
    const panelHeight = (height - 48) / panels.length;
    panels.forEach(([label, column, color], index) => {
      const area = {
        x: 56, y: index * panelHeight + 20, width: Math.max(10, width - 77),
        height: Math.max(20, panelHeight - 26)
      };
      ctx.fillStyle = tint.text;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label, area.x, area.y - 11);
      const graph = axes(ctx, area, domain, range(data.points, [column]), { bands: 2, labels: index === 2, unit });
      plotLine(ctx, data.points, graph, column, color, 1.9);
    });
    geometry.set(canvas, { area: { x: 56, width: Math.max(10, width - 77) }, domain });
  }

  function envelope(canvas, values) {
    if (!values.length) return;
    const { ctx, width, height } = begin(canvas);
    let maximum = 0.01;
    for (const value of values) maximum = Math.max(maximum, value);
    const barWidth = width / values.length;
    const center = height / 2;
    ctx.strokeStyle = tint.grid;
    ctx.beginPath();
    ctx.moveTo(0, center);
    ctx.lineTo(width, center);
    ctx.stroke();
    ctx.fillStyle = tint.processed;
    for (let index = 0; index < values.length; index++) {
      const magnitude = Math.max(0.8, values[index] / maximum * (center - 4));
      ctx.fillRect(index * barWidth, center - magnitude, Math.max(0.7, barWidth - 1), magnitude * 2);
    }
  }

  function timeAtPointer(canvas, clientX) {
    const info = geometry.get(canvas);
    if (!info) return null;
    const position = (clientX - canvas.getBoundingClientRect().left - info.area.x) / info.area.width;
    if (position < 0 || position > 1) return null;
    const [start, end] = info.domain;
    return start + position * (end - start);
  }

  globalThis.DataBeautyCharts = { number, series, distribution, decomposition, envelope, timeAtPointer };
})();
