// @ts-check
// S05 データ：同期・単語の取り込み・冊の管理・バックアップ

import * as store from '../store.js';
import { analyze, decodeFile, diffWords } from '../importer.js';
import { finishFirstSync, firstSyncPlan, loginWithPassword, loginWithPastedLink, sendLink, setPassword, signOut, syncAvailable, syncNow, syncStatus } from '../sync.js';
import { PASSWORD_MIN, checkNewPassword } from '../authlink.js';
import { ago, h } from './dom.js';
import { askText, openDialog } from './dialog.js';
import { showToast } from './toast.js';

/** @typedef {import('../importer.js').ImportPreview} ImportPreview */

/** @type {Record<string, HTMLElement>} */
const el = {};
/** 取り込みの途中の状態 */
const draft = {
  /** @type {'input'|'preview'|'done'} */ step: 'input',
  /** @type {string|null} ファイルから読んだときの文字コード */ encoding: null,
  /** @type {string|null} */ fileName: null,
  /** @type {ImportPreview|null} */ preview: null,
  /** @type {{ bookId: string|null, title: string }} */ target: { bookId: null, title: '' },
};

/** @param {HTMLElement} root */
export function mountData(root) {
  root.append(h('h1', { class: 'sr-only' }, 'データ'), syncPanel(), importPanel(), booksPanel(), backupPanel());
}

// ---------------------------------------------------------------- 同期

// 入力欄は作り直さない（描き直しのたびに入れかけの文字が消えないように）。見せる・隠すと文字の差し替えだけ行う。

/** ログインの途中の状態（画面だけで持つ） */
const auth = {
  /** @type {'email'|'link'} */ step: 'email',
  email: '',
  busy: false,
  /** リンクを送り直せるようになる時刻 */ resendAt: 0,
  /** @type {string|null} */ error: null,
};
/** 初めての同期で「同じ冊として合わせる」にチェックした冊（端末の冊の id）。チェックを外した冊だけ覚える */
const keepSeparate = new Set();
const RESEND_WAIT_MS = 60_000;

