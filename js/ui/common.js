// @ts-check
// いくつかの画面で使う部品：冊がないとき（NoBooks）・条件に合う語がないとき（EmptyState）

import * as store from '../store.js';
import { h } from './dom.js';
import { showToast } from './toast.js';

/** 冊が 1 つもないとき（改善案 K15） */
export function noBooksView() {
  return h('div', { class: 'empty' },
    h('p', { class: 'empty-title', text: 'まだ単語がありません' }),
    h('p', { text: '自分の教材から CSV で取り込むか、サンプルで動きを試せます。ほかの端末で使っているなら、ログインすると同じ単語が出ます' }),
    h('div', { class: 'empty-actions' },
      h('button', { type: 'button', class: 'btn btn-primary', onclick: () => goImport() }, '単語を取り込む'),
      h('button', { type: 'button', class: 'btn', onclick: () => goSync() }, 'ログインして同期する'),
      h('button', { type: 'button', class: 'btn', onclick: async () => {
        try {
          const { book } = await store.addSampleBook();
          showToast(`「${book.title}」を入れました`);
        } catch (e) {
          showToast(e instanceof Error ? e.message : 'サンプルを入れられませんでした', { tone: 'danger' });
        }
      } }, 'サンプルで試す'),
    ),
  );
}

/**
 * @param {string} text
 * @param {string} actionLabel
 * @param {() => void} onAction
 */
export function emptyView(text, actionLabel, onAction) {
  return h('div', { class: 'empty' },
    h('p', { text }),
    h('button', { type: 'button', class: 'btn btn-sm', onclick: onAction }, actionLabel),
  );
}

/** データ画面の同期へ移る */
export function goSync() {
  store.setTab('data');
  requestAnimationFrame(() => document.getElementById('sync-panel')?.scrollIntoView({ block: 'start' }));
  requestAnimationFrame(() => {
    const email = /** @type {HTMLElement|null} */ (document.getElementById('sync-email'));
    if (email && email.offsetParent) email.focus();
  });
}

/** データ画面の取り込みへ移る */
export function goImport() {
  store.setTab('data');
  requestAnimationFrame(() => document.getElementById('import-panel')?.scrollIntoView({ block: 'start' }));
  requestAnimationFrame(() => /** @type {HTMLElement|null} */ (document.querySelector('#import-panel textarea'))?.focus());
}
