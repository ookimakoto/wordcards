// @ts-check
// S01 カード：進捗バー・絞り込み・シャッフル・単語カード（表／裏／スワイプ）・覚えた／まだボタン・送り・一周おわり

import * as store from '../store.js';
import { chapterLabel, chaptersOf, countLearned, defaultFilter, inScope, partsOf, statusOf, termSize } from '../deck.js';
import { cssMs, h, isTypingTarget } from './dom.js';
import { attachSwipe, flyOut, reset } from './swipe.js';
import { showToast } from './toast.js';
import { emptyView, noBooksView } from './common.js';

/** @type {Record<string, HTMLElement>} */
const el = {};
let flipped = false;
let busy = false;
/** @type {string|null} いま表示している語（変わったら表に戻す） */
let shownKey = null;

/** @param {HTMLElement} root */
export function mountCard(root) {
  el.root = root;

  // 進捗バー
  el.fill = h('div', { class: 'progress-fill' });
  el.rail = h('div', { class: 'progress-rail', role: 'progressbar', 'aria-label': '覚えた割合', 'aria-valuemin': '0' }, el.fill);
  el.progressLabel = h('span', { class: 'progress-label' });

  // 絞り込み
  el.part = h('select', { class: 'select', id: 'filter-part', 'aria-label': '部で絞り込む', onchange: () => {
    const v = /** @type {HTMLSelectElement} */ (el.part).value;
    store.setFilter({ part: v ? Number(v) : null });
  } });
  el.chapter = h('select', { class: 'select', id: 'filter-chapter', 'aria-label': '章で絞り込む', 'aria-describedby': 'chapter-help', onchange: () => {
    const v = /** @type {HTMLSelectElement} */ (el.chapter).value;
    store.setFilter({ chapter: v ? Number(v) : null });
  } });
  el.status = h('select', { class: 'select', id: 'filter-status', 'aria-label': '状態で絞り込む', onchange: () => {
    store.setFilter({ status: /** @type {any} */ (/** @type {HTMLSelectElement} */ (el.status).value) });
  } },
  // 選んだときに欄の中で切れないように 4 字まで（3 つ並べても 375px の幅に入る）
  h('option', { value: 'all' }, 'すべて'),
  h('option', { value: 'not_yet' }, 'まだの語'),
  h('option', { value: 'learned' }, '覚えた語'));
  el.partWrap = h('div', {}, el.part);
  el.chapterWrap = h('div', {}, el.chapter);
  el.filters = h('div', { class: 'filters' }, el.partWrap, el.chapterWrap, h('div', {}, el.status));
  el.chapterHelp = h('p', { class: 'note', id: 'chapter-help', text: '部を選ぶと章を選べます' });
  el.shuffle = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { store.shuffleDeck(); showToast('山札を混ぜました'); } }, 'シャッフル');
  el.unshuffle = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => store.unshuffleDeck() }, '元の順に戻す');

  // 単語カード
  el.badge = h('span', { class: 'badge' });
  el.chapterFront = h('span', {});
  el.chapterBack = h('span', {});
  el.term = h('div', { class: 'term' });
  el.meaning = h('div', { class: 'meaning' });
  el.stampLearned = h('div', { class: 'stamp stamp-learned', 'aria-hidden': 'true' }, '覚えた');
  el.stampNotYet = h('div', { class: 'stamp stamp-notyet', 'aria-hidden': 'true' }, 'まだ');
  el.front = h('div', { class: 'face face-front' },
    h('div', { class: 'face-top' }, el.chapterFront, el.badge),
    el.term,
    h('div', { class: 'hint' },
      h('span', { class: 'hint-touch' }, 'タップで裏返す ・ 右へ＝覚えた ／ 左へ＝まだ'),
      h('span', { class: 'hint-keys' }, 'Space で裏返す ・ → 覚えた ／ ← まだ')));
  el.back = h('div', { class: 'face face-back', 'aria-hidden': 'true' },
    h('div', { class: 'face-top' }, el.chapterBack),
    el.meaning,
    h('div', { class: 'hint' }, 'タップで用語に戻る'));
  el.card = h('div', { class: 'card', id: 'word-card', role: 'button', tabindex: '0' },
    el.stampLearned, el.stampNotYet, h('div', { class: 'card-inner' }, el.front, el.back));
  attachSwipe(el.card, {
    onTap: flip,
    onCommit: (dir) => commit(dir),
    onDrag: setStamps,
    isLocked: () => busy,
  });

  el.markButtons = h('div', { class: 'mark-buttons' },
    h('button', { type: 'button', class: 'btn mark-notyet', onclick: () => commit(-1) }, '← まだ'),
    h('button', { type: 'button', class: 'btn mark-learned', onclick: () => commit(1) }, '覚えた →'));

  el.prev = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': '前の単語', onclick: () => store.move(-1) }, '‹');
  el.next = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': '次の単語', onclick: () => store.move(1) }, '›');
  el.pos = h('span', {});
  el.len = h('span', {});
  el.pager = h('div', { class: 'pager' }, el.prev,
    h('span', { class: 'pager-count', 'aria-live': 'polite' }, el.pos, ' ', h('span', { class: 'muted' }, '/ ', el.len)),
    el.next);

  // 一周おわり（改善案 K13）
  el.doneStats = h('p', {});
  el.againNotYet = h('button', { type: 'button', class: 'btn btn-primary', onclick: () => { store.restartDeck(true); focusCard(); } }, 'まだの単語だけでもう一周');
  el.againAll = h('button', { type: 'button', class: 'btn', onclick: () => { store.restartDeck(false); focusCard(); } }, '最初から');
  el.done = h('div', { class: 'empty' },
    h('p', { class: 'empty-title' }, '一周おわり'), el.doneStats,
    h('div', { class: 'empty-actions' }, el.againNotYet, el.againAll));

  el.empty = emptyView('この条件に合う単語はありません', '絞り込みを解除', () => store.setFilter(defaultFilter()));
  el.noBooks = noBooksView();

  el.cardArea = h('div', { class: 'stack' }, h('div', { class: 'card-stage' }, el.card), el.markButtons, el.pager);
  el.controls = h('div', { class: 'stack' },
    h('div', { class: 'progress' }, el.rail, el.progressLabel),
    el.filters,
    h('div', { class: 'row row-between' }, h('div', { class: 'row' }, el.shuffle, el.unshuffle), el.chapterHelp));

  root.append(h('h1', { class: 'sr-only' }, 'カード'), el.controls, el.cardArea, el.done, el.empty, el.noBooks);
}

