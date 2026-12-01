const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function workbench() {
  const browser = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../dist/media.js'), 'utf8'), browser);
  const path = `${__dirname}/../dist/dataset-av.js`;
  if (fs.existsSync(path)) vm.runInNewContext(fs.readFileSync(path, 'utf8'), browser);
  assert.equal(typeof browser.DataBeautyAVWorkbench?.mount, 'function');
  return require(path);
}

function tone(frequency, amplitude, rate, length, offset = 0) {
  return Float32Array.from({ length }, (_, i) => amplitude * Math.sin(2 * Math.PI * frequency * (i + offset) / rate));
}

function rms(samples) {
  return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
}

function combine(first, second) {
  return first.map((value, i) => value + second[i]);
}

test('resampling keeps in-band audio and rejects high frequencies rather than aliasing them', () => {
  const { resample } = workbench();
  const low = resample([tone(1000, 0.5, 48000, 4800)], 48000, 8000)[0];
  const high = resample([tone(6000, 0.5, 48000, 4800)], 48000, 8000)[0];
  assert.equal(low.length, 800);
  assert.ok(Math.abs(rms(low.subarray(40, 760)) - 0.35355) < 0.003);
  assert.ok(rms(high.subarray(40, 760)) < 0.01);
});

test('writes little-endian 24-bit stereo PCM and pads an odd byte count', async () => {
  const { wav } = workbench();
  const stereo = Buffer.from(await wav([[0.5, -1], [-0.5, 1]], 16000, 24).arrayBuffer());
  assert.equal(stereo.readUInt16LE(34), 24);
  assert.equal(stereo.readUInt32LE(28), 96000);
  assert.deepEqual([...stereo.subarray(44)], [0, 0, 64, 0, 0, 192, 0, 0, 128, 255, 255, 127]);
  const odd = Buffer.from(await wav([[1]], 8000, 24).arrayBuffer());
  assert.equal(odd.readUInt32LE(4), 40);
  assert.equal(odd.readUInt32LE(40), 3);
  assert.equal(odd[47], 0);
});

test('complementary frequency separation isolates components and reconstructs their sum', () => {
  const { splitFrequency } = workbench();
  const low = tone(250, 0.4, 16000, 8000);
  const high = tone(3200, 0.3, 16000, 8000);
  const source = combine(low, high);
  const components = splitFrequency([source], 16000, 1000);
  assert.ok(rms(components.low[0].map((value, i) => value - low[i]).subarray(1024, -1024)) < 0.01);
  assert.ok(rms(components.high[0].map((value, i) => value - high[i]).subarray(1024, -1024)) < 0.01);
  assert.ok(rms(combine(components.low[0], components.high[0]).map((value, i) => value - source[i])) < 1e-6);
});

function toneWithTransient() {
  const rate = 16000;
  const sustained = tone(500, 0.4, rate, rate);
  let seed = 127;
  const transient = Float32Array.from({ length: rate }, (_, i) => {
    if (i < 8000 || i >= 8128) return 0;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 4294967296 - 0.5) * 0.9 * Math.exp(-(i - 8000) / 128);
  });
  return { rate, sustained, transient, source: combine(sustained, transient) };
}

test('harmonic and percussive separation distinguishes a sustained tone from a broadband transient', () => {
  const { splitHarmonicPercussive } = workbench();
  const { rate, sustained, transient, source } = toneWithTransient();
  const { harmonic, percussive } = splitHarmonicPercussive([source], rate, 17, 17);
  assert.ok(rms(harmonic[0].subarray(2400, 6800)) > 0.27);
  assert.ok(rms(percussive[0].subarray(2400, 6800)) < 0.02);
  const leakage = harmonic[0].subarray(8000, 8128).map((value, i) => value - sustained[i + 8000]);
  const burstError = percussive[0].subarray(8000, 8128).map((value, i) => value - transient[i + 8000]);
  assert.ok(rms(leakage) < 0.055);
  assert.ok(rms(burstError) < 0.055);
  assert.ok(rms(percussive[0].subarray(8000, 8128)) > 0.11);
});

test('the two separated WAV exports reconstruct the stereo input within PCM quantization error', async () => {
  const { splitHarmonicPercussive, wav } = workbench();
  const { rate, source } = toneWithTransient();
  const stereo = [source, source.map((sample) => -0.63 * sample)];
  const { harmonic, percussive } = splitHarmonicPercussive(stereo, rate, 15, 19);
  const outputs = await Promise.all([harmonic, percussive].map(async (channels) => Buffer.from(await wav(channels, rate, 24).arrayBuffer())));
  for (let i = 0; i < source.length; i++) {
    for (let channel = 0; channel < 2; channel++) {
      const offset = 44 + (i * 2 + channel) * 3;
      const reconstructed = outputs.reduce((value, bytes) => value + bytes.readIntLE(offset, 3) / 8388608, 0);
      assert.ok(Math.abs(reconstructed - stereo[channel][i]) < 4e-7);
    }
  }
});

