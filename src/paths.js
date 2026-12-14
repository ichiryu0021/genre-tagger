'use strict';

// 统一的工作目录 / 资源目录解析。所有可写数据都落在 data/ 下，
// 也可用环境变量 GENRE_TAGGER_DATA 挪到别处（例如放到移动硬盘）。

const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const VENDOR_SRC = path.join(ROOT, 'vendor', 'genre-police', 'src');
const MODEL_DIR = process.env.GENRE_TAGGER_MODELS
  ? path.resolve(process.env.GENRE_TAGGER_MODELS)
  : path.join(ROOT, 'assets', 'models');

function dataDir() {
  const dir = process.env.GENRE_TAGGER_DATA
    ? path.resolve(process.env.GENRE_TAGGER_DATA)
    : path.join(ROOT, 'data');
  for (const sub of ['backups', 'reports', 'cache', 'tmp']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  return dir;
}

function newRunId() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join('');
}

module.exports = { ROOT, VENDOR_SRC, MODEL_DIR, dataDir, newRunId };
