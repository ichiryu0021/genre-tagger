'use strict';

// 曲风 id <-> 可读名 / 一级大流派的映射。
// id 集合来自 genre-police 的 themes.js（视觉主题），可读名优先用
// genre-localization.js 里审校过的英文名（'Drum & Bass'、'Big Room House'…），
// 没有的话把 THEMES 的全大写 label 美化成 Title Case。

const { THEMES } = require('../vendor/genre-police/src/themes');
const { GROUPS } = require('../vendor/genre-police/src/genre-localization');

const CANONICAL = new Map();
for (const [canonical, baseId] of GROUPS) {
  if (baseId && !CANONICAL.has(baseId)) CANONICAL.set(baseId, canonical);
}

// 这些缩写/记号在 Title Case 时保持原样。
const KEEP_UPPER = new Set(['UK', 'US', 'IDM', 'EDM', 'ASMR', 'DJ', 'MC', 'EBM', 'R&B', 'D&B', 'DNB']);

function titleCaseToken(token) {
  if (!token) return token;
  if (KEEP_UPPER.has(token)) return token;
  if (token.length <= 1) return token.toUpperCase();
  return token[0].toUpperCase() + token.slice(1).toLowerCase();
}

// 'DEEP HOUSE' -> 'Deep House'，'J-POP' -> 'J-Pop'，'HIP-HOP/RAP' -> 'Hip-Hop/Rap'
function pretty(label) {
  const text = String(label || '').trim();
  if (!text) return '';
  return text
    .split(/\s+/)
    .map((word) => word
      .split('-')
      .map((part) => part.split('/').map(titleCaseToken).join('/'))
      .join('-'))
    .join(' ');
}

// 没有 THEMES 条目的 family id：'experimental-electronic' -> 'Experimental Electronic'
function prettyId(id) {
  return String(id || '').split(/[-_]/).map(titleCaseToken).join(' ');
}

function labelFor(id) {
  const key = String(id || '').trim();
  if (!key || key === 'unknown') return 'Unknown';
  const theme = THEMES[key];
  if (theme && theme.label) {
    const cleaned = String(theme.label).replace(/["']/g, '');
    return pretty(cleaned) || cleaned;
  }
  // 主题表里没有的 id（例如 family 名）用审校过的英文名，再不行就美化 id。
  return CANONICAL.get(key) || prettyId(key);
}

// THEMES 里的 family 是给视觉分组用的，个别值不适合直接当“一级大流派”写进标签
// （例如 soundtrack 被并进 trance、country/folk/reggae 被并进 rock/rnb）。
// 这里只覆盖语义明显不对的几个，其余沿用上游。
const FAMILY_OVERRIDES = new Map(Object.entries({
  soundtrack: 'soundtrack',
  country: 'country',
  folk: 'folk',
  reggae: 'reggae',
  funk: 'funk',
  'disco-funk': 'disco-funk',
  'singer-songwriter': 'pop',
  'k-pop': 'k-pop'
}));

function familyOf(id) {
  const key = String(id || '').trim();
  if (!key || key === 'unknown') return 'unknown';
  return FAMILY_OVERRIDES.get(key) || String(THEMES[key]?.family || key);
}

function isLeaf(id) {
  return familyOf(id) !== String(id || '').trim();
}

// AutoVJ evidence.cjs 里的 broad 集合：这些结果太泛，不能当作“细分风格”。
const BROAD_IDS = new Set(['unknown', 'electronic', 'edm', 'pop', 'rock', 'dance']);

function isSpecific(id) {
  const key = String(id || '').trim();
  return Boolean(key) && key !== 'unknown' && !BROAD_IDS.has(key);
}

// 回落成大流派时，这两个值写进标签没有信息量。
const USELESS_FAMILIES = new Set(['unknown', 'electronic']);

function themeIds() {
  return Object.keys(THEMES).filter((id) => id !== 'unknown');
}

module.exports = {
  labelFor,
  familyOf,
  isLeaf,
  isSpecific,
  BROAD_IDS,
  USELESS_FAMILIES,
  themeIds,
  pretty
};
