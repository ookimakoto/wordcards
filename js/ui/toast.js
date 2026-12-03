// @ts-check
// 画面の上（冊タブの下）に一瞬出すお知らせ（Toast）。取り消しボタンを付けられる。積み重ねずに差し替える。

import { byId, cssMs } from './dom.js';

/** @type {number} */ let timer = 0;

/**
 * @param {string} text
 * @param {{ actionLabel?: string, onAction?: () => void, tone?: 'normal'|'danger' }} [opts]
 */
export function showToast(text, opts = {}) {
  const box = byId('toast');
  const label = byId('toast-text');
  const btn = /** @type {HTMLButtonElement} */ (byId('toast-action'));
  label.textContent = text;
  box.dataset.tone = opts.tone ?? 'normal';
  if (opts.actionLabel && opts.onAction) {
    btn.hidden = false;
    btn.textContent = opts.actionLabel;
    const fn = opts.onAction;
    btn.onclick = () => { hideToast(true); fn(); };
  } else {
    btn.hidden = true;
    btn.onclick = null;
  }
  // 冊タブの下に出す（タブに重ねると、出ている 4 秒のあいだ冊を切り替えられないため）
  const tabs = document.getElementById('book-tabs');
  const r = tabs?.getBoundingClientRect();
  box.style.setProperty('--toast-top', `${r && r.height ? Math.max(0, Math.round(r.bottom)) : 0}px`);
  box.hidden = false;
  clearTimeout(timer);
  timer = window.setTimeout(() => hideToast(), cssMs('--motion-toast') || 4000);
}

/** @param {boolean} [force] */
export function hideToast(force = false) {
  const box = byId('toast');
  clearTimeout(timer);
  // マウスを乗せている間・フォーカスがある間は消さない
  if (!force && box.matches(':hover, :focus-within')) {
    timer = window.setTimeout(() => hideToast(), 1000);
    return;
  }
  box.hidden = true;
}
