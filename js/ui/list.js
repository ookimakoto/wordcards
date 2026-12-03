// @ts-check
// S03 一覧：冊の語を全部ならべる。用語・意味で探す・すべて／まだ／覚えたで絞る・1 語ずつ覚えた／まだを切り替える。
// 行を押すと意味を全部出す。
// 一覧の中で切り替えた行は、絞り込みや検索を変えるまでは消さずに残す（押したとたんに行が消えて、押しまちがえないように）

import * as store from '../store.js';
import { chapterLabel, listWords, statusOf } from '../deck.js';
import { h, icon } from './dom.js';
import { emptyView, noBooksView } from './common.js';

/** @typedef {import('../types.js').Word} Word */
/** @typedef {import('../types.js').Status} Status */
/** @typedef {import('../types.js').StatusFilter} StatusFilter */

/** @type {Record<string, HTMLElement>} */
const el = {};
/** 一覧の絞り込み（保存しない。読み込み直すと「すべて」に戻る） */
const ui = { query: '', status: /** @type {StatusFilter} */ ('all') };
/** 今ならべている行は、どの条件で作ったか（変わったときだけ作り直す） */
let built = /** @type {null | { bookId: string, words: Word[], query: string, status: StatusFilter }} */ (null);
/** 前の描き直しのとき一覧が見えていたか（ほかの画面から戻ったら作り直す） */
let wasShown = false;
/** @type {Map<string, { main: HTMLElement, chip: HTMLElement, term: string }>} */
const rows = new Map();

const STATUS_FILTERS = /** @type {const} */ ([['all', 'すべて'], ['not_yet', 'まだ'], ['learned', '覚えた']]);
const STATUS_TEXT = { not_yet: 'まだ', learned: '覚えた' };

/** @param {HTMLElement} root */
export function mountList(root) {
  el.search = h('input', {
    type: 'search', class: 'search', id: 'list-search', placeholder: '用語・意味で探す', 'aria-label': '用語と意味で探す',
    autocomplete: 'off', enterkeyhint: 'search',
    oninput: () => { ui.query = /** @type {HTMLInputElement} */ (el.search).value; updateList(); },
  });
  el.seg = h('div', { class: 'seg', role: 'group', 'aria-label': '状態で絞り込む' },
    STATUS_FILTERS.map(([value, label]) => h('button', {
      type: 'button', 'aria-pressed': String(value === ui.status), dataset: { status: value },
      onclick: () => { ui.status = value; updateList(); },
    }, label)));
  el.count = h('p', { class: 'note', id: 'list-count', 'aria-live': 'polite' });
  el.list = h('ul', { class: 'word-list', 'aria-label': '単語の一覧' });
  el.empty = emptyView('条件に合う単語はありません', '絞り込みを解除', () => {
    ui.query = ''; ui.status = 'all';
    /** @type {HTMLInputElement} */ (el.search).value = '';
    updateList();
    el.search.focus();
  });
  el.noBooks = noBooksView();
  el.body = h('div', { class: 'stack' },
    h('div', { class: 'search-wrap' }, icon('search', 20), el.search),
    el.seg, el.count, el.list, el.empty);
  root.append(h('h1', { class: 'sr-only' }, '一覧'), el.body, el.noBooks);
}

export function updateList() {
  if (store.state.view.tab !== 'list') { wasShown = false; return; }
  const fresh = !wasShown;
  wasShown = true;
  const book = store.currentBook();
  el.noBooks.hidden = !!book;
  el.body.hidden = !book;
  if (!book) { built = null; rows.clear(); el.list.replaceChildren(); return; }

  for (const b of el.seg.children) b.setAttribute('aria-pressed', String(/** @type {HTMLElement} */ (b).dataset.status === ui.status));
  const words = store.wordsOf(book.id);
  const progress = store.progressOf(book.id);
  const same = built && built.bookId === book.id && built.words === words && built.query === ui.query && built.status === ui.status;
  if (fresh || !same) build(book.id, words, progress);
  else for (const [key, r] of rows) setChip(r.chip, r.term, statusOf(progress, key));
}

/**
 * @param {string} bookId
 * @param {Word[]} words
 * @param {Record<string, import('../types.js').Progress>} progress
 */
function build(bookId, words, progress) {
  // 作り直しても、押していた行にフォーカスを戻す
  const active = /** @type {HTMLElement|null} */ (document.activeElement);
  const focusKey = active && el.list.contains(active) ? active.dataset.key : null;
  const focusChip = !!active?.classList.contains('status-chip');

  const shown = listWords(words, progress, ui.query, ui.status);

  rows.clear();
  el.list.replaceChildren(...shown.map((w) => row(bookId, w, statusOf(progress, w.wordKey))));
  built = { bookId, words, query: ui.query, status: ui.status };

  const filtered = ui.query.trim() !== '' || ui.status !== 'all';
  el.count.textContent = filtered ? `${shown.length} 語を表示中（全 ${words.length} 語）` : `全 ${words.length} 語`;
  el.list.hidden = shown.length === 0;
  el.empty.hidden = shown.length > 0;

  if (focusKey) {
    const r = rows.get(focusKey);
    (focusChip ? r?.chip : r?.main)?.focus({ preventScroll: true });
  }
}

/**
 * @param {string} bookId
 * @param {Word} w
 * @param {Status} status
 */
function row(bookId, w, status) {
  const label = chapterLabel(w);
  const main = h('button', {
    type: 'button', class: 'row-main', 'aria-expanded': 'false', dataset: { key: w.wordKey },
    onclick: () => main.setAttribute('aria-expanded', String(main.getAttribute('aria-expanded') !== 'true')),
  },
  label ? h('span', { class: 'row-where', text: label }) : null,
  h('span', { class: 'row-term', text: w.term }),
  h('span', { class: 'row-def', text: w.definition }));
  const chip = h('button', {
    type: 'button', class: 'status-chip', dataset: { key: w.wordKey },
    onclick: () => {
      const now = statusOf(store.progressOf(bookId), w.wordKey);
      store.setStatus(bookId, w.wordKey, now === 'learned' ? 'not_yet' : 'learned');
    },
  });
  setChip(chip, w.term, status);
  rows.set(w.wordKey, { main, chip, term: w.term });
  return h('li', { class: 'word-row' }, main, chip);
}

/** @param {HTMLElement} chip @param {string} term @param {Status} status */
function setChip(chip, term, status) {
  if (chip.dataset.status === status) return;
  chip.dataset.status = status;
  chip.textContent = STATUS_TEXT[status];
  chip.setAttribute('aria-label', `「${term}」は${STATUS_TEXT[status]}。押すと${status === 'learned' ? 'まだ' : '覚えた'}にします`);
}
