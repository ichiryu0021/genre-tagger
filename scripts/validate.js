'use strict';

// 只读验证脚本：在目录里按顶层子目录分层抽样，跑一遍分析，再和“期望流派”比对。
// 全程 write=false，不会改动任何文件。
//
// 用法：
//   node scripts/validate.js <音乐根目录> [选项]
//
// 选项：
//   --per N          每个顶层目录抽几首（默认 2）
//   --expect 文件    期望映射 JSON：{ "文件夹名": "family 或 genre id" | ["a","b"] }
//                    不给就用 genre-police 的标签规则去解析文件夹名（能归类的才算）
//   --online         启用在线目录查询
//   --seed N         抽样随机种子（默认固定，结果可复现）

const fs = require('node:fs');
const path = require('node:path');
const { runJob } = require('../src/pipeline');
const { classifyTags } = require('../src/decision');
const { familyOf, labelFor } = require('../src/labels');

function parseArgs(argv) {
  const options = { root: '', per: 2, expect: '', online: false, seed: 20261213 };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--per') options.per = Number(argv[++index]) || 2;
    else if (token === '--expect') options.expect = argv[++index];
    else if (token === '--seed') options.seed = Number(argv[++index]) || 20261213;
    else if (token === '--online') options.online = true;
    else if (!token.startsWith('--')) rest.push(token);
  }
  options.root = rest[0] || '';
  return options;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function sample(root, per, seed) {
  const random = seededRandom(seed);
  const folders = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const files = [];
  const origin = new Map();
  for (const folder of folders) {
    const dir = path.join(root, folder);
    const all = fs.readdirSync(dir, { recursive: true })
      .map((name) => path.join(dir, String(name)))
      .filter((file) => /\.(mp3|flac|wav|m4a|aiff?|aifc|ogg|opus)$/i.test(file))
      .filter((file) => {
        try { return fs.statSync(file).isFile(); } catch { return false; }
      });
    for (let index = all.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1));
      [all[index], all[swap]] = [all[swap], all[index]];
    }
    for (const file of all.slice(0, per)) {
      files.push(file);
      origin.set(file, folder);
    }
  }
  return { files, origin };
}

function expectedFamilies(folder, expectMap) {
  const key = folder.toLowerCase();
  if (expectMap) {
    const raw = expectMap[folder] || expectMap[key];
    if (raw) return (Array.isArray(raw) ? raw : [raw]).map((id) => familyOf(id) === id ? id : familyOf(id));
    return [];
  }
  const classified = classifyTags([folder]);
  return classified.id === 'unknown' ? [] : [familyOf(classified.id)];
}

(async () => {
  const options = parseArgs(process.argv.slice(2));
  if (!options.root || !fs.existsSync(options.root)) {
    console.error('用法：node scripts/validate.js <音乐根目录> [--per 2] [--expect expect.json] [--online]');
    process.exit(2);
  }
  const expectMap = options.expect
    ? JSON.parse(fs.readFileSync(options.expect, 'utf8'))
    : null;

  const { files, origin } = sample(options.root, options.per, options.seed);
  if (!files.length) {
    console.error('没有找到可分析的音频文件。');
    process.exit(1);
  }
  console.log(`抽样 ${files.length} 首（每个顶层目录最多 ${options.per} 首）` +
    `${options.online ? '，含在线查询' : '，仅本地 AI'}${expectMap ? '，使用期望映射' : ''}`);

  const stats = new Map();
  const misses = [];
  const started = Date.now();

  await runJob(
    { paths: files, options: { write: false, offline: !options.online } },
    {
      onFile: (row) => {
        const folder = origin.get(row.path) || '?';
        const expected = expectedFamilies(folder, expectMap);
        if (!expected.length) return; // 期望未知的目录不参与统计
        const ok = expected.includes(row.family);
        if (!stats.has(folder)) stats.set(folder, { total: 0, ok: 0 });
        const bucket = stats.get(folder);
        bucket.total += 1;
        if (ok) bucket.ok += 1;
        else misses.push({
          folder,
          expected,
          got: row.label ? `${row.label}（${row.family}）` : '未定',
          name: row.name,
          conf: row.aiConfidence
        });
      }
    }
  );

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  let total = 0;
  let okCount = 0;
  console.log('\n目录'.padEnd(32) + '命中/总数');
  for (const [folder, bucket] of [...stats].sort(
    (left, right) => (right[1].ok / right[1].total) - (left[1].ok / left[1].total)
  )) {
    total += bucket.total;
    okCount += bucket.ok;
    console.log(`${folder.padEnd(32)}${String(bucket.ok).padStart(3)}/${bucket.total}  ${((bucket.ok / bucket.total) * 100).toFixed(0)}%`);
  }
  if (total) {
    console.log(`\n总计 ${okCount}/${total} = ${((okCount / total) * 100).toFixed(1)}%   用时 ${elapsed}s`);
  } else {
    console.log('\n所有目录名都无法归类，请用 --expect 提供映射。');
  }
  if (misses.length) {
    console.log('\n未命中：');
    for (const miss of misses) {
      console.log(`  [${miss.folder}] 期望 ${miss.expected.map((id) => labelFor(id)).join('/')}，` +
        `得到 ${miss.got} ${miss.conf === null ? '' : `${(miss.conf * 100).toFixed(0)}%`}  ${miss.name}`);
    }
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
