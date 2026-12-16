(function registerAVWorkbench(root) {
  'use strict';

  const commonJS = typeof module === 'object' && module.exports;
  const audioWorker = !commonJS && !root.document && typeof root.importScripts === 'function';
  if (audioWorker) root.importScripts('./media.js');
  const Media = commonJS ? require('./media.js') : root.DataBeautyMedia;
  const scriptUrl = root.document?.currentScript?.src;
  const maxAudioSeconds = 30;
  const maxAudioSamples = 8_000_000;
  const separationFftSize = 1024;
  const separationHop = separationFftSize / 4;
  const maxSeparationFrames = 2400;
  const maxMedianSpan = 31;
  const maxSlices = 40;
  const frameBatch = 32;
  const maxExportFrames = 240;
  const maxFramesPerShot = 4;
  const maxClipSeconds = 20;
  const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
  const round = (value, digits = 6) => Number(value.toFixed(digits));
  const db = (amplitude) => amplitude > 0 ? Math.max(-120, 20 * Math.log10(amplitude)) : -120;
  const amplitude = (decibels) => 10 ** (decibels / 20);

  function resample(channels, inputRate, outputRate) {
    if (inputRate === outputRate) return channels;
    const ratio = outputRate / inputRate;
    const length = Math.max(1, Math.round(channels[0].length * ratio));
    const cutoff = 0.47 * Math.min(1, ratio);
    const radius = Math.min(96, Math.ceil(14 / Math.min(1, ratio)));
    const phases = 128;
    const filters = Array.from({ length: phases }, (_, phase) => Float64Array.from({ length: 2 * radius }, (_, i) => {
      const distance = i - radius + 1 - phase / phases;
      const angle = 2 * Math.PI * cutoff * distance;
      const sinc = angle === 0 ? 1 : Math.sin(angle) / angle;
      return sinc * (0.5 + 0.5 * Math.cos(Math.PI * distance / radius));
    }));
    return channels.map((input) => {
      const output = new Float32Array(length);
      for (let i = 0; i < length; i++) {
        const position = i / ratio;
        const left = Math.floor(position);
        const weights = filters[Math.min(phases - 1, Math.floor((position - left) * phases))];
        const start = left - radius + 1;
        const firstTap = Math.max(0, -start);
        const lastTap = Math.min(weights.length, input.length - start);
        let sum = 0;
        let weightSum = 0;
        for (let tap = firstTap; tap < lastTap; tap++) {
          sum += input[start + tap] * weights[tap];
          weightSum += weights[tap];
        }
        output[i] = weightSum ? sum / weightSum : 0;
      }
      return output;
    });
  }

  function wav(channels, sampleRate, bits = 16, gain = 1) {
    if (bits === 16) return Media.encodeWav(channels, sampleRate, gain);
    const frames = channels[0]?.length;
    const block = channels.length * 3;
    const size = frames * block;
    const padding = size % 2;
    if (bits !== 24 || !channels.length || !Number.isInteger(frames) || channels.some((channel) => channel.length !== frames) ||
        !Number.isSafeInteger(sampleRate) || sampleRate < 1 || sampleRate * block > 0xffffffff ||
        block > 0xffff || size + padding + 36 > 0xffffffff || !Number.isFinite(gain) || gain < 0) {
      throw new RangeError('无效的 WAV 导出参数。');
    }
    const bytes = new ArrayBuffer(44 + size + padding);
    const view = new DataView(bytes);
    for (const [at, tag] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']]) {
      for (let i = 0; i < tag.length; i++) view.setUint8(at + i, tag.charCodeAt(i));
    }
    view.setUint32(4, bytes.byteLength - 8, true);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels.length, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * block, true);
    view.setUint16(32, block, true);
    view.setUint16(34, bits, true);
    view.setUint32(40, size, true);
    let offset = 44;
    for (let i = 0; i < frames; i++) {
      for (const channel of channels) {
        const value = Number.isFinite(channel[i]) ? clamp(channel[i] * gain, -1, 1) : 0;
        const sample = Math.round(value * (value < 0 ? 8388608 : 8388607));
        view.setUint16(offset, sample & 0xffff, true);
        view.setUint8(offset + 2, (sample >> 16) & 0xff);
        offset += 3;
      }
    }
    return new Blob([bytes], { type: 'audio/wav' });
  }

  function normalization(channels, method, target, peakCeiling = -1) {
    const metrics = audioLevel(channels, 0, channels[0].length);
    const level = method === 'rms' ? metrics.rms : metrics.peak;
    const requested = level ? amplitude(target) / level : 1;
    const gain = method === 'rms' && metrics.peak ? Math.min(requested, amplitude(peakCeiling) / metrics.peak) : requested;
    return { gain, limited: gain < requested, ...metrics };
  }

  function audioLevel(channels, start, end) {
    let energy = 0;
    let peak = 0;
    let crossings = 0;
    for (const channel of channels) {
      for (let i = start; i < end; i++) {
        const value = channel[i];
        energy += value * value;
        peak = Math.max(peak, Math.abs(value));
        if (i > start && (value < 0) !== (channel[i - 1] < 0)) crossings++;
      }
    }
    const count = (end - start) * channels.length;
    return { peak, rms: Math.sqrt(energy / count), zcr: crossings / count };
  }

  function findActivity(channels, rate, { thresholdDb, frameMs, minActiveMs, gapMs }) {
    const size = Math.max(1, Math.round(rate * frameMs / 1000));
    const duration = channels[0].length / rate;
    const threshold = amplitude(thresholdDb);
    const ranges = [];
    const frames = [];
    for (let start = 0; start < channels[0].length; start += size) {
      const end = Math.min(start + size, channels[0].length);
      const { rms } = audioLevel(channels, start, end);
      frames.push({ time: start / rate, rms });
      if (rms < threshold) continue;
      const range = ranges.at(-1);
      if (range && start / rate - range.end <= gapMs / 1000 + 1e-9) range.end = end / rate;
      else ranges.push({ start: start / rate, end: end / rate });
    }
    const active = ranges.filter(({ start, end }) => end - start + 1e-9 >= minActiveMs / 1000);
    const silence = [];
    let cursor = 0;
    let activeDuration = 0;
    for (const range of active) {
      if (range.start > cursor) silence.push({ start: cursor, end: range.start });
      activeDuration += range.end - range.start;
      cursor = range.end;
    }
    if (duration > cursor) silence.push({ start: cursor, end: duration });
    return { active, silence, frames, ratio: activeDuration / duration };
  }

  function fixedSlices(duration, length, overlap) {
    const stride = length - overlap;
    if (!Number.isFinite(stride) || stride <= 0 || overlap < 0) throw new RangeError('切片重叠必须小于片长。');
    const count = 1 + Math.max(0, Math.ceil((duration - length) / stride - 1e-9));
    if (count > maxSlices) throw new RangeError('单次最多导出 ' + maxSlices + ' 个音频切片，请增大片长或减少重叠。');
    return Array.from({ length: count }, (_, i) => ({ start: round(i * stride), end: round(Math.min(duration, i * stride + length)) }));
  }

  function fourier(size) {
    const real = new Float64Array(size);
    const imaginary = new Float64Array(size);
    const bitReverse = new Int32Array(size);
    const window = Float64Array.from({ length: size }, (_, i) => Math.sin(Math.PI * (i + 0.5) / size));
    const windowSum = window.reduce((sum, value) => sum + value, 0);
    const cos = Float64Array.from({ length: size / 2 }, (_, i) => Math.cos(2 * Math.PI * i / size));
    const sin = Float64Array.from({ length: size / 2 }, (_, i) => Math.sin(2 * Math.PI * i / size));
    for (let i = 1; i < size; i++) bitReverse[i] = (bitReverse[i >> 1] >> 1) | ((i & 1) * size / 2);

    function transform(inverse) {
      for (let i = 0; i < size; i++) {
        const other = bitReverse[i];
        if (other <= i) continue;
        const value = real[i];
        const complex = imaginary[i];
        real[i] = real[other];
        imaginary[i] = imaginary[other];
        real[other] = value;
        imaginary[other] = complex;
      }
      for (let width = 2; width <= size; width *= 2) {
        const half = width / 2;
        const step = size / width;
        for (let start = 0; start < size; start += width) {
          for (let j = 0; j < half; j++) {
            const even = start + j;
            const odd = even + half;
            const cosine = cos[j * step];
            const sine = inverse ? sin[j * step] : -sin[j * step];
            const r = real[odd] * cosine - imaginary[odd] * sine;
            const im = imaginary[odd] * cosine + real[odd] * sine;
            real[odd] = real[even] - r;
            imaginary[odd] = imaginary[even] - im;
            real[even] += r;
            imaginary[even] += im;
          }
        }
      }
    }

    function forward(samples, start, lower = 0, upper = samples.length) {
      imaginary.fill(0);
      for (let i = 0; i < size; i++) {
        const frame = i + start;
        real[i] = frame >= lower && frame < upper ? samples[frame] * window[i] : 0;
      }
      transform(false);
    }

    function power(bin) {
      return real[bin] * real[bin] + imaginary[bin] * imaginary[bin];
    }

    return { real, imaginary, window, windowSum, forward, power, inverse: () => transform(true) };
  }

  function spectralFilter(samples, size, factory) {
    const fft = fourier(size);
    const hop = size / 4;
    const multiplier = factory(fft, hop);
    const output = new Float32Array(samples.length);
    const weight = new Float32Array(samples.length);
    for (let start = hop - size, frame = 0; start < samples.length; start += hop, frame++) {
      fft.forward(samples, start);
      for (let i = 0; i <= size / 2; i++) {
        const gain = multiplier(i, frame);
        fft.real[i] *= gain;
        fft.imaginary[i] *= gain;
        if (i > 0 && i < size / 2) {
          fft.real[size - i] *= gain;
          fft.imaginary[size - i] *= gain;
        }
      }
      fft.inverse();
      for (let i = Math.max(0, -start); i < Math.min(size, samples.length - start); i++) {
        output[start + i] += fft.real[i] * fft.window[i] / size;
        weight[start + i] += fft.window[i] ** 2;
      }
    }
    for (let i = 0; i < samples.length; i++) output[i] /= weight[i];
    return output;
  }

  function reduceNoise(channels, rate, referenceSeconds, strength) {
    const size = 1024;
    const reference = Math.min(channels[0].length, Math.round(referenceSeconds * rate));
    if (reference < size) throw new RangeError('噪声参考时长至少需覆盖一个频谱窗（' + round(size / rate, 3) + ' 秒）。');
    return channels.map((samples) => spectralFilter(samples, size, (fft, hop) => {
      const noise = new Float64Array(size / 2 + 1);
      let frames = 0;
      for (let start = 0; start + size <= reference; start += hop) {
        fft.forward(samples, start);
        for (let i = 0; i < noise.length; i++) noise[i] += fft.power(i);
        frames++;
      }
      for (let i = 0; i < noise.length; i++) noise[i] /= frames;
      return (bin) => Math.sqrt(Math.max(0.0064, 1 - strength * noise[bin] / Math.max(1e-20, fft.power(bin))));
    }));
  }

  function splitFrequency(channels, rate, crossover) {
    const size = separationFftSize;
    const gains = Float64Array.from({ length: size / 2 + 1 }, (_, i) => 1 / (1 + (i * rate / size / crossover) ** 12));
    const low = channels.map((channel) => spectralFilter(channel, size, () => (bin) => gains[bin]));
    const high = channels.map((channel, index) => channel.map((sample, i) => sample - low[index][i]));
    return { low, high };
  }

  function medianInPlace(values) {
    const middle = values.length >> 1;
    let lower = 0;
    let upper = values.length - 1;
    while (lower < upper) {
      const pivot = values[(lower + upper) >> 1];
      let left = lower;
      let right = upper;
      while (left <= right) {
        while (values[left] < pivot) left++;
        while (values[right] > pivot) right--;
        if (left <= right) {
          const temporary = values[left];
          values[left++] = values[right];
          values[right--] = temporary;
        }
      }
      if (middle <= right) upper = right;
      else if (middle >= left) lower = left;
      else break;
    }
    return values[middle];
  }

  function separationLimit(rate) {
    const seconds = (maxSeparationFrames * separationHop - separationFftSize + separationHop) / rate;
    return Math.floor(Math.min(maxAudioSeconds, seconds) * 10) / 10;
  }

  function splitHarmonicPercussive(channels, rate, timeFrames = 17, frequencyBins = 17) {
    if (![timeFrames, frequencyBins].every((span) => Number.isInteger(span) && span % 2 === 1 && span >= 3 && span <= maxMedianSpan)) {
      throw new RangeError('两个中值窗口都需取 3–' + maxMedianSpan + ' 范围内的奇数。');
    }
    const { length } = channels[0];
    const bins = separationFftSize / 2 + 1;
    const frames = Math.ceil((length + separationFftSize - separationHop) / separationHop);
    if (frames > maxSeparationFrames) {
      throw new RangeError('请缩短音源分离范围，此采样率单次可处理约 ' + separationLimit(rate) + ' 秒。');
    }
    const power = new Float32Array(frames * bins);
    const masks = new Float32Array(power.length);
    const fft = fourier(separationFftSize);
    // Estimate one mask for all channels so the stems preserve the stereo image.
    for (const channel of channels) {
      for (let frame = 0; frame < frames; frame++) {
        fft.forward(channel, (frame + 1) * separationHop - separationFftSize);
        const offset = frame * bins;
        for (let bin = 0; bin < bins; bin++) power[offset + bin] += fft.power(bin);
      }
    }
    const timeWindow = new Float32Array(timeFrames);
    const frequencyWindow = new Float32Array(frequencyBins);
    const timeOffsets = new Uint32Array(timeFrames);
    const frequencyOffsets = Uint16Array.from({ length: bins * frequencyBins }, (_, i) =>
      clamp(Math.floor(i / frequencyBins) + i % frequencyBins - (frequencyBins >> 1), 0, bins - 1));
    // Time and frequency medians follow FitzGerald (DAFx 2010).
    for (let frame = 0; frame < frames; frame++) {
      for (let i = 0; i < timeFrames; i++) timeOffsets[i] = bins * clamp(frame + i - (timeFrames >> 1), 0, frames - 1);
      const offset = frame * bins;
      for (let bin = 0; bin < bins; bin++) {
        for (let i = 0; i < timeFrames; i++) timeWindow[i] = power[timeOffsets[i] + bin];
        for (let i = 0; i < frequencyBins; i++) frequencyWindow[i] = power[offset + frequencyOffsets[bin * frequencyBins + i]];
        const harmonic = medianInPlace(timeWindow);
        const percussive = medianInPlace(frequencyWindow);
        const sum = harmonic + percussive;
        masks[offset + bin] = sum > 0 ? harmonic / sum : 0.5;
      }
    }
    const harmonic = channels.map((channel) => spectralFilter(channel, separationFftSize, () => (bin, frame) => masks[frame * bins + bin]));
    const percussive = channels.map((channel, index) => channel.map((sample, i) => sample - harmonic[index][i]));
    return { harmonic, percussive };
  }

  function audioFeatures(channels, rate, offset, seconds) {
    const size = 2048;
    const samples = channels[0];
    const hop = Math.max(1, Math.round(rate * seconds), Math.ceil(samples.length / 160));
    const fft = fourier(size);
    const bandCount = 40;
    const binCount = size / 2 + 1;
    const spectrum = new Float64Array(binCount);
    const time = [];
    const rows = [];
    const matrix = Array.from({ length: bandCount }, () => []);
    for (let start = 0; start < samples.length; start += hop) {
      const end = Math.min(start + hop, samples.length);
      const level = audioLevel(channels, start, end);
      const power = new Float64Array(binCount);
      const count = clamp(Math.ceil((end - start) / size), 1, 8);
      for (let frame = 0; frame < count; frame++) {
        const center = start + Math.floor((end - start) * (frame + 0.5) / count);
        fft.forward(samples, center - size / 2, start, end);
        for (let i = 0; i < binCount; i++) power[i] += fft.power(i) / count;
      }
      let sum = 0;
      let weighted = 0;
      let dominant = 0;
      const localBands = new Float64Array(bandCount);
      for (let i = 0; i < binCount; i++) {
        const factor = i > 0 && i < size / 2 ? 2 : 1;
        const normalized = power[i] * (factor / fft.windowSum) ** 2;
        spectrum[i] += normalized;
        sum += normalized;
        weighted += normalized * i;
        if (power[i] > power[dominant]) dominant = i;
        const band = Math.floor(i * bandCount / binCount);
        localBands[band] = Math.max(localBands[band], normalized);
      }
      let rolloff = 0;
      let cumulative = 0;
      for (; rolloff < binCount - 1; rolloff++) {
        const factor = rolloff === 0 ? 1 : 2;
        cumulative += power[rolloff] * (factor / fft.windowSum) ** 2;
        if (cumulative >= 0.85 * sum) break;
      }
      for (let band = 0; band < bandCount; band++) matrix[bandCount - band - 1].push(db(Math.sqrt(localBands[band])));
      time.push(offset + (start + end) / (2 * rate));
      rows.push([
        round(offset + start / rate), round(offset + end / rate), round(db(level.rms), 2), round(db(level.peak), 2),
        round(level.zcr * rate, 2), sum > 1e-12 ? round(dominant * rate / size, 2) : null,
        sum > 1e-12 ? round(weighted / sum * rate / size, 2) : null,
        sum > 1e-12 ? round(rolloff * rate / size, 2) : null
      ]);
    }
    const labels = time.map((t) => round(t, 2) + ' s');
    const spectrumValues = [];
    const spectrumLabels = [];
    for (let i = 0; i < binCount; i += 4) {
      let maximum = 0;
      for (let j = i; j < Math.min(i + 4, binCount); j++) maximum = Math.max(maximum, spectrum[j]);
      spectrumValues.push(db(Math.sqrt(maximum / rows.length)));
      spectrumLabels.push(Math.round(i * rate / size) + ' Hz');
    }
    return {
      rows,
      windowSeconds: hop / rate,
      rms: { type: 'line', title: 'RMS 能量（dBFS）', labels, values: rows.map((row) => row[2]), min: -90, max: 0 },
      spectrum: { type: 'line', title: '第 1 声道频谱（dBFS）', labels: spectrumLabels, values: spectrumValues, min: -90, max: 0 },
      spectrogram: { type: 'heatmap', title: '第 1 声道时频图（dBFS）', matrix, labels, highLabel: rate / 2 + ' Hz', lowLabel: '0 Hz' },
    };
  }

  function frameTimes(start, end, method, value, limit = maxExportFrames) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !Number.isFinite(value) || value <= 0) {
      throw new RangeError('抽帧参数或时间范围无效。');
    }
    const count = method === 'uniform' ? Math.floor(value) : Math.ceil((end - start) / value - 1e-9);
    if (!count || count > limit) throw new RangeError('抽帧数量超出单次上限 ' + limit + ' 帧，请缩短范围或加大间隔。');
    return Array.from({ length: count }, (_, i) => method === 'uniform' ? start + (i + 0.5) * (end - start) / count : start + i * value);
  }

  function shotFramePlan(start, end, cuts, framesPerShot) {
    if (!Number.isInteger(framesPerShot) || framesPerShot < 1 || framesPerShot > maxFramesPerShot) {
      throw new RangeError('每个镜头可抽取 1–' + maxFramesPerShot + ' 张画面。');
    }
    const interior = [...new Set(cuts.filter((cut) => cut > start && cut < end))].sort((a, b) => a - b);
    const shotStarts = [start, ...interior];
    if (shotStarts.length * framesPerShot > maxExportFrames) {
      throw new RangeError('估计有 ' + shotStarts.length + ' 个镜头，按当前设置超过单次上限 ' + maxExportFrames + ' 张。请减少每镜头取帧数或缩短源范围。');
    }
    return shotStarts.flatMap((from, index) => {
      const to = shotStarts[index + 1] ?? end;
      return frameTimes(from, to, 'uniform', framesPerShot).map((requestedTime, frame) => ({
        shot: index + 1, frameInShot: frame + 1, start: from, end: to, requestedTime,
      }));
    });
  }

  function measureFrame(pixels, previous) {
    let light = 0;
    let change = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      light += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (previous) change += Math.abs(r - previous[i]) + Math.abs(g - previous[i + 1]) + Math.abs(b - previous[i + 2]);
    }
    const fullScale = 255 * pixels.length / 4;
    return { luminance: light / fullScale, difference: change / (fullScale * 3) };
  }

  function selectCuts(frames, threshold, minGap) {
    const cuts = [];
    for (const frame of frames.slice(1)) {
      if (frame.difference >= threshold && (!cuts.length || frame.time - cuts.at(-1) >= minGap - 1e-9)) cuts.push(frame.time);
    }
    return cuts;
  }

  function reframeGeometry(width, height, roi, output, fit = 'contain') {
    const [x, y, w, h] = roi;
    if (!roi.every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 100 + 1e-9 || y + h > 100 + 1e-9) {
      throw new RangeError('ROI 必须位于画面内，宽和高必须大于 0%。');
    }
    const left = Math.min(width - 1, Math.floor(width * x / 100));
    const top = Math.min(height - 1, Math.floor(height * y / 100));
    const sourceWidth = Math.min(width, Math.ceil(width * (x + w) / 100)) - left;
    const sourceHeight = Math.min(height, Math.ceil(height * (y + h) / 100)) - top;
    const cap = Math.min(1, 1280 / Math.max(sourceWidth, sourceHeight));
    const [outWidth, outHeight] = output || [Math.max(1, Math.round(sourceWidth * cap)), Math.max(1, Math.round(sourceHeight * cap))];
    const scale = (fit === 'cover' ? Math.max : Math.min)(outWidth / sourceWidth, outHeight / sourceHeight);
    const finalWidth = sourceWidth * scale;
    const finalHeight = sourceHeight * scale;
    return {
      source: [left, top, sourceWidth, sourceHeight],
      output: [outWidth, outHeight],
      destination: [(outWidth - finalWidth) / 2, (outHeight - finalHeight) / 2, finalWidth, finalHeight],
    };
  }

  function makeCanvas(width, height, options) {
    const canvas = root.document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', options);
    if (!context) throw new Error('浏览器无法读取画面。');
    return { canvas, context };
  }

  function awaitMedia(video, event, start, signal, label, timeout = 6000) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const timer = root.setTimeout(() => finish(new Error(label + '超时。')), timeout);
      const ready = () => finish();
      const failed = () => finish(new Error(label + '失败，请检查视频格式或重新导入。'));
      const abort = () => finish(signal.reason);
      function finish(reason) {
        root.clearTimeout(timer);
        video.removeEventListener(event, ready);
        video.removeEventListener('error', failed);
        signal.removeEventListener('abort', abort);
        if (reason) reject(reason);
        else resolve();
      }
      video.addEventListener(event, ready);
      video.addEventListener('error', failed);
      signal.addEventListener('abort', abort, { once: true });
      try {
        const started = start();
        started?.catch?.(finish);
      } catch (error) {
        finish(error);
      }
    });
  }

  async function decodeVideo(asset, signal, task) {
    const video = root.document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    try {
      await awaitMedia(video, 'loadeddata', () => { video.src = asset.url; }, signal, '解码视频', 12000);
      return await task(video);
    } finally {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
  }

  async function seekVideo(video, time, signal) {
    signal.throwIfAborted();
    const point = clamp(time, 0, Math.max(0, video.duration - 0.001));
    if (Math.abs(point - video.currentTime) > 0.00001 || video.readyState < 2 || video.seeking) {
      await awaitMedia(video, 'seeked', () => { video.currentTime = point; }, signal, '定位画面');
    }
    return video.currentTime;
  }

  function scenePlan(start, end, interval) {
    if (![start, end, interval].every(Number.isFinite) || end <= start || interval <= 0) throw new Error('扫描区间或间隔无效。');
    const width = end - start;
    const step = width <= interval && width > .001 ? width / 2 : interval;
    const count = Math.max(1, Math.ceil(width / step - 1e-9));
    if (!Number.isSafeInteger(count)) throw new Error('时间索引超过浏览器可表示的精度。');
    return { start, step, count };
  }

  function metricBatch(images, times, previous) {
    const values = new Float64Array(images.length * 3);
    for (let i = 0; i < images.length; i++) {
      const metrics = measureFrame(images[i], previous);
      values.set([times[i], metrics.luminance, metrics.difference], i * 3);
      previous = images[i];
    }
    return values;
  }

  function frameProcessor() {
    let previous, worker, pending;
    if (typeof root.Worker === 'function') {
      const code = measureFrame.toString() + '\n' + metricBatch.toString() +
        '\nlet previous; self.onmessage = ({data}) => { const v = metricBatch(data.images, data.times, previous); previous = data.images.at(-1); self.postMessage(v, [v.buffer]); };';
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      try { worker = new Worker(url); } catch { /* Local-file environments can restrict workers. */ }
      finally { URL.revokeObjectURL(url); }
    }
    return {
      run(images, times) {
        if (!worker) {
          const block = metricBatch(images, times, previous); previous = images.at(-1); return block;
        }
        return new Promise((resolve, reject) => {
          pending = reject;
          worker.onmessage = event => { pending = null; resolve(event.data); };
          worker.onerror = event => { pending = null; reject(new Error(event.message || '视频帧索引线程未完成。')); };
          worker.postMessage({ images, times }, images.map(image => image.buffer));
        });
      },
      close() { worker?.terminate(); pending?.(new DOMException('已取消', 'AbortError')); pending = null; }
    };
  }

  async function scanScenes(video, settings, signal, progress) {
    const { start, end, scanStep, threshold, minGap } = settings;
    const plan = scenePlan(start, end, scanStep);
    const scale = Math.min(1, 64 / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const { context } = makeCanvas(width, height, { willReadFrequently: true, alpha: false });
    const processor = frameProcessor(), blocks = [], cuts = [];
    signal.addEventListener('abort', processor.close, { once: true });
    try {
      for (let offset = 0; offset < plan.count; offset += frameBatch) {
        const times = [], images = [];
        for (let j = offset; j < Math.min(plan.count, offset + frameBatch); j++) {
          times.push(await seekVideo(video, start + j * plan.step, signal));
          context.drawImage(video, 0, 0, width, height);
          images.push(context.getImageData(0, 0, width, height).data);
          if (j % 8 === 0) progress('分块扫描 ' + (j + 1) + ' / ' + plan.count + ' 个采样时刻…');
        }
        signal.throwIfAborted();
        const block = await processor.run(images, times);
        blocks.push(block);
        for (let i = 0; i < times.length; i++) {
          if (offset + i && block[i * 3 + 2] >= threshold && (!cuts.length || times[i] - cuts.at(-1) >= minGap - 1e-9)) cuts.push(times[i]);
        }
      }
    } finally {
      signal.removeEventListener('abort', processor.close);
      processor.close();
    }
    const at = index => {
      const block = blocks[Math.floor(index / frameBatch)], j = index % frameBatch * 3;
      return { time: block[j], luminance: block[j + 1], difference: block[j + 2] };
    };
    return { count: plan.count, at, cuts, step: plan.step };
  }

  function drawReframed(context, video, settings, geometry) {
    const [width, height] = geometry.output;
    context.fillStyle = '#151b25';
    context.fillRect(0, 0, width, height);
    context.save();
    context.translate(settings.flipX ? width : 0, settings.flipY ? height : 0);
    context.scale(settings.flipX ? -1 : 1, settings.flipY ? -1 : 1);
    context.drawImage(video, ...geometry.source, ...geometry.destination);
    context.restore();
  }

  function png(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('浏览器无法编码 PNG 画面。')), 'image/png');
    });
  }

  function videoGeometry(video, settings) {
    return reframeGeometry(video.videoWidth, video.videoHeight, settings.roi, settings.output, settings.fit);
  }

  async function exportFrames(video, times, settings, geometry, signal, progress) {
    const { canvas, context } = makeCanvas(...geometry.output, { alpha: false });
    const records = [];
    for (let i = 0; i < times.length; i++) {
      const time = await seekVideo(video, times[i], signal);
      progress('生成画面 ' + (i + 1) + ' / ' + times.length + '…');
      drawReframed(context, video, settings, geometry);
      const path = 'frame_' + String(i + 1).padStart(2, '0') + '_' + round(time, 3).toFixed(3) + 's.png';
      const blob = await png(canvas);
      signal.throwIfAborted();
      records.push({ path, blob, time });
    }
    return records;
  }

  function monitorVideo(video, end, duration, draw, signal, progress) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const start = video.currentTime;
      let frame;
      let progressBucket = -1;
      const timer = root.setTimeout(() => finish(new Error('片段处理超时，请保持页面在前台后重试。')), 5000 + duration * 1100);
      const abort = () => finish(signal.reason);
      function finish(error) {
        root.clearTimeout(timer);
        if (frame != null) root.cancelAnimationFrame(frame);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve();
      }
      function tick() {
        try {
          if (video.ended || video.currentTime >= end) {
            finish();
            return;
          }
          if (video.readyState >= 2) draw();
          const fraction = clamp((video.currentTime - start) / (end - start), 0, 1);
          const bucket = Math.floor(fraction * 10);
          if (bucket !== progressBucket) {
            progress('正在编码片段 · ' + (bucket * 10) + '%');
            progressBucket = bucket;
          }
          frame = root.requestAnimationFrame(tick);
        } catch (error) {
          finish(error);
        }
      }
      signal.addEventListener('abort', abort, { once: true });
      frame = root.requestAnimationFrame(tick);
    });
  }

  async function recordVideo(video, settings, geometry, signal, progress) {
    const targetSeconds = (settings.end - settings.start) / settings.speed;
    if (targetSeconds > maxClipSeconds + 1e-6 || targetSeconds < 0.15) {
      throw new RangeError('倍速后的片段时长须在 0.15–' + maxClipSeconds + ' 秒之间。');
    }
    const { canvas, context } = makeCanvas(...geometry.output, { alpha: false });
    if (typeof canvas.captureStream !== 'function' || typeof root.MediaRecorder !== 'function') {
      throw new Error('当前浏览器无法编码视频片段。可改用 PNG 抽帧。');
    }
    const sourceStart = await seekVideo(video, settings.start, signal);
    const draw = () => drawReframed(context, video, settings, geometry);
    const stream = canvas.captureStream(25);
    const types = ['video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
    const mimeType = types.find((type) => root.MediaRecorder.isTypeSupported(type));
    let recorder;
    try {
      recorder = new root.MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 3_000_000 } : undefined);
      const chunks = [];
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
      const assertRecording = () => {
        if (recorder.state !== 'recording') throw new Error('浏览器视频编码已中断。');
      };
      video.playbackRate = settings.speed;
      // Recording as a single file lets the browser finalize duration and seek information.
      recorder.start();
      draw();
      await awaitMedia(video, 'playing', () => video.play(), signal, '播放源片段');
      await monitorVideo(video, settings.end, targetSeconds, () => {
        assertRecording();
        draw();
      }, signal, progress);
      video.pause();
      assertRecording();
      await awaitMedia(recorder, 'stop', () => recorder.stop(), signal, '封装视频');
      const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'video/webm' });
      signal.throwIfAborted();
      if (!blob.size) throw new Error('视频片段为空，请尝试较长的范围。');
      return { blob, sourceStart, targetSeconds };
    } finally {
      video.pause();
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      for (const track of stream.getTracks()) track.stop();
    }
  }

  const secLabel = (value) => String(round(value, 2)) + ' s';
  const displayFile = (asset) => asset.sourcePath || asset.name;
  const stem = (asset) => asset.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || '媒体';

  function manifest(columns, rows, path = 'manifest.csv') {
    const quoted = (value) => {
      let text = String(value ?? '');
      if (typeof value === 'string' && /^[\s\ufeff]*[=+\-@]/u.test(text)) text = "'" + text;
      return '"' + text.replaceAll('"', '""') + '"';
    };
    const body = [columns, ...rows].map((row) => row.map(quoted).join(',')).join('\r\n');
    return { path, blob: new Blob(['\ufeff', body], { type: 'text/csv;charset=utf-8' }) };
  }

  function jsonManifest(value) {
    return { path: 'parameters.json', blob: new Blob([JSON.stringify(value, null, 2)], { type: 'application/json;charset=utf-8' }) };
  }

  function audioSelection(asset, settings) {
    const buffer = asset.info.buffer;
    if (!buffer) throw new Error('此文件暂无已解码的采样。');
    const rate = buffer.sampleRate;
    const start = Math.min(buffer.length - 1, Math.round(settings.start * rate));
    const end = Math.min(buffer.length, Math.round(settings.end * rate));
    if (end <= start || (end - start) * buffer.numberOfChannels > maxAudioSamples || (end - start) / rate > maxAudioSeconds + 0.001) {
      throw new RangeError('所选音频范围无有效采样或超出单次上限，请缩短范围（最多 ' + maxAudioSeconds + ' 秒）。');
    }
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i).subarray(start, end));
    return { channels, rate, start: start / rate, duration: (end - start) / rate };
  }

  function checkResampleCapacity(channels, rate, outputRate) {
    if (Math.ceil(channels[0].length * outputRate / rate) * channels.length > maxAudioSamples) {
      throw new RangeError('重采样后的数据超出单次上限，请缩短所选音频范围。');
    }
  }

  function activityRows(detected, offset) {
    return [['活动', detected.active], ['静音', detected.silence]].flatMap(([category, ranges]) =>
      ranges.map(({ start, end }) => [category, round(offset + start), round(offset + end), round(end - start)])
    ).sort((a, b) => a[1] - b[1]);
  }

  function activityPlot(detected, offset, threshold, title) {
    const stride = Math.max(1, Math.ceil(detected.frames.length / 160));
    const shown = detected.frames.filter((_, index) => index % stride === 0);
    return {
      type: 'line', title, labels: shown.map((frame) => secLabel(offset + frame.time)),
      values: shown.map((frame) => db(frame.rms)), overlay: threshold, min: -90, max: 0,
    };
  }

  function signalSummary(channels, rate) {
    const samples = channels[0].length;
    const { rms, peak } = audioLevel(channels, 0, samples);
    return { sampleRateHz: rate, channels: channels.length, samplesPerChannel: samples, durationSeconds: samples / rate,
      rmsDbfs: round(db(rms), 2), peakDbfs: round(db(peak), 2) };
  }

  async function audioPipeline(asset, { channels, rate, start }, settings, signal, progress = () => {}) {
    async function step(message) {
      signal?.throwIfAborted();
      progress(message);
      if (signal) {
        await new Promise((resolve) => root.setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
    }

    const outputRate = settings.outputRate || rate;
    checkResampleCapacity(channels, rate, outputRate);
    await step('读取源音频指标…');
    const input = signalSummary(channels, rate);
    const stages = [];
    let noiseFinding;
    let samples = channels;
    if (settings.pipelineDenoise) {
      const referenceSamples = Math.round(settings.reference * rate);
      if (referenceSamples >= samples[0].length) throw new RangeError('噪声参考时长应短于选定的音频范围。');
      await step('估计背景噪声并降噪…');
      const referenceInputRmsDbfs = round(db(audioLevel(samples, 0, referenceSamples).rms), 2);
      samples = reduceNoise(samples, rate, settings.reference, settings.strength);
      const referenceOutputRmsDbfs = round(db(audioLevel(samples, 0, referenceSamples).rms), 2);
      stages.push({ method: 'spectral-noise-gate', referenceStartSeconds: start, referenceDurationSeconds: referenceSamples / rate,
        strength: settings.strength, referenceInputRmsDbfs, referenceOutputRmsDbfs });
      noiseFinding = '降噪步骤使参考区间 RMS 从 ' + referenceInputRmsDbfs + ' dBFS 变为 ' + referenceOutputRmsDbfs + ' dBFS。';
    }
    if (outputRate !== rate) {
      await step('重采样至 ' + outputRate + ' Hz…');
      samples = resample(samples, rate, outputRate);
      stages.push({ method: 'band-limited-resample', inputRateHz: rate, outputRateHz: outputRate });
    }
    await step('计算输出增益…');
    let gain = 1;
    let limited = false;
    if (settings.pipelineNormalize) {
      ({ gain, limited } = normalization(samples, settings.normalization, settings.target));
      const useRms = settings.normalization === 'rms';
      stages.push({ method: useRms ? 'rms-normalization' : 'sample-peak-normalization', targetDbfs: settings.target, gain,
        ...(useRms ? { peakCeilingDbfs: -1, limited } : {}) });
    } else {
      const { peak } = audioLevel(samples, 0, samples[0].length);
      if (peak > 1) {
        gain = 1 / peak;
        stages.push({ method: 'peak-protection', peakCeilingDbfs: 0, gain });
      }
    }
    if (gain !== 1) samples = samples.map((channel) => channel.map((sample) => sample * gain));

    await step('对比处理前后的声音活动…');
    const before = findActivity(channels, rate, settings);
    const after = findActivity(samples, outputRate, settings);
    const { thresholdDb, frameMs, minActiveMs, gapMs } = settings;
    stages.push({ method: 'energy-activity-comparison', thresholdDbfs: thresholdDb, frameMs, minActiveMs, gapMs });
    const columns = ['信号', '区间', '相对起点（s）', '相对终点（s）', '时长（s）'];
    const rows = [['输入', before], ['输出', after]].flatMap(([name, detected]) => activityRows(detected, 0).map((row) => [name, ...row]));
    const output = signalSummary(samples, outputRate);

    await step('编码 WAV 并整理处理清单…');
    const path = stem(asset) + '_预处理.wav';
    const blob = wav(samples, outputRate, settings.bits);
    stages.push({ method: 'pcm-wav-encode', bitDepth: settings.bits });
    return {
      title: '音频预处理与活动对比',
      findings: [
        '源范围 ' + secLabel(start) + ' 至 ' + secLabel(start + input.durationSeconds) + '，输出 ' + outputRate + ' Hz · PCM ' + settings.bits + ' 位 · ' + output.channels + ' 声道。',
        'RMS 从 ' + input.rmsDbfs + ' dBFS 变为 ' + output.rmsDbfs + ' dBFS，采样峰值从 ' + input.peakDbfs + ' dBFS 变为 ' + output.peakDbfs + ' dBFS。',
        '同一阈值下活动占比从 ' + round(before.ratio * 100, 1) + '% 变为 ' + round(after.ratio * 100, 1) + '%。区间时间从所选范围起点计。',
        ...(noiseFinding ? [noiseFinding] : []),
        ...(limited ? ['RMS 增益受 −1 dBFS 采样峰值上限约束。'] : []),
      ],
      suggestions: ['活动检测依据窗口能量，持续背景音也可能达到阈值。指标在 PCM 量化前计算。'],
      columns, rows,
      plots: [activityPlot(before, 0, thresholdDb, '处理前 RMS 与阈值（dBFS）'), activityPlot(after, 0, thresholdDb, '处理后 RMS 与阈值（dBFS）')],
      files: [{ path, blob }],
      archive: stem(asset) + '_音频预处理.zip',
      extras: [manifest(columns, rows), jsonManifest({
        type: 'audio-preprocessing', version: 1, source: displayFile(asset), sourceRangeSeconds: [start, start + input.durationSeconds],
        sourceSampleRange: [Math.round(start * rate), Math.round(start * rate) + input.samplesPerChannel],
        measurementBasis: 'decoded-input-and-pre-quantization-output',
        input, stages, output: { file: path, ...output, bitDepth: settings.bits },
        activity: { timeBasis: 'seconds-from-selection-start', inputRatio: before.ratio, outputRatio: after.ratio },
      })],
    };
  }

  function runAudioPipeline(asset, settings, signal, progress) {
    const selection = audioSelection(asset, settings);
    const runLocally = () => audioPipeline(asset, selection, settings, signal, progress);
    if (!scriptUrl || typeof root.Worker !== 'function') return runLocally();
    let worker;
    try {
      worker = new root.Worker(scriptUrl);
    } catch {
      return runLocally();
    }
    return new Promise((resolve, reject) => {
      function finish() {
        signal.removeEventListener('abort', abort);
        worker.terminate();
      }
      function abort() {
        finish();
        reject(signal.reason);
      }
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      worker.onmessage = ({ data }) => {
        if (data.progress) return progress(data.progress);
        finish();
        if (data.error) reject(new Error(data.error));
        else resolve(data.report);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        finish();
        resolve(runLocally());
      };
      try {
        const channels = selection.channels.map((channel) => channel.slice());
        worker.postMessage({ asset: { name: asset.name, sourcePath: asset.sourcePath }, selection: { ...selection, channels }, settings },
          channels.map((channel) => channel.buffer));
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  function analyzeAudio(asset, action, settings) {
    const { channels, rate, start, duration } = audioSelection(asset, settings);
    const scope = '源范围 ' + secLabel(start) + ' 至 ' + secLabel(start + duration) + '，解码采样率 ' + rate + ' Hz。';
    if (action === 'features') {
      const analysis = audioFeatures(channels, rate, start, settings.featureWindow);
      return {
        title: '时域与频域特征',
        findings: [scope, '已计算 ' + analysis.rows.length + ' 个约 ' + secLabel(analysis.windowSeconds) +
          ' 的特征窗口。能量使用所有声道，频谱统计使用第 1 声道。'],
        plots: [analysis.rms, analysis.spectrum, analysis.spectrogram],
        columns: ['起点（s）', '终点（s）', 'RMS（dBFS）', '峰值（dBFS）', '过零率（次/s）', '主频（Hz）', '谱质心（Hz）', '85% 频谱滚降（Hz）'],
        rows: analysis.rows,
      };
    }
    if (action === 'activity' || (action === 'slice' && settings.sliceMode === 'active')) {
      const detected = findActivity(channels, rate, settings);
      if (action === 'activity') {
        return {
          title: '活动与静音检测',
          findings: [scope, '活动时间占 ' + round(detected.ratio * 100, 1) + '%，检测到 ' + detected.active.length + ' 段活动。'],
          suggestions: ['RMS 阈值识别声音活动，持续背景音也可能达到阈值。'],
          columns: ['区间', '源起点（s）', '源终点（s）', '时长（s）'],
          rows: activityRows(detected, start),
          plots: [activityPlot(detected, start, settings.thresholdDb, '检测窗 RMS 与阈值（dBFS）')],
        };
      }
      return sliceAudio(asset, channels, rate, start, detected.active, settings);
    }
    if (action === 'slice') return sliceAudio(asset, channels, rate, start, fixedSlices(duration, settings.sliceLength, settings.overlap), settings);

    const source = stem(asset);
    const process = (data, tail, outputRate = rate, gain = 1) => ({
      path: source + '_' + tail + '.wav',
      blob: wav(data, outputRate, settings.bits, gain),
    });
    if (action === 'format') {
      const outputRate = settings.outputRate || rate;
      checkResampleCapacity(channels, rate, outputRate);
      const result = resample(channels, rate, outputRate);
      return {
        title: '格式转换与重采样',
        findings: [scope, '输出 ' + outputRate + ' Hz · PCM ' + settings.bits + ' 位 · ' + channels.length + ' 声道。'],
        files: [process(result, outputRate + 'Hz_pcm' + settings.bits, outputRate)],
      };
    }
    if (action === 'denoise') {
      if (settings.reference >= duration) throw new RangeError('噪声参考时长应短于选定的音频范围。');
      const filtered = reduceNoise(channels, rate, settings.reference, settings.strength);
      const before = audioLevel(channels, 0, Math.round(settings.reference * rate));
      const after = audioLevel(filtered, 0, Math.round(settings.reference * rate));
      return {
        title: '频谱降噪',
        findings: [scope, '参考区间 RMS 从 ' + round(db(before.rms), 2) + ' dBFS 变为 ' + round(db(after.rms), 2) + ' dBFS。'],
        suggestions: ['选择开头有纯背景噪声的时间范围，试听确认所需声音的细节保留情况。'],
        files: [process(filtered, '频谱降噪')],
      };
    }
    if (action === 'split') {
      const byFrequency = settings.splitMethod === 'frequency';
      let tracks;
      let method;
      let parameters;
      if (byFrequency) {
        if (settings.crossover >= rate / 2) throw new RangeError('分频点必须低于解码采样率的一半。');
        const { low, high } = splitFrequency(channels, rate, settings.crossover);
        tracks = [['低频', low], ['高频', high]];
        method = settings.crossover + ' Hz 交叉频率，生成低频与高频两条互补音轨。';
        parameters = { method: 'frequency', crossoverHz: settings.crossover };
      } else {
        const { timeFrames, frequencyBins } = settings;
        const { harmonic, percussive } = splitHarmonicPercussive(channels, rate, timeFrames, frequencyBins);
        tracks = [['谐波', harmonic], ['打击瞬态', percussive]];
        method = '对短时频谱使用 ' + timeFrames + ' 帧的时间中值窗口与 ' + frequencyBins + ' 个频点的频率中值窗口，生成谐波与打击瞬态两条互补音轨。';
        parameters = { method: 'harmonic-percussive', timeFrames, frequencyBins, fftSize: separationFftSize, hopSamples: separationHop };
      }
      const peak = Math.max(...tracks.map(([, samples]) => audioLevel(samples, 0, samples[0].length).peak));
      const exportGain = peak > 1 ? 1 / peak : 1;
      const files = tracks.map(([name, samples]) => process(samples, name, rate, exportGain));
      return {
        title: byFrequency ? '互补频段分离' : '谐波与打击瞬态分离',
        findings: [scope, method, ...(exportGain < 1 ? ['两条音轨均应用 ' + round(db(exportGain), 2) + ' dB 的导出增益以避免削波。'] : [])],
        files,
        archive: source + (byFrequency ? '_频段.zip' : '_音源.zip'),
        extras: [jsonManifest({ source: displayFile(asset), start, end: start + duration, rate, bits: settings.bits, exportGain, ...parameters })],
      };
    }
    const gain = normalization(channels, settings.normalization, settings.target);
    return {
      title: settings.normalization === 'peak' ? '峰值归一化' : 'RMS 归一化',
      findings: [
        scope,
        '峰值 ' + round(db(gain.peak), 2) + ' → ' + round(db(gain.peak * gain.gain), 2) + ' dBFS，RMS ' +
          round(db(gain.rms), 2) + ' → ' + round(db(gain.rms * gain.gain), 2) + ' dBFS。' +
          (gain.limited ? ' 实际增益受 −1 dBFS 峰值上限约束。' : ''),
      ],
      files: [process(channels, settings.normalization + '_归一化', rate, gain.gain)],
    };
  }

  function sliceAudio(asset, channels, rate, offset, ranges, settings) {
    if (!ranges.length) throw new RangeError('此范围内没有符合条件的活动切片，请调整阈值或最短活动时长。');
    const totalSeconds = ranges.reduce((sum, range) => sum + range.end - range.start, 0);
    if (ranges.length > maxSlices || totalSeconds * rate * channels.length > maxAudioSamples) {
      throw new RangeError('切片超过单次导出容量（最多 ' + maxSlices + ' 段），请缩短范围或减少重叠。');
    }
    const columns = ['文件', '源文件', '源起点（s）', '源终点（s）', '时长（s）'];
    const rows = [];
    const files = ranges.map(({ start, end }, index) => {
      const first = Math.round(start * rate);
      const last = Math.min(channels[0].length, Math.round(end * rate));
      const path = 'slice_' + String(index + 1).padStart(2, '0') + '_' + round(offset + first / rate, 3).toFixed(3) + 's.wav';
      rows.push([path, displayFile(asset), round(offset + first / rate), round(offset + last / rate), round((last - first) / rate)]);
      return { path, blob: wav(channels.map((channel) => channel.subarray(first, last)), rate, settings.bits) };
    });
    return {
      title: '音频切片',
      findings: ['生成 ' + files.length + ' 个 ' + rate + ' Hz PCM ' + settings.bits + ' 位 WAV，清单附源时间范围。'],
      columns, rows, files, archive: stem(asset) + '_切片.zip', extras: [manifest(columns, rows)],
    };
  }

  function sceneResult(scan, settings) {
    const { count, at, cuts, step } = scan;
    const cutSet = new Set(cuts);
    const headers = ['源定位（s）', '对齐时间（s）', '平均亮度', '相邻帧 RGB 差异', '估计切点'];
    const page = (start, size) => Array.from({ length: Math.max(0, Math.min(size, count - start)) }, (_, i) => {
      const frame = at(start + i);
      return [round(frame.time), round(frame.time + settings.offset), round(frame.luminance, 4), round(frame.difference, 4), cutSet.has(frame.time) ? '切点' : ''];
    });
    function csv() {
      const parts = ['\ufeff', headers.join(',')];
      for (let i = 0; i < count; i += 2048) parts.push('\r\n', page(i, 2048).map(row => row.join(',')).join('\r\n'));
      return new Blob(parts, { type: 'text/csv;charset=utf-8' });
    }
    const rows = page(0, 50);
    const frames = [];
    const block = Math.max(1, Math.ceil(count / 256));
    for (let i = 0; i < count; i += block) {
      let peak = at(i);
      for (let j = i + 1; j < Math.min(count, i + block); j++) {
        const frame = at(j);
        if (frame.difference > peak.difference) peak = frame;
      }
      frames.push(peak);
    }
    const labels = frames.map((frame) => secLabel(frame.time + settings.offset));
    return {
      title: '场景切点检测',
      findings: [
        '比较 ' + count + ' 个采样时刻，间隔 ' + secLabel(step) + '，检出 ' + cuts.length + ' 个估计切点。逐时刻指标可按序号查阅并导出。',
        '时间轴偏移 ' + secLabel(settings.offset) + '，图表横轴采用对齐时间。',
        ...(block > 1 ? ['图中每 ' + block + ' 个时刻保留 RGB 差异最大的观测，两幅图使用相同的位置。'] : []),
      ],
      suggestions: ['相邻采样帧差异也会随运动和闪光上升。可缩短采样间隔并预览候选切点。'],
      columns: headers, rows, index: { count, page, csv },
      timeline: { times: cuts, start: settings.start, end: settings.end, offset: settings.offset },
      plots: [
        { type: 'line', title: '相邻帧 RGB 差异与切点阈值', labels, values: frames.map((frame) => frame.difference), min: 0, max: 1, overlay: settings.threshold },
        { type: 'line', title: '采样帧平均亮度', labels, values: frames.map((frame) => frame.luminance), min: 0, max: 1 },
      ],
    };
  }

  async function exportShots(video, asset, settings, geometry, meta, signal, progress) {
    const scan = await scanScenes(video, settings, signal, progress);
    const plan = shotFramePlan(settings.start, settings.end, scan.cuts, settings.frameValue);
    const rendered = await exportFrames(video, plan.map((frame) => frame.requestedTime), settings, geometry, signal, progress);
    const [width, height] = geometry.output;
    const files = [];
    const frames = plan.map(({ shot, frameInShot, start, end, requestedTime }, i) => {
      const path = 'shot_' + String(shot).padStart(2, '0') + '_frame_' + String(frameInShot).padStart(2, '0') + '.png';
      const { time, blob } = rendered[i];
      files.push({ path, blob });
      return { file: path, shot, frameInShot, estimatedStartSeconds: start, estimatedEndSeconds: end,
        requestedSeconds: requestedTime, mediaPositionSeconds: time, alignedPositionSeconds: time + settings.offset };
    });
    const columns = ['输出文件', '镜头', '镜头内序号', '估计起点（s）', '估计终点（s）', '请求时间（s）', '源定位（s）', '对齐定位（s）'];
    const rows = frames.map((frame) => [frame.file, frame.shot, frame.frameInShot, round(frame.estimatedStartSeconds), round(frame.estimatedEndSeconds),
      round(frame.requestedSeconds), round(frame.mediaPositionSeconds), round(frame.alignedPositionSeconds)]);
    const scene = sceneResult(scan, settings);
    const shotCount = plan.at(-1).shot;
    return {
      title: '按镜头抽帧与画面重组',
      findings: [scene.findings[0],
        '在 ' + shotCount + ' 个估计镜头内共生成 ' + files.length + ' 张 ' + width + ' × ' + height + ' PNG。',
        ...(files.length > 4 ? ['预览前 4 张画面，ZIP 包含全部画面。'] : []),
      ],
      suggestions: ['运动和闪光可能触发估计切点，采样间的短镜头可能漏检。源定位记录浏览器的跳转位置，极短镜头可能得到相同画面。'],
      columns, rows, plots: scene.plots, timeline: scene.timeline,
      files, archive: stem(asset) + '_镜头取帧.zip',
      extras: [manifest(columns, rows), { path: 'scene-scan.csv', blob: scene.index.csv() }, jsonManifest({
        type: 'shot-frame-preprocessing', version: 1, ...meta, sourceRangeSeconds: [settings.start, settings.end],
        sourceDimensionsPx: [video.videoWidth, video.videoHeight],
        stages: [
          { method: 'sampled-rgb-change', requestedIntervalSeconds: settings.scanStep, effectiveIntervalSeconds: scan.step,
            sampledFrames: scan.count, processingBatchSize: frameBatch, threshold: settings.threshold, minimumCutGapSeconds: settings.minGap },
          { method: 'even-bin-midpoints-per-estimated-shot', framesPerShot: settings.frameValue, maxOutputFrames: maxExportFrames },
          { method: 'crop-fit-flip-png', roiPercent: settings.roi, destinationPixels: geometry.destination },
        ],
        timestampBasis: 'requested-time-and-browser-media-position', cutPositionsSeconds: scan.cuts, shotCount, frames,
      })],
    };
  }

  async function analyzeVideo(asset, action, settings, signal, progress) {
    return decodeVideo(asset, signal, async (video) => {
      if (action === 'scan') return sceneResult(await scanScenes(video, settings, signal, progress), settings);
      const geometry = videoGeometry(video, settings);
      const [width, height] = geometry.output;
      const meta = { source: displayFile(asset), roiPixels: geometry.source, output: geometry.output, fit: settings.fit, flipHorizontal: settings.flipX, flipVertical: settings.flipY, offsetSeconds: settings.offset };
      if (action === 'frames' && settings.frameMode === 'shots') return exportShots(video, asset, settings, geometry, meta, signal, progress);
      if (action === 'clip') {
        const clip = await recordVideo(video, settings, geometry, signal, progress);
        const extension = clip.blob.type.includes('mp4') ? '.mp4' : '.webm';
        const path = 'clip_' + clip.sourceStart.toFixed(3) + '-' + settings.end.toFixed(3) + 's' + extension;
        const columns = ['输出文件', '源起点（s）', '源终点（s）', '对齐起点（s）', '对齐终点（s）', '倍速', '目标时长（s）', '输出尺寸'];
        const rows = [[path, round(clip.sourceStart), round(settings.end), round(clip.sourceStart + settings.offset), round(settings.end + settings.offset), settings.speed, round(clip.targetSeconds), width + ' × ' + height]];
        return {
          title: '重组视频片段',
          findings: ['源区间 ' + secLabel(clip.sourceStart) + ' 至 ' + secLabel(settings.end) + '，' + settings.speed + '× · ' + width + ' × ' + height + ' · 仅画面。'],
          columns, rows,
          files: [{ path, blob: clip.blob }],
          archive: stem(asset) + '_片段.zip',
          extras: [manifest(columns, rows), jsonManifest({ ...meta, sourceStart: clip.sourceStart, sourceEnd: settings.end, speed: settings.speed, audioTrack: false })],
        };
      }
      let times;
      let scene;
      if (action === 'frame') times = [settings.currentTime];
      else if (settings.frameMode === 'cuts') {
        scene = await scanScenes(video, settings, signal, progress);
        times = scene.cuts;
        if (!times.length) throw new Error('当前阈值下未检测到切点，请调整参数或选择等量抽帧。');
        if (times.length > maxExportFrames) throw new Error('切点超过单次抽帧上限 ' + maxExportFrames + ' 张，请缩短选定范围。');
      } else times = frameTimes(settings.start, settings.end, settings.frameMode, settings.frameValue);
      const files = await exportFrames(video, times, settings, geometry, signal, progress);
      const columns = ['输出文件', '源文件', '源定位（s）', '对齐时间（s）', '宽（px）', '高（px）'];
      const rows = files.map(({ path, time }) => [path, displayFile(asset), round(time), round(time + settings.offset), width, height]);
      return {
        title: action === 'frame' ? '当前帧重组预览' : '视频抽帧',
        findings: ['生成 ' + files.length + ' 张 ' + width + ' × ' + height + ' PNG，清单附源定位与对齐时间。'],
        columns, rows, files, archive: stem(asset) + '_抽帧.zip',
        extras: [manifest(columns, rows), jsonManifest(meta)],
        ...(scene ? { plots: sceneResult(scene, settings).plots } : {}),
      };
    });
  }

  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);

  function bytesLabel(size) {
    if (!Number.isFinite(size)) return '—';
    if (size < 1024) return size + ' B';
    if (size < 1024 * 1024) return round(size / 1024, 1) + ' KB';
    return round(size / (1024 * 1024), 1) + ' MB';
  }

  function tableMarkup(columns, rows, selected, ids) {
    return '<div class="table-scroll db-av-scroll" tabindex="0"><table class="data-table"><thead><tr>' +
      columns.map((column) => '<th scope="col">' + escape(column) + '</th>').join('') +
      '</tr></thead><tbody>' + rows.map((row, i) => '<tr' + (ids && ids[i] === selected ? ' class="db-av-selected"' : '') + '>' +
      row.map((value, j) => {
        const text = escape(value ?? '—');
        return '<td title="' + text + '">' + (ids && j === 0 ?
          '<button type="button" class="db-av-pick" data-av-file="' + escape(ids[i]) + '"' +
            (ids[i] === selected ? ' aria-current="true"' : '') + '>' + text + '</button>' : text) + '</td>';
      }).join('') + '</tr>').join('') + '</tbody></table></div>';
  }

  const graphColors = ['#e8ecf2', '#bfcbde', '#779ab5', '#376f9a', '#31506f', '#535973', '#5d6fbe', '#5e78ec'];

  function plotMarkup(plot) {
    return '<figure class="db-av-plot">' +
      '<figcaption>' + escape(plot.title) + '</figcaption>' +
      '<canvas role="img" aria-label="' + escape(plot.title) + '"></canvas>' +
      (plot.type === 'heatmap' ? '<p class="db-av-heat-key">−90 dBFS <span aria-hidden="true"></span> 0 dBFS</p>' : '') +
      '</figure>';
  }

  function drawPlot(canvas, plot) {
    const width = Math.round(canvas.clientWidth);
    const height = Math.round(canvas.clientHeight);
    if (!width || !height) return;
    const ratio = Math.min(2, root.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    ctx.fillStyle = '#f8f9fb';
    ctx.fillRect(0, 0, width, height);
    ctx.font = '11px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'middle';
    const horizontal = plot.type === 'bar' || plot.type === 'span';
    const left = horizontal ? Math.min(105, Math.floor(width / 3)) : plot.type === 'heatmap' ? 57 : 35;
    const right = Math.max(left + 1, width - 14);
    const top = 12;
    const bottom = height - 23;
    const innerWidth = right - left;
    const innerHeight = bottom - top;
    const toX = (fraction) => left + fraction * innerWidth;
    const toY = (fraction) => bottom - fraction * innerHeight;
    const text = (value, x, y, align = 'left', maximum) => {
      ctx.textAlign = align;
      ctx.fillStyle = '#4b5564';
      if (maximum == null) ctx.fillText(value, x, y);
      else ctx.fillText(value, x, y, maximum);
    };
    function segment(x1, y1, x2, y2, color = '#dbdfe5') {
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    if (horizontal) {
      const count = plot.values.length;
      const start = Math.min(0, ...(plot.starts || []));
      const end = Math.max(0.001, ...plot.values.map((value, i) => value + (plot.starts?.[i] || 0)));
      const x = (value) => toX((value - start) / (end - start));
      for (let i = 0; i <= 3; i++) {
        const value = start + i * (end - start) / 3;
        segment(x(value), top, x(value), bottom);
        text(String(round(value, 1)) + 's', x(value), bottom + 12, i === 3 ? 'right' : i === 0 ? 'left' : 'center');
      }
      const gap = innerHeight / Math.max(1, count);
      plot.values.forEach((value, i) => {
        const y = top + gap * (i + 0.5);
        const origin = plot.starts?.[i] || 0;
        const bar = Math.max(2, Math.min(15, gap * 0.63));
        text(plot.labels[i], left - 6, y, 'right', left - 8);
        ctx.fillStyle = i === plot.selected ? '#19335e' : '#5a87aa';
        ctx.fillRect(x(origin), y - bar / 2, Math.max(1, x(origin + value) - x(origin)), bar);
      });
      return;
    }
    if (plot.type === 'heatmap') {
      const rows = plot.matrix.length;
      const cols = plot.matrix[0]?.length || 0;
      if (!rows || !cols) return;
      const dx = innerWidth / cols;
      const dy = innerHeight / rows;
      for (let row = 0; row < rows; row++) {
        for (let i = 0; i < cols; i++) {
          const color = Math.floor(clamp((plot.matrix[row][i] + 90) / 90, 0, 1) * (graphColors.length - 1));
          ctx.fillStyle = graphColors[color];
          ctx.fillRect(left + i * dx, top + row * dy, dx + 0.5, dy + 0.5);
        }
      }
      text(plot.highLabel || '', left - 5, top + 2, 'right');
      text(plot.lowLabel || '', left - 5, bottom, 'right');
    } else {
      const values = plot.values;
      if (!values.length) return;
      const low = plot.min ?? Math.min(0, ...values);
      const high = Math.max(low + 0.0001, plot.max ?? Math.max(...values));
      const x = (i) => toX(values.length === 1 ? 0.5 : i / (values.length - 1));
      const y = (value) => toY(clamp((value - low) / (high - low), 0, 1));
      for (let i = 0; i <= 3; i++) {
        const value = low + i / 3 * (high - low);
        segment(left, y(value), right, y(value));
        text(round(value, 2), left - 5, y(value), 'right');
      }
      if (Number.isFinite(plot.overlay)) {
        ctx.setLineDash([4, 3]);
        segment(left, y(plot.overlay), right, y(plot.overlay), '#2c43a8');
        ctx.setLineDash([]);
      }
      ctx.strokeStyle = '#246691';
      ctx.fillStyle = '#246691';
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      values.forEach((value, i) => {
        if (i === 0) ctx.moveTo(x(i), y(value));
        else ctx.lineTo(x(i), y(value));
      });
      ctx.stroke();
      if (values.length === 1) {
        ctx.beginPath();
        ctx.arc(x(0), y(values[0]), 2.5, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    if (plot.labels.length) {
      text(plot.labels[0], left, bottom + 12);
      if (plot.labels.length > 1) text(plot.labels.at(-1), right, bottom + 12, 'right');
    }
  }

  function numericField(key, label, value, min, max, step) {
    return '<label class="field"><span>' + label + '</span><input type="number" data-av-field="' + key + '" value="' +
      value + '" min="' + min + '" max="' + max + '" step="' + step + '"></label>';
  }

  function selectField(key, label, options) {
    return '<label class="field"><span>' + label + '</span><select data-av-field="' + key + '">' +
      options.map(([value, text]) => '<option value="' + value + '">' + text + '</option>').join('') + '</select></label>';
  }

  function checkbox(key, label, checked = false) {
    return '<label class="db-av-check"><input type="checkbox" data-av-field="' + key + '"' + (checked ? ' checked' : '') + '>' + label + '</label>';
  }

  function audioForm() {
    return selectField('action', '处理任务', [
      ['features', '提取时域与频域特征'], ['pipeline', '清洗、重采样与活动对比'], ['activity', '检测声音活动与静音'], ['format', '格式转换与重采样'],
      ['denoise', '频谱降噪'], ['split', '音源分离'], ['normalize', '峰值或 RMS 归一化'], ['slice', '批量生成切片'],
    ]) +
      '<div class="db-av-fields">' + numericField('start', '源起点（s）', 0, 0, 0, 'any') + numericField('end', '源终点（s）', 0, 0, 0, 'any') + '</div>' +
      '<div class="db-av-fields" data-av-options="features">' + numericField('featureWindow', '特征窗口（s）', 0.25, 0.05, 5, 0.05) + '</div>' +
      '<fieldset class="db-av-roi" data-av-options="pipeline"><legend>可选清洗步骤</legend><div class="db-av-actions">' +
      checkbox('pipelineDenoise', '频谱降噪') + checkbox('pipelineNormalize', '电平归一化', true) + '</div>' +
      '<p class="db-av-note db-av-sequence">按设置依次降噪、重采样和归一化，接着对比活动区间并导出 WAV 和清单。</p></fieldset>' +
      '<div class="db-av-fields" data-av-options="denoise">' + numericField('reference', '起始噪声参考（s）', 0.4, 0.025, 5, 'any') +
      numericField('strength', '抑制系数', 1.6, 0.2, 5, 0.1) + '<p class="db-av-note">参考区间取所选范围开头，适用于该处只有背景噪声的音频。</p></div>' +
      '<div class="db-av-fields" data-av-options="format">' +
      selectField('outputRate', '输出采样率', [[0, '保持解码采样率'], ...[8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000].map((rate) => [rate, rate + ' Hz'])]) + '</div>' +
      '<div class="db-av-fields" data-av-options="split">' + selectField('splitMethod', '分离方法', [
        ['hpss', '谐波 / 打击瞬态'], ['frequency', '低频 / 高频交叉分频'],
      ]) + '</div>' +
      '<div class="db-av-fields" data-av-options="hpss">' + numericField('timeFrames', '时间中值窗口（帧）', 17, 3, maxMedianSpan, 2) +
      numericField('frequencyBins', '频率中值窗口（频点）', 17, 3, maxMedianSpan, 2) +
      '<p class="db-av-note" data-av-hpss-limit></p></div>' +
      '<div class="db-av-fields" data-av-options="frequency">' + numericField('crossover', '交叉频率（Hz）', 1000, 20, 24000, 1) + '</div>' +
      '<div class="db-av-fields" data-av-options="normalize">' +
      selectField('normalization', '标准', [['peak', '采样峰值'], ['rms', 'RMS 能量（峰值上限 −1 dBFS）']]) +
      numericField('target', '目标（dBFS）', -1, -60, 0, 'any') + '</div>' +
      '<div class="db-av-fields" data-av-options="slice">' +
      selectField('sliceMode', '切片依据', [['fixed', '固定片长'], ['active', '声音活动区间']]) + '</div>' +
      '<div class="db-av-fields" data-av-options="fixedSlices">' + numericField('sliceLength', '片长（s）', 2, 0.1, 30, 'any') +
      numericField('overlap', '重叠（s）', 0, 0, 29.9, 'any') + '</div>' +
      '<div class="db-av-fields" data-av-options="activity">' + numericField('thresholdDb', 'RMS 阈值（dBFS）', -35, -90, 0, 'any') +
      numericField('frameMs', '分析帧（ms）', 30, 10, 1000, 1) + numericField('minActiveMs', '最短活动（ms）', 120, 0, 5000, 1) +
      numericField('gapMs', '合并间隔（ms）', 120, 0, 2000, 1) + '</div>' +
      '<div class="db-av-fields" data-av-options="wav">' + selectField('bits', '导出格式', [[16, 'WAV · PCM 16 位'], [24, 'WAV · PCM 24 位']]) + '</div>';
  }

  function videoForm() {
    return selectField('action', '处理任务', [
      ['scan', '检测场景切点'], ['frames', '批量抽帧与重组'], ['frame', '重组当前预览帧'], ['clip', '重组视频片段（仅画面）'],
    ]) +
      '<div class="db-av-fields"><div data-av-options="range">' + numericField('start', '源起点（s）', 0, 0, 0, 'any') + '</div>' +
      '<div data-av-options="range">' + numericField('end', '源终点（s）', 0, 0, 0, 'any') + '</div>' +
      numericField('offset', '时间轴偏移（s）', 0, -86400, 86400, 'any') + '</div>' +
      '<div class="db-av-fields" data-av-options="frames">' + selectField('frameMode', '抽帧方式', [
        ['uniform', '等量均匀抽帧'], ['interval', '固定间隔抽帧'], ['cuts', '按检测切点抽帧'], ['shots', '每个镜头取代表帧'],
      ]) + '<div data-av-options="uniform">' + numericField('count', '数量', 6, 1, maxExportFrames, 1) + '</div>' +
      '<div data-av-options="interval">' + numericField('frameInterval', '抽帧间隔（s）', 1, 0.04, 600, 'any') + '</div>' +
      '<div data-av-options="shots">' + numericField('framesPerShot', '每镜头取帧数', 1, 1, maxFramesPerShot, 1) + '</div>' +
      '<p class="db-av-note db-av-sequence" data-av-options="shots">先估计镜头边界，再在每个镜头内等分取中点画面。单次最多导出 ' + maxExportFrames + ' 张。</p></div>' +
      '<div class="db-av-fields" data-av-options="scan">' + numericField('scanStep', '扫描间隔（s）', 0.5, 0.04, 600, 'any') +
      numericField('threshold', '切点阈值', 0.18, 0.01, 1, 0.01) + numericField('minGap', '最短切点间距（s）', 0.4, 0, 600, 'any') + '</div>' +
      '<fieldset class="db-av-roi" data-av-options="reframe"><legend>ROI 裁剪与画面重组</legend><div class="db-av-fields db-av-coordinates">' +
      numericField('roiX', '左边距（%）', 0, 0, 100, 'any') + numericField('roiY', '上边距（%）', 0, 0, 100, 'any') +
      numericField('roiW', '宽度（%）', 100, 0.1, 100, 'any') + numericField('roiH', '高度（%）', 100, 0.1, 100, 'any') + '</div><div class="db-av-fields">' +
      selectField('output', '输出画布', [['native', '裁剪比例 · 最大边 1,280 px'], ['640x360', '640 × 360 · 横向'], ['720x720', '720 × 720 · 方形'], ['360x640', '360 × 640 · 纵向']]) +
      selectField('fit', '适配方式', [['contain', '完整显示并留边'], ['cover', '等比填满画布']]) + '</div><div class="db-av-actions">' +
      checkbox('flipX', '水平翻转') + checkbox('flipY', '垂直翻转') + '</div></fieldset>' +
      '<div class="db-av-fields" data-av-options="clip">' + numericField('speed', '播放倍速', 1, 0.25, 4, 'any') +
      '<p class="db-av-note">输出 0.15–' + maxClipSeconds + ' 秒，编码期间请保持页面在前台。</p></div>';
  }

  function mount(host, { family, download, downloadZip, saveTable, onDiagnostic, onRun } = {}) {
    if (!host || !['audio', 'video'].includes(family)) throw new TypeError('音视频工作台的容器或数据类型无效。');
    const isAudio = family === 'audio';
    const label = isAudio ? '音频' : '视频';
    host.classList.add('db-av');
    host.innerHTML = '<p class="db-av-empty" data-av-empty>导入' + label + '或载入示例后，即可分析和处理。</p>' +
      '<div class="db-av-layout" data-av-workspace hidden><section class="db-av-card">' +
      '<header><div><h3>' + label + '数据集概览</h3><p class="muted" data-av-summary></p></div>' +
      '<button type="button" class="button secondary small" data-av-save-overview>保存概览表</button></header>' +
      '<div class="db-av-overview"><div data-av-catalog></div><div data-av-overview-plot></div></div></section>' +
      '<div class="db-av-columns"><section class="db-av-card db-av-preview"><header><h3>文件预览</h3></header><div class="db-av-body">' +
      '<label class="field"><span>当前文件</span><select data-av-select></select></label><div data-av-player></div>' +
      '<p class="db-av-note" data-av-player-note></p>' +
      (isAudio ? '<div data-av-preview-plot></div>' :
        '<div class="db-av-seek"><label class="field"><span>对齐定位（s）</span><input type="number" value="0" step="any" data-av-aligned-time></label>' +
        '<button type="button" class="button secondary small" data-av-seek-aligned>跳转</button></div>') + '</div></section>' +
      '<section class="db-av-card"><header><h3>' + label + '处理</h3></header><form class="db-av-body" data-av-form novalidate>' +
      (isAudio ? audioForm() : videoForm()) +
      '<div class="db-av-actions"><button type="submit" class="button primary small" data-av-run>运行分析</button>' +
      '<button type="button" class="button ghost small" data-av-cancel hidden>取消</button></div>' +
      '<output class="db-av-status" data-av-status role="status" aria-live="polite"></output></form></section></div>' +
      '<section class="db-av-card" data-av-result hidden></section></div>';

    const $ = (key) => host.querySelector('[data-av-' + key + ']');
    const control = (key) => host.querySelector('[data-av-field="' + key + '"]');
    const fields = [...host.querySelectorAll('[data-av-options]')];
    const offsets = new Map();
    const plotValues = new WeakMap();
    const resize = typeof root.ResizeObserver === 'function'
      ? new root.ResizeObserver((entries) => entries.forEach(({ target }) => {
        const plot = plotValues.get(target);
        if (plot) drawPlot(target, plot);
      }))
      : null;
    let dataset = null;
    let assets = [];
    let asset = null;
    let player = null;
    let activeJob = null;
    let result = null;
    let outputUrls = [];
    let alignedTarget = null;

    function setPlots(element, plots) {
      element.querySelectorAll('canvas').forEach((canvas) => resize?.unobserve(canvas));
      element.innerHTML = plots.map(plotMarkup).join('');
      setPlotData(element, plots);
    }

    function setPlotData(element, plots) {
      element.querySelectorAll('canvas').forEach((canvas, i) => {
        const plot = plots[i];
        if (!plot) return;
        plotValues.set(canvas, plot);
        drawPlot(canvas, plot);
        resize?.observe(canvas);
      });
    }

    function clearResult() {
      result = null;
      const panel = $('result');
      panel.querySelectorAll('canvas').forEach((canvas) => resize?.unobserve(canvas));
      panel.querySelectorAll('audio,video').forEach((media) => media.pause());
      panel.replaceChildren();
      panel.hidden = true;
      for (const url of outputUrls) root.URL.revokeObjectURL(url);
      outputUrls = [];
    }

    function status(message = '', error = false) {
      const output = $('status');
      output.textContent = message;
      output.classList.toggle('is-error', error);
    }

    function inventory() {
      const columns = isAudio
        ? ['文件', '时长（s）', '解码采样率（Hz）', '声道', '峰值（dBFS）', '近满幅帧（%）', '体积']
        : ['文件', '时长（s）', '宽（px）', '高（px）', '对齐起点（s）', '对齐终点（s）', '体积'];
      const rows = assets.map((entry) => {
        const info = entry.info;
        const size = bytesLabel(entry.file?.size ?? entry.size);
        const base = [displayFile(entry), round(info.duration, 3)];
        if (isAudio) return [...base, info.sampleRate, info.channels, round(db(info.peak), 2), round((info.clippedFraction ?? 0) * 100, 3), size];
        const offset = offsets.get(entry.id) || 0;
        return [...base, info.width, info.height, offset, round(offset + info.duration, 3), size];
      });
      return { columns, rows };
    }

    function overview() {
      const { columns, rows } = inventory();
      const duration = assets.reduce((total, entry) => total + entry.info.duration, 0);
      $('summary').textContent = dataset.name + ' · ' + label + '文件 ' + assets.length + ' 个 · 总时长 ' + secLabel(duration);
      $('catalog').innerHTML = tableMarkup(columns, rows, asset?.id, assets.map((entry) => entry.id));
      const subset = assets.slice(0, 10);
      setPlots($('overview-plot'), [{
        type: isAudio ? 'bar' : 'span',
        title: (isAudio ? '文件时长' : '对齐后的时间范围') + (assets.length > 10 ? ' · 前 10 个' : ''),
        labels: subset.map((entry) => entry.name),
        values: subset.map((entry) => entry.info.duration),
        starts: subset.map((entry) => offsets.get(entry.id) || 0),
        selected: subset.indexOf(asset),
      }]);
    }

    function diagnostic(report, preset) {
      if (!onDiagnostic || !dataset || !assets.length) return;
      const { columns, rows } = inventory();
      const duration = assets.reduce((total, entry) => total + entry.info.duration, 0);
      onDiagnostic({
        title: dataset.name + ' · ' + (preset || report?.title || label + '概览'),
        findings: ['包含 ' + assets.length + ' 个' + label + '文件，总时长 ' + secLabel(duration) + '。', ...(report?.findings || [])],
        suggestions: report?.suggestions || [],
        tables: [{ headers: columns, rows }, ...(report?.rows ? [{ headers: report.columns, rows: report.rows }] : [])],
        plots: [
          {
            title: '文件时长（s）', type: 'bar', labels: assets.slice(0, 16).map((entry) => entry.name),
            values: assets.slice(0, 16).map((entry) => entry.info.duration),
          },
          ...(report?.plots || []),
        ],
      });
    }

    function findAsset(id) {
      return assets.find((item) => String(item.id) === String(id));
    }

    function setPlaybackNote() {
      if (isAudio || !player || !asset) return;
      const time = player.currentTime;
      const offset = offsets.get(asset.id) || 0;
      $('player-note').textContent = '源时间 ' + secLabel(time) + ' · 对齐时间 ' + secLabel(time + offset);
    }

    function updateOptions() {
      const action = control('action').value;
      const visible = new Set([action]);
      if (isAudio) {
        if (!['features', 'activity'].includes(action)) visible.add('wav');
        if (action === 'pipeline') {
          visible.add('format').add('activity');
          if (control('pipelineDenoise').checked) visible.add('denoise');
          if (control('pipelineNormalize').checked) visible.add('normalize');
        }
        if (action === 'slice') visible.add(control('sliceMode').value === 'active' ? 'activity' : 'fixedSlices');
        if (action === 'split') visible.add(control('splitMethod').value);
      } else {
        if (action !== 'frame') visible.add('range');
        if (action !== 'scan') visible.add('reframe');
        if (action === 'frames') {
          const mode = control('frameMode').value;
          visible.add(mode);
          if (mode === 'cuts' || mode === 'shots') visible.add('scan');
        }
      }
      for (const field of fields) field.hidden = !visible.has(field.dataset.avOptions);
      const titles = {
        features: '提取特征', pipeline: '运行音频预处理', activity: '检测活动与静音', format: '转换为 WAV', denoise: '计算降噪结果',
        split: '生成分离音轨', normalize: '应用归一化', slice: '生成切片',
        scan: '扫描场景切点', frames: '生成抽帧', frame: '预览重组帧', clip: '生成视频片段',
      };
      $('run').textContent = host.querySelector('[data-recipes][data-batch]') ? '运行已选步骤' : titles[action];
    }

    function showAsset(next) {
      if (!next || next === asset) return;
      host.querySelector('[data-recipes]')?.dispatchEvent(new Event('reset-recipes'));
      cancel();
      clearResult();
      asset = next;
      player?.pause();
      const field = $('select');
      field.value = String(asset.id);
      player = root.document.createElement(family);
      player.controls = true;
      player.preload = 'metadata';
      player.playsInline = true;
      player.setAttribute('aria-label', asset.name + '预览');
      player.src = asset.url;
      $('player').replaceChildren(player);
      const info = asset.info;
      $('form').reset();
      control('start').max = info.duration;
      control('end').max = info.duration;
      control('end').value = isAudio ? Math.min(info.duration, maxAudioSeconds) : info.duration;
      if (isAudio) {
        const envelope = info.envelope || [];
        $('player-note').textContent = secLabel(info.duration) + ' · ' + info.sampleRate + ' Hz 解码采样率 · ' + info.channels + ' 声道';
        $('hpss-limit').textContent = '时间窗口每步约 ' + round(separationHop / info.sampleRate * 1000, 1) +
          ' ms，频点间距约 ' + round(info.sampleRate / separationFftSize, 1) + ' Hz。两个窗口取奇数，单次最长约 ' +
          separationLimit(info.sampleRate) + ' 秒。';
        setPlots($('preview-plot'), envelope.length ? [{
          type: 'line', title: '全段 RMS 包络', values: envelope, min: 0, max: Math.max(0.01, ...envelope),
          labels: envelope.map((_, i) => secLabel(i / envelope.length * info.duration)),
        }] : []);
      } else {
        control('offset').value = offsets.get(asset.id) || 0;
        $('aligned-time').value = alignedTarget ?? control('offset').value;
        player.addEventListener('timeupdate', setPlaybackNote);
        setPlaybackNote();
      }
      status(isAudio ? '单次最多处理 ' + maxAudioSeconds + ' 秒。' : '按所选间隔分块扫描整个区间，支持按采样序号查看。单个 ZIP 最多导出 ' + maxExportFrames + ' 张 PNG。');
      overview();
      updateOptions();
      diagnostic();
    }

    function setDataset(next) {
      const valid = next && next.family === family ? next : null;
      const nextAssets = valid?.assets.filter((entry) => entry.type === family && entry.url && entry.info?.duration > 0) || [];
      const same = valid?.id === dataset?.id && valid?.name === dataset?.name && nextAssets.length === assets.length &&
        nextAssets.every((entry, index) => entry === assets[index]);
      if (same) return;
      const previousId = valid?.id === dataset?.id ? asset?.id : null;
      if (valid?.id !== dataset?.id) {
        offsets.clear();
        alignedTarget = null;
      }
      dataset = valid;
      assets = nextAssets;
      asset = null;
      $('empty').hidden = assets.length > 0;
      $('workspace').hidden = assets.length === 0;
      if (!assets.length) {
        cancel();
        clearResult();
        player?.pause();
        $('player').replaceChildren();
        player = null;
        if (isAudio) setPlots($('preview-plot'), []);
        setPlots($('overview-plot'), []);
        return;
      }
      $('select').replaceChildren(...assets.map((entry) => new root.Option(displayFile(entry), String(entry.id))));
      showAsset(findAsset(previousId) || assets[0]);
    }

    function value(key) {
      return control(key).value;
    }

    function number(key) {
      const input = control(key);
      const n = Number(input.value);
      if (input.value === '' || !Number.isFinite(n) || n < Number(input.min) || n > Number(input.max) ||
          (['count', 'framesPerShot', 'frameMs', 'minActiveMs', 'gapMs'].includes(key) && !Number.isInteger(n))) {
        throw new RangeError(input.closest('label').querySelector('span').textContent + '需在 ' + input.min + '–' + input.max + ' 范围内。');
      }
      return n;
    }

    function activitySettings() {
      return {
        thresholdDb: number('thresholdDb'), frameMs: number('frameMs'), minActiveMs: number('minActiveMs'), gapMs: number('gapMs'),
      };
    }

    function readSettings(action) {
      const start = action === 'frame' ? 0 : number('start');
      const end = action === 'frame' ? asset.info.duration : number('end');
      if (end <= start) throw new RangeError('源终点必须晚于起点。');
      const base = { start, end };
      if (isAudio) {
        const sliceMode = value('sliceMode');
        if (action === 'features') return { ...base, featureWindow: number('featureWindow') };
        if (action === 'activity') return { ...base, ...activitySettings() };
        const output = { ...base, bits: Number(value('bits')) };
        if (action === 'pipeline') {
          const pipelineDenoise = control('pipelineDenoise').checked;
          const pipelineNormalize = control('pipelineNormalize').checked;
          return {
            ...output, ...activitySettings(), outputRate: Number(value('outputRate')), pipelineDenoise, pipelineNormalize,
            ...(pipelineDenoise ? { reference: number('reference'), strength: number('strength') } : {}),
            ...(pipelineNormalize ? { normalization: value('normalization'), target: number('target') } : {}),
          };
        }
        if (action === 'format') return { ...output, outputRate: Number(value('outputRate')) };
        if (action === 'denoise') return { ...output, reference: number('reference'), strength: number('strength') };
        if (action === 'split') {
          const splitMethod = value('splitMethod');
          return splitMethod === 'frequency' ? { ...output, splitMethod, crossover: number('crossover') } :
            { ...output, splitMethod, timeFrames: number('timeFrames'), frequencyBins: number('frequencyBins') };
        }
        if (action === 'normalize') return { ...output, normalization: value('normalization'), target: number('target') };
        return { ...output, sliceMode, ...(sliceMode === 'active' ? activitySettings() : { sliceLength: number('sliceLength'), overlap: number('overlap') }) };
      }
      const offset = number('offset');
      offsets.set(asset.id, offset);
      const frameMode = value('frameMode');
      const scene = action === 'scan' || (action === 'frames' && ['cuts', 'shots'].includes(frameMode))
        ? { scanStep: number('scanStep'), threshold: number('threshold'), minGap: number('minGap') }
        : {};
      if (action === 'scan') return { ...base, offset, ...scene };
      const output = value('output') === 'native' ? null : value('output').split('x').map(Number);
      const frameField = { uniform: 'count', interval: 'frameInterval', shots: 'framesPerShot' }[frameMode];
      const frameValue = action === 'frames' && frameField ? number(frameField) : null;
      return {
        ...base, ...scene, frameMode, frameValue, offset, output, fit: value('fit'), currentTime: player.currentTime,
        roi: [number('roiX'), number('roiY'), number('roiW'), number('roiH')],
        flipX: control('flipX').checked, flipY: control('flipY').checked, speed: action === 'clip' ? number('speed') : 1,
      };
    }

    function renderResult(report) {
      clearResult();
      result = report;
      const panel = $('result');
      const { title, findings, suggestions = [], files = [], archive, plots = [], rows, columns, timeline } = report;
      panel.innerHTML = '<header><h3>' + escape(title) + '</h3><div class="db-av-actions">' +
        (rows?.length && (!report.index || report.index.count === rows.length) ? '<button type="button" class="button secondary small" data-av-save-result>保存结果表</button>' : '') +
        (report.index ? '<button type="button" class="button secondary small" data-av-index-csv>下载全量采样索引 CSV</button>' : '') +
        (archive ? '<button type="button" class="button primary small" data-av-archive>下载含清单的 ZIP</button>' : '') +
        '</div></header><div class="db-av-body"><ul class="db-av-findings">' +
        [...findings, ...suggestions].map((message) => '<li>' + escape(message) + '</li>').join('') + '</ul>' +
        (plots.length ? '<div class="db-av-plots" data-av-result-plots></div>' : '') +
        (timeline?.times.length ? '<div class="db-av-actions db-av-cuts" aria-label="跳转到估计切点">' +
          timeline.times.slice(0, 30).map((time) => '<button type="button" class="button ghost small" data-av-jump="' + time +
            '" title="在播放器定位源时间 ' + secLabel(time) + '">' + secLabel(time + timeline.offset) + '</button>').join('') + '</div>' : '') +
        (files.length ? '<div class="db-av-outputs" data-av-outputs></div>' : '') +
        (report.index ? '<div class="actions"><label class="field">起始采样序号<input data-av-index-start type="number" min="1" step="1" max="' +
          report.index.count + '" value="1"></label><button type="button" class="button ghost small" data-av-index-page>查看索引</button></div>' +
          '<p data-av-index-range>第 1–' + rows.length + ' 项，共 ' + report.index.count + ' 项</p>' : '') +
        (rows?.length ? '<div data-av-rows>' + tableMarkup(columns, rows) + '</div>' : '') + '</div>';
      panel.hidden = false;
      if (plots.length) setPlots($('result-plots'), plots);
      for (const [i, file] of files.slice(0, 4).entries()) {
        const isImage = file.blob.type.startsWith('image/');
        const type = isImage ? 'img' : file.blob.type.startsWith('audio/') ? 'audio' : 'video';
        const container = root.document.createElement('figure');
        const media = root.document.createElement(type);
        if (isImage) media.alt = '重组画面 ' + file.path;
        else {
          media.controls = true;
          media.preload = 'metadata';
          media.playsInline = true;
          media.setAttribute('aria-label', file.path);
        }
        const url = root.URL.createObjectURL(file.blob);
        outputUrls.push(url);
        media.src = url;
        const caption = root.document.createElement('figcaption');
        caption.innerHTML = '<span title="' + escape(file.path) + '">' + escape(file.path) + '</span>' +
          '<button type="button" class="button secondary small" data-av-download="' + i + '">下载</button>';
        container.append(media, caption);
        $('outputs').append(container);
      }
    }

    function setBusy(busy) {
      $('run').disabled = busy;
      $('cancel').hidden = !busy;
      $('form').setAttribute('aria-busy', String(busy));
      for (const field of host.querySelectorAll('[data-av-field]')) field.disabled = busy;
    }

    function cancel() {
      if (!activeJob) return;
      activeJob.abort();
      activeJob = null;
      setBusy(false);
    }

    async function run(event, preset) {
      event?.preventDefault();
      if (!asset || activeJob) return;
      const action = value('action');
      let settings;
      try {
        settings = readSettings(action);
      } catch (error) {
        status(error.message, true);
        return;
      }
      player.pause();
      clearResult();
      const controller = new AbortController();
      const { signal } = controller;
      activeJob = controller;
      setBusy(true);
      const progress = (message) => { if (!signal.aborted) status(message); };
      progress('正在处理' + label + '…');
      try {
        const current = asset;
        await new Promise((resolve) => root.setTimeout(resolve, 32));
        signal.throwIfAborted();
        let report;
        if (action === 'pipeline') report = await runAudioPipeline(current, settings, signal, progress);
        else if (isAudio) report = analyzeAudio(current, action, settings);
        else report = await analyzeVideo(current, action, settings, signal, progress);
        signal.throwIfAborted();
        if (!preset) renderResult(report);
        diagnostic(report, preset);
        onRun?.({ title: report.title, sourceId: current.id, settings: { action, ...settings }, metrics: {
          处理秒数: settings.end - settings.start, 结果行数: report.index?.count ?? report.rows?.length ?? 0, 输出文件数: report.files?.length || 0,
          ...(report.timeline ? { 检出切点: report.timeline.times.length } : {})
        } });
        status('处理完成。');
        return report;
      } catch (error) {
        if (!signal.aborted) status(error.message || '处理失败。', true);
      } finally {
        if (activeJob === controller) {
          activeJob = null;
          setBusy(false);
        }
      }
    }

    async function save(name, columns, rows) {
      if (!saveTable) return;
      await saveTable(name + '.csv', { columns, rows: rows.map((row) => row.map((cell) => String(cell ?? ''))) });
      status('已保存为表格数据集。');
    }

    $('form').addEventListener('submit', event => {
      const batch = host.querySelector('[data-recipes][data-batch] [data-recipe-run]');
      if (batch) {
        event.preventDefault();
        batch.click();
      } else run(event);
    });
    $('select').addEventListener('change', () => showAsset(findAsset($('select').value)));
    $('form').addEventListener('change', (event) => {
      const key = event.target.dataset.avField;
      if (key === 'action') host.querySelector('[data-recipes]')?.dispatchEvent(new Event('reset-recipes'));
      if (key === 'offset') {
        try {
          offsets.set(asset.id, number('offset'));
          if (activeJob) cancel();
          clearResult();
          setPlaybackNote();
          overview();
          diagnostic();
          status('已更新时间轴偏移。');
        } catch (error) {
          status(error.message, true);
        }
      }
      if (key === 'normalization') control('target').value = value('normalization') === 'rms' ? -18 : -1;
      updateOptions();
    });
    host.addEventListener('click', async (event) => {
      const button = event.target.closest('button');
      if (!button || !asset) return;
      try {
        if (button.hasAttribute('data-av-file')) showAsset(findAsset(button.dataset.avFile));
        if (button.hasAttribute('data-av-cancel')) {
          cancel();
          status('处理已取消。');
        }
        if (button.hasAttribute('data-av-save-overview')) {
          const { columns, rows } = inventory();
          await save(dataset.name + ' · ' + label + '概览', columns, rows);
        }
        if (button.hasAttribute('data-av-save-result') && result) await save(asset.name + ' · ' + result.title, result.columns, result.rows);
        if (button.hasAttribute('data-av-index-csv') && result?.index) download(result.index.csv(), stem(asset) + '_采样索引.csv');
        if (button.hasAttribute('data-av-index-page') && result?.index) {
          const start = host.querySelector('[data-av-index-start]').valueAsNumber;
          if (!Number.isInteger(start) || start < 1 || start > result.index.count) throw new RangeError('请输入有效的采样序号。');
          const rows = result.index.page(start - 1, 50);
          host.querySelector('[data-av-rows]').innerHTML = tableMarkup(result.columns, rows);
          host.querySelector('[data-av-index-range]').textContent = '第 ' + start + '–' + (start + rows.length - 1) + ' 项，共 ' + result.index.count + ' 项';
        }
        if (button.hasAttribute('data-av-archive') && result?.archive) {
          await downloadZip(result.archive, [...result.files, ...(result.extras || [])].map(({ path, blob }) => ({ path, blob })));
        }
        if (button.hasAttribute('data-av-download') && result) {
          const file = result.files[Number(button.dataset.avDownload)];
          if (file) await download(file.blob, file.path);
        }
        if (button.hasAttribute('data-av-jump') && player) {
          player.pause();
          player.currentTime = Number(button.dataset.avJump);
          alignedTarget = player.currentTime + (offsets.get(asset.id) || 0);
          $('aligned-time').value = round(alignedTarget);
        }
        if (button.hasAttribute('data-av-seek-aligned')) {
          const input = $('aligned-time');
          const target = input.valueAsNumber;
          const offset = offsets.get(asset.id) || 0;
          const time = target - offset;
          if (!Number.isFinite(target) || time < -0.000001 || time > asset.info.duration + 0.000001) {
            throw new RangeError('对齐定位需在当前文件覆盖的 ' + secLabel(offset) + ' 至 ' + secLabel(offset + asset.info.duration) + ' 之间。');
          }
          alignedTarget = target;
          player.pause();
          player.currentTime = clamp(time, 0, Math.max(0, asset.info.duration - 0.001));
          setPlaybackNote();
          status('已定位到对齐时间 ' + secLabel(target) + '。');
        }
      } catch (error) {
        status(error.message || '操作失败。', true);
      }
    });
    function fillPreset(plan) {
      const offset = !isAudio && value('offset');
      $('form').reset();
      if (!isAudio) control('offset').value = offset;
      control('end').value = Math.min(30, asset.info.duration);
      for (const [key, next] of Object.entries(plan)) {
        const input = control(key);
        if (input.type === 'checkbox') input.checked = next;
        else input.value = next;
      }
      updateOptions();
    }
    return { setDataset, setBatchMode: updateOptions, readPreset() {
      const settings = {};
      for (const input of $('form').querySelectorAll('[data-av-field]')) {
        const key = input.dataset.avField;
        if (key !== 'offset') settings[key] = input.type === 'checkbox' ? input.checked : input.value;
      }
      return { settings };
    }, applyPreset(plan, { editing = false } = {}) {
      if (activeJob || !asset) throw new Error('请先确认已选择可读取的文件，且当前任务已完成。');
      if (!editing) clearResult();
      fillPreset(plan);
      status('');
    }, async runPreset() {
      return Boolean(await run());
    }, async runBatch({ batch }) {
      const original = asset;
      const outputs = [];
      function show(index) {
        renderResult(outputs[index].report);
        root.DataBeautyPresets.resultPicker($('result'), outputs, index, show);
      }
      const editing = this.readPreset().settings;
      try {
        for (const entry of batch) {
          fillPreset(entry.settings);
          const report = await run(null, entry.name);
          if (original !== asset) return false;
          if (!report) {
            status('「' + entry.name + '」' + $('status').textContent, true);
            if (outputs.length) show(0);
            return false;
          }
          outputs.push({ name: entry.name, report });
        }
      } finally {
        if (original === asset) fillPreset(editing);
      }
      show(0);
      return true;
    } };
  }

  if (commonJS) module.exports = {
    mount, resample, wav, normalization, findActivity, fixedSlices, reduceNoise, splitFrequency, splitHarmonicPercussive,
    audioFeatures, audioPipeline, measureFrame, selectCuts, frameTimes, shotFramePlan, reframeGeometry, scenePlan, metricBatch, sceneResult,
  };
  else if (audioWorker) root.onmessage = async ({ data: { asset, selection, settings } }) => {
    try {
      const report = await audioPipeline(asset, selection, settings, undefined, (progress) => root.postMessage({ progress }));
      root.postMessage({ report });
    } catch (error) {
      root.postMessage({ error: error.message || '音频处理失败。' });
    }
  };
  else root.DataBeautyAVWorkbench = { mount };
}(globalThis));
