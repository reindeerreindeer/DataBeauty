(function exposeTextSentiment(root) {
  "use strict";

  const labels = Object.freeze({ positive: "正向", neutral: "中性", negative: "负向", mixed: "混合", unknown: "证据不足" });
  const dictionary = [
    [0, [
      "一般|中性|没有明显问题|没有明显的问题|没有问题|无明显问题|无异常|没有异常|未见异常|未发现异常|未检测到异常|无故障",
      "显示正常|运行正常|工作正常|状态正常|一切正常|基本正常|恢复正常|保持稳定|符合预期|达到预期|中规中矩|总体一般|整体一般|表现一般|评价一般|感觉一般|体验一般|觉得一般|评价中性",
      "neither good nor bad|neither positive nor negative|not good or bad|no major issues|no obvious issues|no issues observed|no problems detected",
      "works as expected|as expected|operating normally|functioning normally|about average|so-so|normal distribution|fast fourier transform",
    ]],
    [1, [
      "好|很好|好用|好评|优秀|出色|推荐|值得推荐|满意|喜欢|愉快|成功|方便|便捷|快速|流畅|稳定|可靠|清晰|讲解清楚|指示清楚|优质|顺利|优点|及时|漂亮",
      "改善|有帮助|有用|容易找到|好找|友好|清楚明了|易读|看得清|听得清|可以读懂|主动提示|体验不错|效果不错|还不错|不错",
      "great|excellent|happy|love|good|helpful|wonderful|fast|reliable|recommended|improved|pleasant|impressive|satisfying|satisfied",
      "easy to find|easy to use|responded well|works well|are clear|is clear|clear instructions|legible|well organized|well-organized",
    ]],
    [-1, [
      "差|很差|差劲|不好用|不好|糟糕|失望|失败|错误|讨厌|损坏|破损|投诉|缺点|缓慢|卡顿|模糊|延迟|昂贵|不满|不满意|风险|退货",
      "卡住|看不清|听不清|找不到|过时|混乱|刺眼|不方便|不顺畅|走错|掉线|死机|闪退|等候太久|排队太久|等待时间过长|字太小",
      "缺少字幕|没有字幕|没有对应的简体字幕|没有对应的字幕|不合格|超出阈值|有问题|故障|烦人|不符合预期|未达到预期|没有达到预期|不正常",
      "bad|terrible|broken|slow|disappointing|awful|poor|failure|worse|outdated|missing|confusing|disappointed|frustrating|unreliable|unhappy|dissatisfied",
      "hard to find|hard to use|too quiet|too loud|too small|a little small|needs captions|no captions|too expensive|doesn't work|does not work|not as expected",
    ]],
  ];
  const latin = "[\\p{Script=Latin}\\p{N}_]";
  const wordSpace = "[^\\S\\r\\n]+";
  const escapePattern = (value) => value.replace(/[.*+?^{}$()|[\]\\]/gu, "\\$&");

  function phrasePattern(phrase) {
    const literal = escapePattern(phrase).replace(/ /gu, wordSpace);
    if (/^[a-z]/u.test(phrase)) return "(?<!" + latin + ")" + literal + "(?!" + latin + ")";
    if (phrase.length === 1 || phrase === "一般" || phrase === "中性") {
      return "(?<![\\p{L}\\p{N}_])" + literal + "(?![\\p{L}\\p{N}_])";
    }
    return literal;
  }

  const weightByPhrase = new Map(dictionary.flatMap(([weight, groups]) => groups.join("|").split("|").map(phrase => [phrase, weight])));
  const matchedPhrases = new RegExp([...weightByPhrase.keys()].sort((a, b) => b.length - a.length).map(phrasePattern).join("|"), "gu");
  const chineseNegation = /(?:并不是|并没有|并非|并不|不是|没有|不能|未能|难以|不|无|没|未)(?:[^\S\r\n]*(?:非常|特别|十分|相当|那么|足够|完全|明显|怎么|太|很|算|够))*[^\S\r\n]*$/u;
  const englishNegation = /\b(?:not|never|no|hardly|barely|scarcely|cannot|[a-z]+n't)(?:[^\S\r\n]+(?:really|very|quite|particularly|highly|exactly|completely|entirely|that|too|so|as|at all))*[^\S\r\n]+$/u;
  const factualCues = [
    ["时刻或日程", /(?<![\p{N}:])(?:[01]?\d|2[0-3]):[0-5]\d(?![\p{N}:])|(?:周[一二三四五六日]|星期[一二三四五六日天])[^。！？；，\r\n]{0,16}(?:开放|开始|结束|闭馆|开会)|(?:[零〇一二两三四五六七八九十\d]{1,3}点(?:半)?)[^。！？；，\r\n]{0,8}(?:开放|开始|开会|结束|闭馆|出发)/u],
    ["位置记录", /(?:位于|位於|设在|设置在|迁至|移至|换到|保存在|存放于)\s*[\p{L}\p{N}][\p{L}\p{N}\s-]{0,9}|\blocated\s+(?:at|in|on|near)\s+\p{L}[\p{L}\s-]{0,24}/u],
    ["数量或测量", /(?:\d+(?:[.,]\d+)?|[零〇一二两三四五六七八九十百千万]+)\s*(?:分钟|秒钟|小时|摄氏度|毫米|厘米|千克|米|lx|°c|khz|hz|kg|kpa|mpa|kw|db)(?![a-z])|(?:共有|包含|分为|测得|读数(?:为)?|记录到|设置为)\s*(?:\d+(?:[.,]\d+)?|[零〇一二两三四五六七八九十百千万]+)/u],
    ["过程或文件记录", /(?:文件|表格|文档|记录)(?:已)?(?:保存|导入|导出|存档)|(?:本文|本次|本表|本批次)(?:记录|描述|采集|测量)|(?:设备|样本|会场|展厅)编号\s*[\p{L}\p{N}-]+|\b(?:files?|records?|reports?)\s+(?:was |were |has been |have been |is |are )?(?:saved|exported|uploaded|archived)\b/u],
  ];

  function analyze(value) {
    const text = value.normalize("NFKC").toLowerCase().replace(/[‘’]/gu, "'")
      .replace(/\[(?:email|mobile|url)\]/gu, "。");
    const evidenceByWeight = new Map([[-1, []], [0, []], [1, []]]);
    let positive = 0;
    let negative = 0;
    let hits = 0;
    let previousEnd = 0;

    function record(weight, phrase, rule) {
      if (weight === 1) positive++;
      if (weight === -1) negative++;
      hits++;
      const examples = evidenceByWeight.get(weight);
      if (examples.length < 3 && !examples.some(item => item.phrase === phrase)) {
        examples.push({ phrase, label: weight > 0 ? labels.positive : weight < 0 ? labels.negative : labels.neutral, rule });
      }
    }

    for (const match of text.matchAll(matchedPhrases)) {
      const phrase = match[0];
      const weight = weightByPhrase.get(phrase.replace(/\s+/gu, " "));
      const prefix = text.slice(Math.max(previousEnd, match.index - 68), match.index);
      const negation = weight && (chineseNegation.exec(prefix) || englishNegation.exec(prefix));
      if (negation) record(-weight, (negation[0] + phrase).trim(), "否定");
      else record(weight, phrase, "词语或短语");
      previousEnd = match.index + phrase.length;
    }

    if (!hits) {
      for (const [rule, pattern] of factualCues) {
        const match = pattern.exec(text);
        if (!match) continue;
        record(0, match[0].trim(), rule);
        break;
      }
    }

    let label = labels.unknown;
    if (positive && negative) label = labels.mixed;
    else if (positive) label = labels.positive;
    else if (negative) label = labels.negative;
    else if (hits) label = labels.neutral;
    return { label, score: hits ? positive - negative : null, hits,
      evidence: [...evidenceByWeight.get(1), ...evidenceByWeight.get(-1), ...evidenceByWeight.get(0)] };
  }

  const api = { labels, analyze };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DataBeautyTextSentiment = api;
})(globalThis);