/** @param {number} ratio */
function setStamps(ratio) {
  el.stampLearned.style.opacity = String(Math.max(0, ratio));
  el.stampNotYet.style.opacity = String(Math.max(0, -ratio));
}

function flip() {
  if (busy || !shownKey) return;
  flipped = !flipped;
  renderFlip();
}

function renderFlip() {
  el.card.classList.toggle('flipped', flipped);
  el.front.setAttribute('aria-hidden', String(flipped));
  el.back.setAttribute('aria-hidden', String(!flipped));
  const term = el.term.textContent ?? '';
  el.card.setAttribute('aria-label', flipped
    ? `単語カード：${term}（裏）。${el.meaning.textContent}`
    : `単語カード：${term}（表）`);
}

/** 覚えた（1）／まだ（-1）にして次へ @param {1|-1} dir */
function commit(dir) {
  const book = store.currentBook();
  if (busy || !shownKey || !book) return;
  busy = true;
  // 仕分ける語は、払った時点で見えていた語に決めておく（動いているあいだに冊やタブを変えても、ほかの語にしない）
  const target = { bookId: book.id, wordKey: shownKey };
  el.card.classList.add('busy');
  setStamps(dir);
  flyOut(el.card, dir);
  window.setTimeout(() => {
    const w = store.mark(dir > 0 ? 'learned' : 'not_yet', target);
    reset(el.card, true);
    setStamps(0);
    busy = false;
    el.card.classList.remove('busy');
    if (w) {
      showToast(`「${w.term}」を${dir > 0 ? '覚えた' : 'まだ'}にしました`, {
        actionLabel: '取り消す',
        onAction: () => { store.undo(); focusCard(); },
      });
    }
  }, cssMs('--motion-base'));
}

function focusCard() {
  requestAnimationFrame(() => { if (!el.cardArea.hidden) el.card.focus(); });
}

/** カード画面でのキー操作（main.js から呼ぶ） @param {KeyboardEvent} e */
export function onCardKey(e) {
  if (isTypingTarget(e.target)) return;
  const onCard = e.target === el.card || e.target === document.body;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    if (store.undo()) { e.preventDefault(); focusCard(); showToast('取り消しました'); }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || el.cardArea.hidden) return;
  if ((e.key === ' ' || e.key === 'Enter') && onCard) { e.preventDefault(); flip(); }
  else if (e.key === 'ArrowRight' && onCard) { e.preventDefault(); commit(1); }
  else if (e.key === 'ArrowLeft' && onCard) { e.preventDefault(); commit(-1); }
}

