// @ts-check
// S02 4 択クイズ：成績・問題・選択肢・結果・次の問題へ

import * as store from '../store.js';
import { chapterLabel, defaultFilter, inScope } from '../deck.js';
import { distinctTerms, maskTerm } from '../quiz.js';
import { QUIZ_RULES } from '../types.js';
import { h, isTypingTarget } from './dom.js';
import { emptyView, goImport, noBooksView } from './common.js';

/** @type {Record<string, HTMLElement>} */
const el = {};
/** @type {string|null} 表示中の問題（変わったら選択肢を作り直す） */
let shownSig = null;
/** 答えてから、選択肢の欄を押して次へ進めるようになるまでの時間（ms）。指が 2 回当たって、結果を見ないまま進まないように */
const NEXT_GUARD_MS = 400;
/** 答えた時刻（performance.now） */
let answeredAt = 0;

/** @param {HTMLElement} root */
export function mountQuiz(root) {
  el.asked = h('b', {});
  el.correct = h('b', {});
  el.rate = h('b', {});
  el.stats = h('div', { class: 'stats' },
    h('div', { class: 'stat' }, el.asked, h('span', {}, '解いた数')),
    h('div', { class: 'stat' }, el.correct, h('span', {}, '正解')),
    h('div', { class: 'stat' }, el.rate, h('span', {}, '正解率')));
  el.qChapter = h('small', {});
  el.qText = h('h2', {});
  el.review = h('p', { class: 'note', text: '「まだ」の単語がないので、覚えた単語から復習として出しています' });
  el.question = h('div', { class: 'question', tabindex: '-1' }, el.qChapter, el.qText);
  el.choices = h('div', { class: 'stack', role: 'group', 'aria-label': '選択肢', onclick: onChoicesClick });
  // 答えたあとに選択肢を覆う半透明の幕。幕のどこをタップしても次の問題へ（2026-12-04 ユーザーの希望。前は下に「次の問題へ」の大きいボタンがあった）。
  // 幕そのものを 1 つのボタンにして、キーボード（Enter・Space）と読み上げでも「次の問題へ」として使えるようにする
  el.next = h('button', { type: 'button', class: 'veil', onclick: onNextClick }, h('span', { class: 'veil-label' }, '次の問題へ'));
  el.choiceArea = h('div', { class: 'choice-area' }, el.choices, el.next);
  el.result = h('p', { class: 'result', role: 'status' });
  el.body = h('div', { class: 'stack' }, el.review, el.question, el.choiceArea, el.result);

  el.tooFewText = h('p', {});
  // 冊の語が足りないときは、絞り込みを外しても解決しないので、取り込みへ案内する
  el.tooFew = h('div', { class: 'empty' }, el.tooFewText,
    h('button', { type: 'button', class: 'btn btn-sm', onclick: goImport }, '単語を追加する'));
  el.empty = emptyView('この条件に合う単語はありません', '絞り込みを解除', () => store.setFilter(defaultFilter()));
  el.noBooks = noBooksView();

  root.append(h('h1', { class: 'sr-only' }, '4択クイズ'), el.stats, el.body, el.tooFew, el.empty, el.noBooks);
}

// store の通知はその場で画面を書き換えるので、フォーカスは待たずに移せる
// （requestAnimationFrame で待つと、窓が裏にあるときなどに遅れて、別の所にフォーカスが残ることがあった）
function goNext() {
  store.nextQuestion();
  if (!el.question.closest('[hidden]')) el.question.focus();
}

/** 選択肢の欄を押したとき：答える前だけ、押した選択肢で答える（答えたあとは上に幕がある） @param {MouseEvent} e */
function onChoicesClick(e) {
  const qz = store.state.ui.quiz;
  if (!qz || qz.answered) return;
  const btn = e.target instanceof Element ? e.target.closest('.choice') : null;
  if (btn instanceof HTMLElement) choose(Number(btn.dataset.i));
}

/**
 * 幕を押したとき：次の問題へ。指やマウスで押したとき（detail が 1 以上）は、答えてから 0.4 秒は進まない
 * （答えをタップしたときに指が 2 回当たって、結果を見ないまま進まないように。キーボードの Enter・Space はすぐ進む）
 * @param {MouseEvent} e
 */
function onNextClick(e) {
  if (e.detail > 0 && performance.now() - answeredAt < NEXT_GUARD_MS) return;
  goNext();
}

