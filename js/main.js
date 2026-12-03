// @ts-check
// 起動：保存データを読み、画面を組み立て、状態が変わるたびに描き直す。

import * as store from './store.js';
import * as S from './storage.js';
import { initSync } from './sync.js';
import { byId } from './ui/dom.js';
import { mountShell, updateShell } from './ui/shell.js';
import { mountCard, onCardKey, updateCard } from './ui/card.js';
import { mountQuiz, onQuizKey, updateQuiz } from './ui/quizview.js';
import { mountList, updateList } from './ui/list.js';
import { mountProgress, updateProgress } from './ui/progress.js';
import { mountData, updateData } from './ui/data.js';
import { goSync } from './ui/common.js';
import { showToast } from './ui/toast.js';

S.setErrorHandler((e) => {
  console.error(e);
  showToast(e.kind === 'quota'
    ? '保存できませんでした。容量がいっぱいです。使わない冊を消すか、バックアップを書き出してください'
    : '保存データの読み書きに失敗しました', { tone: 'danger' });
});

mountShell();
mountCard(byId('screen-card'));
mountQuiz(byId('screen-quiz'));
mountList(byId('screen-list'));
mountProgress(byId('screen-progress'));
mountData(byId('screen-data'));

let lastTab = '';
store.subscribe(() => {
  updateShell();
  updateCard();
  updateQuiz();
  updateList();
  updateProgress();
  updateData();
  const tab = store.state.view.tab;
  if (tab !== lastTab) {
    lastTab = tab;
    window.scrollTo({ top: 0 });
  }
});

store.load();
// メールのログインリンクから開いたときは、データ画面の同期の欄を見せる（うまくいったか・初めての同期の確認）
initSync((r) => {
  goSync();
  if (r.already) showToast('もうログインしています');
  else showToast(r.ok ? 'ログインしました' : 'ログインできませんでした。同期の欄を見てください', { tone: r.ok ? 'normal' : 'danger' });
});

// キー操作
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  const tab = store.state.view.tab;
  if (tab === 'card') onCardKey(e);
  else if (tab === 'quiz') onQuizKey(e);
});

// ほかのタブで変わったら読み直す。見ている画面（冊・タブ・山札の位置）はこのタブのものを残す
// （e.key が null のときは、ほかのタブで保存場所が丸ごと消されたので、全部読み直す）
window.addEventListener('storage', (e) => {
  if (S.isOurKey(e.key)) store.load({ keepView: e.key !== null });
});

// オフライン用の Service Worker（PWA）。
// 自分のパソコンで確認しているとき（localhost / 127.0.0.1）は、古いファイルが出て紛らわしいので使わない。?sw=1 なら使う
const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
if ('serviceWorker' in navigator) {
  if (isLocal && !new URLSearchParams(location.search).has('sw')) {
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
  } else {
    registerServiceWorker();
  }
}

function registerServiceWorker() {
  // 読み込み直すのは「更新する」を押したときだけ。
  // 初めて入れたとき（clients.claim）にも controllerchange が来るが、そこで読み込み直すと取り込み途中の内容などが消える
  let updateRequested = false;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    /** @param {ServiceWorker} w */
    const offer = (w) => {
      const banner = byId('update-banner');
      banner.hidden = false;
      byId('update-button').onclick = () => { updateRequested = true; w.postMessage('skipWaiting'); };
    };
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
      });
    });
  }).catch((e) => console.warn('Service Worker を登録できませんでした', e));
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!updateRequested || reloading) return;
    reloading = true;
    location.reload();
  });
}
