const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const media = require('../dist/media.js');

test('classifies data from browser MIME hints and common filename extensions', () => {
  const cases = [
    ['采样.CSV', 'text/plain', 'table'],
    ['', 'text/tab-separated-values; charset=utf-8', 'table'],
    ['subtitle.SRT', 'application/octet-stream', 'text'],
    ['README.md', '', 'text'],
    ['', 'text/vtt', 'text'],
    ['sound.wav', '', 'audio'],
    ['recording.webm', 'audio/webm', 'audio'],
    ['clip.mov', '', 'video'],
    ['', 'video/mp4', 'video'],
    ['frame.webp', '', 'image'],
    ['', 'image/png', 'image'],
    ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'table'],
    ['records.jsonl', '', 'table'],
    ['records.JSONL.XZ', 'application/x-xz', 'table'],
    ['records.ndjson.xz', '', 'table'],
    ['unknown.xz', 'application/x-xz', 'unknown'],
  ];
  for (const [name, mime, expected] of cases) {
    assert.equal(media.classifyFile(name, mime), expected, `${name} ${mime}`);
  }
});

test('measures mixed line endings and Unicode without changing the text preview', () => {
  assert.deepEqual(media.inspectText(' 设备🙂  \r\n\r\n设备🙂\r  压力\t', 'notes.txt'), {
    lineCount: 4,
    nonEmptyCount: 3,
    characterCount: 17,
    duplicateLines: 1,
    lines: [' 设备🙂  ', '', '设备🙂', '  压力\t'],
    cues: [],
  });
  assert.equal(media.inspectText('').lineCount, 0);
});

test('normalizes text to NFC with LF while preserving indentation and line-edge spaces', () => {
  assert.equal(media.normalizeText('\uFEFF  Cafe\u0301\t\r\n \t\r  设备运行\t \r\n'), '  Café\t\n \t\n  设备运行\t \n');
});

test('reads SubRip timestamps in seconds and skips malformed cues', () => {
  const srt = [
    '1', '01:02:03,125 --> 01:02:06,500', '第一行', '第二行', '',
    '2', '00:00:05,000 --> 00:00:04,000', '结束时间提前', '',
    '3', '00:71:00,000 --> 00:71:01,500', '无效分钟', '',
    '4', '01:02:07,000 --> 01:02:08,250', '下一条', '',
  ].join('\r\n');
  assert.deepEqual(media.inspectText(srt, '作业.SRT').cues, [
    { start: 3723.125, end: 3726.5, text: '第一行\n第二行' },
    { start: 3727, end: 3728.25, text: '下一条' },
  ]);
  assert.deepEqual(media.inspectText(srt, 'notes.txt').cues, []);
});

test('reads WebVTT cue settings, optional identifiers, and hourless timestamps', () => {
  const vtt = [
    '\uFEFFWEBVTT 设备记录', 'Kind: captions', '',
    'NOTE example', '00:00.000 --> 00:02.000', '注释', '',
    'STYLE', '::cue { color: white }', '',
    'region-a', '00:00.500 --> 00:01.250 line:90% position:25%', '启动', '',
    '00:01.375 --> 00:02.750', '稳定', '',
  ].join('\n');
  assert.deepEqual(media.inspectText(vtt, 'captions.vtt').cues, [
    { start: 0.5, end: 1.25, text: '启动' },
    { start: 1.375, end: 2.75, text: '稳定' },
  ]);
});

async function wavBytes(blob) {
  assert.equal(blob.type, 'audio/wav');
  return Buffer.from(await blob.arrayBuffer());
}

test('writes little-endian stereo PCM with interleaved 16-bit samples and RIFF sizes', async () => {
  const audio = media.encodeWav([[-2, 0, 1], [1, -0.5, 0.5]], 16000);
  const bytes = await wavBytes(audio);
  assert.equal(bytes.length, 56);
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(4), 48);
  assert.equal(bytes.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(bytes.readUInt32LE(16), 16);
  assert.equal(bytes.readUInt16LE(20), 1);
  assert.equal(bytes.readUInt16LE(22), 2);
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(bytes.readUInt32LE(28), 64000);
  assert.equal(bytes.readUInt16LE(32), 4);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.toString('ascii', 36, 40), 'data');
  assert.equal(bytes.readUInt32LE(40), 12);
  assert.deepEqual([44, 46, 48, 50, 52, 54].map((offset) => bytes.readInt16LE(offset)),
    [-32768, 32767, 0, -16384, 32767, 16384]);
  assert.throws(() => media.encodeWav([[0, 0], [0]], 16000), RangeError);
});

test('uses the measured peak to scale exported audio to the requested dBFS', async () => {
  const buffer = {
    numberOfChannels: 1,
    sampleRate: 8000,
    getChannelData: () => Float32Array.of(0.125, -0.25, 0),
  };
  const bytes = await wavBytes(media.normalizedAudio({ buffer, peak: 0.25 }, -6.020599913279624));
  assert.equal(bytes.readUInt32LE(24), 8000);
  assert.deepEqual([44, 46, 48].map((offset) => bytes.readInt16LE(offset)), [8192, -16384, 0]);

  const silentBuffer = { ...buffer, getChannelData: () => Float32Array.of(0, 0) };
  const silentBytes = await wavBytes(media.normalizedAudio({ buffer: silentBuffer, peak: 0 }));
  assert.equal(silentBytes.readUInt32LE(44), 0);
});

function rms(bytes, startSecond, endSecond) {
  const sampleRate = bytes.readUInt32LE(24);
  let sum = 0;
  for (let sample = startSecond * sampleRate; sample < endSecond * sampleRate; sample++) {
    const value = bytes.readInt16LE(44 + 2 * sample) / 32768;
    sum += value * value;
  }
  return Math.sqrt(sum / ((endSecond - startSecond) * sampleRate));
}

test('renders a deterministic eight-second demo whose amplitude follows vibration levels', async () => {
  const signal = [0.1, 0.1, 0.1, 0.1, 1, 1, 1, 1];
  const bytes = await wavBytes(media.createDemoAudio(signal));
  const again = await wavBytes(media.createDemoAudio(signal));
  assert.deepEqual(bytes, again);
  assert.equal(bytes.readUInt16LE(22), 1);
  assert.equal(bytes.readUInt32LE(40) / (2 * bytes.readUInt32LE(24)), 8);
  assert.ok(rms(bytes, 0, 1) > 0.005);
  assert.ok(rms(bytes, 6, 7) > 3 * rms(bytes, 0, 1));
  assert.ok(rms(bytes, 6, 7) < 0.18);
});

test('loads as a classic script with a browser global', () => {
  const source = fs.readFileSync(require.resolve('../dist/media.js'), 'utf8');
  const browser = { Blob };
  vm.runInNewContext(source, browser);
  assert.equal(browser.DataBeautyMedia.classifyFile('samples.tsv'), 'table');
});
