'use strict';

// 命令行入口。
//
//   node src/cli.js run      <目录|文件|列表...> [--write]     分析并写入（默认只预演）
//   node src/cli.js compare  <目录|文件|列表...>                只分析，和库内已有标签比对
//   node src/cli.js restore  [runId|latest]                    按备份回滚
//   node src/cli.js runs                                       列出历史任务
//   node src/cli.js doctor                                     环境自检

const fs = require('node:fs');
const path = require('node:path');
const { dataDir, newRunId, MODEL_DIR } = require('./paths');
const { runJob } = require('./pipeline');
const { probeFfmpeg } = require('./decode');
const { readJsonl, writeGenres } = require('./tags');

const BOOLEAN_FLAGS = new Set([
  'write', 'offline', 'deezer', 'only-missing', 'no-recursive', 'refresh-online',
  'json', 'quiet', 'help', 'watch'
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  const valueFlags = new Set([
    'limit', 'threads', 'batch', 'storefront', 'label', 'filter', 'exclude', 'run-id', 'floor'
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const name = token.slice(2);
      if (valueFlags.has(name)) {
        flags[name] = argv[index + 1];
        index += 1;
      } else if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
      } else if (name.startsWith('no-')) {
        flags[name.slice(3)] = false;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { flags, positional };
}

function buildOptions(flags, write) {
  return {
    write,
    offline: Boolean(flags.offline),
    deezer: Boolean(flags.deezer),
    onlyMissing: Boolean(flags['only-missing']),
    limit: flags.limit ? Number(flags.limit) : 0,
    recursive: flags.recursive !== false && !flags['no-recursive'],
    include: flags.filter ? new RegExp(flags.filter, 'i') : null,
    exclude: flags.exclude ? new RegExp(flags.exclude, 'i') : null,
    storefront: flags.storefront || '',
    refreshOnline: Boolean(flags['refresh-online']),
    threads: flags.threads ? Number(flags.threads) : 1,
    minConfidence: flags.floor !== undefined ? Number(flags.floor) : undefined,
    batch: flags.batch ? Number(flags.batch) : 8,
    label: flags.label || ''
  };
}

const STATUS_TEXT = {
  written: '已写入',
  'would-write': '待写入',
  unchanged: '已一致',
  skipped: '跳过',
  'skip-unknown': '未定',
  'skip-format': '格式不支持',
  failed: '失败'
};

function formatRow(row) {
  const oldText = row.oldGenres.length ? row.oldGenres.join('/') : '—';
  const tag = STATUS_TEXT[row.status] || row.status;
  const conf = row.aiConfidence === null ? '' : ` ${(row.aiConfidence * 100).toFixed(0)}%`;
  const flags = [row.uncertain ? '待复核' : '', row.conflict ? '冲突' : '', row.onlineConflict ? '在线不一致' : ''].filter(Boolean).join(',');
  return `${tag}  ${row.label || '(未定)'}${conf}  [旧:${oldText}]  ${row.name}${flags ? `  (${flags})` : ''}`;
}

async function commandRun(positional, flags, { write }) {
  if (!positional.length) {
    console.error('请给出目录、文件或列表文件。例：node src/cli.js run "D:\\Music" --write');
    process.exitCode = 2;
    return;
  }
  const quiet = Boolean(flags.quiet);
  const started = Date.now();
  let total = 0;
  let lastLine = '';
  const progressBucket = new Map();

  const writeLine = (text) => {
    if (quiet) return;
    if (process.stdout.isTTY) {
      process.stdout.write(`\r${text.padEnd(Math.min(160, Math.max(lastLine.length, text.length)))}`);
      lastLine = text;
    } else {
      console.log(text);
    }
  };

  const result = await runJob(
    { paths: positional, runId: flags['run-id'] || undefined, options: buildOptions(flags, write) },
    {
      onStart: ({ total: count, warnings, backupFile }) => {
        total = count;
        if (quiet) return;
        console.log(`共 ${count} 个文件${write ? '（写入模式）' : '（预演，不写文件）'}`);
        if (backupFile) console.log(`备份：${backupFile}`);
        for (const warning of warnings) console.log(`  ! ${warning}`);
      },
      onLog: (message) => { if (!quiet) console.log(message); },
      onFile: (row) => {
        if (quiet) return;
        writeLine(`[${row.index + 1}/${total}] ${formatRow(row)}`);
      },
      onProgress: ({ phase, index, total: count, fraction, file }) => {
        if (quiet) return;
        if (phase !== 'ai' || fraction <= 0 || fraction >= 1) return;
        const pct = Math.floor(fraction * 100);
        if (process.stdout.isTTY) {
          writeLine(`[${index + 1}/${count}] 分析中 ${pct}%  ${path.basename(file || '')}`);
        } else if (pct >= (progressBucket.get(index) || 0) + 25) {
          progressBucket.set(index, pct - (pct % 25));
          console.log(`[${index + 1}/${count}] 分析中 ${pct}%  ${path.basename(file || '')}`);
        }
      }
    }
  );

  if (process.stdout.isTTY && !quiet) process.stdout.write('\n');
  return { ...result, elapsed: Date.now() - started };
}

function printSummary(summary) {
  const seconds = ((summary.elapsedMs || 0) / 1000).toFixed(1);
  console.log('');
  console.log('──────── 统计 ────────');
  console.log(`文件总数   ${summary.total}    用时 ${seconds}s`);
  console.log(`写入       ${summary.written}    预演待写 ${summary.wouldWrite ?? ''}`);
  console.log(`已一致     ${summary.unchanged}    未定 ${summary.uncategorized}    失败 ${summary.failed}    跳过 ${summary.skipped}`);
  console.log(`细分风格   ${summary.style}    大流派 ${summary.family}    待复核 ${summary.uncertain}    冲突 ${summary.conflict}`);
  if (summary.onlineConflict) console.log(`在线目录与 AI 不一致 ${summary.onlineConflict} 首（已标在线不一致，建议复核）`);
  if (summary.compared) {
    const total = summary.compared;
    console.log('──── 与库内已有标签比对 ────');
    console.log(`可比 ${total} 首：完全一致 ${summary.agreeStyle}，同一大流派 ${summary.agreeFamily}，不一致 ${summary.disagree}`);
    console.log(`一级大流派口径一致率：${(((summary.agreeStyle + summary.agreeFamily) / total) * 100).toFixed(1)}%`);
    if (summary.unknownOld) console.log(`另有 ${summary.unknownOld} 首的旧标签无法归类（库内自定义分类）`);
  }
  const top = Object.entries(summary.byGenre).sort((left, right) => right[1] - left[1]).slice(0, 12);
  if (top.length) {
    console.log('──── 结果分布（前 12）────');
    for (const [genre, count] of top) console.log(`  ${String(count).padStart(5)}  ${genre}`);
  }
  console.log('──────────────────────');
  console.log(`报告：${summary.reportJson}`);
  console.log(`      ${summary.reportCsv}`);
  if (summary.backupFile) console.log(`备份：${summary.backupFile}`);
}

async function commandRestore(runIdArg) {
  const backupDir = path.join(dataDir(), 'backups');
  const files = fs.existsSync(backupDir)
    ? fs.readdirSync(backupDir).filter((name) => name.endsWith('.jsonl')).sort()
    : [];
  if (!files.length) {
    console.error('没有可用的备份。');
    process.exitCode = 1;
    return;
  }
  const target = runIdArg && runIdArg !== 'latest'
    ? `${runIdArg.replace(/\.jsonl$/i, '')}.jsonl`
    : files[files.length - 1];
  const file = path.join(backupDir, target);
  if (!fs.existsSync(file)) {
    console.error(`找不到备份：${file}`);
    process.exitCode = 1;
    return;
  }
  const records = readJsonl(file);
  let restored = 0;
  let failed = 0;
  for (const record of records) {
    if (!record.path) continue;
    const result = writeGenres(record.path, record.genres || []);
    if (result.ok) restored += 1;
    else {
      failed += 1;
      console.error(`  恢复失败：${record.path}（${result.error}）`);
    }
  }
  console.log(`备份 ${path.basename(file)}：已恢复 ${restored} 首，失败 ${failed} 首。`);
}

function commandListRuns() {
  const dir = path.join(dataDir(), 'reports');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : [];
  if (!files.length) {
    console.log('还没有历史任务。');
    return;
  }
  for (const name of files.slice(-20)) {
    const full = path.join(dir, name);
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      const summary = data.summary || {};
      console.log(`${summary.runId || name}  ${summary.total} 首  写入 ${summary.written}  失败 ${summary.failed}  ${summary.startedAt || ''}`);
    } catch {
      console.log(`${name}  (读取失败)`);
    }
  }
}

async function commandDoctor() {
  const checks = [];
  checks.push(['Node.js', `${process.version}`, Number(process.versions.node.split('.')[0]) >= 20]);
  const ffmpeg = await probeFfmpeg();
  checks.push(['ffmpeg', ffmpeg.ok ? ffmpeg.version.slice(0, 60) : '未找到（--write 前必须装好）', ffmpeg.ok]);
  const onnx = path.join(MODEL_DIR, 'discogs-effnet-bsdynamic-1.onnx');
  const meta = path.join(MODEL_DIR, 'discogs-effnet-bsdynamic-1.json');
  checks.push(['模型 onnx', fs.existsSync(onnx) ? `${(fs.statSync(onnx).size / 1048576).toFixed(1)} MB` : '缺失', fs.existsSync(onnx)]);
  checks.push(['模型类别表', fs.existsSync(meta) ? 'ok' : '缺失', fs.existsSync(meta)]);
  let ortOk = true;
  try { require('onnxruntime-node'); } catch { ortOk = false; }
  checks.push(['onnxruntime-node', ortOk ? 'ok' : '缺失（npm i）', ortOk]);
  let taglibOk = true;
  try { require('node-taglib-sharp'); } catch { taglibOk = false; }
  checks.push(['node-taglib-sharp', taglibOk ? 'ok' : '缺失（npm i）', taglibOk]);
  checks.push(['数据目录', dataDir(), true]);
  for (const [name, value, ok] of checks) {
    console.log(`${ok ? '✔' : '✘'} ${name.padEnd(20)} ${value}`);
  }
  if (!checks.every((entry) => entry[2])) process.exitCode = 1;
}

function printHelp() {
  console.log(`曲风测算工具 (genre-tagger)

用法：
  node src/cli.js run     <路径...> [选项]    分析并写入元数据（默认预演，加 --write 才真写）
  node src/cli.js compare <路径...> [选项]    只用已有标签做比对验证，绝不写文件
  node src/cli.js restore [runId|latest]      用备份恢复 GENRE 标签
  node src/cli.js runs                         列出历史任务
  node src/cli.js doctor                        环境自检

路径可以是：目录（默认递归）、单个音频文件、.txt/.m3u 列表。

选项：
  --write              真正写入 GENRE 标签（写入前自动备份到 data/backups）
  --offline            关闭在线目录查询（只用本地 AI）
  --deezer             额外启用 Deezer 专辑曲风（默认只用 Apple Music）
  --only-missing       只处理没有 GENRE 标签的文件
  --limit N            只处理前 N 个文件（快速试跑）
  --no-recursive       目录不递归
  --filter <正则>      只处理路径匹配的文件
  --exclude <正则>     跳过路径匹配的文件
  --threads N          ONNX 线程数（默认 1）
  --batch N            ONNX 批大小（默认 8）
  --quiet              安静模式
  --json               结果以 JSON 打到 stdout

示例：
  node src/cli.js compare "D:\\DJMusLib\\电子音乐库" --limit 50
  node src/cli.js run "D:\\Music\\New" --write
  node src/cli.js restore latest
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'run';
  const rest = command === argv[0] ? argv.slice(1) : argv;
  const { flags, positional } = parseArgs(rest);

  if (flags.help) {
    printHelp();
    return;
  }

  switch (command) {
    case 'run': {
      const result = await commandRun(positional, flags, { write: Boolean(flags.write) });
      if (flags.json) console.log(JSON.stringify(result.summary, null, 2));
      else printSummary(result.summary);
      break;
    }
    case 'compare': {
      const result = await commandRun(positional, flags, { write: false });
      if (flags.json) console.log(JSON.stringify(result.summary, null, 2));
      else printSummary(result.summary);
      break;
    }
    case 'restore':
      await commandRestore(positional[0]);
      break;
    case 'runs':
      commandListRuns();
      break;
    case 'doctor':
      await commandDoctor();
      break;
    case 'help':
      printHelp();
      break;
    default:
      console.error(`未知命令：${command}`);
      printHelp();
      process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`出错了：${error.stack || error.message}`);
  process.exitCode = 1;
});
