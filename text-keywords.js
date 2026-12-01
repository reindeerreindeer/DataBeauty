(function exposeTextKeywords(root) {
  "use strict";

  const defaults = {
    stopwordPreset: "mixed", customStopwords: "", protectedKeywords: "", applyStopwordsToModel: false,
    keywordMinLength: 2, keywordMinFrequency: 1, keywordLimit: 50, keywordExcludeNumbers: true,
  };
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

  function create(settings, wordSegments) {
    const { stopwordPreset, keywordMinLength, keywordMinFrequency, keywordLimit } = settings;
    if (!Object.hasOwn(presets, stopwordPreset)) throw new Error("请选择有效的停用词预设。");
    if (![keywordMinLength, keywordMinFrequency, keywordLimit].every(value => Number.isSafeInteger(value) && value >= 1) ||
        keywordLimit > 100) throw new Error("最短词长、最低词频和词云词数须为正整数，词云最多 100 项。");
    const custom = new Set(splitList(settings.customStopwords));
    const protectedTerms = new Set(splitList(settings.protectedKeywords));
    const stops = [
      ...(["mixed", "zh"].includes(stopwordPreset) ? chinese : []),
      ...(["mixed", "en"].includes(stopwordPreset) ? english : []), ...custom,
    ];
    const stopRules = wordRules(stops, wordSegments);
    const protectedRules = wordRules(protectedTerms, wordSegments);
    const frequencies = new Map();
    const excluded = new Map();
    let records = 0;
    let stopTokens = 0, shortTokens = 0, numberTokens = 0;
    let scannedTokens = 0;

    function scan(text, keep, remove) {
      const spans = Array.from(wordSegments(text));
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
          keep(allowed.label, allowed.keys.length, true);
          i += allowed.keys.length;
          continue;
        }
        const stop = match(stopRules, keys, joined, i, marked);
        if (stop) {
          remove(stop.label, stop.keys.length, spans[i].index, endOf(spans[i + stop.keys.length - 1]));
          i += stop.keys.length;
        } else {
          keep(keys[i], 1, false);
          i++;
        }
      }
      return spans.length;
    }

    function add(text) {
      records++;
      const present = new Set();
      const content = String(text ?? "").replace(/\[(?:EMAIL|MOBILE|URL)\]/giu, "\n");
      scannedTokens += scan(content, (key, count, protectedTerm) => {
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
        if (!present.has(key)) term.documents++;
        present.add(key);
      }, (key, count) => {
        stopTokens += count;
        increment(excluded, key);
      });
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
      const ranked = [...frequencies.values()].sort(byFrequency);
      const accepted = ranked.filter(item => item.protectedTerm || item.count >= keywordMinFrequency);
      return {
        records, scannedTokens, stopTokens, shortTokens, numberTokens, belowFrequency: ranked.length - accepted.length,
        preset: presets[stopwordPreset], customCount: custom.size, protectedCount: protectedTerms.size,
        terms: accepted.map(({ token, count, documents }) => ({ token, count, documents })),
        excluded: [...excluded].map(([token, count]) => ({ token, count })).sort(byFrequency),
      };
    }

    return { add, filterModel, summary };
  }

  function drawCloud(canvas, terms) {
    const width = canvas.width = 1200;
    const height = canvas.height = 640;
    const g = canvas.getContext("2d");
    if (!g || !terms.length) return [];
    const palette = ["#183b59", "#2a5495", "#406e79", "#49658c", "#386389"];
    const top = Math.log1p(terms[0].count);
    const bottom = Math.log1p(terms.at(-1).count);
    const ranked = terms.slice(0, 100);
    const grid = [];
    for (let y = 28; y <= height - 28; y += 12) {
      for (let x = 30; x <= width - 30; x += 12) {
        grid.push({ x, y, d: ((x - width / 2) / 1.65) ** 2 + (y - height / 2) ** 2 });
      }
    }
    grid.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
    const font = (size) => '700 ' + size + 'px "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif';
    g.textAlign = "center";
    g.textBaseline = "middle";
    let drawn = [];

    for (const scale of [1, 0.86, 0.72, 0.6]) {
      const layout = [];
      for (const { token, count, documents } of ranked) {
        const weight = top === bottom ? 0.34 : (Math.log1p(count) - bottom) / (top - bottom);
        let size = Math.round((26 + 60 * weight ** 0.8) * scale);
        g.font = font(size);
        const measure = g.measureText(token);
        if (measure.width > width - 72) size = Math.max(11, Math.floor(size * (width - 72) / measure.width));
        g.font = font(size);
        const metrics = g.measureText(token);
        const halfWidth = Math.max(metrics.width / 2, metrics.actualBoundingBoxLeft ?? 0, metrics.actualBoundingBoxRight ?? 0) + 7;
        const halfHeight = Math.max(size * 0.575, metrics.actualBoundingBoxAscent ?? 0, metrics.actualBoundingBoxDescent ?? 0) + 4;
        const spot = grid.find(({ x, y }) =>
          x - halfWidth >= 22 && x + halfWidth <= width - 22 && y - halfHeight >= 22 && y + halfHeight <= height - 22 &&
          layout.every(other => Math.abs(x - other.x) >= halfWidth + other.halfWidth ||
            Math.abs(y - other.y) >= halfHeight + other.halfHeight));
        if (spot) layout.push({
          x: spot.x, y: spot.y, halfWidth, halfHeight, size, token, count, documents,
        });
      }
      if (layout.length >= drawn.length) drawn = layout;
      if (drawn.length === ranked.length) break;
    }
    g.fillStyle = "#f8fbff";
    g.fillRect(0, 0, width, height);
    for (const [index, term] of drawn.entries()) {
      g.font = font(term.size);
      g.fillStyle = palette[index % palette.length];
      g.fillText(term.token, term.x, term.y);
    }
    return drawn;
  }

  const api = { defaults, presets, create, drawCloud };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DataBeautyTextKeywords = api;
})(globalThis);
