(function exposeTextKeywords(root) {
  "use strict";

  const defaults = {
    stopwordPreset: "mixed", customStopwords: "", protectedKeywords: "", applyStopwordsToModel: false,
    keywordMinLength: 2, keywordMinFrequency: 1, keywordLimit: 50, keywordExcludeNumbers: true,
    keywordWeight: "count", keywordMinDocuments: 1, keywordAliases: "", cloudShape: "wide", cloudBackground: "white",
  };
  const weights = { count: "出现次数", documents: "覆盖记录数", tfidf: "TF-IDF 总权重" };
  const score = ({ count, documents }, mode, records) => mode === "documents" ? documents :
    mode === "tfidf" ? count * (1 + Math.log((1 + records) / (1 + documents))) : count;
  const presets = { mixed: "中英文常用词", zh: "中文常用词", en: "英文常用词", none: "仅自定义词表" };
  const chinese = (
    "的 地 得 了 着 过 是 有 无 在 把 被 让 向 往 给 从 到 对 于 与 和 及 或 而 并 但 则 若 如 就 都 也 又 " +
    "还 再 已 已经 将 将要 正 正在 才 仍 仍然 只 仅 仅仅 能 会 可 可以 应 当 应该 应当 必须 需要 得以 没 没有 并没有 有些 还有 到了 " +
    "我 我们 你 你们 您 他 他们 她 她们 它 它们 自己 本人 大家 有人 任何 其他 其它 别人 各自 " +
    "这 这是 这个 这些 这里 这儿 这样 这般 这类 这种 那 那是 那个 那些 那里 那儿 那样 那类 那种 " +
    "其 其中 此 此处 此时 彼 各 每 某 任 该 本 所 所谓 所有 所有的 一些 一点 一个 一种 一次 一般 一样 " +
    "啊 呀 吗 吧 呢 哦 嗯 哈 啦 嘛 呃 哎 喔 哟 啊呀 欸 耶 呀呀 哈哈 " +
    "并且 而且 以及 及其 或者 还是 便是 即 即是 即使 即便 虽 虽然 但是 但却 然而 不过 尽管 既然 倘若 如果 假如 要是 除非 " +
    "因为 由于 所以 因此 因而 故 故而 从而 以致 以至 于是 那么 这么 那样的话 否则 不然 同时 此外 另外 反之 相反 " +
    "为了 作为 按照 根据 依据 关于 对于 至于 关于此 从中 之中 以内 以外 以上 以下 之间 之前 之后 以来 至今 迄今 " +
    "何时 何处 怎么 怎样 如何 什么 为什么 哪 哪儿 哪里 哪些 何种 多少 几 多么 之一 之类 等 等等 等等之类 是否 是不是 无论 不论 " +
    "首先 其次 然后 接着 随后 最后 总之 总的来说 大体上 比如 例如 譬如 也就是说 换句话说 一方面 另一方面 " +
    "非常 十分 相当 比较 特别 尤其 极其 更 更加 最 很 太 挺 略 微微 几乎 大约 约 大致 大概 可能 或许 也许 " +
    "其实 实际上 显然 似乎 往往 常常 通常 经常 有时 一直 始终 逐渐 慢慢 不断 完全 直接 单独 同样 基本上 确实 " +
    "的話 這 這個 這樣 這些 那些 因為 所以 對於 以及 並且 而且 與 著 較 還 為 讓 這裡 他們 經常 怎樣 應該 可以 稱為 沒 沒有 並沒有 還有 無論"
  ).split(/\s+/u);
  const english = (
    "a an the i me my mine myself we us our ours ourselves you your yours yourself yourselves " +
    "he him his himself she her hers herself it its itself they them their theirs themselves " +
    "this that these those who whom whose what which where when why how here there anyone anybody someone somebody " +
    "everyone everybody nobody noone anything something everything nothing each every both either neither one ones " +
    "am is are was were be being been do does did done doing have has had having may might must shall should can could will would " +
    "and or but so nor yet because since for if unless while although though whereas whether as than then also " +
    "of in into on onto to at by from with about above below before after during between among under over upon within without " +
    "through across toward towards against around along throughout outside inside per up down out off away back next " +
    "all any some none much many more most less least few fewer enough such only other another others same own " +
    "not no yes very quite rather too just even still already often always usually sometimes never really virtually " +
    "however therefore thus hence moreover furthermore nevertheless instead otherwise indeed perhaps maybe almost merely " +
    "namely especially simply largely together hereby therein thereof thereby herein " +
    "i'm i've i'd i'll you're you've you'd you'll he's he's she's it's we're we've we'd we'll they're they've they'd they'll " +
    "that's what's where's who's let's isn't aren't wasn't weren't don't doesn't didn't haven't hasn't hadn't can't cannot " +
    "couldn't won't wouldn't shouldn't mustn't mightn't ain’t etc vs e.g. i.e."
  ).split(/\s+/u);

  const normalized = (value) => String(value ?? "").normalize("NFKC").replace(/’/gu, "'").toLowerCase().trim();
  const splitList = (value) => String(value ?? "").split(/[\r\n,，;；、]+/u).map(normalized).filter(Boolean);
  const wordLength = (word) => Array.from(word).filter(character => /[\p{L}\p{N}]/u.test(character)).length;
  const phraseGap = /^[^\S\r\n\u2028\u2029]*$/u;
  const byFrequency = (a, b) => b.count - a.count || (a.token < b.token ? -1 : a.token > b.token ? 1 : 0);
  const increment = (map, key, count = 1) => map.set(key, (map.get(key) ?? 0) + count);

  function wordRules(items, wordSegments) {
    const groups = new Map();
    for (const label of new Set(items)) {
      const keys = Array.from(wordSegments(label), ({ segment }) => normalized(segment));
      if (!keys.length) continue;
      const first = keys[0];
      if (!groups.has(first)) groups.set(first, []);
      groups.get(first).push({ label, keys });
    }
    for (const choices of groups.values()) choices.sort((a, b) => b.keys.length - a.keys.length);
    return groups;
  }

  function match(groups, keys, joined, start, marked) {
    return groups.get(keys[start])?.find(entry => entry.keys.length <= keys.length - start &&
      entry.keys.every((key, offset) => key === keys[start + offset] &&
        (!offset || joined[start + offset]) && !marked?.[start + offset]));
  }

  function parseAliases(source) {
    const aliases = new Map();
    for (const [i, line] of String(source ?? "").split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      const [label, values, ...more] = normalized(line).split("=").map(s => s.trim());
      const terms = values?.split(/[|、,，]/).map(normalized).filter(Boolean);
      if (more.length || !terms?.length || !label || !wordLength(label)) {
        throw new Error("同义词第 " + (i + 1) + " 行格式有误，请按「标准词=写法一|写法二」填写。");
      }
      for (const token of [label, ...terms]) {
        if (aliases.has(token) && aliases.get(token) !== label) throw new Error("同义词「" + token + "」对应多个标准词，请只保留一组。");
        aliases.set(token, label);
      }
    }
    return aliases;
  }

  // Explicit Chinese phrases may span a different set of Intl.Segmenter boundaries in context.
  function phraseSegmenter(items, fallback) {
    const trie = new Map();
    for (const term of items) {
      if (!/^\p{Script=Han}{2,80}$/u.test(term)) continue;
      let node = trie;
      for (let i = 0; i < term.length; i++) {
        if (!node.has(term[i])) node.set(term[i], new Map());
        node = node.get(term[i]);
      }
      node.end = true;
    }
    if (!trie.size) return fallback;
    return function* (text) {
      function* rest(start, end) {
        for (const part of fallback(text.slice(start, end))) yield { segment: part.segment, index: start + part.index };
      }
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        let node = trie, last = i;
        for (let j = i; j < text.length && (node = node.get(text[j])); j++) if (node.end) last = j + 1;
        if (last === i) continue;
        if (start < i) yield* rest(start, i);
        yield { segment: text.slice(i, last), index: i };
        start = last;
        i = last - 1;
      }
      if (start < text.length) yield* rest(start, text.length);
    };
  }

  function create(settings, wordSegments) {
    const { stopwordPreset, keywordMinLength, keywordMinFrequency, keywordLimit } = settings;
    const { keywordWeight = "count", keywordMinDocuments = 1 } = settings;
    if (!Object.hasOwn(weights, keywordWeight) || !Number.isSafeInteger(keywordMinDocuments) || keywordMinDocuments < 1) {
      throw new Error("请选择词云权重，最低覆盖记录数需为正整数。");
    }
    if (!Object.hasOwn(presets, stopwordPreset)) throw new Error("请选择有效的停用词预设。");
    if (![keywordMinLength, keywordMinFrequency, keywordLimit].every(value => Number.isSafeInteger(value) && value >= 1) ||
        keywordLimit > 100) throw new Error("最短词长、最低词频和词云词数须为正整数，词云最多 100 项。");
    const custom = new Set(splitList(settings.customStopwords));
    const protectedTerms = new Set(splitList(settings.protectedKeywords));
    const aliases = parseAliases(settings.keywordAliases);
    const stops = [
      ...(["mixed", "zh"].includes(stopwordPreset) ? chinese : []),
      ...(["mixed", "en"].includes(stopwordPreset) ? english : []), ...custom,
    ];
    const segment = phraseSegmenter(protectedTerms, phraseSegmenter([...aliases.keys(), ...custom], wordSegments));
    const stopRules = wordRules(stops, segment);
    const protectedRules = wordRules(protectedTerms, segment);
    const aliasRules = wordRules(aliases.keys(), segment);
    const examples = new Map();
    let combined = 0;
    const frequencies = new Map();
    const excluded = new Map();
    let records = 0;
    let stopTokens = 0, shortTokens = 0, numberTokens = 0;
    let scannedTokens = 0;

    function scan(text, keep, remove, useAliases = false) {
      const spans = Array.from(segment(text));
      const keys = spans.map(({ segment }) => normalized(segment));
      const endOf = ({ index, segment }) => index + segment.length;
      const joined = spans.map(({ index }, i) => !i || phraseGap.test(text.slice(endOf(spans[i - 1]), index)));
      const protectedPositions = new Map();
      const marked = protectedRules.size ? new Uint8Array(keys.length) : null;
      if (marked) {
        for (let i = 0; i < keys.length; i++) {
          const entry = match(protectedRules, keys, joined, i);
          if (!entry) continue;
          protectedPositions.set(i, entry);
          marked.fill(1, i, i + entry.keys.length);
          i += entry.keys.length - 1;
        }
      }
      for (let i = 0; i < keys.length;) {
        const allowed = protectedPositions.get(i);
        if (allowed) {
          keep(allowed.label, allowed.keys.length, true, spans[i].index, endOf(spans[i + allowed.keys.length - 1]));
          i += allowed.keys.length;
          continue;
        }
        const alias = useAliases && match(aliasRules, keys, joined, i, marked);
        if (alias && !custom.has(alias.label)) {
          const label = aliases.get(alias.label);
          if (label !== alias.label) combined++;
          if (custom.has(label) && !protectedTerms.has(label)) remove(label, alias.keys.length);
          else keep(label, alias.keys.length, protectedTerms.has(label), spans[i].index, endOf(spans[i + alias.keys.length - 1]));
          i += alias.keys.length;
          continue;
        }
        const stop = match(stopRules, keys, joined, i, marked);
        if (stop) {
          remove(stop.label, stop.keys.length, spans[i].index, endOf(spans[i + stop.keys.length - 1]));
          i += stop.keys.length;
        } else {
          keep(keys[i], 1, false, spans[i].index, endOf(spans[i]));
          i++;
        }
      }
      return spans.length;
    }

    function add(text) {
      records++;
      const present = new Set();
      // Keep UTF-16 offsets aligned with the redacted excerpts, including for aliases.
      const content = String(text ?? "").replace(/\[(?:EMAIL|MOBILE|URL)\]/giu, match => "\n".repeat(match.length));
      scannedTokens += scan(content, (key, count, protectedTerm, start, end) => {
        if (!protectedTerm && settings.keywordExcludeNumbers && !/\p{L}/u.test(key)) {
          numberTokens += count;
          return;
        }
        if (!protectedTerm && wordLength(key) < keywordMinLength) {
          shortTokens += count;
          return;
        }
        if (!frequencies.has(key)) frequencies.set(key, { token: key, count: 0, documents: 0, protectedTerm });
        const term = frequencies.get(key);
        term.count++;
        term.protectedTerm ||= protectedTerm;
        if (!present.has(key)) {
          term.documents++;
          if (!examples.has(key)) examples.set(key, []);
          if (term.documents <= 3) examples.get(key).push([records - 1, start, end]);
        }
        present.add(key);
      }, (key, count) => {
        stopTokens += count;
        increment(excluded, key);
      }, true);
    }

    function filterModel(text) {
      const parts = [];
      let cursor = 0;
      let removed = 0;
      scan(text, () => {}, (_key, count, start, end) => {
        parts.push(text.slice(cursor, start));
        removed += count;
        cursor = end;
      });
      if (!removed) return { text, removed };
      parts.push(text.slice(cursor));
      return { text: parts.join(" "), removed };
    }

    function summary() {
      const ranked = [...frequencies.values()].sort((a, b) =>
        score(b, keywordWeight, records) - score(a, keywordWeight, records) || byFrequency(a, b));
      const accepted = ranked.filter(item => item.protectedTerm ||
        item.count >= keywordMinFrequency && item.documents >= keywordMinDocuments);
      return {
        weight: keywordWeight, combined, examples: new Map(accepted.slice(0, keywordLimit).map(item => [item.token, examples.get(item.token)])),
        records, scannedTokens, stopTokens, shortTokens, numberTokens, belowFrequency: ranked.length - accepted.length,
        preset: presets[stopwordPreset], customCount: custom.size, protectedCount: protectedTerms.size,
        terms: accepted.map(({ token, count, documents }) => ({ token, count, documents })),
        excluded: [...excluded].map(([token, count]) => ({ token, count })).sort(byFrequency),
      };
    }

    return { add, filterModel, summary, segment: phraseSegmenter(protectedTerms, wordSegments) };
  }

  const fontFamily = '"Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif';
  const palette = ["#0e3579", "#1464be", "#087896", "#315b97", "#1b80c4", "#2b4785", "#006993"];
  const frame = options => ({ width: 2400, height: options.cloudShape === "square" ? 2400 : 1440 });

  function drawCloud(canvas, terms, options = {}) {
    const { width, height } = frame(options);
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");
    if (!g || !terms.length) return [];
    const ranked = terms.slice(0, 100);
    const sizes = ranked.map(term => Math.log1p(score(term, options.keywordWeight, options.records)));
    const top = Math.max(...sizes), bottom = Math.min(...sizes);
    const font = size => "700 " + size + "px " + fontFamily;
    g.textAlign = "center";
    g.textBaseline = "alphabetic";
    g.font = font(100);
    const candidates = ranked.map((term, i) => {
      const emphasis = top === bottom ? .42 : (sizes[i] - bottom) / (top - bottom);
      const factor = 1 + 2.15 * Math.pow(emphasis, .82);
      return { term, factor, aspect: Math.max(.4, g.measureText(term.token).width / 100) };
    });
    // Estimate the space needed before placement. Refit the whole cloud if the tail does not fit.
    const area = candidates.reduce((total, item) => total + item.aspect * item.factor ** 2, 0);
    const base = Math.sqrt(width * height * .65 / area);
    const margin = 38, step = 13;
    const spots = [];
    for (let y = 0; y <= height / 2; y += step) for (let x = 0; x <= width / 2; x += step) {
      const d = (x / width) ** 2 + (y / height) ** 2;
      for (const sx of x ? [-1, 1] : [0]) for (const sy of y ? [-1, 1] : [0]) {
        spots.push({ x: width / 2 + sx * x, y: height / 2 + sy * y, d });
      }
    }
    spots.sort((a, b) => a.d - b.d);
    let drawn = [];
    for (const scale of [1, .91, .82, .73, .64, .54]) {
      const layout = [];
      let startAt = 0;
      for (const [index, { term, factor, aspect }] of candidates.entries()) {
        const ideal = Math.min(390, base * factor, (width - margin * 3) / aspect);
        const size = Math.max(32, Math.round(ideal * scale));
        g.font = font(size);
        const m = g.measureText(term.token);
        const ascent = m.actualBoundingBoxAscent ?? size * .85;
        const descent = m.actualBoundingBoxDescent ?? size * .2;
        const halfWidth = Math.ceil(Math.max(m.width / 2, m.actualBoundingBoxLeft || 0, m.actualBoundingBoxRight || 0)) + 12;
        const halfHeight = Math.ceil(Math.max(size * .72, ascent + descent) / 2) + 12;
        if (halfWidth * 2 > width - margin * 2) continue;
        let spot;
        for (let k = startAt; k < spots.length; k++) {
          const pt = spots[k];
          if (pt.x - halfWidth < margin || pt.x + halfWidth > width - margin ||
              pt.y - halfHeight < margin || pt.y + halfHeight > height - margin) continue;
          if (layout.some(o => Math.abs(pt.x - o.x) < halfWidth + o.halfWidth &&
            Math.abs(pt.y - o.y) < halfHeight + o.halfHeight)) continue;
          spot = pt;
          break;
        }
        if (!spot) continue;
        layout.push({ ...term, x: spot.x, y: spot.y, baseline: spot.y + (ascent - descent) / 2,
          halfWidth, halfHeight, size, color: palette[index % palette.length] });
        // A point already inside an occupied rectangle can never host a later word.
        while (startAt < spots.length && layout.some(o => Math.abs(spots[startAt].x - o.x) < o.halfWidth &&
          Math.abs(spots[startAt].y - o.y) < o.halfHeight)) startAt++;
      }
      if (layout.length > drawn.length) drawn = layout;
      if (drawn.length === ranked.length) break;
    }
    if (options.cloudBackground !== "transparent") {
      g.fillStyle = "#fff";
      g.fillRect(0, 0, width, height);
    }
    for (const term of drawn) {
      g.font = font(term.size);
      g.fillStyle = term.color;
      g.fillText(term.token, term.x, term.baseline);
    }
    return drawn;
  }

  function cloudSvg(terms, options) {
    const { width, height } = frame(options);
    const escape = text => String(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").replace(/&/g, "&amp;")
      .replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '" viewBox="0 0 ' + width + ' ' + height + '" text-anchor="middle" font-family="' + escape(fontFamily) + '" font-weight="700">' +
      (options.cloudBackground === "transparent" ? "" : '<rect width="100%" height="100%" fill="#fff"/>') +
      terms.map(t => '<text x="' + t.x + '" y="' + t.baseline + '" fill="' + t.color + '" font-size="' + t.size +
        '" textLength="' + (t.halfWidth * 2 - 24) + '" lengthAdjust="spacingAndGlyphs">' + escape(t.token) + '</text>').join("") + '</svg>';
  }

  const api = { defaults, presets, weights, score, create, drawCloud, cloudSvg, splitList };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DataBeautyTextKeywords = api;
})(globalThis);
