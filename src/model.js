'use strict';

// Discogs-EffNet bsdynamic（400 类）离线推理。
// 前端与聚合逻辑直接复用 genre-police 的 audio-genre-model.js：
//   - 16 kHz Mel 前端（512/256，96 带）
//   - 2.048 s 窗口（32768 采样）、步长 15872（AutoVJ analysis-worker 的取窗）
//   - 窗口 RMS 门槛过滤（0.0015），激活值取均值
//   - aggregateGenreScores：400 类 -> 视觉主题分数（1 / 0.35 / 0.15 加权融合）
// 与 VJprg 的 genre_classifier.cpp 是同一套数学（VJprg 取 48 patch 中位数，
// AutoVJ 整曲取窗口均值），这里沿用 AutoVJ 的整曲均值，并做批推理加速。

const fs = require('node:fs');
const path = require('node:path');
const ort = require('onnxruntime-node');
const { MODEL_DIR } = require('./paths');
const model = require('../vendor/genre-police/src/audio-genre-model');

const WINDOW = 32768;
const WINDOW_HOP = 15872;
const RMS_FLOOR = 0.0015;
const PATCH_FRAMES = model.PATCH_FRAMES;
const MEL_BANDS = model.MEL_BANDS;
const PATCH_VALUES = PATCH_FRAMES * MEL_BANDS;

let shared = null;

class EffnetGenreModel {
  constructor(options = {}) {
    this.modelDir = options.modelDir || MODEL_DIR;
    this.batch = Math.max(1, options.batch || 8);
    this.threads = Math.max(1, options.threads || 1);
    this.session = null;
    this.classes = null;
    this.inputName = null;
    this.extractor = null;
  }

  static async load(options = {}) {
    if (!shared) {
      const instance = new EffnetGenreModel(options);
      await instance.init();
      shared = instance;
    }
    return shared;
  }

  static get loaded() {
    return shared;
  }

  async init() {
    const onnx = path.join(this.modelDir, 'discogs-effnet-bsdynamic-1.onnx');
    const meta = path.join(this.modelDir, 'discogs-effnet-bsdynamic-1.json');
    if (!fs.existsSync(onnx)) throw new Error(`找不到模型：${onnx}`);
    if (!fs.existsSync(meta)) throw new Error(`找不到类别表：${meta}`);
    this.classes = JSON.parse(fs.readFileSync(meta, 'utf8')).classes;
    if (!Array.isArray(this.classes) || this.classes.length !== 400) {
      throw new Error('类别表不是 400 类，模型与 json 可能不匹配');
    }
    this.session = await ort.InferenceSession.create(onnx, {
      executionProviders: ['cpu'],
      intraOpNumThreads: this.threads,
      interOpNumThreads: 1
    });
    this.inputName = this.session.inputNames[0];
    this.extractor = new model.MusiCnnMelExtractor();
  }

  windowStarts(sampleCount) {
    const starts = [];
    for (let at = 0; at + WINDOW <= sampleCount; at += WINDOW_HOP) starts.push(at);
    if (!starts.length && sampleCount) starts.push(0);
    if (starts.length && sampleCount - (starts[starts.length - 1] + WINDOW) >= WINDOW_HOP / 2) {
      starts.push(starts[starts.length - 1] + WINDOW_HOP);
    }
    return starts;
  }

  /**
   * @param {Float32Array} samples 16 kHz 单声道
   * @returns {Promise<object>} aggregateGenreScores 结果 + 统计
   */
  async classify(samples, { signal, onProgress } = {}) {
    if (!this.session) throw new Error('模型未初始化');
    const starts = this.windowStarts(samples.length);
    if (!starts.length) {
      return {
        id: 'unknown', confidence: 0, margin: 0, scores: {}, ranked: [],
        accepted: 0, skipped: 0, windows: 0
      };
    }
    const sum = new Float64Array(this.classes.length);
    let accepted = 0;
    let skipped = 0;
    let buffer = new Float32Array(this.batch * PATCH_VALUES);
    let queued = 0;

    const flush = async () => {
      if (!queued) return;
      if (signal?.aborted) throw new Error('已取消');
      const data = queued === this.batch ? buffer : buffer.subarray(0, queued * PATCH_VALUES);
      const input = new ort.Tensor('float32', data, [queued, PATCH_FRAMES, MEL_BANDS]);
      const output = await this.session.run({ [this.inputName]: input });
      const name = this.session.outputNames.find((key) => output[key].dims.at(-1) === 400);
      if (!name) throw new Error('模型没有 400 类输出');
      const activations = output[name].data;
      for (let row = 0; row < queued; row += 1) {
        const offset = row * 400;
        for (let index = 0; index < 400; index += 1) sum[index] += activations[offset + index];
      }
      accepted += queued;
      queued = 0;
    };

    for (let cursor = 0; cursor < starts.length; cursor += 1) {
      if (signal?.aborted) throw new Error('已取消');
      const start = starts[cursor];
      const chunk = new Float32Array(WINDOW);
      const end = Math.min(samples.length, start + WINDOW);
      chunk.set(samples.subarray(start, end), 0);
      let energy = 0;
      for (let index = 0; index < WINDOW; index += 1) energy += chunk[index] * chunk[index];
      if (Math.sqrt(energy / WINDOW) < RMS_FLOOR) {
        skipped += 1;
      } else {
        const mel = this.extractor.transform(chunk);
        const patch = model.buildPatchTensor(mel, [Math.max(0, mel.frames - PATCH_FRAMES)]);
        buffer.set(patch, queued * PATCH_VALUES);
        queued += 1;
        if (queued >= this.batch) {
          await flush();
          buffer = new Float32Array(this.batch * PATCH_VALUES);
        }
      }
      if (onProgress && cursor % 3 === 0) {
        onProgress({ fraction: (cursor + 1) / starts.length, accepted, skipped });
      }
    }
    await flush();

    if (!accepted) {
      return {
        id: 'unknown', confidence: 0, margin: 0, scores: {}, ranked: [],
        accepted: 0, skipped, windows: starts.length
      };
    }
    const scores = Float32Array.from(sum, (value) => value / accepted);
    const result = model.aggregateGenreScores(scores, this.classes);
    return {
      ...result,
      accepted,
      skipped,
      windows: starts.length,
      model: 'discogs-effnet-bsdynamic-1'
    };
  }

  async dispose() {
    const session = this.session;
    this.session = null;
    if (session) await session.release();
  }
}

async function releaseShared() {
  if (!shared) return;
  const instance = shared;
  shared = null;
  await instance.dispose();
}

module.exports = { EffnetGenreModel, releaseShared, WINDOW, WINDOW_HOP, RMS_FLOOR };