function syncPanel() {
  el.syncUnavailable = h('p', { class: 'note', text: '同期の部品を読み込めませんでした。この端末だけに保存しています。' });

  // ログイン前：メールアドレスとパスワード（パスワードがなければ、メールのリンク）
  // autocomplete の username / current-password は、iPhone のキーチェーンや Chrome がパスワードを入れてくれるための印
  el.email = h('input', {
    class: 'input', id: 'sync-email', type: 'email', autocomplete: 'username', inputmode: 'email',
    required: true, maxlength: '254', placeholder: 'you@example.com',
  });
  el.password = h('input', {
    class: 'input', id: 'sync-password', type: 'password', autocomplete: 'current-password', maxlength: '72',
  });
  el.passwordBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'ログイン');
  el.sendBtn = h('button', { type: 'button', class: 'btn', onclick: () => onSendLink() }, 'ログインのリンクを送る');
  el.stepEmail = h('form', { class: 'stack', novalidate: true, onsubmit: (/** @type {Event} */ e) => { e.preventDefault(); onPasswordLogin(); } },
    h('p', { text: 'ログインすると、スマホとパソコンで単語と進捗がそろいます。' }),
    h('div', { class: 'field' }, h('label', { for: 'sync-email' }, 'メールアドレス'), el.email),
    h('div', { class: 'field' }, h('label', { for: 'sync-password' }, 'パスワード'), el.password),
    el.passwordBtn,
    h('p', { class: 'note', text: 'Supabase に登録したメールアドレスだけログインできます。' }),
    h('p', { class: 'summary', text: 'パスワードをまだ決めていない・忘れたとき' }),
    h('p', { class: 'note', text: 'メールに届くリンクでログインできます（Supabase 標準のメールは 1 時間に 2 通まで）。ログインしたら、この欄の「パスワードを決める・変える」で決めてください。' }),
    el.sendBtn);

  // ログイン前：メールのリンクを押すのを待つ
  el.linkNote = h('p', { class: 'summary' });
  el.resendBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => onSendLink(true) }, 'リンクを送り直す');
  el.changeEmailBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => {
    auth.step = 'email'; auth.error = null; updateSync();
    requestAnimationFrame(() => el.email.focus());
  } }, 'メールアドレスを変える');
  // リンクを押してもこのアプリが開かないとき（iPhone のホーム画面のアプリ・メールアプリの中のブラウザーなど）は、貼ってもらう
  el.pasteLink = h('input', {
    class: 'input', id: 'sync-link', type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false',
    placeholder: 'https://…supabase.co/auth/v1/verify?…',
  });
  el.pasteBtn = h('button', { type: 'submit', class: 'btn' }, 'このリンクでログイン');
  el.stepLink = h('div', { class: 'stack' },
    el.linkNote,
    h('ol', { class: 'list' },
      h('li', { text: 'メールを開いて「Log In」を押します（Supabase から届く英語のメールです）。' }),
      h('li', { text: 'このアプリが開いて、ログインした状態になります。この画面も自動でログインに変わります。' })),
    h('div', { class: 'row' }, el.resendBtn, el.changeEmailBtn),
    h('p', { class: 'note', text: 'メールが来ないときは、迷惑メールのフォルダも見てください。リンクの期限は 1 時間で、使えるのは 1 回だけです。' }),
    h('details', { class: 'more' },
      h('summary', {}, 'リンクを押しても、ここがログインにならないとき'),
      h('form', { class: 'stack', novalidate: true, onsubmit: (/** @type {Event} */ e) => { e.preventDefault(); onPasteLink(); } },
        h('p', { class: 'note', text: 'iPhone のホーム画面に追加したアプリなどでは、リンクを押すと別のブラウザーが開きます。そのときは、メールの「Log In」を長押し（パソコンでは右クリック）して「リンクをコピー」し、押さずにここへ貼ってください。' }),
        h('div', { class: 'field' }, h('label', { for: 'sync-link' }, 'ログインのリンク'), el.pasteLink),
        el.pasteBtn)));

  el.authError = h('div', { class: 'box box-error', role: 'alert' });

  // 初めての同期の前の確認
  el.planText = h('p', {});
  el.planCounts = h('ul', { class: 'list' });
  el.planMerge = h('div', { class: 'stack' });
  el.mergeBtn = h('button', { type: 'button', class: 'btn btn-primary', onclick: () => onChoose('merge') }, '両方を合わせる（おすすめ）');
  el.serverBtn = h('button', { type: 'button', class: 'btn btn-danger', onclick: () => onChoose('server') }, 'サーバーのデータを使う');
  el.stepPlan = h('div', { class: 'stack' },
    h('p', { class: 'summary', text: '同期を始める前に選んでください' }),
    el.planText, el.planCounts, el.planMerge,
    h('p', { class: 'note', text: '「両方を合わせる」：この端末の冊もサーバーに送ります。同じ語の進捗は、この端末のものを使います。' }),
    el.mergeBtn,
    h('p', { class: 'note', text: '「サーバーのデータを使う」：この端末の単語と進捗は消えて、サーバーのものに置き換わります。' }),
    el.serverBtn);

  // ログイン中
  el.account = h('p', { class: 'summary' });
  el.syncLine = h('p', { role: 'status' });
  el.syncError = h('div', { class: 'box box-error' });
  el.syncNowBtn = h('button', { type: 'button', class: 'btn', onclick: onSyncNow }, 'いま同期する');
  el.signOutBtn = h('button', { type: 'button', class: 'btn btn-ghost', onclick: onSignOut }, 'ログアウト');
  // ログイン中：パスワードを決める・変える。
  // 見えないメールアドレスの欄は、パスワードを覚える仕組み（キーチェーン・Chrome）に「どのアカウントのパスワードか」を伝えるため
  el.pwUser = h('input', { type: 'email', autocomplete: 'username', hidden: true, readonly: true, tabindex: '-1' });
  el.newPw = h('input', {
    class: 'input', id: 'sync-new-password', type: 'password', autocomplete: 'new-password', minlength: String(PASSWORD_MIN), maxlength: '72',
  });
  el.newPw2 = h('input', {
    class: 'input', id: 'sync-new-password2', type: 'password', autocomplete: 'new-password', minlength: String(PASSWORD_MIN), maxlength: '72',
  });
  el.pwError = h('div', { class: 'box box-error', role: 'alert', hidden: true });
  el.setPwBtn = h('button', { type: 'submit', class: 'btn' }, 'パスワードを保存');
  el.pwDetails = h('details', { class: 'more' },
    h('summary', {}, 'パスワードを決める・変える'),
    h('form', { class: 'stack', novalidate: true, onsubmit: (/** @type {Event} */ e) => { e.preventDefault(); onSetPassword(); } },
      h('p', { class: 'note', text: `決めておくと、ほかの端末ではメールを待たずに、メールアドレスとパスワードでログインできます。${PASSWORD_MIN} 文字以上。iPhone や Chrome が作る強いパスワードか、長めの合言葉がおすすめです。` }),
      el.pwUser,
      h('div', { class: 'field' }, h('label', { for: 'sync-new-password' }, '新しいパスワード'), el.newPw),
      h('div', { class: 'field' }, h('label', { for: 'sync-new-password2' }, 'もう一度（確認）'), el.newPw2),
      el.pwError,
      h('p', { class: 'note', text: '保存すると、ほかの端末のログインが外れることがあります。そのときは、その端末でメールアドレスとパスワードでログインし直してください（単語と進捗は消えません）。' }),
      el.setPwBtn));

  el.stepIn = h('div', { class: 'stack' }, el.account, el.syncLine, el.syncError, h('div', { class: 'row' }, el.syncNowBtn, el.signOutBtn),
    h('p', { class: 'note', text: '変更は数秒後に自動で送ります。アプリを開いたときと、画面に戻ってきたときにも同期します。' }),
    el.pwDetails);

  return h('section', { class: 'panel', id: 'sync-panel', 'aria-labelledby': 'sync-h' },
    h('h2', { id: 'sync-h' }, '同期'), el.syncUnavailable, el.authError, el.stepEmail, el.stepLink, el.stepPlan, el.stepIn);
}

