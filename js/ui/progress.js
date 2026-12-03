// @ts-check
// S04 進捗：冊の覚えた割合（大きな数字とバー）・覚えた／まだ／クイズの正解率・部ごとの割合（押すと章ごとに開く）・
// 「まだ」の語だけをカードで復習・進捗のリセット（確認してから）

import * as store from '../store.js';
import { breakdown, countLearned } from '../deck.js';
import { h } from './dom.js';
import { noBooksView } from './common.js';
import { openDialog } from './dialog.js';
import { showToast } from './toast.js';

/** @typedef {ReturnType<typeof breakdown>[number]} PartModel */

/** @type {Record<string, HTMLElement>} */
const el = {};
/** 開いている部（冊ごと。保存しない） @type {Map<string, Set<string>>} */
const opened = new Map();
/** 前に描いた中身（同じなら描き直さない。同期の表示が変わるたびに描き直すと、押していたボタンのフォーカスが外れるため） */
let drawn = '';

/** @param {HTMLElement} root */
export function mountProgress(root) {
  el.body = h('div', { class: 'stack' });
  el.noBooks = noBooksView();
  root.append(h('h1', { class: 'sr-only' }, '進捗'), el.body, el.noBooks);
}

export function updateProgress() {
  if (store.state.view.tab !== 'progress') { drawn = ''; return; }
  const book = store.currentBook();
  el.noBooks.hidden = !!book;
  el.body.hidden = !book;
  if (!book) { drawn = ''; el.body.replaceChildren(); return; }
  const m = model(book.id);
  const sig = JSON.stringify([book.id, book.title, m]);
  if (sig === drawn) return;
  drawn = sig;
  render(book.id, book.title, m);
}

/** 割合（切り捨て。全部覚えるまで 100% にしない） @param {number} n @param {number} total */
const pctOf = (n, total) => (total ? Math.floor((n / total) * 100) : 0);

/** @param {string} bookId */
function model(bookId) {
  const words = store.wordsOf(bookId);
  const progress = store.progressOf(bookId);
  const learned = countLearned(words, progress);
  const quiz = store.quizTotals(bookId);
  return {
    total: words.length, learned, hasProgress: Object.keys(progress).length > 0,
    asked: quiz.asked, correct: quiz.correct, parts: breakdown(words, progress),
  };
}

/**
 * @param {string} bookId
 * @param {string} title
 * @param {ReturnType<typeof model>} m
 */
function render(bookId, title, m) {
  // 描き直しても、押していたボタンにフォーカスを戻す
  const focusId = /** @type {HTMLElement|null} */ (document.activeElement)?.dataset?.focusId ?? null;
  const pct = pctOf(m.learned, m.total);
  const notYet = m.total - m.learned;
  const open = opened.get(bookId) ?? new Set();
  opened.set(bookId, open);

  const fill = h('div', { class: 'progress-fill' });
  fill.style.width = `${pct}%`;
  const hero = h('section', { class: 'hero', 'aria-label': '覚えた割合' },
    h('p', { class: 'hero-num', id: 'progress-pct' }, String(pct), h('small', {}, '%')),
    h('div', {
      class: 'progress-rail', role: 'progressbar', 'aria-label': '覚えた割合',
      'aria-valuemin': '0', 'aria-valuemax': String(m.total), 'aria-valuenow': String(m.learned),
      'aria-valuetext': `覚えた ${m.learned} / ${m.total} 語（${pct}%）`,
    }, fill),
    h('p', { class: 'hero-sub', id: 'progress-sub' }, `覚えた ${m.learned} / ${m.total} 語`),
    m.total > 0 && m.learned === m.total ? h('p', { class: 'hero-cheer' }, 'ぜんぶ覚えた！') : null);

  const rate = m.asked ? `${Math.round((m.correct / m.asked) * 100)}%` : '—';
  const stats = h('div', { class: 'stats', id: 'progress-stats' },
    stat(String(m.learned), '覚えた'), stat(String(notYet), 'まだ'), stat(rate, 'クイズ正解率'));

  const review = notYet > 0
    ? h('button', { type: 'button', class: 'btn btn-primary btn-lg', dataset: { focusId: 'review-all' }, onclick: () => goReview(null) },
      `「まだ」の ${notYet} 語をカードで復習`)
    : null;

  let partsSection = null;
  if (m.parts.length) {
    partsSection = h('section', { class: 'stack', 'aria-labelledby': 'parts-title' },
      h('h2', { class: 'section-title', id: 'parts-title' }, '部・章ごと'),
      h('ul', { class: 'part-list' }, m.parts.map((p) => partItem(bookId, p, open))));
  }

  const reset = h('section', { class: 'panel', 'aria-labelledby': 'reset-title' },
    h('h2', { id: 'reset-title' }, '進捗のリセット'),
    h('p', { class: 'note' }, 'この冊の「覚えた」を全部「まだ」に戻します。クイズの成績は残ります。'),
    h('button', {
      type: 'button', class: 'btn btn-danger-line', dataset: { focusId: 'reset' }, disabled: !m.hasProgress,
      onclick: () => confirmReset(bookId, title),
    }, 'この冊の進捗をリセット'));

  el.body.replaceChildren(
    hero, stats, review, partsSection, reset,
    h('p', { class: 'note' }, '進捗はこの端末に保存しています。ログインしていれば、スマホと PC で同じになります。'));

  if (focusId) /** @type {HTMLElement|null} */ (el.body.querySelector(`[data-focus-id="${CSS.escape(focusId)}"]`))?.focus({ preventScroll: true });
}

