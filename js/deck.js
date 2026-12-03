// @ts-check
// 山札（カードの並び）と、絞り込みの選択肢を作る。画面にもストレージにも触らない純粋な関数だけ。

/** @typedef {import('./types.js').Word} Word */
/** @typedef {import('./types.js').Progress} Progress */
/** @typedef {import('./types.js').Status} Status */
/** @typedef {import('./types.js').BookView} BookView */

/** @returns {BookView['filter']} */
export function defaultFilter() {
  return { part: null, chapter: null, status: 'all' };
}

/**
 * @param {Record<string, Progress>|undefined} progress
 * @param {string} wordKey
 * @returns {Status}
 */
export function statusOf(progress, wordKey) {
  return progress?.[wordKey]?.status ?? 'not_yet';
}

/**
 * 部と章だけで絞り込む（クイズの出題範囲にも使う）
 * @param {Word[]} words
 * @param {BookView['filter']} filter
 */
export function inScope(words, filter) {
  return words.filter((w) =>
    (filter.part == null || w.part === filter.part) &&
    (filter.chapter == null || w.chapter === filter.chapter));
}

/**
 * @param {Word[]} words
 * @param {Record<string, Progress>|undefined} progress
 * @param {BookView['filter']} filter
 */
export function filterWords(words, progress, filter) {
  return inScope(words, filter).filter((w) =>
    filter.status === 'all' || statusOf(progress, w.wordKey) === filter.status);
}

/**
 * 山札を作る。並びは CSV の順。shuffled なら混ぜる
 * @param {Word[]} words
 * @param {Record<string, Progress>|undefined} progress
 * @param {BookView['filter']} filter
 * @param {boolean} shuffled
 * @param {() => number} [rng]
 * @returns {string[]}
 */
export function buildDeck(words, progress, filter, shuffled, rng = Math.random) {
  const keys = filterWords(words, progress, filter)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((w) => w.wordKey);
  return shuffled ? shuffle(keys, rng) : keys;
}

/**
 * フィッシャー–イェーツで混ぜた新しい配列を返す
 * @template T
 * @param {T[]} arr
 * @param {() => number} [rng]
 * @returns {T[]}
 */
export function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 部の選択肢
 * @param {Word[]} words
 * @returns {{ part: number, count: number }[]}
 */
export function partsOf(words) {
  /** @type {Map<number, number>} */
  const m = new Map();
  for (const w of words) if (w.part != null) m.set(w.part, (m.get(w.part) ?? 0) + 1);
  return [...m].sort((a, b) => a[0] - b[0]).map(([part, count]) => ({ part, count }));
}

/**
 * 章の選択肢（部を選んでいるときだけ）
 * @param {Word[]} words
 * @param {number|null} part
 * @returns {{ chapter: number, title: string, count: number }[]}
 */
export function chaptersOf(words, part) {
  if (part == null) return [];
  /** @type {Map<number, { title: string, count: number }>} */
  const m = new Map();
  for (const w of words) {
    if (w.part !== part || w.chapter == null) continue;
    const c = m.get(w.chapter) ?? { title: w.chapterTitle, count: 0 };
    c.count++;
    if (!c.title && w.chapterTitle) c.title = w.chapterTitle;
    m.set(w.chapter, c);
  }
  return [...m].sort((a, b) => a[0] - b[0]).map(([chapter, c]) => ({ chapter, ...c }));
}

/**
 * @param {Word[]} words
 * @param {Record<string, Progress>|undefined} progress
 */
export function countLearned(words, progress) {
  let n = 0;
  for (const w of words) if (statusOf(progress, w.wordKey) === 'learned') n++;
  return n;
}

/**
 * 「第1部 第2章 ◯◯」のようなラベル
 * @param {Word} w
 */
export function chapterLabel(w) {
  const parts = [];
  if (w.part != null) parts.push(`第${w.part}部`);
  if (w.chapter != null) parts.push(`第${w.chapter}章`);
  if (w.chapterTitle) parts.push(w.chapterTitle);
  return parts.join(' ');
}

/**
 * 用語の文字数で文字サイズの段を決める（改善案 K02、tokens.json の card-term）
 * @param {string} term
 * @returns {'short'|'medium'|'long'}
 */
export function termSize(term) {
  const n = [...term].length;
  return n <= 6 ? 'short' : n <= 10 ? 'medium' : 'long';
}