function updateSync() {
  const available = syncAvailable();
  const s = syncStatus();
  const plan = firstSyncPlan();
  const signedIn = s.signedIn;
  // リンクを待っている間に、このタブ（貼ったとき）かほかのタブ（リンクを押したとき）でログインした
  if (signedIn && auth.step === 'link') {
    auth.step = 'email';
    auth.error = null;
    /** @type {HTMLInputElement} */ (el.pasteLink).value = '';
    showToast('ログインしました');
  }
  el.syncUnavailable.hidden = available;
  el.stepEmail.hidden = !available || signedIn || auth.step !== 'email';
  el.stepLink.hidden = !available || signedIn || auth.step !== 'link';
  el.stepPlan.hidden = !available || !signedIn || !plan;
  el.stepIn.hidden = !available || !signedIn || !!plan;
  const authError = auth.error ?? s.authError;
  el.authError.hidden = signedIn || !authError;
  el.authError.textContent = authError ?? '';

  for (const b of [el.passwordBtn, el.sendBtn, el.pasteBtn, el.mergeBtn, el.serverBtn, el.syncNowBtn, el.signOutBtn, el.setPwBtn]) {
    /** @type {HTMLButtonElement} */ (b).disabled = auth.busy;
    b.setAttribute('aria-busy', String(auth.busy));
  }
  const waitSec = Math.ceil((auth.resendAt - Date.now()) / 1000);
  /** @type {HTMLButtonElement} */ (el.resendBtn).disabled = auth.busy || waitSec > 0;
  el.resendBtn.textContent = waitSec > 0 ? `リンクを送り直す（${waitSec} 秒後に押せます）` : 'リンクを送り直す';
  el.linkNote.textContent = `${auth.email} にログインのリンクを送りました。`;

  if (plan) {
    el.planText.textContent = 'この端末とサーバーの両方に単語があります。';
    el.planCounts.replaceChildren(
      h('li', {}, `この端末：${plan.local.books} 冊・${plan.local.words} 語`),
      h('li', {}, `サーバー：${plan.server.books} 冊・${plan.server.words} 語`));
    el.planMerge.hidden = plan.sameTitles.length === 0;
    if (el.planMerge.dataset.sig !== JSON.stringify(plan.sameTitles)) {
      el.planMerge.dataset.sig = JSON.stringify(plan.sameTitles);
      el.planMerge.replaceChildren(
        h('p', { class: 'note', text: '同じ名前の冊があります。チェックした冊は、合わせるときに 1 冊にまとめます（同じ語は 1 つになります）。' }),
        ...plan.sameTitles.map((p) => h('label', { class: 'check' },
          h('input', { type: 'checkbox', checked: !keepSeparate.has(p.localId), onchange: (/** @type {Event} */ e) => {
            if (/** @type {HTMLInputElement} */ (e.target).checked) keepSeparate.delete(p.localId); else keepSeparate.add(p.localId);
          } }),
          `「${p.title}」を 1 冊にまとめる`)));
    }
  }

  if (signedIn) {
    el.account.textContent = s.email ? `ログイン中：${s.email}` : 'ログイン中';
    /** @type {HTMLInputElement} */ (el.pwUser).value = s.email ?? '';
    el.syncLine.textContent = statusLine(s);
    el.syncError.hidden = !s.message;
    el.syncError.textContent = s.message ?? '';
    el.syncError.className = `box ${s.state === 'synced' ? 'box-warning' : 'box-error'}`;
  }
}