/** @param {string} value @param {string} label */
function stat(value, label) {
  return h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, label));
}

/** @param {number} n @param {number} total */
function miniRail(n, total) {
  const fill = h('span', { class: 'mini-fill' });
  fill.style.width = `${pctOf(n, total)}%`;
  return h('span', { class: 'mini-rail', 'aria-hidden': 'true' }, fill);
}

/**
 * 部の行。押すと章ごとの割合と「この部のまだを復習」が開く
 * @param {string} bookId
 * @param {PartModel} p
 * @param {Set<string>} open
 */
function partItem(bookId, p, open) {
  const isOpen = open.has(p.key);
  const panelId = `part-panel-${p.key}`;
  const notYet = p.total - p.learned;
  const panel = h('div', { class: 'chapter-list', id: panelId, hidden: !isOpen },
    p.chapters.map((c) => h('div', { class: 'chapter-row' },
      h('span', { class: 'chapter-name' }, c.name), ' ',
      h('span', { class: 'part-count' }, `${c.learned} / ${c.total}`),
      miniRail(c.learned, c.total))),
    p.chapters.length === 0 ? h('p', { class: 'note' }, p.part == null ? '部の決まっていない語です' : 'この部には章がありません') : null,
    notYet > 0 && p.part != null
      ? h('button', { type: 'button', class: 'btn btn-sm', dataset: { focusId: `review-${p.key}` }, onclick: () => goReview(p.part) },
        `${p.name}の「まだ」${notYet} 語を復習`)
      : null);
  const btn = h('button', {
    type: 'button', class: 'part-row', 'aria-expanded': String(isOpen), 'aria-controls': panelId, dataset: { focusId: `part-${p.key}` },
    onclick: () => {
      const now = btn.getAttribute('aria-expanded') !== 'true';
      btn.setAttribute('aria-expanded', String(now));
      panel.hidden = !now;
      if (now) open.add(p.key); else open.delete(p.key);
    },
  },
  h('span', { class: 'part-name' }, p.name), ' ',
  h('span', { class: 'part-count' }, `${p.learned} / ${p.total}（${pctOf(p.learned, p.total)}%）`),
  h('span', { class: 'chev', 'aria-hidden': 'true' }),
  miniRail(p.learned, p.total));
  return h('li', { class: 'part' }, btn, panel);
}

/** 「まだ」だけをカードで復習（部を渡すとその部だけ） @param {number|null} part */
function goReview(part) {
  store.reviewNotYet(part);
  requestAnimationFrame(() => document.getElementById('word-card')?.focus());
}

/** @param {string} bookId @param {string} title */
async function confirmReset(bookId, title) {
  const learned = countLearned(store.wordsOf(bookId), store.progressOf(bookId));
  const r = await openDialog({
    title: `「${title}」の進捗をリセットしますか？`,
    body: `覚えた ${learned} 語が、全部「まだ」に戻ります。クイズの成績は残ります。ログインしているときは、ほかの端末の進捗も戻ります。元に戻せません。`,
    actions: [
      { label: 'やめる', value: 'cancel', autofocus: true },
      { label: 'リセットする', value: 'reset', variant: 'danger' },
    ],
  });
  if (r !== 'reset') return;
  store.resetProgress(bookId);
  showToast(`「${title}」の進捗をリセットしました`);
}
