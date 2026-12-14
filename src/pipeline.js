'use strict';

// 批量处理流水线：展开范围 -> 读标签 -> 解码 -> ONNX 推理 -> 在线查询 -> 判定 -> 写标签。
// 解码与推理做了 1 层预取：ffmpeg 解码下一首时，当前这首正在跑模型。

const fs = require('node:fs');
const path = require('node:path');
const { dataDir, newRunId } = require('./paths');
const { expandInputs } = require('./scan');
const {
  readTags, writeGenre, appendJsonl, canWrite
} = require('./tags');
const { decodeToMono16k } = require('./decode');
const { EffnetGenreModel } = require('./model');
const { lookupOnline } = require('./online');
const { decide, classifyTags } = require('./decision');
const { labelFor, familyOf } = require('./labels');

function normalizeOptions(raw = {}) {
  return {
    write: raw.write === true,
    offline: raw.offline === true,
    deezer: raw.deezer === true,
    refreshOnline: raw.refreshOnline === true,
    onlyMissing: raw.onlyMissing === true,
    limit: Number(raw.limit) || 0,
    recursive: raw.recursive !== false,
    include: raw.include || null,
    exclude: raw.exclude || null,
    storefront: String(raw.storefront || ''),
    prefetch: raw.prefetch !== false,
    threads: Math.max(1, Number(raw.threads) || 1),
    minConfidence: Number.isFinite(Number(raw.minConfidence)) && raw.minConfidence !== undefined && raw.minConfidence !== null
      ? Number(raw.minConfidence)
      : undefined,
    batch: Math.max(1, Number(raw.batch) || 8),
    label: String(raw.label || '')
  };
}

function firstArtist(artists) {
  return (artists || []).find(Boolean) || '';
}

function toRow(entry) {
  return {
    index: entry.index,
    path: entry.path,
    name: path.basename(entry.path),
    title: entry.tags.title || '',
    artist: firstArtist(entry.tags.artists),
    album: entry.tags.album || '',
    durationMs: entry.tags.durationMs || 0,
    oldGenres: entry.oldGenres || [],
    oldId: entry.oldInfo.id,
    oldLabel: entry.oldInfo.label === 'Unknown' ? '' : entry.oldInfo.label,
    oldFamily: entry.oldInfo.family,
    aiId: entry.decision.ai?.id || '',
    aiLabel: entry.decision.ai?.label || '',
    aiConfidence: entry.decision.ai?.confidence ?? null,
    aiMargin: entry.decision.ai?.margin ?? null,
    aiStable: entry.decision.ai?.stable ?? false,
    aiSignalMass: entry.decision.ai?.signalMass ?? null,
    aiCrossFamily: entry.decision.ai?.crossFamilyMargin ?? null,
    aiTop: entry.decision.ai?.top || [],
    onlineStatus: entry.decision.online?.status || 'disabled',
    onlineTags: (entry.decision.online?.candidates || []).flatMap((candidate) => candidate.tags),
    genreId: entry.decision.genreId,
    label: entry.decision.label,
    family: entry.decision.family,
    familyLabel: entry.decision.familyLabel,
    tier: entry.decision.tier,
    source: entry.decision.source,
    uncertain: entry.decision.uncertain,
    conflict: entry.decision.conflict,
    onlineConflict: entry.decision.onlineConflict,
    reasons: entry.decision.reasons,
    status: entry.status,
    error: entry.error || '',
    ms: entry.ms
  };
}

/**
 * 运行一次任务。
 * @param {{paths: string[], options?: object, runId?: string}} job
 * @param {{signal?: AbortSignal, onStart?: Function, onFile?: Function, onProgress?: Function, onLog?: Function, onDone?: Function}} hooks
 */
