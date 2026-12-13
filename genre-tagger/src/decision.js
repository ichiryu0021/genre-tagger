'use strict';

// 把「本地 AI / 在线目录 / 文件原有标签」三路证据合成为最终要写入的曲风。
//
// 判定规则（沿用 genre-police / AutoVJ 的阈值与优先级）：
//   1. AI 结果够稳（confidence >= 0.18 且 margin >= 0.015）且不是泛类
//      -> 写细分风格（若模型本身给的就是一级大流派，就写大流派）
//   2. AI 不够稳，但在线目录给出了具体曲风（track 级优先）
//      -> 写在线结果（AutoVJ：specific 的非 AI 证据优先于低分 AI）
//   3. AI 不够稳 / 结果是泛类，没有在线具体结果
//      -> 回落到 AI 结果所属的一级大流派（用户要求：置信度低写大流派）
//   4. 都没有 -> unknown，不写入（状态「未定」）
//
// 「待复核」只在“证据撑不住结论的强度”时才打，避免满屏黄标：
//   - 写细分风格：置信度 < 40% 或领先幅度 < 3% 才提示（细分是要担责任的）
//   - 写一级大流派：本身就是保守回落，只有置信度 < 20%，
//     或 < 30% 且分数分布很空（前 5 名合计 < 55%）才提示
//   - 结论来自在线目录：不打（AI 低分不是它的错，和 AI 不一致另标「在线不一致」）
//
// 原文件标签只作为“比对证据”，不参与写入决策（本工具一律覆盖，且先备份）。

const { classifyGenre } = require('../vendor/genre-police/src/genre-classifier');
const {
  labelFor, familyOf, isSpecific, isLeaf, USELESS_FAMILIES, BROAD_IDS
} = require('./labels');

// audio-genre-model.js / viz_events.h 的稳定阈值
const STABLE_MIN_CONFIDENCE = 0.18;
const STABLE_MIN_MARGIN = 0.015;
// evidence.cjs 里 AI 作为候选需要的最低分
const AI_CANDIDATE_MIN_CONFIDENCE = 0.15;
// 细分风格“特征明确”的门槛：置信度够高，且与最近的其它家族拉开距离
const STYLE_STRONG_MIN_CONFIDENCE = 0.40;
const STYLE_STRONG_MIN_FAMILY_MARGIN = 0.05;
// 连大流派都拿不准时才复核
const REVIEW_FAMILY_MIN_CONFIDENCE = 0.24;
const REVIEW_FAMILY_TIE_MARGIN = 0.03;

function classifyTags(tags) {
  return classifyGenre({
    tags: Array.isArray(tags) ? tags : [tags].filter(Boolean),
    artist: '',
    title: '',
    useArtistMapping: false
  });
}

function topStyles(result, limit = 5) {
  return (result?.ranked || [])
    .filter((entry) => entry.id && entry.id !== 'unknown' && entry.score > 0)
    .slice(0, limit)
    .map((entry) => ({
      id: entry.id,
      label: labelFor(entry.id),
      family: familyOf(entry.id),
      familyLabel: labelFor(familyOf(entry.id)),
      score: Number(entry.score.toFixed(4))
    }));
}

function topDiscogsLabels(result, limit = 5) {
  return (result?.topLabels || []).slice(0, limit).map((entry) => ({
    label: entry.label,
    score: Number(Number(entry.score).toFixed(4))
  }));
}

// Discogs 的 Electronic 大类会把大量互不相关的风格融进一个桶，
// 有时会压过真正的细分结果。若模型冠军是泛类（electronic/edm/dance…），
// 但存在分数不低于冠军 50% 的具体风格，则提升该具体风格。
const BROAD_PROMOTION_RATIO = 0.5;
// 被提升的具体风格自身也要有最低信号量，否则只是把噪声换个名字。
const BROAD_PROMOTION_MIN_SCORE = 0.15;