/** @param {ReturnType<typeof syncStatus>} s */
function statusLine(s) {
  const pending = s.pending ? `（まだ送っていない変更 ${s.pending} 件）` : '';
  switch (s.state) {
    case 'synced': return `同期済み。最後の同期：${ago(s.lastSyncedAt)}${pending}`;
    case 'syncing': return '同期しています…';
    case 'offline': return `オフラインです。つながったら同期します${pending}`;
    case 'paused': return `サーバーにつながりません${pending}`;
    case 'error': return `同期できませんでした${pending}`;
    case 'setup': return '同期を始める前の確認があります';
    default: return '';
  }
}

/** @param {boolean} [again] 送り直し */
async function onSendLink(again = false) {
  const input = /** @type {HTMLInputElement} */ (el.email);
  const email = again ? auth.email : input.value.trim();
  if (!again && !input.checkValidity()) {
    auth.error = email ? 'メールアドレスの形が正しくありません' : 'メールアドレスを入れてください';
    updateSync(); input.focus();
    return;
  }
  auth.busy = true; auth.error = null; updateSync();
  try {
    await sendLink(email);
    auth.email = email;
    auth.step = 'link';
    auth.resendAt = Date.now() + RESEND_WAIT_MS;
    window.setTimeout(updateSync, RESEND_WAIT_MS + 100);
    showToast(again ? 'リンクを送り直しました' : 'ログインのリンクを送りました。メールを見てください');
    requestAnimationFrame(() => el.linkNote.scrollIntoView({ block: 'nearest' }));
  } catch (e) {
    auth.error = e instanceof Error ? e.message : '送れませんでした';
  } finally {
    auth.busy = false; updateSync();
  }
}

/** メールアドレスとパスワードでログインする */
async function onPasswordLogin() {
  const emailInput = /** @type {HTMLInputElement} */ (el.email);
  const pw = /** @type {HTMLInputElement} */ (el.password);
  const email = emailInput.value.trim();
  if (!emailInput.checkValidity()) {
    auth.error = email ? 'メールアドレスの形が正しくありません' : 'メールアドレスを入れてください';
    updateSync(); emailInput.focus();
    return;
  }
  if (!pw.value) {
    auth.error = 'パスワードを入れてください（まだ決めていなければ、下の「ログインのリンクを送る」でログインしてください）';
    updateSync(); pw.focus();
    return;
  }
  auth.busy = true; auth.error = null; updateSync();
  try {
    await loginWithPassword(email, pw.value);
    pw.value = '';
    showToast('ログインしました');
    requestAnimationFrame(() => document.getElementById('sync-h')?.scrollIntoView({ block: 'nearest' }));
  } catch (e) {
    auth.error = e instanceof Error ? e.message : 'ログインできませんでした';
    requestAnimationFrame(() => pw.focus());
  } finally {
    auth.busy = false; updateSync();
  }
}

/** ログイン中に、パスワードを決める・変える */
async function onSetPassword() {
  const a = /** @type {HTMLInputElement} */ (el.newPw);
  const b = /** @type {HTMLInputElement} */ (el.newPw2);
  const showError = (/** @type {string|null} */ msg) => {
    el.pwError.hidden = !msg;
    el.pwError.textContent = msg ?? '';
  };
  const problem = checkNewPassword(a.value, b.value);
  if (problem) {
    showError(problem);
    (problem.startsWith('確認') ? b : a).focus();
    return;
  }
  showError(null);
  auth.busy = true; updateSync();
  try {
    await setPassword(a.value);
    a.value = ''; b.value = '';
    /** @type {HTMLDetailsElement} */ (el.pwDetails).open = false;
    showToast('パスワードを保存しました。ほかの端末では、メールアドレスとパスワードでログインできます');
  } catch (e) {
    showError(e instanceof Error ? e.message : 'パスワードを保存できませんでした');
  } finally {
    auth.busy = false; updateSync();
  }
}