async function runJob(job, hooks = {}) {
  const options = normalizeOptions(job.options);
  const runId = job.runId || newRunId();
  const startedAt = new Date();
  const backupFile = path.join(dataDir(), 'backups', `${runId}.jsonl`);
  const reportBase = path.join(dataDir(), 'reports', runId);
  const signal = hooks.signal || job.signal || null;

  const { files, warnings } = expandInputs(job.paths || [], {
    recursive: options.recursive,
    limit: options.limit,
    include: options.include,
    exclude: options.exclude
  });

  const summary = {
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    write: options.write,
    offline: options.offline,
    total: files.length,
    processed: 0,
    written: 0,
    wouldWrite: 0,
    failed: 0,
    skipped: 0,
    unchanged: 0,
    uncategorized: 0,
    style: 0,
    family: 0,
    uncertain: 0,
    conflict: 0,
    onlineConflict: 0,
    compared: 0,
    agreeStyle: 0,
    agreeFamily: 0,
    disagree: 0,
    unknownOld: 0,
    byGenre: {},
    byFamily: {},
    warnings,
    backupFile: options.write ? backupFile : '',
    reportJson: `${reportBase}.json`,
    reportCsv: `${reportBase}.csv`
  };

  hooks.onStart?.({
    runId,
    total: files.length,
    warnings,
    options: {
      write: options.write,
      offline: options.offline,
      onlyMissing: options.onlyMissing,
      limit: options.limit
    },
    backupFile: summary.backupFile
  });

  if (!files.length) {
    summary.finishedAt = new Date().toISOString();
    hooks.onDone?.(summary);
    return summary;
  }

  hooks.onLog?.('加载 Discogs-EffNet 模型…');
  const model = await EffnetGenreModel.load({ threads: options.threads, batch: options.batch });
  hooks.onLog?.(`模型就绪（批大小 ${options.batch}，线程 ${options.threads}）`);

  const rows = [];
  let pending = null;
  const prefetch = (file) => decodeToMono16k(file, { signal }).catch((error) => ({ error }));

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const startedFile = Date.now();
    if (signal?.aborted) break;

    const entry = {
      index,
      path: file,
      tags: { title: '', artists: [], album: '', genres: [], durationMs: 0 },
      oldInfo: { id: 'unknown', label: '', family: 'unknown' },
      decision: { genreId: 'unknown', label: '', family: 'unknown', familyLabel: '', tier: 'unknown', source: 'none', uncertain: true, conflict: false, reasons: [], ai: null, online: null, file: null },
      status: 'failed',
      error: '',
      ms: 0
    };

    try {
      entry.tags = await readTags(file);
      // 原始标签快照：写入之后 entry.tags.genres 会被改成新值，报告必须用快照。
      entry.oldGenres = [...(entry.tags.genres || [])];
      const oldClassified = classifyTags(entry.oldGenres);
      entry.oldInfo = {
        id: oldClassified.id,
        label: labelFor(oldClassified.id),
        family: familyOf(oldClassified.id)
      };

      if (options.onlyMissing && entry.tags.genres.length) {
        entry.status = 'skipped';
        entry.decision.reasons = ['已有 GENRE 标签（--only-missing）'];
        entry.ms = Date.now() - startedFile;
        rows.push(toRow(entry));
        summary.skipped += 1;
        hooks.onFile?.(rows[rows.length - 1]);
        continue;
      }

      // 预取：先把下一首的解码跑起来
      if (!pending) pending = prefetch(file);
      const decoded = await pending;
      pending = null;
      if (decoded && decoded.error) throw decoded.error;
      if (index + 1 < files.length && options.prefetch) pending = prefetch(files[index + 1]);

      if (signal?.aborted) {
        entry.status = 'skipped';
        entry.decision.reasons = ['已取消'];
        entry.ms = Date.now() - startedFile;
        rows.push(toRow(entry));
        break;
      }

      hooks.onProgress?.({ phase: 'ai', index, total: files.length, file, fraction: 0 });
      const ai = await model.classify(decoded.samples, {
        signal,
        onProgress: ({ fraction }) => hooks.onProgress?.({ phase: 'ai', index, total: files.length, file, fraction })
      });

      hooks.onProgress?.({ phase: 'online', index, total: files.length, file, fraction: 1 });
      let online = null;
      if (!options.offline && entry.tags.title && firstArtist(entry.tags.artists)) {
        online = await lookupOnline({
          title: entry.tags.title,
          artist: firstArtist(entry.tags.artists),
          album: entry.tags.album,
          durationMs: entry.tags.durationMs
        }, {
          offline: false,
          deezer: options.deezer,
          storefront: options.storefront,
          refresh: options.refreshOnline
        });
      }

      const decision = decide({
        ai,
        online,
        fileGenres: entry.oldGenres
      }, { minConfidence: options.minConfidence });
      entry.decision = decision;
      const alreadySame = entry.oldGenres.length === 1 && entry.oldGenres[0] === decision.label;

      if (decision.genreId === 'unknown') {
        entry.status = 'skip-unknown';
        summary.uncategorized += 1;
      } else if (!options.write) {
        entry.status = alreadySame ? 'unchanged' : 'would-write';
        if (alreadySame) summary.unchanged += 1;
        else summary.wouldWrite += 1;
      } else if (alreadySame) {
        entry.status = 'unchanged';
        summary.unchanged += 1;
      } else if (!canWrite(file)) {
        entry.status = 'skip-format';
        entry.error = `格式不支持写标签：${path.extname(file)}`;
      } else {
        appendJsonl(backupFile, {
          path: file,
          at: new Date().toISOString(),
          mtimeMs: fs.statSync(file).mtimeMs,
          genres: entry.oldGenres,
          title: entry.tags.title,
          artist: firstArtist(entry.tags.artists)
        });
        const written = writeGenre(file, decision.label);
        if (written.ok) {
          entry.status = 'written';
          entry.tags.genres = [decision.label];
          summary.written += 1;
        } else {
          entry.status = 'failed';
          entry.error = `写标签失败：${written.error}`;
          summary.failed += 1;
        }
      }

      if (decision.tier === 'style') summary.style += 1;
      else if (decision.tier === 'family') summary.family += 1;
      if (decision.uncertain) summary.uncertain += 1;
      if (decision.conflict) summary.conflict += 1;
      if (decision.onlineConflict) summary.onlineConflict += 1;
      const genreKey = decision.label || '(未定)';
      summary.byGenre[genreKey] = (summary.byGenre[genreKey] || 0) + 1;
      const familyKey = decision.family === 'unknown' ? '(未定)' : labelFor(decision.family);
      summary.byFamily[familyKey] = (summary.byFamily[familyKey] || 0) + 1;

      // 与库内已有标签的对比（只在老标签能归类时统计）
      if (entry.oldInfo.id && entry.oldInfo.id !== 'unknown') {
        summary.compared += 1;
        if (entry.oldInfo.id === decision.genreId) summary.agreeStyle += 1;
        else if (entry.oldInfo.family === decision.family) summary.agreeFamily += 1;
        else summary.disagree += 1;
      } else if (entry.oldGenres.length) {
        summary.unknownOld += 1;
      }
    } catch (error) {
      if (error?.message === '已取消' || signal?.aborted) {
        entry.status = 'skipped';
        entry.decision.reasons = ['已取消'];
      } else {
        entry.status = 'failed';
        entry.error = error.message;
        summary.failed += 1;
      }
    }

    entry.ms = Date.now() - startedFile;
    summary.processed += 1;
    const row = toRow(entry);
    rows.push(row);
    hooks.onFile?.(row);
  }

  if (pending) pending.catch(() => {});

  summary.finishedAt = new Date().toISOString();
  summary.elapsedMs = Date.parse(summary.finishedAt) - startedAt.getTime();

  fs.mkdirSync(path.dirname(reportBase), { recursive: true });
  fs.writeFileSync(`${reportBase}.json`, JSON.stringify({ summary, rows }, null, 2), 'utf8');
  fs.writeFileSync(`${reportBase}.csv`, toCsv(rows), 'utf8');

  hooks.onDone?.(summary, rows);
  return { summary, rows };
}

const CSV_COLUMNS = [
  'index', 'status', 'path', 'title', 'artist', 'album', 'durationMs',
  'oldGenres', 'oldLabel', 'oldFamily',
  'genreId', 'label', 'familyLabel', 'tier', 'source',
  'aiId', 'aiLabel', 'aiConfidence', 'aiMargin', 'aiStable', 'aiSignalMass', 'aiCrossFamily',
  'onlineStatus', 'onlineTags', 'uncertain', 'conflict', 'onlineConflict', 'error', 'ms'
];

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = Array.isArray(value) ? value.join(' / ') : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(CSV_COLUMNS.map((key) => csvCell(row[key])).join(','));
  }
  return `\ufeff${lines.join('\r\n')}\r\n`;
}

module.exports = { runJob, normalizeOptions, toCsv, CSV_COLUMNS };
