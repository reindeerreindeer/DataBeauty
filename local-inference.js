(function (root) {
  "use strict";

  const commonJS = typeof module === "object" && module.exports;
  const location = root.document?.currentScript?.src || root.document?.baseURI;
  const ids = { sentiment: "db-review-mlp-v1", denoise: "db-patch-denoise-v1" };
  const pending = new Map();
  const labels = ["正向", "中性", "负向"];
  const tokenLimit = 256;

  function checkWeights(condition) {
    if (!condition) throw new Error("模型权重结构不完整，请重新运行以加载权重。");
  }

  function finiteVector(values, length) {
    return Array.isArray(values) && values.length === length && values.every(Number.isFinite);
  }

  function reviewModel(weights) {
    const { vocabulary, informative, hidden, embedding, bias, output, outputBias } = weights;
    checkWeights(weights.architecture === "ngram-tanh-softmax" && Array.isArray(vocabulary) &&
      vocabulary.length > 0 && Number.isInteger(hidden) && hidden > 0 && finiteVector(bias, hidden) &&
      Array.isArray(output) && output.length === 3 && output.every(row => finiteVector(row, hidden)) &&
      finiteVector(outputBias, 3) && Array.isArray(informative) && embedding?.scale > 0 &&
      Number.isFinite(embedding.scale) && typeof embedding.data === "string");
    const packed = Int8Array.from(root.atob(embedding.data), character => character.charCodeAt(0));
    checkWeights(packed.length === vocabulary.length * hidden);
    const indices = new Map(vocabulary.map((feature, index) => [feature, index]));
    const discriminative = new Set(informative);

    function classify(value) {
      const normalized = String(value).normalize("NFKC").toLowerCase().replace(/[‘’]/gu, "'")
        .replace(/\[(?:email|mobile|url)\]/gu, " ");
      const tokens = [];
      let truncated = false;
      for (const [part] of normalized.matchAll(/[a-z]+(?:'[a-z]+)?|[\u3400-\u9fff]|[0-9]+/gu)) {
        if (tokens.length === tokenLimit) { truncated = true; break; }
        tokens.push(/^[0-9]/u.test(part) ? "#" : part);
      }
      const active = new Set();
      let known = 0;
      let supported = false;
      for (let start = 0; start < tokens.length; start++) {
        let feature = "";
        for (let end = start; end < Math.min(start + 3, tokens.length); end++) {
          feature += (end === start ? "" : " ") + tokens[end];
          const index = indices.get(feature);
          if (index === undefined) continue;
          active.add(index);
          if (end === start) known++;
          if (discriminative.has(index)) supported = true;
        }
      }
      const coverage = tokens.length ? known / tokens.length : 0;
      if (!active.size) return { label: "证据不足", score: null, scores: null, coverage, truncated, reason: "词表未覆盖输入" };

      const pooled = new Float64Array(hidden);
      for (const index of active) {
        for (let unit = 0; unit < hidden; unit++) pooled[unit] += packed[index * hidden + unit];
      }
      const scale = embedding.scale / Math.sqrt(active.size);
      for (let unit = 0; unit < hidden; unit++) pooled[unit] = Math.tanh(pooled[unit] * scale + bias[unit]);
      const logits = output.map((row, index) => row.reduce((sum, weight, unit) => sum + weight * pooled[unit], outputBias[index]));
      const maximum = Math.max(...logits);
      const exp = logits.map(logit => Math.exp(logit - maximum));
      const sum = exp.reduce((total, item) => total + item, 0);
      const scores = exp.map(item => item / sum);
      const winner = logits.indexOf(maximum);
      const score = scores[winner];
      let reason = "";
      if (coverage < 0.25) reason = "已知词元覆盖率低于 25%";
      else if (!supported) reason = "缺少训练中能区分类别的片段";
      else if (score < 0.65) reason = "最高分低于 0.65";
      return { label: reason ? "证据不足" : labels[winner], score, scores, coverage, truncated, reason };
    }
    return { id: weights.id, classify };
  }

  function patchModel(weights) {
    const { slope, bias, readout } = weights;
    checkWeights(weights.architecture === "shared-difference-relu" && Array.isArray(slope) && slope.length > 0 &&
      finiteVector(slope, slope.length) && finiteVector(bias, slope.length) && finiteVector(readout, slope.length));
    // The network takes signed 8-bit channel differences. Evaluating all 511 possible inputs
    // once gives exactly the same activations as evaluating every neighbour separately.
    const response = new Float64Array(511);
    for (let difference = -255; difference <= 255; difference++) {
      let predicted = 0;
      for (let unit = 0; unit < slope.length; unit++) {
        const activation = Math.max(0, slope[unit] * Math.abs(difference) / 255 + bias[unit]) - Math.max(0, bias[unit]);
        predicted += activation * readout[unit];
      }
      response[difference + 255] = Math.sign(difference) * predicted * 255 / 8;
    }

    function enhance(input, width, height) {
      if (input.length !== width * height * 4) throw new Error("输入像素与图像尺寸不一致。");
      const pixels = new Uint8ClampedArray(input);
      let changedPixels = 0, visiblePixels = 0, absoluteDelta = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = (y * width + x) * 4;
          if (!input[index + 3]) continue;
          visiblePixels++;
          const red = input[index], green = input[index + 1], blue = input[index + 2];
          let r = red, g = green, b = blue;
          for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
            for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
              const neighbor = (ny * width + nx) * 4;
              const alpha = input[neighbor + 3] / 255;
              if (!alpha || neighbor === index) continue;
              r += alpha * response[input[neighbor] - red + 255];
              g += alpha * response[input[neighbor + 1] - green + 255];
              b += alpha * response[input[neighbor + 2] - blue + 255];
            }
          }
          pixels[index] = r; pixels[index + 1] = g; pixels[index + 2] = b;
          const distance = Math.abs(pixels[index] - red) + Math.abs(pixels[index + 1] - green) + Math.abs(pixels[index + 2] - blue);
          if (distance) changedPixels++;
          absoluteDelta += distance;
        }
      }
      return { pixels, changedPixels, visiblePixels, meanAbsoluteDelta: visiblePixels ? absoluteDelta / (visiblePixels * 3) : null };
    }
    return { id: weights.id, enhance };
  }

  async function loadWeights(kind) {
    const path = "./models/" + ids[kind] + ".js";
    let weights;
    if (commonJS) weights = require(path);
    else {
      if (!root.DataBeautyModelWeights?.[kind]) {
        await new Promise((resolve, reject) => {
          const script = root.document.createElement("script");
          script.src = new URL(path, location).href;
          script.onload = () => { script.remove(); resolve(); };
          script.onerror = () => { script.remove(); reject(new Error("未能加载本站模型权重。请检查网络或本地 models 文件夹，然后重新运行。")); };
          root.document.head.append(script);
        });
      }
      weights = root.DataBeautyModelWeights?.[kind];
    }
    checkWeights(weights?.id === ids[kind]);
    return kind === "sentiment" ? reviewModel(weights) : patchModel(weights);
  }

  function load(kind) {
    if (!Object.hasOwn(ids, kind)) return Promise.reject(new Error("模型类型无法识别。"));
    if (!pending.has(kind)) {
      pending.set(kind, loadWeights(kind).catch(error => {
        pending.delete(kind);
        if (root.DataBeautyModelWeights) delete root.DataBeautyModelWeights[kind];
        throw error;
      }));
    }
    return pending.get(kind);
  }
  const api = { load };
  if (commonJS) module.exports = api;
  else root.DataBeautyLocalInference = api;
})(globalThis);