/** 貼り付けたリンクでログインする */
async function onPasteLink() {
  const input = /** @type {HTMLInputElement} */ (el.pasteLink);
  if (!input.value.trim()) {
    auth.error = 'メールの「Log In」のリンクをコピーして貼ってください';
    updateSync(); input.focus();
    return;
  }
  auth.busy = true; auth.error = null; updateSync();
  try {
    await loginWithPastedLink(input.value);
    // 「ログインしました」は updateSync で出す（ほかのタブでログインしたときと同じ）
    requestAnimationFrame(() => document.getElementById('sync-h')?.scrollIntoView({ block: 'nearest' }));
  } catch (e) {
    auth.error = e instanceof Error ? e.message : 'ログインできませんでした';
    requestAnimationFrame(() => input.focus());
  } finally {
    auth.busy = false; updateSync();
  }
}

/** @param {'merge'|'server'} mode */
async function onChoose(mode) {
  const plan = firstSyncPlan();
  if (!plan) return;
  if (mode === 'server') {
    const r = await openDialog({
      title: 'サーバーのデータを使いますか？',
      body: `この端末の ${plan.local.books} 冊・${plan.local.words} 語と、その進捗が消えて、サーバーのデータに置き換わります。元に戻せません。`,
      actions: [
        { label: 'やめる', value: 'cancel', autofocus: true },
        { label: '置き換える', value: 'replace', variant: 'danger' },
      ],
    });
    if (r !== 'replace') return;
  }
  const merge = plan.sameTitles.filter((p) => !keepSeparate.has(p.localId)).map((p) => p.localId);
  auth.busy = true; updateSync();
  try {
    await finishFirstSync(mode, mode === 'merge' ? merge : []);
    showToast(mode === 'merge' ? '両方のデータを合わせました' : 'サーバーのデータにしました');
  } finally {
    auth.busy = false; updateSync();
    requestAnimationFrame(() => el.account.scrollIntoView({ block: 'nearest' }));
  }
}

async function onSyncNow() {
  auth.busy = true; updateSync();
  try {
    await syncNow();
    const s = syncStatus();
    if (s.state === 'synced') showToast('同期しました');
  } finally {
    auth.busy = false; updateSync();
  }
}

async function onSignOut() {
  const r = await openDialog({
    title: 'ログアウトしますか？',
    body: 'この端末の単語と進捗は残ります。ログアウトしている間の変更は、また同じアドレスでログインしたときに送ります。'
      + 'ログインし直すには、パスワードか、メールのリンク（Supabase 標準のメールは 1 時間に 2 通まで）が要ります。',
    actions: [
      { label: 'やめる', value: 'cancel', autofocus: true },
      { label: 'ログアウト', value: 'out', variant: 'primary' },
    ],
  });
  if (r !== 'out') return;
  /** @type {HTMLDetailsElement} */ (el.pwDetails).open = false;
  auth.busy = true; updateSync();
  try {
    await signOut();
    showToast('ログアウトしました');
  } catch {
    showToast('ログアウトできませんでした', { tone: 'danger' });
  } finally {
    auth.busy = false; updateSync();
    requestAnimationFrame(() => el.email.focus());
  }
}

// ---------------------------------------------------------------- 取り込み