// 400 类里有 Non-Music / Children's 之类会映射成 unknown 的伪类。
// 当它压过所有真实流派时，退一步用“最像的真实流派”，而不是直接判成“没有结果”。
function skipUnknownWinner(ai) {
  if (!ai || !Array.isArray(ai.ranked) || !ai.ranked.length) return { ai, skippedFromUnknown: false };
  if (ai.id !== 'unknown') return { ai, skippedFromUnknown: false };
  const next = ai.ranked.find((entry) => entry.id && entry.id !== 'unknown');
  if (!next) return { ai, skippedFromUnknown: false };
  const rival = ai.ranked.find((entry) => entry.id !== next.id && entry.id !== 'unknown') || { score: 0 };
  return {
    ai: {
      ...ai,
      id: next.id,
      confidence: Number(next.score) || 0,
      margin: (Number(next.score) || 0) - (Number(rival.score) || 0),
      unknownTopScore: Number(ai.ranked[0]?.score) || 0
    },
    skippedFromUnknown: true
  };
}

function refineAiResult(ai) {
  if (!ai || !ai.id || ai.id === 'unknown') return { ai, promotedFrom: '' };
  if (!BROAD_IDS.has(ai.id)) return { ai, promotedFrom: '' };
  const ranked = ai.ranked || [];
  const alternative = ranked.find((entry) => (
    entry.id
    && entry.id !== ai.id
    && !BROAD_IDS.has(entry.id)
    && Number(entry.score) >= BROAD_PROMOTION_MIN_SCORE
    && Number(entry.score) >= Number(ai.confidence || 0) * BROAD_PROMOTION_RATIO
  ));
  if (!alternative) return { ai, promotedFrom: '' };
  // 领先幅度按“下一个具体竞争者”算，不把被替换掉的泛类当成对手。
  const second = ranked.find((entry) => (
    entry.id !== alternative.id && entry.id !== ai.id && !BROAD_IDS.has(entry.id)
  )) || { score: 0 };
  return {
    ai: {
      ...ai,
      id: alternative.id,
      confidence: Number(alternative.score),
      margin: Number(alternative.score) - Number(second.score),
      promotedFrom: ai.id
    },
    promotedFrom: ai.id
  };
}

/**
 * @param {{ai: object|null, online: object|null, fileGenres: string[]}} evidence
 * @param {{allowBroad?: boolean}} options
 */
