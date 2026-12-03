// @ts-check
// 4 択クイズの出題と答え合わせ。画面にもストレージにも触らない純粋な関数だけ。

import { QUIZ_RULES } from './types.js';
import { inScope, shuffle, statusOf } from './deck.js';

/** @typedef {import('./types.js').Word} Word */
/** @typedef {import('./types.js').Progress} Progress */
/** @typedef {import('./types.js').BookView} BookView */

/**
 * @typedef {Object} Question
 * @property {string} wordKey     正解の語
 * @property {string[]} choices   選択肢（wordKey）4 つ
 * @property {number} answerIndex
 * @property {boolean} review     「まだ」の語がなく、覚えた語から復習として出したとき true
 */

/** @param {string} t */
const norm = (t) => t.normalize('NFKC').trim().toLowerCase();

/**
 * 冊の中で、用語の文字が違う語がいくつあるか（4 未満ならクイズを出さない）
 * @param {Word[]} words
 */
export function distinctTerms(words) {
  return new Set(words.map((w) => norm(w.term))).size;
}

/**
 * @param {Word[]} allWords  冊の全部の語（選択肢を探す範囲）
 * @param {Record<string, Progress>|undefined} progress
 * @param {BookView['filter']} filter  部と章だけ使う
 * @param {string|null} lastKey  直前に出した語（2 回続けて出さない）
 * @param {() => number} [rng]
 * @returns {Question|null}
 */
export function pickQuestion(allWords, progress, filter, lastKey, rng = Math.random) {
  if (distinctTerms(allWords) < QUIZ_RULES.minWords) return null;
  const pool = inScope(allWords, filter);
  if (pool.length === 0) return null;
  const notYet = pool.filter((w) => statusOf(progress, w.wordKey) !== 'learned');
  let candidates = notYet.length ? notYet : pool;
  if (candidates.length > 1) candidates = candidates.filter((w) => w.wordKey !== lastKey);
  const answer = candidates[Math.floor(rng() * candidates.length)];
  const distractors = pickDistractors(answer, allWords, QUIZ_RULES.choices - 1, rng);
  if (distractors.length < QUIZ_RULES.choices - 1) return null;
  const choices = shuffle([answer, ...distractors], rng);
  return {
    wordKey: answer.wordKey,
    choices: choices.map((w) => w.wordKey),
    answerIndex: choices.indexOf(answer),
    review: notYet.length === 0,
  };
}

/**
 * 紛らわしい選択肢を、同じ章 → 同じ部 → 冊全体の順に探す。用語の文字が同じものは除く
 * @param {Word} answer
 * @param {Word[]} all
 * @param {number} n
 * @param {() => number} rng
 */
export function pickDistractors(answer, all, n, rng) {
  const used = new Set([norm(answer.term)]);
  /** @type {Word[]} */
  const out = [];
  const tiers = [
    answer.part != null && answer.chapter != null
      ? all.filter((w) => w.part === answer.part && w.chapter === answer.chapter) : [],
    answer.part != null ? all.filter((w) => w.part === answer.part) : [],
    all,
  ];
  for (const tier of tiers) {
    for (const w of shuffle(tier, rng)) {
      if (out.length >= n) break;
      const t = norm(w.term);
      if (used.has(t)) continue;
      used.add(t);
      out.push(w);
    }
    if (out.length >= n) break;
  }
  return out;
}

/** クイズの問題文（意味）で、答えの用語の代わりに出す文字 */
export const MASK = '○○';
/** 用語の別名・略語が入る括弧（かぎ括弧「」『』は名前の一部なので分けない） */
const PAREN = /\(([^)]*)\)|\[([^\]]*)\]|【([^】]*)】|〔([^〕]*)〕/g;
const ALNUM = /[0-9a-z]/;

/**
 * 意味の文の中で隠す文字列（そろえた形、長い順）。
 * 用語そのものと、括弧の外・括弧の中（「、」「,」で区切ったものも）。1 文字のものは隠さない
 * 例：「DNS（Domain Name System）」→ dns(domain name system)・dns・domain name system
 * @param {string} term
 */
export function termParts(term) {
  const t = term.normalize('NFKC').toLowerCase().trim();
  const parts = [t, t.replace(PAREN, ' ')];
  for (const m of t.matchAll(PAREN)) {
    const inner = m.slice(1).find((g) => g != null) ?? '';
    parts.push(inner, ...inner.split(/[、,;]/));
  }
  return [...new Set(parts.map((s) => s.trim()))]
    .filter((s) => [...s].length >= 2)
    .sort((a, b) => b.length - a.length);
}

/**
 * 意味の文から答えの用語を ○○ に置きかえる（クイズで、問題文を読むだけで答えが分からないように）。
 * 全角・半角と大文字・小文字の違いは同じとみなす。表示は元の文字のまま。
 * 英数字の用語は、すぐ前も英数字のときは隠さない（用語「AI」で「MAIL」を隠さない）。
 * 後ろに続くときは隠す（「JIS」と「JISC」、「API」と「APIs」のように、関係のある語が多いため）
 * @param {string} text  意味の文
 * @param {string} term  答えの用語
 */
export function maskTerm(text, term) {
  const parts = termParts(term);
  if (!parts.length) return text;
  // 1 文字ずつそろえて、そろえた文字が元の何文字目から来たかを覚えておく
  const chars = [...text];
  let flat = '';
  /** @type {number[]} */
  const from = [];
  chars.forEach((c, i) => {
    const n = c.normalize('NFKC').toLowerCase();
    flat += n;
    for (let k = 0; k < n.length; k++) from.push(i);
  });
  const hide = chars.map(() => false);
  for (const p of parts) {
    for (let at = flat.indexOf(p); at !== -1; at = flat.indexOf(p, at + 1)) {
      const end = at + p.length;
      if (ALNUM.test(p[0]) && ALNUM.test(flat[at - 1] ?? '')) continue;
      for (let k = at; k < end; k++) hide[from[k]] = true;
    }
  }
  // 隠す文字が続くところは、まとめて 1 つの ○○ にする
  let out = '';
  chars.forEach((c, i) => {
    if (!hide[i]) out += c;
    else if (!hide[i - 1]) out += MASK;
  });
  return out;
}

/**
 * 答えたあとの進捗。2 回続けて正解したら「覚えた」、不正解なら「まだ」に戻す（改善案 K06）
 * @param {Progress|undefined} prev
 * @param {boolean} correct
 * @returns {{ status: import('./types.js').Status, quizStreak: number, outcome: 'learned-now'|'one-more'|'already'|'wrong'|'forgot' }}
 */
export function applyAnswer(prev, correct) {
  const status = prev?.status ?? 'not_yet';
  const streak = prev?.quizStreak ?? 0;
  // 覚えた語をまちがえたら「まだ」に戻す（forgot）。もともと「まだ」なら連続正解が 0 に戻るだけ（wrong）
  if (!correct) return { status: 'not_yet', quizStreak: 0, outcome: status === 'learned' ? 'forgot' : 'wrong' };
  const next = streak + 1;
  if (status === 'learned') return { status, quizStreak: next, outcome: 'already' };
  if (next >= QUIZ_RULES.streakToLearn) return { status: 'learned', quizStreak: next, outcome: 'learned-now' };
  return { status, quizStreak: next, outcome: 'one-more' };
}