test('harmonic and percussive separation bounds the processing window before allocating spectra', () => {
  const { splitHarmonicPercussive } = workbench();
  assert.throws(() => splitHarmonicPercussive([new Float32Array(48000 * 14)], 48000, 17, 17), /缩短/);
  assert.throws(() => splitHarmonicPercussive([Float32Array.of(0.1)], 16000, 12, 17), /奇数/);
});

test('spectral noise gating attenuates background learned from its reference window', () => {
  const { reduceNoise } = workbench();
  const rate = 16000;
  const background = tone(2400, 0.12, rate, rate);
  const signal = tone(500, 0.4, rate, rate).map((value, i) => i < 4000 ? 0 : value);
  const denoised = reduceNoise([combine(background, signal)], rate, 0.2, 1.8)[0];
  assert.ok(rms(denoised.subarray(800, 2900)) < 0.018);
  assert.ok(rms(denoised.subarray(7500, 15000).map((value, i) => value - signal[i + 7500])) < 0.022);
});

test('RMS gain calculation stops at the sample-peak ceiling', () => {
  const { normalization } = workbench();
  const result = normalization([Float32Array.of(0, 0, 0, 0.8)], 'rms', -3, -1);
  assert.ok(result.limited);
  assert.ok(Math.abs(result.gain * 0.8 - 0.89125) < 1e-5);
  assert.equal(normalization([Float32Array.of(0, 0)], 'peak', -3).gain, 1);
});

test('energy detection merges short silence and retains a duration-consistent silence complement', () => {
  const { findActivity } = workbench();
  const source = Float32Array.from({ length: 1000 }, (_, i) => (i >= 200 && i < 400) || (i >= 450 && i < 650) || (i >= 850 && i < 900) ? 0.3 : 0);
  const result = findActivity([source], 1000, { thresholdDb: -30, frameMs: 50, minActiveMs: 100, gapMs: 60 });
  assert.deepEqual(result.active, [{ start: 0.2, end: 0.65 }]);
  assert.deepEqual(result.silence, [{ start: 0, end: 0.2 }, { start: 0.65, end: 1 }]);
  assert.ok(Math.abs(result.ratio - 0.45) < 1e-10);
});

test('audio preprocessing compares input with the processed signal and archives an ordered recipe and PCM output', async () => {
  const { audioPipeline } = workbench();
  const rate = 16000;
  const background = tone(2600, 0.04, rate, rate);
  const active = tone(500, 0.18, rate, rate).map((value, i) => i >= 4800 && i < 12800 ? value : 0);
  const report = await audioPipeline({ name: 'speech.wav', sourcePath: 'recordings/speech.wav' },
    { channels: [combine(background, active)], rate, start: 5 }, {
      pipelineDenoise: true, reference: 0.24, strength: 1.8, outputRate: 8000,
      pipelineNormalize: true, normalization: 'peak', target: -3, bits: 24,
      thresholdDb: -35, frameMs: 20, minActiveMs: 100, gapMs: 20,
    });
  const recipe = JSON.parse(await report.extras.find((entry) => entry.path === 'parameters.json').blob.text());
  assert.equal(recipe.source, 'recordings/speech.wav');
  assert.deepEqual(recipe.sourceRangeSeconds, [5, 6]);
  assert.deepEqual(recipe.sourceSampleRange, [80000, 96000]);
  assert.deepEqual(recipe.stages.map(({ method }) => method), [
    'spectral-noise-gate', 'band-limited-resample', 'sample-peak-normalization', 'energy-activity-comparison', 'pcm-wav-encode',
  ]);
  assert.ok(recipe.stages[0].referenceOutputRmsDbfs < recipe.stages[0].referenceInputRmsDbfs - 18);
  assert.equal(recipe.activity.inputRatio, 1);
  assert.ok(Math.abs(recipe.activity.outputRatio - 0.5) < 0.06);
  assert.equal(recipe.output.peakDbfs, -3);
  assert.equal(recipe.activity.timeBasis, 'seconds-from-selection-start');
  assert.equal(report.rows.filter((row) => row[0] === '输出' && row[1] === '活动').length, 1);
  const bytes = Buffer.from(await report.files[0].blob.arrayBuffer());
  assert.equal(bytes.readUInt32LE(24), 8000);
  assert.equal(bytes.readUInt16LE(34), 24);
  assert.equal(bytes.readUInt32LE(40), 24000);
  let peak = 0;
  for (let i = 44; i < bytes.length; i += 3) peak = Math.max(peak, Math.abs(bytes.readIntLE(i, 3)));
  assert.ok(Math.abs(peak / 8388608 - 0.707946) < 1e-5);
});

