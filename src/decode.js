'use strict';

// 用 ffmpeg 把任意受支持的音频解码成 16 kHz 单声道，再交给
// genre-police 的 Mel 前端（SAMPLE_RATE=16000）。
//
// 说明：AutoVJ 走的是 native recognizer 的 Media Foundation 解码；这里用 ffmpeg
// 是为了不依赖那个带指纹库的 exe。重采样由 ffmpeg 完成（-ar 16000 -ac 1），
// 与参考实现（windowed-sinc + 0.94 cutoff）有极小数值差异，不影响 400 类模型。

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { dataDir } = require('./paths');

function ffmpegPath() {
  const fromEnv = process.env.GENRE_TAGGER_FFMPEG;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  return 'ffmpeg';
}

function readWav16(buffer) {
  if (buffer.length < 44) throw new Error('WAV 太短');
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是 RIFF/WAVE');
  }
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let format = 0;
  let dataOffset = -1;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > buffer.length) {
      // 末块可能被截断（管道/中断），按可用长度处理。
      if (id === 'data') {
        dataOffset = start;
        dataBytes = Math.max(0, buffer.length - start);
      }
      break;
    }
    if (id === 'fmt ') {
      format = buffer.readUInt16LE(start);
      channels = buffer.readUInt16LE(start + 2);
      sampleRate = buffer.readUInt32LE(start + 4);
      bits = buffer.readUInt16LE(start + 14);
    } else if (id === 'data') {
      dataOffset = start;
      dataBytes = size;
    }
    offset = start + size + (size & 1);
  }
  if (dataOffset < 0) throw new Error('WAV 缺少 data 块');
  if (format !== 1 || bits !== 16) throw new Error(`意外的 WAV 格式 format=${format} bits=${bits}`);
  const frames = Math.floor(dataBytes / (2 * Math.max(1, channels)));
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      sum += buffer.readInt16LE(dataOffset + (frame * channels + channel) * 2);
    }
    samples[frame] = sum / (channels * 32768);
  }
  return { samples, sampleRate, channels };
}

function runFfmpeg(args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), args, { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => reject(new Error(`无法启动 ffmpeg：${error.message}`)));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else if (signal?.aborted) reject(new Error('已取消'));
      else reject(new Error(`ffmpeg 失败(${code})：${stderr.trim().split('\n').slice(-3).join(' ')}`));
    });
    if (signal) {
      const abort = () => child.kill();
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
  });
}

/**
 * 解码为 16 kHz 单声道 Float32 采样。
 * @returns {Promise<{samples: Float32Array, durationSec: number}>}
 */
async function decodeToMono16k(file, { signal } = {}) {
  const tmp = path.join(
    dataDir(),
    'tmp',
    `dec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.wav`
  );
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', file,
    '-map', '0:a:0',
    '-vn', '-ac', '1', '-ar', '16000',
    '-c:a', 'pcm_s16le',
    '-f', 'wav', '-y', tmp
  ];
  try {
    await runFfmpeg(args, { signal });
    const buffer = await fs.promises.readFile(tmp);
    const { samples } = readWav16(buffer);
    return { samples, durationSec: samples.length / 16000 };
  } finally {
    fs.promises.unlink(tmp).catch(() => {});
  }
}

function probeFfmpeg() {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath(), ['-version'], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.on('error', () => resolve({ ok: false, version: '', path: ffmpegPath() }));
    child.on('close', (code) => resolve({
      ok: code === 0,
      version: (out.split('\n')[0] || '').trim(),
      path: ffmpegPath()
    }));
  });
}

module.exports = { decodeToMono16k, probeFfmpeg, readWav16, ffmpegPath };
