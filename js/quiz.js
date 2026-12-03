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