function importPanel() {
  el.target = h('select', { class: 'select', id: 'import-target', onchange: onTargetChange });
  el.nameField = h('div', { class: 'field' },
    h('label', { for: 'import-name' }, '冊の名前'),
    h('input', { class: 'input', id: 'import-name', maxlength: '100', placeholder: '例：自分の単語帳', autocomplete: 'off' }));
  el.file = h('input', { type: 'file', id: 'import-file', accept: '.csv,.tsv,.txt,text/csv,text/plain', class: 'sr-only', onchange: onFile });
  el.fileNote = h('span', { class: 'note' }, 'または下に貼り付け');
  el.text = h('textarea', {
    class: 'textarea', id: 'import-text', spellcheck: 'false',
    'aria-label': 'CSV か表計算ソフトからの貼り付け',
    placeholder: '用語,意味,部,章,章タイトル\nCPU,命令を読み取って計算する装置,1,1,ハードウェア',
    oninput: () => { draft.encoding = null; draft.fileName = null; el.fileNote.textContent = 'または下に貼り付け'; updateImportButtons(); },
  });
  el.check = h('button', { type: 'button', class: 'btn btn-primary btn-lg', onclick: onCheck }, '確認する');
  el.step1 = h('div', { class: 'stack' },
    h('div', { class: 'field' }, h('label', { for: 'import-target' }, '取り込み先'), el.target),
    el.nameField,
    h('div', { class: 'row' }, h('label', { class: 'btn btn-sm', for: 'import-file', tabindex: '0', role: 'button',
      onkeydown: (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.file.click(); } } }, 'ファイルを選ぶ'), el.file, el.fileNote),
    el.text,
    h('p', { class: 'note' }, '1 行目は見出し。「用語」「意味」は必須で、「部」「章」「章タイトル」「id」は入れなくてもいい。CSV でも、表計算ソフトからのコピーでも読めます。'),
    el.check);

  // 確認
  el.summary = h('p', { class: 'summary', tabindex: '-1' });
  el.diff = h('p', { class: 'note' });
  el.rows = h('tbody', {});
  el.table = h('div', { class: 'table-wrap' }, h('table', {},
    h('caption', {}, '先頭 5 行'),
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, '用語'), h('th', { scope: 'col' }, '意味'), h('th', { scope: 'col' }, '部'), h('th', { scope: 'col' }, '章'))),
    el.rows));
  el.warn = h('div', { class: 'box box-warning' });
  el.err = h('div', { class: 'box box-error', role: 'alert' });
  el.commit = h('button', { type: 'button', class: 'btn btn-primary btn-lg', onclick: onCommit }, '取り込む');
  el.back = h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => setStep('input') }, '戻る');
  // エラーは見落とさないように、まとめの直後（表より上）に出す
  el.step2 = h('div', { class: 'stack' }, el.summary, el.err, el.warn, el.diff, el.table, el.commit, el.back);

  // 完了
  el.doneMsg = h('div', { class: 'box box-success', role: 'status' });
  el.step3 = h('div', { class: 'stack' }, el.doneMsg,
    h('button', { type: 'button', class: 'btn btn-primary', onclick: () => store.setTab('card') }, 'カードで覚える'),
    h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { resetDraft(); setStep('input'); } }, '続けて取り込む'));

  return h('section', { class: 'panel', id: 'import-panel', 'aria-labelledby': 'import-h' },
    h('h2', { id: 'import-h' }, '単語の取り込み'), el.step1, el.step2, el.step3);
}

function resetDraft() {
  draft.encoding = null; draft.fileName = null; draft.preview = null;
  /** @type {HTMLTextAreaElement} */ (el.text).value = '';
  /** @type {HTMLInputElement} */ (el.file).value = '';
  /** @type {HTMLInputElement} */ (document.getElementById('import-name')).value = '';
  el.fileNote.textContent = 'または下に貼り付け';
}

/** @param {'input'|'preview'|'done'} step */
function setStep(step) {
  draft.step = step;
  el.step1.hidden = step !== 'input';
  el.step2.hidden = step !== 'preview';
  el.step3.hidden = step !== 'done';
  if (step === 'preview') requestAnimationFrame(() => el.summary.focus());
  if (step === 'done') requestAnimationFrame(() => el.doneMsg.scrollIntoView({ block: 'nearest' }));
  updateImportButtons();
}

function onTargetChange() {
  const v = /** @type {HTMLSelectElement} */ (el.target).value;
  el.nameField.hidden = v !== '';
}

function updateImportButtons() {
  /** @type {HTMLButtonElement} */ (el.check).disabled = !(/** @type {HTMLTextAreaElement} */ (el.text).value.trim());
}

async function onFile() {
  const f = /** @type {HTMLInputElement} */ (el.file).files?.[0];
  if (!f) return;
  try {
    const { text, encoding } = await decodeFile(f);
    /** @type {HTMLTextAreaElement} */ (el.text).value = text;
    draft.encoding = encoding;
    draft.fileName = f.name;
    el.fileNote.textContent = `${f.name}（${encoding === 'shift_jis' ? 'Shift_JIS' : 'UTF-8'}）を読みました`;
    const name = /** @type {HTMLInputElement} */ (document.getElementById('import-name'));
    // 欄の maxlength は打つときにしか効かないので、ファイル名から入れるときは自分で 100 文字に切る
    if (!name.value) name.value = store.clampTitle(f.name.replace(/\.(csv|tsv|txt)$/i, ''));
    updateImportButtons();
  } catch (e) {
    showToast(e instanceof Error ? e.message : 'ファイルを読めませんでした', { tone: 'danger' });
  } finally {
    // 同じファイルを選び直しても読めるように、選んだファイルを空にしておく（空にしないと change が起きない）
    /** @type {HTMLInputElement} */ (el.file).value = '';
  }
}