test('cancelling audio preprocessing prevents a completed archive from being returned', async () => {
  const { audioPipeline } = workbench();
  const controller = new AbortController();
  let steps = 0;
  await assert.rejects(audioPipeline({ name: 'tone.wav' }, { channels: [tone(500, 0.2, 8000, 8000)], rate: 8000, start: 0 }, {
    pipelineNormalize: false, outputRate: 8000, bits: 16,
    thresholdDb: -35, frameMs: 20, minActiveMs: 100, gapMs: 20,
  }, controller.signal, () => {
    steps++;
    controller.abort();
  }), { name: 'AbortError' });
  assert.equal(steps, 1);
});

test('audio features report the actual tone, window times, and RMS in dBFS', () => {
  const { audioFeatures } = workbench();
  const result = audioFeatures([tone(500, 0.5, 16000, 8000)], 16000, 0.125, 0.25);
  assert.equal(result.rows[0][0], 0.125);
  assert.equal(result.rows[0][1], 0.375);
  assert.ok(Math.abs(result.rows[0][2] - (-9.0309)) < 0.02);
  assert.ok(Math.abs(result.rows[0][5] - 500) < 6);
  assert.ok(Math.abs(result.rows[0][6] - 500) < 6);
  assert.ok(result.spectrogram.matrix.length >= 20);
});

test('fixed slices retain a partial tail without producing redundant overlap-only slices', () => {
  const { fixedSlices } = workbench();
  assert.deepEqual(fixedSlices(2.5, 1, 0.2), [
    { start: 0, end: 1 }, { start: 0.8, end: 1.8 }, { start: 1.6, end: 2.5 },
  ]);
  assert.throws(() => fixedSlices(10, 0.25, 0.249), /切片/);
});

test('scene comparison detects a color cut from pixels, independent of equal brightness', () => {
  const { measureFrame } = workbench();
  const red = Uint8ClampedArray.of(200, 0, 0, 255);
  const green = Uint8ClampedArray.of(0, 59, 0, 255);
  const first = measureFrame(red);
  const same = measureFrame(red, red);
  const cut = measureFrame(green, red);
  assert.equal(same.difference, 0);
  assert.ok(Math.abs(first.luminance - cut.luminance) < 0.005);
  assert.ok(cut.difference > 0.3);
});

test('scenes and frame plans respect time ranges, sample caps, and minimum cut spacing', () => {
  const { selectCuts, frameTimes } = workbench();
  const metrics = [{ time: 1, difference: 0 }, { time: 1.5, difference: 0.3 }, { time: 1.6, difference: 0.5 }, { time: 2.5, difference: 0.4 }];
  assert.deepEqual(selectCuts(metrics, 0.2, 0.4), [1.5, 2.5]);
  assert.deepEqual(frameTimes(1, 3, 'uniform', 2), [1.5, 2.5]);
  assert.deepEqual(frameTimes(1, 3, 'interval', 0.75), [1, 1.75, 2.5]);
  assert.equal(frameTimes(0, 60, 'interval', 0.25).length, 240);
  assert.throws(() => frameTimes(0, 61, 'interval', 0.25), /上限/);
});

test('shot sampling chooses internal midpoints for every estimated shot, including a single-shot range', () => {
  const { shotFramePlan } = workbench();
  assert.deepEqual(shotFramePlan(1, 5, [3, 3, 5], 2), [
    { shot: 1, frameInShot: 1, start: 1, end: 3, requestedTime: 1.5 },
    { shot: 1, frameInShot: 2, start: 1, end: 3, requestedTime: 2.5 },
    { shot: 2, frameInShot: 1, start: 3, end: 5, requestedTime: 3.5 },
    { shot: 2, frameInShot: 2, start: 3, end: 5, requestedTime: 4.5 },
  ]);
  assert.deepEqual(shotFramePlan(1, 3, [], 1), [{ shot: 1, frameInShot: 1, start: 1, end: 3, requestedTime: 2 }]);
  assert.equal(shotFramePlan(0, 7, [1, 2, 3, 4, 5, 6], 4).length, 28);
  assert.throws(() => shotFramePlan(0, 61, Array.from({ length: 60 }, (_, i) => i + 1), 4), /240/);
});

test('ROI recomposition positions a cropped source within a letterboxed output', () => {
  const { reframeGeometry } = workbench();
  assert.deepEqual(reframeGeometry(1920, 1080, [25, 0, 50, 100], [640, 360], 'contain'), {
    source: [480, 0, 960, 1080], output: [640, 360], destination: [160, 0, 320, 360],
  });
  assert.throws(() => reframeGeometry(1920, 1080, [75, 0, 50, 100]), /ROI/);
});
