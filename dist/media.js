(function (root) {
  'use strict';

  const audioExtensions = new Set(['wav', 'wave', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'aif', 'aiff']);
  const videoExtensions = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mpg', 'mpeg']);
  const imageExtensions = new Set(['png', 'apng', 'jpeg', 'jpg', 'webp', 'gif', 'avif', 'bmp', 'ico', 'svg']);
  const textExtensions = new Set(['txt', 'text', 'md', 'markdown', 'log', 'srt', 'vtt']);
  const nearFullScale = 32767 / 32768;
  const quietLevel = 0.001;
  const blackLevel = 0.08;
  const maxUint32 = 0xffffffff;

  function extension(name) {
    return String(name ?? '').trim().toLowerCase().match(/\.([^.]+)$/)?.[1] ?? '';
  }

  function classifyFile(name, mime = '') {
    const suffix = extension(name);
    const type = String(mime ?? '').split(';', 1)[0].trim().toLowerCase();
    if (/\.(?:jsonl|ndjson)\.xz$/i.test(String(name ?? '').trim()) ||
        ['csv', 'tsv', 'json', 'jsonl', 'ndjson', 'xlsx', 'xls', 'xlsb', 'xlsm', 'ods'].includes(suffix) ||
        /^(text\/(csv|tab-separated-values)|application\/(?:json|x-ndjson))$/.test(type)) return 'table';
    if (type.startsWith('audio/')) return 'audio';
    if (type.startsWith('video/')) return 'video';
    if (type.startsWith('image/')) return 'image';
    if (audioExtensions.has(suffix)) return 'audio';
    if (videoExtensions.has(suffix)) return 'video';
    if (imageExtensions.has(suffix)) return 'image';
    if (textExtensions.has(suffix) || type.startsWith('text/') || type === 'application/x-subrip') return 'text';
    return 'unknown';
  }

  function unixText(value) {
    return String(value ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  }

  function normalizeText(text) {
    return unixText(text).normalize('NFC');
  }

  function timestampSeconds(timestamp) {
    const parts = timestamp.match(/^(?:(\d{2,}):)?(\d{2}):(\d{2})[.,](\d{3})$/);
    if (!parts) return NaN;
    const [, hours = '0', minutes, seconds, milliseconds] = parts;
    if (Number(minutes) >= 60 || Number(seconds) >= 60) return NaN;
    return (Number(hours) * 3600) + (Number(minutes) * 60) + Number(seconds) + (Number(milliseconds) / 1000);
  }

  function parseCues(source) {
    const cues = [];
    for (const block of source.split(/\n[^\S\n]*\n/)) {
      const lines = block.trim().split('\n');
      const first = lines[0].trim();
      if (/^(?:WEBVTT(?:\s|$)|NOTE(?:\s|$)|STYLE$|REGION$)/.test(first)) continue;
      const index = first.includes('-->') ? 0 : 1;
      const timing = lines[index]?.trim().match(/^(\S+)\s*-->\s*(\S+)(?:\s.*)?$/);
      if (!timing) continue;
      const start = timestampSeconds(timing[1]);
      const end = timestampSeconds(timing[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      cues.push({ start, end, text: lines.slice(index + 1).join('\n') });
    }
    return cues;
  }

  function inspectText(text, name = '') {
    const source = unixText(text);
    const lines = source ? source.split('\n') : [];
    const seen = new Set();
    let nonEmptyCount = 0;
    let duplicateLines = 0;
    let characterCount = 0;
    for (const line of lines) {
      const content = line.trim();
      if (!content) continue;
      nonEmptyCount++;
      if (seen.has(content)) duplicateLines++;
      seen.add(content);
    }
    for (const character of source) characterCount++;
    const subtitle = /^(srt|vtt)$/.test(extension(name)) || /^WEBVTT(?:\s|$)/.test(source);
    return {
      lineCount: lines.length,
      nonEmptyCount,
      characterCount,
      duplicateLines,
      lines,
      cues: subtitle ? parseCues(source) : [],
    };
  }

  function withTimeout(promise, timeout, message) {
    let timer;
    const expiry = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout);
    });
    return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
  }

  function audioChannels(buffer) {
    return Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel));
  }

  function measureAudio(buffer) {
    const { duration, sampleRate, numberOfChannels: channels, length } = buffer;
    if (!Number.isFinite(duration) || duration <= 0 || !length || !channels) {
      throw new Error('音频没有可用的采样数据。');
    }
    const samplesByChannel = audioChannels(buffer);
    const bucketCount = Math.min(160, length);
    const envelope = [];
    let peak = 0;
    let clipped = 0;
    let quiet = 0;
    let start = 0;
    for (let bucket = 0; bucket < bucketCount; bucket++) {
      const end = Math.floor(((bucket + 1) * length) / bucketCount);
      let energy = 0;
      for (let frame = start; frame < end; frame++) {
        let framePeak = 0;
        for (const samples of samplesByChannel) {
          const sample = samples[frame];
          if (!Number.isFinite(sample)) continue;
          energy += sample * sample;
          framePeak = Math.max(framePeak, Math.abs(sample));
        }
        peak = Math.max(peak, framePeak);
        if (framePeak >= nearFullScale) clipped++;
        if (framePeak <= quietLevel) quiet++;
      }
      envelope.push(Math.sqrt(energy / ((end - start) * channels)));
      start = end;
    }
    return { buffer, duration, sampleRate, channels, peak, clippedFraction: clipped / length, silenceFraction: quiet / length, envelope };
  }

  async function inspectAudio(blob) {
    if (!blob?.size || typeof blob.arrayBuffer !== 'function') throw new Error('请选择包含数据的音频文件。');
    const AudioContext = root.AudioContext || root.webkitAudioContext;
    if (!AudioContext) throw new Error('当前浏览器无法使用 Web Audio 解码音频。');

    const reading = blob.arrayBuffer().catch((cause) => {
      throw new Error('无法读取所选音频文件。', { cause });
    });
    const bytes = await withTimeout(reading, 20000, '读取音频文件超时。');

    let context;
    try {
      context = new AudioContext();
    } catch (cause) {
      throw new Error('无法初始化音频解码。', { cause });
    }
    try {
      const decoding = Promise.resolve().then(() => context.decodeAudioData(bytes)).catch((cause) => {
        throw new Error('无法解码音频。请确认文件完整，并使用浏览器支持的音频编码。', { cause });
      });
      const buffer = await withTimeout(decoding, 20000, '音频解码超时。');
      return measureAudio(buffer);
    } finally {
      await context.close().catch(() => {});
    }
  }

  function writeTag(view, offset, tag) {
    for (let index = 0; index < tag.length; index++) view.setUint8(offset + index, tag.charCodeAt(index));
  }

  function encodeWav(channels, sampleRate, gain = 1) {
    if (!Array.isArray(channels) || channels.length === 0) throw new RangeError('至少需要一个音频声道。');
    const frames = channels[0]?.length;
    const bytesPerFrame = channels.length * 2;
    const bytesPerSecond = sampleRate * bytesPerFrame;
    const dataSize = frames * bytesPerFrame;
    if (!Number.isSafeInteger(frames) || frames < 0 || channels.some((channel) => channel?.length !== frames)) {
      throw new RangeError('音频声道的采样点数必须一致。');
    }
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || bytesPerSecond > maxUint32 || bytesPerFrame > 0xffff || dataSize + 36 > maxUint32) {
      throw new RangeError('音频参数超出 PCM WAV 容量。');
    }
    if (!Number.isFinite(gain) || gain < 0) throw new RangeError('音频增益必须为有限的非负数。');

    const bytes = new ArrayBuffer(44 + dataSize);
    const view = new DataView(bytes);
    writeTag(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeTag(view, 8, 'WAVE');
    writeTag(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels.length, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, bytesPerSecond, true);
    view.setUint16(32, bytesPerFrame, true);
    view.setUint16(34, 16, true);
    writeTag(view, 36, 'data');
    view.setUint32(40, dataSize, true);

    let offset = 44;
    for (let frame = 0; frame < frames; frame++) {
      for (const channel of channels) {
        const sample = channel[frame];
        const value = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample * gain)) : 0;
        const scale = value < 0 ? 32768 : 32767;
        view.setInt16(offset, Math.round(value * scale), true);
        offset += 2;
      }
    }
    return new Blob([bytes], { type: 'audio/wav' });
  }

  function normalizedAudio(info, peakDb = -1) {
    if (!info?.buffer || !Number.isFinite(info.peak) || info.peak < 0) throw new Error('请先完成音频解码。');
    if (!Number.isFinite(peakDb) || peakDb > 0) throw new RangeError('目标峰值必须为有限的非正 dBFS。');
    const gain = info.peak === 0 ? 1 : (10 ** (peakDb / 20)) / info.peak;
    return encodeWav(audioChannels(info.buffer), info.buffer.sampleRate, gain);
  }

  function waitForMedia(target, event, start, operation, timeout = 12000) {
    let onReady;
    let onError;
    const pending = new Promise((resolve, reject) => {
      onReady = resolve;
      onError = (cause) => reject(new Error(`${operation}失败。请确认文件完整，并检查浏览器的格式支持。`, { cause }));
      target.addEventListener(event, onReady);
      target.addEventListener('error', onError);
      try {
        start();
      } catch (cause) {
        onError(cause);
      }
    });
    return withTimeout(pending, timeout, `${operation}超时。`).finally(() => {
      target.removeEventListener(event, onReady);
      target.removeEventListener('error', onError);
    });
  }

  function releaseVideo(video) {
    video.removeAttribute('src');
    video.load();
  }

  async function openVideo(url, preload) {
    if (!url) throw new Error('请选择视频文件。');
    const video = root.document.createElement('video');
    video.preload = preload;
    video.muted = true;
    video.playsInline = true;
    try {
      await waitForMedia(video, 'loadedmetadata', () => { video.src = url; }, '读取视频信息');
      const { duration, videoWidth: width, videoHeight: height } = video;
      if (!Number.isFinite(duration) || duration <= 0 || !width || !height) {
        throw new Error('视频缺少有效的时长或画面尺寸。');
      }
      return { video, metadata: { duration, width, height } };
    } catch (error) {
      releaseVideo(video);
      throw error;
    }
  }

  async function inspectVideo(url) {
    const { video, metadata } = await openVideo(url, 'metadata');
    releaseVideo(video);
    return metadata;
  }

  async function inspectImage(url) {
    if (!url) throw new Error('请选择图像文件。');
    const image = new root.Image();
    try {
      await waitForMedia(image, 'load', () => { image.src = url; }, '读取图像尺寸');
      const { naturalWidth: width, naturalHeight: height } = image;
      if (!width || !height) throw new Error('图像缺少有效的尺寸。');
      const scale = Math.min(1, 128 / Math.max(width, height));
      const sampleWidth = Math.max(1, Math.round(width * scale));
      const sampleHeight = Math.max(1, Math.round(height * scale));
      const { context } = makeCanvas(sampleWidth, sampleHeight, { willReadFrequently: true });
      context.drawImage(image, 0, 0, sampleWidth, sampleHeight);
      const pixels = context.getImageData(0, 0, sampleWidth, sampleHeight).data;
      let alphaWeight = 0;
      let luminance = 0;
      let transparent = 0;
      const histogram = Array(10).fill(0);
      for (let index = 0; index < pixels.length; index += 4) {
        const alpha = pixels[index + 3] / 255;
        if (alpha < 1) transparent++;
        alphaWeight += alpha;
        const value = (0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2]) / 255;
        luminance += alpha * value;
        histogram[Math.min(9, Math.floor(value * 10))] += alpha;
      }
      return { width, height, luminance: alphaWeight > 0 ? luminance / alphaWeight : null,
        luminanceBins: alphaWeight > 0 ? histogram.map((bin) => bin / alphaWeight) : [],
        transparentFraction: transparent / (sampleWidth * sampleHeight) };
    } finally {
      image.removeAttribute('src');
    }
  }

  function makeCanvas(width, height, options) {
    const canvas = root.document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', options);
    if (!context) throw new Error('当前浏览器无法读取画面像素。');
    return { canvas, context };
  }

  async function scanVideo(url, count = 10) {
    if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('视频采样帧数必须为正整数。');
    const { video, metadata } = await openVideo(url, 'auto');
    try {
      const width = Math.min(64, metadata.width);
      const height = Math.min(64, metadata.height);
      const { context } = makeCanvas(width, height, { alpha: false, willReadFrequently: true });
      const frames = [];
      const deadline = Date.now() + 30000;
      for (let frame = 0; frame < count; frame++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('视频帧扫描超时。');
        const time = metadata.duration * ((frame + 0.5) / count);
        if (video.currentTime !== time || video.readyState < 2) {
          await waitForMedia(video, 'seeked', () => { video.currentTime = time; }, '视频采样定位', Math.min(5000, remaining));
        }
        context.clearRect(0, 0, width, height);
        context.drawImage(video, 0, 0, width, height);
        const { data } = context.getImageData(0, 0, width, height);
        let sum = 0;
        for (let index = 0; index < data.length; index += 4) {
          sum += (0.2126 * data[index]) + (0.7152 * data[index + 1]) + (0.0722 * data[index + 2]);
        }
        const luminance = Math.min(1, sum / (width * height * 255));
        frames.push({ time: video.currentTime, luminance, black: luminance < blackLevel });
      }
      return { frames, blackCount: frames.filter((frame) => frame.black).length };
    } finally {
      releaseVideo(video);
    }
  }

  async function captureFrame(video) {
    if (!video || video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight) {
      throw new Error('当前视频帧尚未就绪。请播放或定位后重试。');
    }
    const { canvas, context } = makeCanvas(video.videoWidth, video.videoHeight);
    context.drawImage(video, 0, 0);
    const encoding = new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('当前视频帧无法导出为 PNG。'));
      }, 'image/png');
    });
    return withTimeout(encoding, 10000, '导出视频帧超时。');
  }

  function createDemoAudio(signal, duration = 8) {
    const sampleRate = 24000;
    const frameCount = Math.round(duration * sampleRate);
    if (!Number.isFinite(duration) || frameCount < 1 || frameCount * 2 + 36 > maxUint32) {
      throw new RangeError('示例音频时长无效。');
    }
    const levels = Array.from(signal ?? [], (value) => Number.isFinite(value) ? Math.abs(value) : 0);
    if (!levels.length) throw new Error('示例振动信号为空。');
    let minimum = Infinity;
    let maximum = -Infinity;
    for (const level of levels) {
      minimum = Math.min(minimum, level);
      maximum = Math.max(maximum, level);
    }
    const range = maximum - minimum;
    const toneStep = (2 * Math.PI * 220) / sampleRate;
    const fadeFrames = 0.025 * sampleRate;
    const samples = new Float32Array(frameCount);
    for (let frame = 0; frame < frameCount; frame++) {
      const position = frame * (levels.length / frameCount);
      const left = Math.min(levels.length - 1, Math.floor(position));
      const right = Math.min(levels.length - 1, left + 1);
      const level = levels[left] + ((position - left) * (levels[right] - levels[left]));
      const relative = range > 0 ? (level - minimum) / range : 0;
      const amplitude = 0.015 + (0.145 * relative);
      const fade = Math.min(1, frame / fadeFrames, (frameCount - 1 - frame) / fadeFrames);
      samples[frame] = amplitude * fade * Math.sin(toneStep * frame);
    }
    return encodeWav([samples], sampleRate);
  }

  const media = { classifyFile, inspectText, normalizeText, inspectAudio, encodeWav, normalizedAudio, inspectVideo, inspectImage, scanVideo, captureFrame, createDemoAudio };
  if (typeof module === 'object' && module.exports) module.exports = media;
  else root.DataBeautyMedia = media;
}(globalThis));