function onCheck() {
  const bookId = /** @type {HTMLSelectElement} */ (el.target).value || null;
  const title = /** @type {HTMLInputElement} */ (document.getElementById('import-name')).value.trim();
  draft.target = { bookId, title };
  const p = analyze(/** @type {HTMLTextAreaElement} */ (el.text).value, { encoding: draft.encoding ?? undefined });
  draft.preview = p;

  const s = p.stats;
  el.summary.textContent = p.errors.length
    ? `直すところが ${p.errors.length} か所あります`
    : `${s.count} 語` + (s.parts ? ` ・ 部 ${s.parts}` : '') + (s.chapters ? ` ・ 章 ${s.chapters}` : '');
  el.back.textContent = p.errors.length ? '戻って直す' : '戻る';
  if (bookId) {
    const book = store.state.books.find((b) => b.id === bookId);
    const d = diffWords(store.wordsOf(bookId), p.rows);
    // 消える語は名前も出す（進捗も一緒に消えるので、何が消えるか分かるように）
    const removedTerms = d.removed.map((k) => store.wordOf(bookId, k)?.term ?? k);
    const removedText = removedTerms.slice(0, 5).map((t) => `「${t}」`).join('') +
      (removedTerms.length > 5 ? ` ほか ${removedTerms.length - 5} 語` : '');
    el.diff.textContent = `「${book?.title ?? ''}」に取り込み直します：追加 ${d.added} ・ 更新 ${d.updated} ・ そのまま ${d.same} ・ 削除 ${d.removed.length}` +
      (d.removed.length ? `（削除：${removedText}。この語の進捗も消えます）` : '');
    el.diff.hidden = false;
  } else {
    el.diff.textContent = `新しい冊「${title || '名前のない冊'}」を作ります`;
    el.diff.hidden = false;
  }
  el.rows.replaceChildren(...p.rows.slice(0, 5).map((r) => h('tr', {},
    h('td', {}, r.term), h('td', { class: 'clip' }, r.definition),
    h('td', {}, r.part == null ? '' : String(r.part)), h('td', {}, r.chapter == null ? '' : String(r.chapter)))));
  el.table.hidden = p.rows.length === 0;
  fillBox(el.warn, p.warnings);
  const errs = p.errors.length > 10 ? [...p.errors.slice(0, 10), `ほか ${p.errors.length - 10} 件`] : p.errors;
  fillBox(el.err, errs);
  /** @type {HTMLButtonElement} */ (el.commit).disabled = p.errors.length > 0 || p.rows.length === 0;
  setStep('preview');
}

/** @param {HTMLElement} box @param {string[]} items */
function fillBox(box, items) {
  box.hidden = items.length === 0;
  box.replaceChildren(h('ul', {}, items.map((t) => h('li', {}, t))));
}

function onCommit() {
  const p = draft.preview;
  if (!p || p.errors.length) return;
  try {
    const { book, diff } = store.commitImport(draft.target, p.rows);
    el.doneMsg.textContent = draft.target.bookId
      ? `「${book.title}」を取り込み直しました：追加 ${diff.added} ・ 更新 ${diff.updated} ・ 削除 ${diff.removed.length}`
      : `「${book.title}」に ${p.rows.length} 語を取り込みました`;
    setStep('done');
  } catch (e) {
    showToast(e instanceof Error ? e.message : '取り込めませんでした', { tone: 'danger' });
  }
}

function updateImport() {
  const sel = /** @type {HTMLSelectElement} */ (el.target);
  const prev = sel.value;
  sel.replaceChildren(h('option', { value: '' }, '新しい冊を作る'),
    ...store.state.books.map((b) => h('option', { value: b.id }, `${b.title}（取り込み直し）`)));
  sel.value = store.state.books.some((b) => b.id === prev) ? prev : '';
  onTargetChange();
  if (!draft.step) setStep('input');
  el.step1.hidden = draft.step !== 'input';
  el.step2.hidden = draft.step !== 'preview';
  el.step3.hidden = draft.step !== 'done';
  updateImportButtons();
}

// ---------------------------------------------------------------- 冊の管理

function booksPanel() {
  el.bookList = h('div', { class: 'book-list' });
  el.booksHeading = h('h2', { id: 'books-h', tabindex: '-1' }, '冊の管理');
  return h('section', { class: 'panel', id: 'books-panel', 'aria-labelledby': 'books-h' },
    el.booksHeading, el.bookList);
}

