'use strict';

// 标签读取 / 写入 / 备份。
// 读写统一走 TagLib#（node-taglib-sharp）：与 AutoVJ 的 music-metadata 只读不同，
// 它还能写 MP3(ID3v2) / FLAC(Vorbis) / MP4 / OGG / WAV(ID3) / AIFF(ID3) / WMA。
// 读失败时再用 music-metadata 兜底，尽量拿到 title/artist/album/duration。

const path = require('node:path');
const fs = require('node:fs');
const tl = require('node-taglib-sharp');

const AUDIO_EXTS = new Set([
  '.mp3', '.flac', '.m4a', '.mp4', '.aac', '.wav',
  '.aif', '.aiff', '.aifc', '.ogg', '.opus', '.wma'
]);

// TagLib# 明确不支持写这些容器（仍可分析，只是不写标签）。
const NON_WRITABLE = new Set(['.aac', '.mp4']);

function extOf(file) {
  return path.extname(file).toLowerCase();
}

function canWrite(file) {
  const ext = extOf(file);
  return AUDIO_EXTS.has(ext) && !NON_WRITABLE.has(ext);
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const text = String(value || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * 读取标签。不会抛异常，最坏情况下返回空字段 + error。
 */
async function readTags(file) {
  const ext = extOf(file);
  try {
    const handle = tl.File.createFromPath(file);
    try {
      const tag = handle.tag;
      const properties = handle.properties;
      return {
        title: tag?.title || '',
        artists: uniqueStrings(tag?.performers),
        album: tag?.album || '',
        genres: uniqueStrings(tag?.genres),
        year: Number(tag?.year) || 0,
        durationMs: Math.round(Number(properties?.durationMilliseconds) || 0),
        codec: properties?.description || '',
        tagTypes: tag?.tagTypes ?? null,
        container: ext.replace('.', ''),
        source: 'taglib'
      };
    } finally {
      handle.dispose();
    }
  } catch (error) {
    const fallback = await readWithMusicMetadata(file).catch(() => null);
    if (fallback) return { ...fallback, container: ext.replace('.', '') };
    return {
      title: '', artists: [], album: '', genres: [], year: 0, durationMs: 0,
      codec: '', tagTypes: null, container: ext.replace('.', ''),
      source: 'none', error: error.message
    };
  }
}

async function readWithMusicMetadata(file) {
  const { parseFile } = await import('music-metadata');
  const meta = await parseFile(file, { duration: true, skipCovers: true });
  const common = meta.common || {};
  return {
    title: common.title || '',
    artists: uniqueStrings([...(common.artists || []), common.artist]),
    album: common.album || '',
    genres: uniqueStrings(common.genre),
    year: Number(common.year) || 0,
    durationMs: Math.round((meta.format?.duration || 0) * 1000),
    codec: meta.format?.codec || '',
    tagTypes: null,
    source: 'music-metadata'
  };
}

/**
 * 写入 GENRE 标签。返回 { ok, error, before }。
 * 不改动其它字段；TagLib# 会就地重写标签区，不重新编码音频。
 */
function writeGenre(file, label) {
  const text = String(label || '').trim();
  if (!text) return { ok: false, error: '空标签' };
  if (!canWrite(file)) return { ok: false, error: `不支持的写入格式 ${extOf(file)}` };
  let handle;
  try {
    handle = tl.File.createFromPath(file);
    const before = uniqueStrings(handle.tag?.genres);
    handle.tag.genres = [text];
    handle.save();
    return { ok: true, before };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (handle) {
      try { handle.dispose(); } catch { /* ignore */ }
    }
  }
}

function writeGenres(file, genres) {
  const list = uniqueStrings(genres);
  if (!canWrite(file)) return { ok: false, error: `不支持的写入格式 ${extOf(file)}` };
  let handle;
  try {
    handle = tl.File.createFromPath(file);
    handle.tag.genres = list;
    handle.save();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (handle) {
      try { handle.dispose(); } catch { /* ignore */ }
    }
  }
}

function appendJsonl(file, record) {
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

module.exports = {
  AUDIO_EXTS,
  extOf,
  canWrite,
  readTags,
  writeGenre,
  writeGenres,
  appendJsonl,
  readJsonl,
  uniqueStrings
};