export function updateCard() {
  const book = store.currentBook();
  const hasBook = !!book;
  el.noBooks.hidden = hasBook;
  el.controls.hidden = !hasBook;
  if (!book) {
    el.cardArea.hidden = true; el.done.hidden = true; el.empty.hidden = true;
    shownKey = null;
    return;
  }
  const words = store.wordsOf(book.id);
  const progress = store.progressOf(book.id);
  const v = store.bookView(book.id);
  const deck = v.deck ?? [];

  // 進捗バー：部・章で絞っていればその範囲、なければ冊全体（冊全体の数は見出しにも出ている）
  const scope = inScope(words, v.filter);
  const learned = countLearned(scope, progress);
  const pct = scope.length ? Math.round((learned / scope.length) * 100) : 0;
  const where = v.filter.part == null ? '全体'
    : v.filter.chapter == null ? `第${v.filter.part}部` : `第${v.filter.part}部 第${v.filter.chapter}章`;
  const progressText = `${where} 覚えた ${learned}/${scope.length}（${learned > 0 && pct === 0 ? '1% 未満' : pct + '%'}）`;
  el.fill.style.width = `${pct}%`;
  el.rail.setAttribute('aria-valuemax', String(scope.length));
  el.rail.setAttribute('aria-valuenow', String(learned));
  el.rail.setAttribute('aria-valuetext', progressText);
  el.progressLabel.textContent = progressText;

  // 絞り込み
  const parts = partsOf(words);
  el.partWrap.hidden = parts.length === 0;
  el.chapterWrap.hidden = parts.length === 0;
  el.chapterHelp.hidden = parts.length === 0 || v.filter.part != null;
  fillSelect(/** @type {HTMLSelectElement} */ (el.part), [['', '全ての部'], ...parts.map((p) => [String(p.part), `第${p.part}部（${p.count}語）`])], v.filter.part);
  const chapters = chaptersOf(words, v.filter.part);
  fillSelect(/** @type {HTMLSelectElement} */ (el.chapter), [['', '全ての章'], ...chapters.map((c) => [String(c.chapter), `第${c.chapter}章${c.title ? ' ' + c.title : ''}（${c.count}語）`])], v.filter.chapter);
  /** @type {HTMLSelectElement} */ (el.chapter).disabled = v.filter.part == null;
  /** @type {HTMLSelectElement} */ (el.status).value = v.filter.status;
  el.filters.classList.toggle('filters-one', parts.length === 0);
  el.unshuffle.hidden = !v.shuffled;
  el.shuffle.textContent = v.shuffled ? 'もう一度混ぜる' : 'シャッフル';

  // どれを出すか
  const isEmpty = deck.length === 0;
  const isDone = !isEmpty && v.index >= deck.length;
  const hadFocusOnCard = document.activeElement === el.card;
  el.cardArea.hidden = isEmpty || isDone;
  el.empty.hidden = !isEmpty;
  el.done.hidden = !isDone;

  if (isDone) {
    const notYet = deck.filter((k) => statusOf(progress, k) !== 'learned').length;
    el.doneStats.textContent = `覚えた ${deck.length - notYet} ・ まだ ${notYet}`;
    el.againNotYet.hidden = notYet === 0;
    shownKey = null;
    // カードが消えるとフォーカスも消えるので、次に押すボタンへ移す
    if (hadFocusOnCard || document.activeElement === document.body) (notYet ? el.againNotYet : el.againAll).focus();
    return;
  }
  if (isEmpty) { shownKey = null; return; }

  const key = deck[v.index];
  const w = store.wordOf(book.id, key);
  if (!w) { shownKey = null; return; }
  if (key !== shownKey) { flipped = false; shownKey = key; }
  el.term.textContent = w.term;
  el.term.className = `term term-${termSize(w.term)}`;
  el.meaning.textContent = w.definition;
  el.meaning.classList.toggle('long', [...w.definition].length > 120);
  const label = chapterLabel(w);
  el.chapterFront.textContent = label;
  el.chapterBack.textContent = label;
  const isLearned = statusOf(progress, key) === 'learned';
  el.badge.textContent = isLearned ? '覚えた' : 'まだ';
  el.badge.className = `badge ${isLearned ? 'badge-learned' : 'badge-notyet'}`;
  el.pos.textContent = String(v.index + 1);
  el.len.textContent = String(deck.length);
  /** @type {HTMLButtonElement} */ (el.prev).disabled = v.index === 0;
  renderFlip();
}

/**
 * @param {HTMLSelectElement} sel
 * @param {string[][]} options  [value, label]
 * @param {number|null} selected
 */
function fillSelect(sel, options, selected) {
  const sig = JSON.stringify(options);
  if (sel.dataset.sig !== sig) {
    sel.replaceChildren(...options.map(([value, label]) => h('option', { value }, label)));
    sel.dataset.sig = sig;
  }
  sel.value = selected == null ? '' : String(selected);
}