function updateBooks() {
  // 一覧を作り直すとボタンが入れ替わってフォーカスが消えるので、どのボタンにいたかを覚えておいて戻す
  const active = document.activeElement;
  const focusKey = active instanceof HTMLElement && el.bookList.contains(active) ? active.dataset.focusKey : undefined;
  renderBooks();
  if (focusKey) {
    const again = /** @type {HTMLElement|null} */ (el.bookList.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`));
    (again ?? el.booksHeading).focus(); // 冊を消したときは見出しへ
  }
}

function renderBooks() {
  if (!store.state.books.length) {
    el.bookList.replaceChildren(h('p', { class: 'note' }, 'まだ冊がありません。上の「単語の取り込み」から作れます。'));
    return;
  }
  el.bookList.replaceChildren(...store.state.books.map((b) => h('div', { class: 'book-row' },
    h('span', { class: 'name' }, b.title, ' ', h('span', { class: 'count' }, `${store.wordsOf(b.id).length}語`)),
    h('span', { class: 'swatches', role: 'group', 'aria-label': `「${b.title}」の色` },
      ...store.ACCENTS.map((a) => h('button', {
        type: 'button', class: `swatch swatch-${a}`, 'aria-label': a === 'blue' ? '青' : '緑',
        'aria-pressed': String(b.accent === a), dataset: { accent: a, focusKey: `${b.id}:accent-${a}` },
        onclick: () => store.setAccent(b.id, a),
      }))),
    h('button', { type: 'button', class: 'btn btn-sm', dataset: { focusKey: `${b.id}:rename` }, onclick: async () => {
      const t = await askText({ title: '冊の名前を変える', label: '新しい名前', value: b.title, okLabel: '変える' });
      if (t != null && t.trim()) { store.renameBook(b.id, t); showToast('名前を変えました'); }
    } }, '名前を変える'),
    h('button', { type: 'button', class: 'btn btn-danger btn-sm', dataset: { focusKey: `${b.id}:delete` }, onclick: () => confirmDelete(b.id) }, '消す'),
  )));
}

/** @param {string} bookId */
async function confirmDelete(bookId) {
  const b = store.state.books.find((x) => x.id === bookId);
  if (!b) return;
  const n = store.wordsOf(bookId).length;
  const r = await openDialog({
    title: `「${b.title}」を消しますか？`,
    body: `${n} 語と、その進捗とクイズの成績が消えます。同期しているときは、ほかの端末からも消えます。元に戻せません。`,
    actions: [
      { label: 'やめる', value: 'cancel', autofocus: true },
      { label: '消す', value: 'delete', variant: 'danger' },
    ],
  });
  if (r !== 'delete') return;
  store.deleteBook(bookId);
  showToast(`「${b.title}」を消しました`);
}

// ---------------------------------------------------------------- バックアップ

function backupPanel() {
  el.backupFile = h('input', { type: 'file', id: 'backup-file', accept: '.json,application/json', class: 'sr-only', onchange: onBackupFile });
  return h('section', { class: 'panel', id: 'backup-panel', 'aria-labelledby': 'backup-h' },
    h('h2', { id: 'backup-h' }, 'バックアップ'),
    h('p', { class: 'note' }, '単語と進捗をファイルに書き出します。中身は自分の教材なので、人には渡さないでください。'),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn', onclick: onExport }, '書き出す（JSON）'),
      h('label', { class: 'btn', for: 'backup-file', tabindex: '0', role: 'button',
        onkeydown: (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.backupFile.click(); } } }, '読み込む'),
      el.backupFile));
}

function onExport() {
  if (!store.state.books.length) { showToast('書き出す冊がありません'); return; }
  const blob = new Blob([JSON.stringify(store.exportBackup(), null, 1)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const d = new Date();
  const name = `wordcards-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`${name} を書き出しました`);
}

async function onBackupFile() {
  const input = /** @type {HTMLInputElement} */ (el.backupFile);
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const c = store.checkBackup(data);
    const r = await openDialog({
      title: 'バックアップで置き換えますか？',
      body: `${c.books} 冊・${c.words} 語のバックアップです。この端末の今のデータ（${store.state.books.length} 冊）は消えて、バックアップの中身に置き換わります。` +
        (syncStatus().signedIn ? '同期しているので、ほかの端末のデータも置き換わります。' : '') + '元に戻せません。',
      actions: [
        { label: 'やめる', value: 'cancel', autofocus: true },
        { label: '置き換える', value: 'replace', variant: 'danger' },
      ],
    });
    if (r !== 'replace') return;
    store.importBackup(data);
    showToast('バックアップを読み込みました');
  } catch (e) {
    showToast(e instanceof SyntaxError ? 'JSON として読めませんでした' : e instanceof Error ? e.message : '読み込めませんでした', { tone: 'danger' });
  }
}

// ----------------------------------------------------------------

export function updateData() {
  updateSync();
  updateImport();
  updateBooks();
}