function decide({ ai: rawAi, online, fileGenres } = {}, options = {}) {
  const reasons = [];
  const skippedUnknown = skipUnknownWinner(rawAi);
  const refined = refineAiResult(skippedUnknown.ai);
  const ai = refined.ai;
  if (skippedUnknown.skippedFromUnknown) {
    reasons.push(`模型冠军是「未知类」（${(skippedUnknown.ai.unknownTopScore * 100).toFixed(1)}%），改用最像的真实流派 ${labelFor(ai.id)}`);
  }
  if (refined.promotedFrom) {
    reasons.push(`模型冠军是泛类 ${labelFor(refined.promotedFrom)}，改用次优具体风格 ${labelFor(ai.id)}`);
  }
  const aiId = ai && ai.id && ai.id !== 'unknown' ? ai.id : '';
  const aiConfidence = Number(ai?.confidence) || 0;
  const aiMargin = Number(ai?.margin) || 0;
  const aiFamily = aiId ? familyOf(aiId) : '';
  const aiStable = Boolean(aiId)
    && aiConfidence >= STABLE_MIN_CONFIDENCE
    && aiMargin >= STABLE_MIN_MARGIN;
  const aiSpecific = Boolean(aiId) && isSpecific(aiId);
  const signalMass = (ai?.ranked || [])
    .slice(0, 5)
    .reduce((sum, entry) => sum + Math.max(0, Number(entry.score) || 0), 0);
  // 与“其它家族”最近的距离：前几名都在同家族里时这个值会很大。
  const otherFamilyScores = (ai?.ranked || [])
    .filter((entry) => entry.id && familyOf(entry.id) !== aiFamily)
    .map((entry) => Number(entry.score) || 0);
  const crossFamilyMargin = aiId ? aiConfidence - Math.max(0, ...otherFamilyScores) : 0;

  // 在线证据：先看 track 级的 Apple 结果，再看 album 级。
  const onlineCandidates = [];
  for (const entry of online?.results || []) {
    const classified = classifyTags(entry.tags);
    onlineCandidates.push({
      source: entry.source,
      scope: entry.scope,
      tags: entry.tags || [],
      id: classified.id,
      label: labelFor(classified.id),
      family: familyOf(classified.id),
      specific: isSpecific(classified.id),
      score: entry.score ?? null
    });
  }
  const onlineSpecific = onlineCandidates.find((entry) => entry.specific && entry.scope === 'track')
    || onlineCandidates.find((entry) => entry.specific)
    || null;

  const fileClassified = classifyTags(fileGenres || []);
  const fileInfo = (fileGenres && fileGenres.length)
    ? {
        genres: fileGenres,
        id: fileClassified.id,
        label: labelFor(fileClassified.id),
        family: familyOf(fileClassified.id)
      }
    : null;

  let genreId = 'unknown';
  let source = 'none';
  let tier = 'unknown';

  if (aiStable && aiSpecific) {
    genreId = aiId;
    source = 'local-ai';
    tier = isLeaf(aiId) ? 'style' : 'family';
    reasons.push(aiSpecific
      ? `AI 稳定：${labelFor(aiId)}（${(aiConfidence * 100).toFixed(1)}%，领先 ${(aiMargin * 100).toFixed(1)}%）`
      : `AI 结果 ${labelFor(aiId)}`);
  } else if (onlineSpecific) {
    genreId = onlineSpecific.id;
    source = onlineSpecific.source;
    tier = isLeaf(genreId) ? 'style' : 'family';
    reasons.push(`AI ${aiSpecific ? '不够稳定' : '给的是泛类'}，采用在线目录：${onlineSpecific.label}（${onlineSpecific.tags.join(' / ')}）`);
  } else if (aiId) {
    const family = aiFamily || aiId;
    const familyUseful = !USELESS_FAMILIES.has(family);
    genreId = familyUseful ? family : aiId;
    source = 'local-ai';
    tier = familyUseful && family !== aiId ? 'family' : (isLeaf(genreId) ? 'style' : 'family');
    reasons.push(aiStable
      ? `AI 只给到 ${labelFor(genreId)}`
      : `AI 置信度偏低（${(aiConfidence * 100).toFixed(1)}%），回落到大流派 ${labelFor(genreId)}`);
  } else if (onlineCandidates.length) {
    const first = onlineCandidates[0];
    genreId = first.id !== 'unknown' ? first.id : 'unknown';
    source = first.source;
    tier = genreId === 'unknown' ? 'unknown' : (isLeaf(genreId) ? 'style' : 'family');
    reasons.push(genreId === 'unknown'
      ? `在线目录只给出泛类（${first.tags.join(' / ')}）`
      : `AI 无有效结果，采用在线目录：${first.label}`);
  } else {
    reasons.push('没有可用的 AI 结果（全静音/过短/被过滤），待复核');
  }

  // 置信度低于下限（默认就是稳定阈值 0.18）、又没有任何具体在线证据时，宁可不写：
  // 把噪声写进标签比留空更糟。需要“全都写”时用 --floor 0.05 把下限调低。
  const floor = Number.isFinite(options.minConfidence) ? options.minConfidence : STABLE_MIN_CONFIDENCE;
  if (genreId !== 'unknown' && source === 'local-ai' && aiConfidence < floor) {
    reasons.push(`AI 置信度仅 ${(aiConfidence * 100).toFixed(1)}%，低于下限 ${(floor * 100).toFixed(0)}%，不下结论`);
    genreId = 'unknown';
    tier = 'unknown';
  }

  // 用户规则：细分风格“特征性非常强”才写，否则回落到一级大流派。
  // 强弱看两件事：这个细分本身的分数，以及它和“别的家族”拉开了多少。
  if (genreId !== 'unknown' && tier === 'style' && source === 'local-ai') {
    const strong = aiConfidence >= STYLE_STRONG_MIN_CONFIDENCE
      && crossFamilyMargin >= STYLE_STRONG_MIN_FAMILY_MARGIN;
    if (!strong) {
      const broadId = familyOf(genreId);
      const why = aiConfidence < STYLE_STRONG_MIN_CONFIDENCE
        ? `置信度 ${(aiConfidence * 100).toFixed(0)}% < ${(STYLE_STRONG_MIN_CONFIDENCE * 100).toFixed(0)}%`
        : `与最近的其它家族只差 ${(crossFamilyMargin * 100).toFixed(1)}%`;
      reasons.push(`细分风格 ${labelFor(genreId)} 特征不够强（${why}），回落到大流派 ${labelFor(broadId)}`);
      genreId = broadId;
      tier = familyOf(broadId) === broadId ? 'family' : 'style';
    } else {
      reasons.push(`细分风格 ${labelFor(genreId)} 特征明确（${(aiConfidence * 100).toFixed(0)}%，领先其它家族 ${(crossFamilyMargin * 100).toFixed(1)}%）`);
    }
  }

  const family = genreId === 'unknown' ? 'unknown' : familyOf(genreId);
  const label = genreId === 'unknown' ? '' : labelFor(genreId);

  // 与原标签的冲突检测（只影响报告与复核提示，不改变写入内容）
  let conflict = false;
  if (fileInfo && fileInfo.id !== 'unknown' && genreId !== 'unknown') {
    conflict = fileInfo.id !== genreId && fileInfo.family !== family;
  }

  // 在线目录给出具体曲风、但与最终结果不在同一家族时提示复核。
  // 不改写结论（稳定 AI 仍然优先），只是让人知道两路证据不一致。
  const onlineConflict = Boolean(
    onlineSpecific
    && genreId !== 'unknown'
    && source === 'local-ai'
    && onlineSpecific.family !== family
  );
  if (onlineConflict) {
    reasons.push(`在线目录给出 ${onlineSpecific.label}（${onlineSpecific.tags.join(' / ')}），与本地 AI 的 ${labelFor(family)} 不一致，建议复核`);
  }

  // 「待复核」是最后手段：只有连一级大流派都拿不准（分数低 + 别的家族咬得紧）才提示。
  let uncertain = false;
  if (genreId !== 'unknown'
    && source === 'local-ai'
    && tier === 'family'
    && aiConfidence < REVIEW_FAMILY_MIN_CONFIDENCE
    && crossFamilyMargin < REVIEW_FAMILY_TIE_MARGIN) {
    uncertain = true;
    reasons.push(`连大流派都不确定（${(aiConfidence * 100).toFixed(0)}%，与其它家族只差 ${(crossFamilyMargin * 100).toFixed(1)}%）`);
  }

  return {
    genreId,
    label,
    family,
    familyLabel: family === 'unknown' ? '' : labelFor(family),
    tier,
    source,
    confidence: aiConfidence,
    margin: aiMargin,
    uncertain,
    conflict,
    onlineConflict,
    reasons,
    ai: aiId
      ? {
          id: aiId,
          label: labelFor(aiId),
          family: aiFamily,
          confidence: Number(aiConfidence.toFixed(4)),
          margin: Number(aiMargin.toFixed(4)),
          stable: aiStable,
          specific: aiSpecific,
          signalMass: Number(signalMass.toFixed(4)),
          crossFamilyMargin: Number(crossFamilyMargin.toFixed(4)),
          promotedFrom: ai.promotedFrom || '',
          accepted: ai.accepted ?? null,
          windows: ai.windows ?? null,
          top: topStyles(ai, 5),
          topLabels: topDiscogsLabels(ai, 5)
        }
      : null,
    online: online
      ? {
          status: online.status,
          candidates: onlineCandidates,
          errors: online.errors || []
        }
      : null,
    file: fileInfo
  };
}

module.exports = {
  decide,
  classifyTags,
  topStyles,
  topDiscogsLabels,
  STABLE_MIN_CONFIDENCE,
  STABLE_MIN_MARGIN,
  AI_CANDIDATE_MIN_CONFIDENCE,
  REVIEW_FAMILY_MIN_CONFIDENCE,
  REVIEW_FAMILY_TIE_MARGIN,
  STYLE_STRONG_MIN_CONFIDENCE,
  STYLE_STRONG_MIN_FAMILY_MARGIN
};
