// @ts-check
// アプリの中の確認ダイアログ。ブラウザ標準の confirm() / prompt() は使わない。

import { h } from './dom.js';

/**
 * @typedef {Object} DialogAction
 * @property {string} label
 * @property {string} value
 * @property {'primary'|'secondary'|'danger'|'ghost'} [variant]
 * @property {boolean} [autofocus]
 */

/**
 * ダイアログを開いて、押されたボタンの value を返す。Esc や外側なら null
 * @param {{ title: string, body?: string, content?: Node, actions: DialogAction[] }} opts
 * @returns {Promise<string|null>}
 */
export function openDialog(opts) {
  const opener = /** @type {HTMLElement|null} */ (document.activeElement);
  return new Promise((resolve) => {
    const titleId = `dlg-${Math.random().toString(36).slice(2)}`;
    /** @type {string|null} */
    let result = null;
    const dlg = /** @type {HTMLDialogElement} */ (h('dialog', { 'aria-labelledby': titleId },
      h('h2', { id: titleId, text: opts.title }),
      opts.body ? h('p', { text: opts.body }) : null,
      opts.content ?? null,
      h('div', { class: 'actions' },
        opts.actions.map((a) => h('button', {
          type: 'button',
          class: `btn${a.variant && a.variant !== 'secondary' ? ' btn-' + a.variant : ''}`,
          autofocus: a.autofocus ?? false,
          onclick: () => { result = a.value; dlg.close(); },
        }, a.label))),
    ));
    dlg.addEventListener('close', () => {
      dlg.remove();
      opener?.focus?.();
      resolve(result);
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/**
 * 1 行の文字を入れてもらうダイアログ（名前を変えるときなど）
 * @param {{ title: string, label: string, value: string, okLabel: string, maxLength?: number }} opts
 * @returns {Promise<string|null>}
 */
export async function askText(opts) {
  const id = `ask-${Math.random().toString(36).slice(2)}`;
  const input = /** @type {HTMLInputElement} */ (h('input', { class: 'input', id, value: opts.value, maxlength: opts.maxLength ?? 100, autofocus: true }));
  input.addEventListener('keydown', (e) => {
    // 日本語入力の変換を確定する Enter（isComposing）では閉じない
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); /** @type {HTMLButtonElement|null} */ (input.closest('dialog')?.querySelector('[data-ok]') ?? null)?.click(); }
  });
  const content = h('div', { class: 'field' }, h('label', { for: id, text: opts.label }), input);
  const p = openDialog({
    title: opts.title, content,
    actions: [
      { label: 'やめる', value: 'cancel' },
      { label: opts.okLabel, value: 'ok', variant: 'primary' },
    ],
  });
  // OK ボタンに印を付ける（Enter で押すため）
  queueMicrotask(() => {
    const dlg = input.closest('dialog');
    const ok = dlg?.querySelectorAll('.actions button')[1];
    ok?.setAttribute('data-ok', '');
    input.select(); // 今の名前を選んでおく（そのまま打てば置き換わる）
  });
  const r = await p;
  return r === 'ok' ? input.value : null;
}
