// @ts-check
// S00 外枠：冊タブ（BookTabs）・見出し行（HeaderLine と SyncStatus）・下タブ（BottomNav：カード・クイズ・一覧・進捗・データ）

import * as store from '../store.js';
import { countLearned } from '../deck.js';
import { syncStatus } from '../sync.js';
import { TABS } from '../types.js';
import { ago, byId, h, icon } from './dom.js';

const SYNC_TEXT = {
  synced: { text: '同期済み', icon: /** @type {const} */ ('check') },
  syncing: { text: '同期中', icon: /** @type {const} */ ('sync') },
  offline: { text: 'オフライン', icon: /** @type {const} */ ('offline') },
  local: { text: 'この端末だけ', icon: /** @type {const} */ ('device') },
  paused: { text: 'つながりません', icon: /** @type {const} */ ('alert') },
  error: { text: '同期できません', icon: /** @type {const} */ ('alert') },
  setup: { text: '確認が必要', icon: /** @type {const} */ ('alert') },
};
const SYNC_LABEL = {
  synced: (/** @type {string|null} */ t) => `同期済み。最後の同期 ${ago(t)}`,
  syncing: () => '同期中',
  offline: () => 'オフライン。つながったら同期します',
  local: () => 'ログインしていません。この端末だけに保存しています',
  paused: () => 'サーバーにつながりません。休止中かもしれません',
  error: () => '同期できません。データ画面で確認してください',
  setup: () => '同期を始める前の確認があります。データ画面で選んでください',
};

export function mountShell() {
  byId('sync-status').addEventListener('click', () => {
    store.setTab('data');
    requestAnimationFrame(() => document.getElementById('sync-panel')?.scrollIntoView({ block: 'start' }));
  });
  document.querySelectorAll('.nav-btn').forEach((b) => {
    const btn = /** @type {HTMLButtonElement} */ (b);
    btn.prepend(icon(/** @type {any} */ (btn.dataset.tab)));
    btn.addEventListener('click', () => store.setTab(/** @type {any} */ (btn.dataset.tab)));
  });
}

export function updateShell() {
  const book = store.currentBook();
  document.body.dataset.accent = book?.accent ?? 'blue';

  // 冊タブ
  const tabs = byId('book-tabs');
  tabs.hidden = store.state.books.length === 0;
  const focusedId = /** @type {HTMLElement|null} */ (document.activeElement)?.dataset?.bookId;
  tabs.replaceChildren(...store.state.books.map((b) => {
    const selected = b.id === book?.id;
    return h('button', {
      type: 'button', class: 'book-tab', role: 'tab',
      'aria-selected': String(selected), tabindex: selected ? '0' : '-1',
      dataset: { bookId: b.id, accent: b.accent },
      onclick: () => store.switchBook(b.id),
      onkeydown: (/** @type {KeyboardEvent} */ e) => onTabKey(e, b.id),
    }, h('b', { text: b.title }), h('small', { text: `${store.wordsOf(b.id).length}語` }));
  }));
  if (focusedId) /** @type {HTMLElement|null} */ (tabs.querySelector(`[data-book-id="${CSS.escape(focusedId)}"]`))?.focus();
  tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });

  // 見出し行
  byId('header-line').hidden = !book;
  byId('book-title').textContent = book?.title ?? '';
  if (book) {
    const words = store.wordsOf(book.id);
    byId('learned-count').textContent = `覚えた ${countLearned(words, store.progressOf(book.id))} / ${words.length}`;
  }

  // 同期の状態
  const s = syncStatus();
  const el = byId('sync-status');
  el.dataset.state = s.state;
  el.setAttribute('aria-label', SYNC_LABEL[s.state](s.lastSyncedAt));
  el.replaceChildren(icon(SYNC_TEXT[s.state].icon, 14), SYNC_TEXT[s.state].text);

  // 画面と下タブ
  const tab = store.state.view.tab;
  for (const name of TABS) {
    byId(`screen-${name}`).hidden = name !== tab;
  }
  document.querySelectorAll('.nav-btn').forEach((b) => {
    const btn = /** @type {HTMLElement} */ (b);
    if (btn.dataset.tab === tab) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
}

/** 冊タブを ← → で移る（Home／End で最初と最後へ） @param {KeyboardEvent} e @param {string} id */
function onTabKey(e, id) {
  const books = store.state.books;
  const i = books.findIndex((b) => b.id === id);
  const n = books.length;
  const to = /** @type {Record<string, number>} */ ({ ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 })[e.key];
  if (to == null) return;
  e.preventDefault();
  const next = books[to];
  store.switchBook(next.id);
  /** @type {HTMLElement|null} */ (byId('book-tabs').querySelector(`[data-book-id="${CSS.escape(next.id)}"]`))?.focus();
}
