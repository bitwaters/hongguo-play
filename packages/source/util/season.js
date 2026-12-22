'use strict';
/**
 * 剧集季数解析与标题相似度工具。
 *
 * 独立成 util 模块，作为 normalizeTitle / titleScore 的唯一实现：
 *  - share-link.js 与 client.js 都要用这套比对逻辑，统一收在这里
 *    （share-link 直接 require 本模块，不再各留一份拷贝）。
 *  - 这里只放纯函数，零网络依赖，可被 selftest 离线覆盖。
 */

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 中文数字（或阿拉伯数字）→ 整数；无法解析返回 NaN。 */
function cnNumToNum(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  if (s === '') return NaN;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  let n = 0, d = 0;
  for (const ch of s) {
    if (ch === '十') { n += (d || 1) * 10; d = 0; }
    else if (ch === '百') { n += (d || 1) * 100; d = 0; }
    else d = CN_DIGITS[ch] !== undefined ? CN_DIGITS[ch] : 0;
  }
  return /[十百]/.test(s) ? n + d : Number([...s].map((c) => CN_DIGITS[c] || 0).join('') || 0);
}

/** Only unambiguous markers belong on cards. Bare numbers are search hints. */
function parseSeason(title) {
  const raw = String(title ?? '').normalize('NFKC').trim();
  const original = { base: raw, season: 1, explicit: false };
  const compact = raw.replace(/\s+/g, '');
  // A Chinese number without 第 can be part of a name like 守山人的四季.
  const m = /^(.*?)(?:第([一二三四五六七八九十百零两\d]+)[季部]|(\d{1,2})[季部]|\(第?([一二三四五六七八九十百零两\d]+)[季部]?\)|season(\d{1,2}))(完结篇|大结局|终章|[:·—-].+)?$/i.exec(compact);
  if (!m || !m[1] || (m[3] && /\d$/.test(m[1])) || (/^\d+$/.test(m[1]) && !compact.includes('第'))) return original;
  const season = cnNumToNum(m[2] || m[3] || m[4] || m[5]);
  if (!Number.isInteger(season) || season < 1 || season > 99) return original;
  // Keep a subtitle after a season marker so distinct versions stay separate.
  const suffix = m[6] && /^[:·—-]/.test(m[6]) ? m[6] : '';
  return { base: m[1] + suffix, season, explicit: true };
}

function seasonHint(title) {
  const parsed = parseSeason(title);
  if (parsed.explicit) return parsed;
  const m = /^(.{2,}?[^\d])([1-9]\d?|十[一二三四五六七八九]?|[一二三四五六七八九])(?:[：:之].+)?$/.exec(parsed.base);
  if (!m || /^\d+$/.test(m[1])) return parsed;
  return { base: m[1].trim(), season: cnNumToNum(m[2]), explicit: false, weak: true };
}

/**
 * 归一化标题用于比对：忽略空白、常见标点、全角差异与大小写。
 * share-link.js 引用本实现（不再各自维护一份）。
 */
function normalizeTitle(s) {
  return String(s === null || s === undefined ? '' : s)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[《》「」【】\[\]（）()!！?？,，.。:：;；—_~·'"“”‘’|\-]/g, '');
}

/**
 * 标题相似度 0~100：完全相同 100；包含关系 60~88；公共前缀给 40~75。
 */
function titleScore(a, b) {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (x === '' || y === '') return 0;
  if (x === y) return 100;
  if (x.includes(y) || y.includes(x)) {
    return Math.max(60, 88 - Math.abs(x.length - y.length) * 2);
  }
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n >= 4 ? Math.min(75, 40 + n * 3) : 0;
}

/**
 * 关联剧集的搜索关键词：在剧名后追加「第」。
 *
 * 同一系列的其他季标题通常是「<剧名>第X季 / 第X部」，直接用剧名搜索会
 * 被同名正片、解说、剪辑等噪声占满前几页；「第」作为锚点能直接筛出
 * 带季数的系列条目。剧名本身以「第」结尾时不重复追加。
 *
 * @param {string} title 剧名（一般由 parseSeason 解析出的基础名）
 * @returns {string} 搜索关键词；剧名为空时返回空串
 */
function seasonKeyword(title) {
  const t = String(title === null || title === undefined ? '' : title).trim();
  if (t === '') return '';
  return t.endsWith('第') ? t : t + '第';
}

module.exports = { parseSeason, seasonHint, normalizeTitle, titleScore, seasonKeyword };
