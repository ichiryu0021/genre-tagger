'use strict';

// 在线曲风查询：直接复用 genre-police 自己的 Apple / Deezer 查询与候选打分
// （AutoVJ 的 packages/catalog.cjs 是同一套逻辑的 AutoVJ 精简版）。
// 结果按 7 天缓存在 data/cache，避免重复打网络。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { dataDir } = require('./paths');
const resolver = require('../vendor/genre-police/src/genre-resolver');

const TTL_MS = 7 * 24 * 3600 * 1000;

function cacheFile(key) {
  const dir = path.join(dataDir(), 'cache');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${key}.json`);
}

function cacheKey(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/**
 * @param {{title: string, artist: string, album?: string, durationMs?: number}} track
 * @param {{offline?: boolean, deezer?: boolean, storefront?: string, refresh?: boolean}} options
 */
async function lookupOnline(track, options = {}) {
  const offline = Boolean(options.offline);
  if (offline) return { status: 'disabled', results: [], errors: [] };
  const title = String(track.title || '').trim();
  const artist = String(track.artist || '').trim();
  if (!title || !artist) return { status: 'missing-metadata', results: [], errors: [] };

  const storefront = options.storefront
    || resolver.preferredAppleStorefront({}, options.networkCountry || '');
  const key = cacheKey(['v1', title, artist, options.album || '', storefront, options.deezer ? 1 : 0]);
  const file = cacheFile(key);
  if (!options.refresh && fs.existsSync(file)) {
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Date.now() - Number(cached.at || 0) < TTL_MS && cached.status !== 'failed') return cached;
    } catch { /* 缓存坏了就当没有 */ }
  }

  const results = [];
  const errors = [];

  try {
    const apple = await resolver.queryApple(title, artist, track.album || '', storefront);
    if (apple && apple.genre) {
      results.push({
        source: 'Apple Music',
        scope: 'track',
        tags: [apple.genre],
        title: apple.appleTitle || title,
        artist: apple.appleArtist || artist,
        collection: apple.collection || '',
        storefront: apple.storefront || storefront || 'US',
        score: apple.score
      });
    }
  } catch (error) {
    errors.push(`Apple: ${error.message}`);
  }

  if (options.deezer) {
    try {
      const deezer = await resolver.queryDeezer(title, artist, track.album || '');
      const genres = (deezer?.genres || []).filter(Boolean);
      if (genres.length) {
        results.push({
          source: 'Deezer album',
          scope: 'album',
          tags: genres,
          title,
          artist,
          collection: deezer.collection || '',
          score: deezer.score
        });
      }
    } catch (error) {
      errors.push(`Deezer: ${error.message}`);
    }
  }

  const record = {
    at: Date.now(),
    status: results.length ? 'found' : (errors.length ? 'failed' : 'no-match'),
    results,
    errors
  };
  try {
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
  } catch { /* 缓存写失败不影响结果 */ }
  return record;
}

module.exports = { lookupOnline };