/** @param {number} i */
function choose(i) {
  answeredAt = performance.now();
  store.answer(i);
  if (!el.next.hidden) el.next.focus();
}

/** クイズ画面でのキー操作（1〜4 で選ぶ） @param {KeyboardEvent} e */
export function onQuizKey(e) {
  if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
  const qz = store.state.ui.quiz;
  if (!qz || el.body.hidden) return;
  if (!qz.answered && /^[1-4]$/.test(e.key)) { e.preventDefault(); choose(Number(e.key) - 1); }
  else if (qz.answered && e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); goNext(); }
}

export function updateQuiz() {
  if (store.state.view.tab !== 'quiz') return; // 開いていないときは問題を作らない
  const book = store.currentBook();
  el.noBooks.hidden = !!book;
  el.stats.hidden = !book;
  if (!book) { el.body.hidden = el.tooFew.hidden = el.empty.hidden = true; return; }

  const t = store.quizTotals(book.id);
  el.asked.textContent = String(t.asked);
  el.correct.textContent = String(t.correct);
  el.rate.textContent = t.asked ? `${Math.round((t.correct / t.asked) * 100)}%` : '—';

  const words = store.wordsOf(book.id);
  const v = store.bookView(book.id);
  const qz = store.currentQuestion();
  const scope = inScope(words, v.filter).length;
  const tooFew = distinctTerms(words) < QUIZ_RULES.minWords;
  el.body.hidden = !qz;
  el.tooFew.hidden = !(tooFew && !qz);
  el.empty.hidden = !(!tooFew && !qz && scope === 0);
  if (tooFew) {
    // 数えるのは用語の文字が違う語（同じ用語が並ぶと 4 択が作れないため）
    const n = distinctTerms(words);
    el.tooFewText.textContent = `クイズには ${QUIZ_RULES.minWords} 語以上必要です（今の冊は ${n} 語` +
      (n < words.length ? '。同じ用語は 1 語と数えます）' : '）');
  }
  if (!qz) { shownSig = null; return; }

  const answerWord = store.wordOf(book.id, qz.q.wordKey);
  if (!answerWord) return;
  el.review.hidden = !qz.q.review;
  el.qChapter.textContent = chapterLabel(answerWord);
  // 答える前は、意味の中の用語を ○○ で隠す。答えたら元の文を出す（用語が文の中でどう使われるか見られるように）
  const qText = qz.answered ? answerWord.definition : maskTerm(answerWord.definition, answerWord.term);
  el.qText.textContent = qText;
  el.qText.classList.toggle('long', [...qText].length > 120);

  const sig = `${book.id}|${qz.q.wordKey}|${qz.q.choices.join(',')}`;
  if (sig !== shownSig) {
    shownSig = sig;
    el.choices.replaceChildren(...qz.q.choices.map((key, i) => {
      const w = store.wordOf(book.id, key);
      return h('button', { type: 'button', class: 'choice', dataset: { i: String(i) } },
        h('span', { class: 'num', 'aria-hidden': 'true' }, String(i + 1)),
        h('span', { class: 'label' }, w?.term ?? '？'));
    }));
  }

  const a = qz.answered;
  el.choices.querySelectorAll('.choice').forEach((b) => {
    const btn = /** @type {HTMLButtonElement} */ (b);
    const i = Number(btn.dataset.i);
    btn.classList.remove('correct', 'wrong', 'dim');
    if (a) {
      btn.setAttribute('aria-disabled', 'true');
      if (i === qz.q.answerIndex) btn.classList.add('correct');
      else if (i === a.choice) btn.classList.add('wrong');
      else btn.classList.add('dim');
    } else {
      btn.removeAttribute('aria-disabled');
    }
  });
  el.next.hidden = !a;
  if (!a) { el.result.textContent = ''; el.result.className = 'result'; return; }
  const msg = {
    'learned-now': '正解！ 『覚えた』にしました',
    'one-more': '正解！ もう 1 回正解すると『覚えた』になります',
    already: '正解！',
    wrong: `正解は『${answerWord.term}』`,
    forgot: `正解は『${answerWord.term}』。覚えた単語だったので『まだ』に戻しました`,
  }[a.outcome];
  el.result.textContent = msg;
  el.result.className = `result ${a.correct ? 'ok' : 'ng'}`;
}
