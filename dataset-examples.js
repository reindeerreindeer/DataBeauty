(function exposeDataBeautyExamples(root) {
  "use strict";

  const names = {
    table: "订单记录 · 模拟示例",
    corpus: "质量语料 · 模拟示例",
    regmix: "语料配比与验证损失 · 模拟示例",
    time: "站点温度与负荷 · 模拟时序",
    text: "展览反馈 · 模拟文本",
    image: "印刷样张 · 合成图像",
    audio: "设备巡检 · 合成录音",
    video: "图形动画 · 合成视频",
    multimodal: "声画巡检 · 模拟配对数据"
  };

  function seeded(seed) {
    return () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
  }

  const rounded = (value, digits = 2) => Number(value.toFixed(digits));

  function tableExample() {
    const columns = ["区域", "渠道", "日期", "订单金额", "状态", "备注", "城市", "经度", "纬度",
      "件数", "折扣率", "订单号", "履约小时", "商品组", "采集批次"];
    const places = [
      ["东区", "杭州", 120.1551, 30.2741], ["东区", "苏州", 120.5853, 31.2989],
      ["西区", "成都", 104.0665, 30.5728], ["南区", "广州", 113.2644, 23.1291],
      ["北区", "北京", 116.4074, 39.9042], ["北区", "天津", 117.2, 39.1333],
      ["南区", "深圳", 114.0579, 22.5431], ["东区", "上海", 121.4737, 31.2304],
    ];
    const channels = ["线上", "门店", "企业合作"];
    const productGroups = ["仪器配件", "耗材", "线缆", "照明", "维护包"];
    const random = seeded(8122026);
    const rows = [];
    for (let index = 0; index < 540; index++) {
      const [region, city, lon, lat] = places[Math.floor(random() * places.length)];
      const channel = channels[Math.floor(random() * channels.length)];
      const date = new Date(Date.UTC(2026, 9, 1 + Math.floor(index / 9))).toISOString().slice(0, 10);
      const quantity = 1 + Math.floor(random() * (channel === "企业合作" ? 23 : 8));
      const discount = Math.floor(random() * 6) * .05;
      const price = rounded((58 + random() * 410) * quantity * (1 - discount));
      const state = index % 29 === 0 ? "已退款" : index % 19 === 0 ? "待核对" : "已完成";
      const delay = rounded(10 + random() * 31 + (channel === "企业合作" ? 18 : 0) + (index % 97 === 0 ? 190 : 0));
      const order = "DB" + String(20001 + index);
      const paid = index % 41 === 0 || (channel === "企业合作" && index >= 270 && index < 342) ? "" : price;
      const row = [region, index % 37 === 0 ? "  " + channel + " " : channel, date, paid, state,
        state === "待核对" ? "  待核对结算记录 " : state === "已退款" ? "已发起退款" : "常规订单",
        index % 87 === 0 ? city + "市" : city, lon, lat, index % 113 === 0 ? -quantity : quantity,
        rounded(discount), order, index % 43 === 0 ? "NA" : delay, productGroups[index % 5],
        index < 270 ? "批次 A" : "批次 B"];
      rows.push(row);
      if (index % 101 === 17) rows.push([...row]);
      if (index % 151 === 31) {
        const adjustment = [...row];
        adjustment[3] = rounded(price - 18);
        adjustment[5] = "同订单号重新结算";
        rows.push(adjustment);
      }
    }
    return { name: names.table + ".csv", table: { columns, rows } };
  }

  function timeExample() {
    const columns = ["日期时间", "冷却温度", "设备负荷", "环境温度", "振动 RMS", "运行工况", "站点"];
    const stations = ["北区主站", "西区备用站"].map((site, station) => {
      const rows = [];
      const random = seeded(925 + station);
      const start = Date.UTC(2026, 9, 3);
      for (let index = 0; index < 14 * 48; index++) {
        if ([23, 24, 51, 331].includes(index) || (index >= 278 && index < 290) ||
            (station && index >= 481 && index < 500)) continue;
        const hour = index / 2 % 24;
        const at = start + index * 1800000 + (index % 17 === 0 ? 117000 : 0);
        const date = new Date(at).toISOString();
        const cycle = Math.sin(index / 48 * 2 * Math.PI - .7);
        const peak = hour >= 8 && hour < 18;
        const ambient = 19 + 5 * cycle + 1.9 * Math.sin(index / 280) + station;
        const load = 47 + (peak ? 23 : 0) + 11 * cycle + 2 * random() + (index >= 397 ? 8 : 0);
        const fault = [72, 444, 445, 508, 630].includes(index);
        const temp = 15 + ambient * .42 + load * .12 + index * .005 + (fault ? 15 : 0) + 1.1 * random();
        const row = [index === 158 ? "时钟未同步" : date, [34, 35, 205, 206, 207, 510].includes(index) ? "" : rounded(temp),
          index % 79 === 0 ? "NA" : rounded(load), rounded(ambient), rounded(.09 + load * .003 + (fault ? .41 : 0) + .025 * random(), 3),
          fault ? "告警" : peak ? "高负荷" : "待机", site];
        rows.push(row);
        if ([20, 196, 452].includes(index)) rows.push([date, rounded(temp - 1.9), rounded(load - 3), ...row.slice(3)]);
      }
      [rows[8], rows[9]] = [rows[9], rows[8]];
      [rows[190], rows[191]] = [rows[191], rows[190]];
      const name = station ? "西区备用站 · 温度与负荷.csv" : names.time + ".csv";
      return { name, table: { columns, rows } };
    });
    return [...stations, { name: "两站点联合 · 模拟时序.csv",
      table: { columns, rows: stations.flatMap(station => station.table.rows) } }];
  }

  async function corpusExample() {
    const encoded = await root.DataBeautyDatasetInput.localScript("./assets/example-corpus.js", "DataBeautyCorpusExampleXz");
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    return [{ type: "table", file: new File([bytes], names.corpus + ".jsonl.xz", { type: "application/x-xz" }) }];
  }

  function regmixExample() {
    const domains = ["wikipedia", "arxiv", "github", "stackexchange", "book", "commoncrawl"];
    const random = seeded(20261201);
    const mixtures = [];
    const losses = [];
    for (let index = 0; index < 144; index++) {
      const values = domains.map((_, part) => -.9 * Math.log(Math.max(1e-6, random())) +
        (index % domains.length === part ? .9 : 0));
      const total = values.reduce((sum, value) => sum + value, 0);
      const weights = values.map(value => rounded(value / total, 7));
      const key = "R" + String(index + 1).padStart(4, "0");
      mixtures.push([key, ...weights]);
      if (index % 41 === 16) continue;
      const base = 4.5 - .47 * weights[0] - .57 * weights[1] - .38 * weights[2] + .15 * weights[5] + (random() - .5) * .09;
      losses.push([key, rounded(base + .22 * weights[1] - .3 * weights[0], 5),
        rounded(base + .21 - .5 * weights[2] + .12 * weights[4], 5),
        index % 37 === 14 ? "" : rounded(base - .15 - .43 * weights[3], 5)]);
    }
    mixtures.push([...mixtures[15]]);
    const badRecipe = mixtures[31];
    badRecipe[2] = rounded(badRecipe[2] + .04, 7);
    losses.push(["R9999", 4.12, 4.03, 4.21]);
    return [
      { name: "test_mixture_demo.csv", table: { columns: ["index", ...domains.map(domain => "train_the_pile_" + domain)], rows: mixtures } },
      { name: "test_pile_loss_demo.csv", table: {
        columns: ["index", ...["wikipedia", "github", "stackexchange"].map(domain => "metric/the_pile_" + domain + "_val_loss")],
        rows: losses.reverse(),
      } },
      { name: "domain_mapping_guide-demo.csv", table: { columns: ["mixture_domain", "quality_domain", "mapping_type"],
        rows: domains.map(domain => [domain, domain, "direct"]) } },
    ];
  }

  function textFile(name, text) {
    return { type: "text", file: new File([text], name, { type: "text/plain;charset=utf-8" }) };
  }

  function textExample() {
    const byTopic = [
      ["导览", "入口换到东侧后，旧路线牌还在，三组访客走回了电梯。", "Guide signs are clear upstairs, but the ground-floor map is outdated."],
      ["无障碍", "志愿者主动提示了无障碍通道。语音导览没有对应的简体字幕。", "The ramp was easy to find. The video needs captions and a slower introduction."],
      ["互动屏", "第三号屏的触控会在连续点击时卡住，单次使用没有明显问题。", "The monitor responded well after a restart; the touch area is a little small."],
      ["排队", "周末等候超过二十分钟。临时增加入口后，队伍分散到了两个展区。", "Queue time improved after opening the second desk, but signs were missing."],
      ["声场", "低音装置声音偏大，听不清隔壁讲解。带字幕后可以读懂流程。", "Ambient noise was high near the entrance, and the recorded voice was too quiet."],
      ["用光", "印刷说明在暖光下可读，深蓝底卡片比亮白底卡片更刺眼。", "Fine letters were barely legible in the dark corner; the light at station A was balanced."],
    ];
    const rooms = ["一层入口", "二层西区", "楼梯平台", "互动区", "环形通道"];
    const passages = Array.from({ length: 12 }, (_, index) => {
      const lines = Array.from({ length: 26 + index }, (_, row) => {
        const [topic, chinese, english] = byTopic[(row * 3 + index * 5 + Math.floor(row / 2)) % byTopic.length];
        return "[" + String(1001 + index * 60 + row) + "] " + rooms[(index + row) % rooms.length] +
          " · " + topic + " " + (row % 7 === 0 ? english : chinese) +
          (row % 9 === 3 ? " 照度读数 " + (24 + index * 3 + row) + " lx，需复核。" : "");
      });
      lines.splice(8, 0, lines[4]);
      if (index % 3 === 0) lines.push("复核工单请写给 demo" + index + "@museum.example.test，参考 https://museum.example.test/review/" + (100 + index));
      if (index % 4 === 1) lines.push("　ＵＩ 模式显示正常；　请重测　　投影亮度。", "", "☕ 休息区二维码指向错误展期。");
      if (index === 7) lines.push("采集介质损坏处为 �，此行需要原始录入记录。");
      if (index === 9) lines.push(lines.slice(0, 20).join(" "));
      return lines.join(index % 2 ? "\n" : "\r\n");
    });
    passages.push("  " + passages[3].replace(/\r\n/g, "\n") + "  ");
    return passages.map((text, index) => textFile("展览反馈-" + String(index + 1).padStart(2, "0") + ".txt", text));
  }

  async function imageFile(name, index) {
    const canvas = document.createElement("canvas");
    canvas.width = [560, 720, 405, 640, 960, 472, 620, 500][index % 8];
    canvas.height = [350, 448, 540, 384, 540, 480, 416, 356][index % 8];
    const { width, height } = canvas;
    const context = canvas.getContext("2d");
    const random = seeded(104729 + index);
    const transparent = index % 8 === 6;
    if (!transparent) {
      const light = context.createLinearGradient(0, 0, width, height);
      light.addColorStop(0, "#b1c2c7");
      light.addColorStop(1, index % 3 ? "#6b8994" : "#2c3e4c");
      context.fillStyle = light;
      context.fillRect(0, 0, width, height);
    }
    context.save();
    const sheet = Math.min(width, height * 1.55) * .78;
    const tall = Math.min(height * .80, sheet / 1.45);
    context.translate(width * .5, height * .51);
    context.rotate([-8, 3, -4, 6, 0, 10, -3, -6][index % 8] * Math.PI / 180);
    context.transform(1, 0, (index % 3 - 1) * .045, 1, 0, 0);
    context.fillStyle = "rgba(9,22,31,.45)";
    context.fillRect(-sheet / 2 + 4, -tall / 2 + 6, sheet, tall);
    context.fillStyle = index % 8 === 3 ? "#b1b0a8" : "#f2f0de";
    context.fillRect(-sheet / 2, -tall / 2, sheet, tall);
    context.fillStyle = index % 8 === 3 ? "#92968e" : "#203c4d";
    context.font = "600 " + Math.round(tall * .09) + 'px "Segoe UI", sans-serif';
    context.fillText("INSPECTION / " + String(index + 1).padStart(2, "0"), -sheet * .43, -tall * .32);
    context.font = Math.round(tall * .047) + 'px "Segoe UI", sans-serif';
    context.fillText("EXPOSURE   •   EDGE   •   COLOR", -sheet * .43, -tall * .23);
    for (const [patch, shade] of ["#122c40", "#3c627a", "#7395a8", "#abc5ca", "#75948d", "#d1bc92", "#b96960"].entries()) {
      context.fillStyle = shade;
      context.fillRect(-sheet * .43 + patch * sheet * .122, -tall * .16, sheet * .113, tall * .22);
    }
    context.fillStyle = "#264657";
    for (let tick = 0; tick < 35; tick++) {
      context.fillRect(-sheet * .43 + tick * sheet * .024, tall * .20, Math.max(1, tick % 7 ? 1 : 2), tall * (tick % 5 ? .11 : .17));
    }
    context.strokeStyle = "#6e8797";
    context.lineWidth = Math.max(1, tall * .007);
    context.strokeRect(-sheet * .44, -tall * .43, sheet * .88, tall * .86);
    context.restore();
    if (!transparent) {
      const shade = index % 8 === 5 ? "rgba(7,19,26,.66)" : index % 8 === 4 ? "rgba(255,255,247,.57)" : null;
      if (shade) {
        context.fillStyle = shade;
        context.fillRect(0, 0, width, height);
      }
      const specks = Math.floor(width * height / (index % 4 === 1 ? 42 : 210));
      for (let point = 0; point < specks; point++) {
        context.fillStyle = point % 3 ? "rgba(12,19,25,.44)" : "rgba(255,251,240,.62)";
        context.fillRect(random() * width, random() * height, 1 + (point % 11 === 0), 1);
      }
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    return { type: "image", file: new File([blob], name, { type: "image/png" }) };
  }

  function audioFile(name, index, short = false) {
    const sampleRate = [16000, 24000, 22050, 48000, 8000][index % 5];
    const duration = short ? 3.8 + index % 3 * .38 : 8.6 + index % 4 * 1.3;
    const channelCount = index % 2 ? 2 : 1;
    const random = seeded(1901 + index);
    const pulseTimes = [1.38, 2.64, duration * .7, duration - .55];
    const channels = Array.from({ length: channelCount }, (_, channel) =>
      Float32Array.from({ length: Math.round(duration * sampleRate) }, (_, sample) => {
        const time = sample / sampleRate;
        const noise = (random() - .5) * (index % 3 === 2 ? .12 : .043) + .012 * Math.sin(100 * Math.PI * time);
        if (time < .46) return noise;
        if (time > duration - .22 || (time > duration * .36 && time < duration * .47)) return noise * .06;
        const base = 92 + index % 6 * 19 + channel * 2.3;
        const speedChange = Math.max(0, time - duration * .55) * (index % 4 + 3);
        const gain = index % 7 === 4 && time > duration * .72 ? 2.95 : .16 + index % 4 * .072;
        const phase = (base + speedChange) * time * Math.PI * 2;
        let impulse = 0;
        for (const onset of pulseTimes) {
          const age = time - onset - channel * .002;
          if (age >= 0 && age < .13) impulse += Math.exp(-age * 43) * .32 * Math.sin(3400 * age * Math.PI);
        }
        return gain * (.83 * Math.sin(phase) + .18 * Math.sin(2 * phase)) * (.76 + .24 * Math.sin(time * 14)) +
          impulse + noise;
      }));
    const wav = root.DataBeautyMedia.encodeWav(channels, sampleRate);
    return { type: "audio", file: new File([wav], name, { type: "audio/wav" }) };
  }

  async function videoExample() {
    const clips = await root.DataBeautyDatasetInput.localScript("./assets/example-videos.js", "DataBeautyExampleVideos");
    return clips.map((encoded, index) => ({ type: "video", file: new File(
      [Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0))],
      "片段-0" + (index + 1) + ".webm", { type: "video/webm" }) }));
  }

  async function multimodalExample() {
    const columns = ["sample_id", "image_path", "audio_path", "text_path", "image_timestamp", "audio_timestamp", "text_timestamp",
      "image_f1", "image_f2", "image_f3", "audio_f1", "audio_f2", "audio_f3", "text_f1", "text_f2", "text_f3",
      "caption", "image_caption", "audio_caption", "contact", "设备", "班次", "工况"];
    const rows = [];
    const files = [];
    // Synthetic coordinates in one shared space. Two audio records are deliberately swapped.
    function embedding(index, channel) {
      const i = channel === 1 && [48, 49].includes(index) ? 97 - index : index;
      const theta = i * 2.39996323;
      const z = (i * 17 % 61) / 31 - .96;
      const radius = Math.sqrt(1 - z * z);
      const signal = [radius * Math.cos(theta), radius * Math.sin(theta), z];
      return signal.map((v, k) => rounded(v + channel * (.018 * Math.sin(4 * i + k) + .045 * v * v)));
    }
    const missing = ["", "", ""];
    for (let index = 0; index < 60; index++) {
      const id = "sample-" + String(index + 1).padStart(2, "0");
      const imageName = id + ".png", audioName = id + ".wav", textName = id + ".txt";
      const noImage = [10, 19, 20, 21, 33, 38, 52, 57].includes(index);
      const noAudio = [9, 11, 18, 19, 24, 25, 26, 41, 43, 52, 55].includes(index);
      const noText = [14, 28, 33, 39, 43, 51].includes(index);
      const badReference = index === 31;
      const caption = index % 3 === 0 ? "蓝色刻度 设备正常 低频振动" : index % 3 === 1 ? "红色刻度 外壳发热 频率升高" : "绿色图形 风扇运行 短暂静音";
      const visual = [8, 22, 32].includes(index) ? "绿色图形 机架停止" : caption.split(" ").slice(0, 2).join(" ");
      const audioCaption = ["设备正常 低频振动 持续声响", "外壳发热 频率升高 间歇声响", "风扇运行 短暂静音"][index % 3];
      const t = index * 4;
      const device = ["风机 A-02", "压缩机 B-04", "循环泵 C-07", "风机 A-03", "压缩机 B-05"][Math.floor(index / 12)];
      if (!noImage) files.push(await imageFile(imageName, index));
      if (!noAudio && !badReference) files.push(audioFile(audioName, index, true));
      if (!noText) files.push(textFile(textName, device + "\n" + caption + "\n巡检记录 " + (index + 1) +
        (index % 11 === 2 ? "\n联系 dispatch@workshop.example.test" : "")));
      const drift = [7, 23, 27].includes(index) ? 1.4 : .12 + index * .003;
      rows.push([id, noImage ? "" : imageName, noAudio ? "" : audioName, noText ? "" : textName, noImage ? "" : t,
        noAudio ? "" : rounded(t + drift), noText ? "" : t + .05, ...(noImage ? missing : embedding(index, 0)),
        ...(noAudio ? missing : embedding(index, 1)), ...(noText ? missing : embedding(index, 2)),
        noText ? "" : caption, noImage ? "" : visual, noAudio ? "" : audioCaption, !noText && index % 11 === 2 ? "dispatch@workshop.example.test" : "",
        device, index % 6 < 3 ? "白班" : "夜班", ["正常", "温升", "停转"][index % 3]]);
    }
    return [{ name: "配对清单 · manifest.csv", sharedFeatureSpace: "demo-inspection-v1", table: { columns, rows } }, ...files];
  }

  async function create(family) {
    if (family === "corpus") return corpusExample();
    if (family === "regmix") return regmixExample();
    if (family === "time") return timeExample();
    if (family === "text") return textExample();
    if (family === "image") return Promise.all(Array.from({ length: 8 }, (_, index) => imageFile("印刷样张-0" + (index + 1) + ".png", index)));
    if (family === "audio") return Array.from({ length: 6 }, (_, index) => audioFile("巡检-0" + (index + 1) + ".wav", index));
    if (family === "video") return videoExample();
    if (family === "multimodal") return multimodalExample();
    return [];
  }

  root.DataBeautyExamples = { names, create, tableExample };
})(globalThis);
