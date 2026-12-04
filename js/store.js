// @ts-check
// アプリの状態と、状態を変える操作（action）。進捗や語を書き換えるのはここだけ。
// 変えたら localStorage に保存し、同期用の送信待ちリスト（outbox）に積み、画面に知らせる。

import * as S from './storage.js';
import { buildDeck, defaultFilter } from './deck.js';
import { applyAnswer, pickQuestion } from './quiz.js';
import { diffWords, LIMITS } from './importer.js';
import { SCHEMA_VERSION } from './types.js';
import {
  bookIdOf, mergeRecord, mergeWords, progressFromRemote, quizFromRemote, sameProgress, sameQuiz,
} from './syncrows.js';

/** @typedef {import('./types.js').Book} Book */
/** @typedef {import('./types.js').Word} Word */
/** @typedef {import('./types.js').Progress} Progress */
/** @typedef {import('./types.js').QuizStats} QuizStats */
/** @typedef {import('./types.js').BookView} BookView */
/** @typedef {import('./types.js').ViewState} ViewState */
/** @typedef {import('./types.js').SyncState} SyncState */
/** @typedef {import('./types.js').OutboxEntry} OutboxEntry */
/** @typedef {import('./types.js').UndoEntry} UndoEntry */
/** @typedef {import('./types.js').Tab} Tab */
/** @typedef {import('./types.js').TableName} TableName */
/** @typedef {import('./quiz.js').Question} Question */
/** @typedef {import('./importer.js').ImportRow} ImportRow */

export const ACCENTS = /** @type {const} */ (['blue', 'green']);

/**
 * @typedef {Object} QuizUi
 * @property {string} bookId
 * @property {Question} q
 * @property {null | { choice: number, correct: boolean, outcome: ReturnType<typeof applyAnswer>['outcome'] }} answered
 */

export const state = {
  /** @type {Book[]} 消していない冊（並び順） */ books: [],
  /** @type {Record<string, Word[]>} */ words: {},
  /** @type {Record<string, Record<string, Progress>>} */ progress: {},
  /** @type {Record<string, Record<string, QuizStats>>} */ quiz: {},
  /** @type {ViewState} */ view: { currentBookId: null, tab: 'card', perBook: {} },
  /** @type {SyncState} */ sync: { deviceId: '', userId: null, cursors: { books: null, words: null, progress: null, quiz_stats: null }, lastSyncedAt: null },
  /** @type {OutboxEntry[]} */ outbox: [],
  ui: {
    /** @type {UndoEntry|null} */ undo: null,
    /** @type {QuizUi|null} */ quiz: null,
    /** @type {string|null} */ lastQuizKey: null,
  },
};

/** @typedef {import('./syncrows.js').RemoteRow} RemoteRow */

/**
 * 画面に知らせる理由。remote はサーバーから受け取ったデータで変わったとき、sync は同期の表示だけ変わったとき
 * @typedef {'load'|'book'|'tab'|'progress'|'deck'|'quiz'|'words'|'books'|'remote'|'sync'} Reason
 */
/** @type {Set<(reason: Reason) => void>} */
const listeners = new Set();
/** @param {(reason: Reason) => void} fn */
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
/** @param {Reason} reason */
function emit(reason) { for (const fn of listeners) fn(reason); }

const nowIso = () => new Date().toISOString();

/** 冊の名前の長さの上限（サーバーの books.title と同じ。文字の数で数える） */
export const TITLE_MAX = 100;
/**
 * 冊の名前を 100 字までにする。絵文字などを途中で切らないように、文字（コードポイント）で数える
 * @param {string} title
 */
export function clampTitle(title) {
  return [...String(title ?? '').trim()].slice(0, TITLE_MAX).join('').trim();
}

// ---------------------------------------------------------------- 読み込み

/**
 * 保存データを読む。
 * keepView：ほかのタブが保存を変えたときに使う。表示の状態（開いている画面・位置・絞り込み）はこのタブのものを残す
 * @param {{ keepView?: boolean }} [opts]
 */
export function load(opts = {}) {
  S.migrate();
  /** @type {Book[]} */
  const books = S.read(S.KEYS.books, []);
  state.books = books.filter((b) => !b.deletedAt).sort((a, b) => a.sortOrder - b.sortOrder);
  state.words = {}; state.progress = {}; state.quiz = {};
  for (const b of state.books) {
    state.words[b.id] = S.read(S.KEYS.words(b.id), []);
    state.progress[b.id] = S.read(S.KEYS.progress(b.id), {});
    state.quiz[b.id] = S.read(S.KEYS.quiz(b.id), {});
  }
  if (opts.keepView) {
    // 消えた冊の表示状態は捨て、語が消えた冊の山札は作り直す（ない語のカードが残らないように）
    for (const [id, v] of Object.entries(state.view.perBook ?? {})) {
      if (!state.books.some((b) => b.id === id)) { delete state.view.perBook[id]; continue; }
      const keys = new Set(state.words[id].map((w) => w.wordKey));
      if (v.deck?.some((k) => !keys.has(k))) { v.deck = null; v.index = 0; }
    }
  } else {
    state.view = { ...state.view, ...S.read(S.KEYS.view, {}) };
  }
  state.view.perBook ??= {};
  const sync = S.read(S.KEYS.sync, null);
  state.sync = sync ?? { ...state.sync, deviceId: crypto.randomUUID() };
  if (!sync) S.write(S.KEYS.sync, state.sync);
  state.outbox = S.read(S.KEYS.outbox, []);
  if (!state.books.some((b) => b.id === state.view.currentBookId)) {
    state.view.currentBookId = state.books[0]?.id ?? null;
  }
  state.ui.undo = null;
  // ほかのタブの変更で読み直したときは、出している問題も残す（その冊と選択肢の語がまだあれば）
  const qz = state.ui.quiz;
  const keepQuiz = opts.keepView && qz && qz.q.choices.every((k) => state.words[qz.bookId]?.some((w) => w.wordKey === k));
  if (!keepQuiz) state.ui.quiz = null;
  emit('load');
}

// ---------------------------------------------------------------- 読むための関数

/** @returns {Book|null} */
export function currentBook() {
  return state.books.find((b) => b.id === state.view.currentBookId) ?? null;
}
/** @param {string} bookId */
export function wordsOf(bookId) { return state.words[bookId] ?? []; }
/** @param {string} bookId */
export function progressOf(bookId) { return state.progress[bookId] ?? {}; }
/** @param {string} bookId @param {string} key */
export function wordOf(bookId, key) { return wordsOf(bookId).find((w) => w.wordKey === key) ?? null; }

/** 冊のクイズ成績（全部の端末の合計） @param {string} bookId */
export function quizTotals(bookId) {
  let asked = 0, correct = 0;
  for (const s of Object.values(state.quiz[bookId] ?? {})) {
    if (s.deletedAt) continue;
    asked += s.asked; correct += s.correct;
  }
  return { asked, correct };
}

/**
 * 冊の表示状態。山札がまだなければ作る
 * @param {string} bookId
 * @returns {BookView}
 */
export function bookView(bookId) {
  let v = state.view.perBook[bookId];
  if (!v) {
    v = { filter: defaultFilter(), shuffled: false, deck: null, index: 0 };
    state.view.perBook[bookId] = v;
  }
  if (!v.deck) {
    v.filter = validFilter(wordsOf(bookId), v.filter);
    v.deck = buildDeck(wordsOf(bookId), progressOf(bookId), v.filter, v.shuffled);
    v.index = 0;
    saveView();
  }
  return v;
}

/**
 * 取り込み直しや同期で語が変わり、選んでいた部・章がなくなっていたら、その絞り込みを外す
 * （外さないと、部の欄が空白のまま「この条件に合う単語はありません」になる）
 * @param {Word[]} words
 * @param {BookView['filter']} f
 */
function validFilter(words, f) {
  let { part, chapter } = f;
  if (part != null && !words.some((w) => w.part === part)) { part = null; chapter = null; }
  if (chapter != null && !words.some((w) => w.part === part && w.chapter === chapter)) chapter = null;
  return part === f.part && chapter === f.chapter ? f : { ...f, part, chapter };
}

// ---------------------------------------------------------------- 保存

function saveView() { S.write(S.KEYS.view, state.view); }
function saveBooks() {
  // 消した冊は端末からは消す（サーバーへの「消した」は outbox で伝える）
  S.write(S.KEYS.books, state.books);
}
/** @param {string} bookId */
function saveProgress(bookId) { S.write(S.KEYS.progress(bookId), state.progress[bookId] ?? {}); }

/**
 * 同期の送信待ちに積む。同じ行は最新の 1 つだけ残す
 * @param {TableName} table
 * @param {string} pk
 * @param {'upsert'|'delete'} [op]
 */
function enqueue(table, pk, op = 'upsert') {
  const i = state.outbox.findIndex((e) => e.table === table && e.pk === pk);
  if (i >= 0) state.outbox.splice(i, 1);
  state.outbox.push({ table, pk, op });
}
function saveOutbox() { S.write(S.KEYS.outbox, state.outbox); }

/**
 * @param {string} bookId
 * @param {string} key
 * @param {Partial<Progress>} patch
 */
function setProgress(bookId, key, patch) {
  const all = (state.progress[bookId] ??= {});
  const prev = all[key] ?? { status: 'not_yet', quizStreak: 0, updatedAt: null, deletedAt: null };
  all[key] = { ...prev, ...patch, updatedAt: null, deletedAt: null };
  enqueue('progress', `${bookId}|${key}`);
}

// ---------------------------------------------------------------- 画面の切り替え

/** @param {Tab} tab */
export function setTab(tab) {
  if (state.view.tab === tab) return;
  state.view.tab = tab;
  saveView();
  emit('tab');
}

/** @param {string} bookId */
export function switchBook(bookId) {
  if (state.view.currentBookId === bookId || !state.books.some((b) => b.id === bookId)) return;
  state.view.currentBookId = bookId;
  state.ui.undo = null;
  saveView();
  emit('book');
}

// ---------------------------------------------------------------- カード（F01・F02）

/**
 * カードを覚えた／まだにして次へ。
 * target を渡すと、その冊のその語に付ける（仕分けのアニメーション中に冊や絞り込みが変わっても、見ていた語に付けるため）。
 * 渡さなければ、今の冊の今のカード
 * @param {import('./types.js').Status} status
 * @param {{ bookId: string, wordKey: string }|null} [target]
 */
export function mark(status, target = null) {
  const book = target ? state.books.find((b) => b.id === target.bookId) ?? null : currentBook();
  if (!book) return null;
  const v = bookView(book.id);
  const key = target ? target.wordKey : v.deck?.[v.index];
  if (!key || !wordOf(book.id, key)) return null;
  // 山札のその位置にまだその語があるときだけ次へ進む（絞り込みを変えて山札が作り直されていたら、位置は動かさない）
  const here = v.deck?.[v.index] === key;
  const before = progressOf(book.id)[key];
  state.ui.undo = { bookId: book.id, wordKey: key, before: before ? { ...before } : undefined, indexBefore: v.index };
  setProgress(book.id, key, status === 'not_yet' ? { status, quizStreak: 0 } : { status });
  if (here) v.index++;
  saveProgress(book.id); saveView(); saveOutbox();
  emit('progress');
  return wordOf(book.id, key);
}

/** 直前の mark を戻す */
export function undo() {
  const u = state.ui.undo;
  if (!u) return false;
  const all = (state.progress[u.bookId] ??= {});
  if (u.before) all[u.wordKey] = { ...u.before, updatedAt: null };
  else all[u.wordKey] = { status: 'not_yet', quizStreak: 0, updatedAt: null, deletedAt: null };
  enqueue('progress', `${u.bookId}|${u.wordKey}`);
  const v = bookView(u.bookId);
  v.index = u.indexBefore;
  state.ui.undo = null;
  if (state.view.currentBookId !== u.bookId) state.view.currentBookId = u.bookId;
  saveProgress(u.bookId); saveView(); saveOutbox();
  emit('progress');
  return true;
}

/** ‹ › で前後に移る（状態は変えない） @param {number} delta */
export function move(delta) {
  const book = currentBook();
  if (!book) return;
  const v = bookView(book.id);
  const len = v.deck?.length ?? 0;
  v.index = Math.max(0, Math.min(len, v.index + delta));
  state.ui.undo = null;
  saveView();
  emit('deck');
}

/**
 * もう一周（一周おわりの画面から）
 * - まだだけ：上の「状態」も「まだの語」にして山札を作り直す（部・章はそのまま）。前の状態は statusBefore に覚えておく。
 *   山札だけを絞ると、混ぜる・元の順に戻すなどで絞り込みのとおりに作り直したとき、覚えた語が戻ってしまう（2026-12-04 iPhone で見つけた）
 * - 最初から：「まだだけ」で変える前の状態に戻して作り直す（まだの語を全部覚えたあとに押しても、空にならない）
 * @param {boolean} onlyNotYet
 */
export function restartDeck(onlyNotYet) {
  const book = currentBook();
  if (!book) return;
  const v = bookView(book.id);
  const before = v.filter.status;
  if (onlyNotYet) {
    if (before !== 'not_yet') v.statusBefore = before;
    v.filter = { ...v.filter, status: 'not_yet' };
  } else {
    if (v.statusBefore) v.filter = { ...v.filter, status: v.statusBefore };
    delete v.statusBefore;
  }
  if (v.filter.status !== before) state.ui.quiz = null; // クイズの出題範囲も変わる
  v.deck = buildDeck(wordsOf(book.id), progressOf(book.id), v.filter, v.shuffled);
  v.index = 0;
  state.ui.undo = null;
  saveView();
  emit('deck');
}

/** @param {Partial<BookView['filter']>} patch */
export function setFilter(patch) {
  const book = currentBook();
  if (!book) return;
  const v = bookView(book.id);
  const f = { ...v.filter, ...patch };
  if ('part' in patch && patch.part !== v.filter.part) f.chapter = null;
  if (f.part == null) f.chapter = null;
  if ('status' in patch) delete v.statusBefore; // 自分で選び直した状態は、「最初から」でも変えない
  v.filter = f;
  v.deck = buildDeck(wordsOf(book.id), progressOf(book.id), f, v.shuffled);
  v.index = 0;
  state.ui.undo = null;
  state.ui.quiz = null; // クイズの出題範囲も変わる
  saveView();
  emit('deck');
}

export function shuffleDeck() {
  const book = currentBook();
  if (!book) return;
  const v = bookView(book.id);
  v.shuffled = true;
  v.deck = buildDeck(wordsOf(book.id), progressOf(book.id), v.filter, true);
  v.index = 0;
  state.ui.undo = null;
  saveView();
  emit('deck');
}

/** シャッフルをやめて元の並びに戻す */
export function unshuffleDeck() {
  const book = currentBook();
  if (!book) return;
  const v = bookView(book.id);
  v.shuffled = false;
  v.deck = buildDeck(wordsOf(book.id), progressOf(book.id), v.filter, false);
  v.index = 0;
  saveView();
  emit('deck');
}

// ---------------------------------------------------------------- 一覧（S03）・進捗（S04）

/**
 * 一覧から、語を覚えた／まだにする。カードの位置（山札）は動かさない
 * @param {string} bookId
 * @param {string} key
 * @param {import('./types.js').Status} status
 */
export function setStatus(bookId, key, status) {
  if (!wordOf(bookId, key)) return;
  setProgress(bookId, key, status === 'not_yet' ? { status, quizStreak: 0 } : { status });
  // カードの「取り消す」が、この変更を上書きして戻さないように
  state.ui.undo = null;
  saveProgress(bookId); saveOutbox();
  emit('progress');
}

/**
 * 「まだ」の語だけをカードで復習する（進捗の画面から）。部を渡すとその部だけ。カードの画面へ移る
 * @param {number|null} [part]
 */
export function reviewNotYet(part = null) {
  const book = currentBook();
  if (!book) return;
  const v = bookView(book.id);
  v.filter = { part, chapter: null, status: 'not_yet' };
  delete v.statusBefore;
  v.deck = buildDeck(wordsOf(book.id), progressOf(book.id), v.filter, v.shuffled);
  v.index = 0;
  state.ui.undo = null;
  state.ui.quiz = null; // クイズの出題範囲も変わる
  state.view.tab = 'card';
  saveView();
  emit('deck');
}

/**
 * 冊の進捗を全部「まだ」に戻す（呼ぶ前に必ず確認ダイアログを出す）。クイズの成績は残す。
 * 同期しているときは、進捗の行を「消した」として送るので、ほかの端末でも戻る
 * @param {string} bookId
 */
export function resetProgress(bookId) {
  if (!state.books.some((b) => b.id === bookId)) return 0;
  const keys = Object.keys(progressOf(bookId));
  state.progress[bookId] = {};
  enqueueMany(keys.map((k) => /** @type {[TableName, string, 'delete']} */ (['progress', `${bookId}|${k}`, 'delete'])));
  // 状態で絞った山札は作り直す（「覚えた」だけの山札に、もう「まだ」の語が残らないように）
  const v = state.view.perBook[bookId];
  if (v) { v.deck = null; v.index = 0; }
  if (state.ui.undo?.bookId === bookId) state.ui.undo = null;
  if (state.ui.quiz?.bookId === bookId) state.ui.quiz = null;
  saveProgress(bookId); saveView(); saveOutbox();
  emit('progress');
  return keys.length;
}

// ---------------------------------------------------------------- クイズ（F03）

/** 今の冊の問題（なければ作る）。作れなければ null */
export function currentQuestion() {
  const book = currentBook();
  if (!book) return null;
  if (state.ui.quiz?.bookId === book.id) return state.ui.quiz;
  return nextQuestion(false);
}

/** 次の問題 @param {boolean} [notify] */
export function nextQuestion(notify = true) {
  const book = currentBook();
  if (!book) return null;
  const v = bookView(book.id);
  const q = pickQuestion(wordsOf(book.id), progressOf(book.id), v.filter, state.ui.lastQuizKey);
  state.ui.quiz = q ? { bookId: book.id, q, answered: null } : null;
  if (q) state.ui.lastQuizKey = q.wordKey;
  if (notify) emit('quiz');
  return state.ui.quiz;
}

/** @param {number} choice */
export function answer(choice) {
  const qz = state.ui.quiz;
  if (!qz || qz.answered) return;
  const correct = choice === qz.q.answerIndex;
  const p = progressOf(qz.bookId)[qz.q.wordKey];
  const r = applyAnswer(p, correct);
  setProgress(qz.bookId, qz.q.wordKey, { status: r.status, quizStreak: r.quizStreak });
  const mine = ((state.quiz[qz.bookId] ??= {})[state.sync.deviceId] ??= { asked: 0, correct: 0, updatedAt: null, deletedAt: null });
  mine.asked++;
  if (correct) mine.correct++;
  mine.updatedAt = null;
  enqueue('quiz_stats', `${qz.bookId}|${state.sync.deviceId}`);
  qz.answered = { choice, correct, outcome: r.outcome };
  saveProgress(qz.bookId);
  S.write(S.KEYS.quiz(qz.bookId), state.quiz[qz.bookId]);
  saveOutbox();
  emit('quiz');
}

// ---------------------------------------------------------------- 冊と語（F05）

function nextAccent() {
  return ACCENTS[state.books.length % ACCENTS.length];
}

/**
 * 取り込む。新しい冊なら作る。取り込み直しなら、残った語の進捗は残し、消えた語の進捗は消す
 * @param {{ bookId: string|null, title?: string }} target
 * @param {ImportRow[]} rows
 */
export function commitImport(target, rows) {
  /** @type {Book} */
  let book;
  const isNew = !target.bookId;
  if (target.bookId) {
    const found = state.books.find((b) => b.id === target.bookId);
    if (!found) throw new Error('取り込み先の冊が見つかりません。「戻る」で取り込み先を選び直してください');
    book = found;
  } else {
    book = {
      id: crypto.randomUUID(),
      title: clampTitle(target.title ?? '') || '名前のない冊',
      accent: nextAccent(),
      sortOrder: state.books.length ? Math.max(...state.books.map((b) => b.sortOrder)) + 1 : 0,
      updatedAt: null, deletedAt: null,
    };
  }
  const existing = wordsOf(book.id);
  const diff = diffWords(existing, rows);
  const oldByKey = new Map(existing.map((w) => [w.wordKey, w]));

  /** @type {Word[]} */
  const words = rows.map((r) => ({
    bookId: book.id, wordKey: r.wordKey, part: r.part, chapter: r.chapter, chapterTitle: r.chapterTitle,
    term: r.term, definition: r.definition, sortOrder: r.sortOrder, updatedAt: null, deletedAt: null,
  }));
  for (const w of words) {
    const o = oldByKey.get(w.wordKey);
    if (o && o.term === w.term && o.definition === w.definition && o.part === w.part &&
        o.chapter === w.chapter && o.chapterTitle === w.chapterTitle && o.sortOrder === w.sortOrder) w.updatedAt = o.updatedAt;
  }
  // いちばん大きい語を先に保存する。容量がいっぱいで保存できなければ、冊も進捗も送信待ちも変えずにやめる
  if (!S.write(S.KEYS.words(book.id), words)) throw new Error('保存できませんでした（容量がいっぱいかもしれません）');
  if (isNew) {
    state.books.push(book);
    enqueue('books', book.id);
  }
  for (const w of words) {
    const o = oldByKey.get(w.wordKey);
    if (!o || o.term !== w.term || o.definition !== w.definition || o.part !== w.part ||
        o.chapter !== w.chapter || o.chapterTitle !== w.chapterTitle || o.sortOrder !== w.sortOrder) {
      enqueue('words', `${book.id}|${w.wordKey}`);
    }
  }
  const progress = (state.progress[book.id] ??= {});
  for (const key of diff.removed) {
    enqueue('words', `${book.id}|${key}`, 'delete');
    if (progress[key]) { delete progress[key]; enqueue('progress', `${book.id}|${key}`, 'delete'); }
  }
  state.words[book.id] = words;
  state.quiz[book.id] ??= {};

  // 山札は作り直す
  const v = state.view.perBook[book.id];
  if (v) { v.deck = null; v.index = 0; }
  if (state.ui.quiz?.bookId === book.id) state.ui.quiz = null;
  if (state.ui.undo?.bookId === book.id) state.ui.undo = null;
  state.view.currentBookId = book.id;

  saveProgress(book.id); saveBooks(); saveView(); saveOutbox();
  S.requestPersist();
  emit('words');
  return { book, diff };
}

/** サンプル（Claude が書いた 12 語）を入れる */
export async function addSampleBook() {
  const res = await fetch(new URL('../sample/sample-book.json', import.meta.url));
  if (!res.ok) throw new Error('サンプルを読み込めませんでした');
  const data = await res.json();
  /** @type {ImportRow[]} */
  const rows = data.words.map((/** @type {any} */ w, /** @type {number} */ i) => ({
    wordKey: `${w.part}-${w.chapter}-${String(w.term).normalize('NFKC').trim().toLowerCase()}`,
    part: w.part, chapter: w.chapter, chapterTitle: w.chapterTitle, term: w.term, definition: w.definition,
    sortOrder: i, line: i + 2,
  }));
  return commitImport({ bookId: null, title: data.title }, rows);
}

/** @param {string} bookId @param {string} title */
export function renameBook(bookId, title) {
  const b = state.books.find((x) => x.id === bookId);
  const t = title.trim();
  if (!b || !t) return;
  b.title = clampTitle(t);
  b.updatedAt = null;
  enqueue('books', b.id);
  saveBooks(); saveOutbox();
  emit('books');
}

/** @param {string} bookId @param {string} accent */
export function setAccent(bookId, accent) {
  const b = state.books.find((x) => x.id === bookId);
  if (!b || b.accent === accent) return;
  b.accent = accent;
  b.updatedAt = null;
  enqueue('books', b.id);
  saveBooks(); saveOutbox();
  emit('books');
}

/**
 * 冊を端末から消す（語・進捗・成績・表示状態も）。送信待ちにあるその冊の分も捨てる。保存と通知は呼んだ側で行う
 * @param {string} bookId
 */
function dropBookLocal(bookId) {
  const i = state.books.findIndex((b) => b.id === bookId);
  if (i >= 0) state.books.splice(i, 1);
  delete state.words[bookId]; delete state.progress[bookId]; delete state.quiz[bookId];
  delete state.view.perBook[bookId];
  S.remove(S.KEYS.words(bookId)); S.remove(S.KEYS.progress(bookId)); S.remove(S.KEYS.quiz(bookId));
  state.outbox = state.outbox.filter((e) => bookIdOf(e) !== bookId);
  if (state.view.currentBookId === bookId) state.view.currentBookId = state.books[0]?.id ?? null;
  if (state.ui.quiz?.bookId === bookId) state.ui.quiz = null;
  if (state.ui.undo?.bookId === bookId) state.ui.undo = null;
}

/** 冊を消す（呼ぶ前に必ず確認ダイアログを出す） @param {string} bookId */
export function deleteBook(bookId) {
  if (!state.books.some((b) => b.id === bookId)) return;
  // 端末からは全部消す。サーバーには「冊を消した」だけ送れば、語・進捗・成績は DB 側で消える
  dropBookLocal(bookId);
  enqueue('books', bookId, 'delete');
  saveBooks(); saveView(); saveOutbox();
  emit('books');
}

// ---------------------------------------------------------------- バックアップ（K11）

export function exportBackup() {
  return {
    app: 'wordcards',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: nowIso(),
    books: state.books,
    words: state.words,
    progress: state.progress,
    quiz: state.quiz,
  };
}

/**
 * バックアップの中身を確かめる。問題がなければ件数を返す
 * @param {any} data
 */
export function checkBackup(data) {
  if (!data || data.app !== 'wordcards' || !Array.isArray(data.books) || typeof data.words !== 'object') {
    throw new Error('このアプリのバックアップではないようです');
  }
  if (data.schemaVersion > SCHEMA_VERSION) throw new Error('新しい版のアプリで作ったバックアップです。アプリを更新してください');
  let words = 0;
  for (const b of data.books) {
    if (!b || typeof b.id !== 'string' || typeof b.title !== 'string') throw new Error('冊の形が正しくありません');
    const ws = data.words[b.id];
    if (!Array.isArray(ws)) throw new Error(`「${b.title}」の語がありません`);
    // 1 語ずつ形を確かめる。形がおかしい語が入ると、画面が開けなくなったり同期で送れなくなったりする
    const keys = new Set();
    ws.forEach((w, i) => {
      const bad = () => new Error(`「${b.title}」の ${i + 1} 語目の形が正しくありません`);
      if (!w || typeof w !== 'object') throw bad();
      if (!textIn(w.wordKey, LIMITS.wordKey) || !textIn(w.term, LIMITS.term) || !textIn(w.definition, LIMITS.definition)) throw bad();
      if (!posIntOrNull(w.part) || !posIntOrNull(w.chapter) || (w.chapter != null && w.part == null)) throw bad();
      if (w.chapterTitle != null && (typeof w.chapterTitle !== 'string' || [...w.chapterTitle].length > LIMITS.chapterTitle)) throw bad();
      if (keys.has(w.wordKey)) throw new Error(`「${b.title}」の ${i + 1} 語目の ID（${w.wordKey}）が重なっています`);
      keys.add(w.wordKey);
    });
    for (const p of Object.values(data.progress?.[b.id] ?? {})) {
      if (!p || (p.status !== 'learned' && p.status !== 'not_yet') || !(Number.isInteger(p.quizStreak ?? 0) && (p.quizStreak ?? 0) >= 0)) {
        throw new Error(`「${b.title}」の進捗の形が正しくありません`);
      }
    }
    for (const [d, q] of Object.entries(data.quiz?.[b.id] ?? {})) {
      if (!UUID.test(d) || !q || !Number.isInteger(q.asked) || !Number.isInteger(q.correct) || q.correct < 0 || q.correct > q.asked) {
        throw new Error(`「${b.title}」のクイズの成績の形が正しくありません`);
      }
    }
    words += ws.length;
  }
  return { books: data.books.length, words };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 空でない文字列で、max 文字まで @param {unknown} v @param {number} max */
function textIn(v, max) { return typeof v === 'string' && v.trim() !== '' && [...v].length <= max; }
/** null（なし）か 1 以上の整数 @param {unknown} v */
function posIntOrNull(v) { return v == null || (Number.isInteger(v) && /** @type {number} */ (v) > 0); }

/**
 * この端末のデータを、バックアップの中身で置き換える（呼ぶ前に確認ダイアログを出す）。
 * 冊には新しい id を付ける。同期しているとき、今の冊は「消した」としてほかの端末にも伝わり、
 * バックアップの冊が新しい冊として入る（消した冊を同じ id で生き返らせることはしない）。
 * @param {any} data
 */
export function importBackup(data) {
  checkBackup(data);
  const oldIds = new Set(state.books.map((b) => b.id));
  for (const id of oldIds) {
    S.remove(S.KEYS.words(id)); S.remove(S.KEYS.progress(id)); S.remove(S.KEYS.quiz(id));
  }
  // 今の冊の送信待ちは「冊を消した」だけ残す（語や進捗はもう送らなくていい）
  state.outbox = state.outbox.filter((e) => e.table === 'books' || !oldIds.has(bookIdOf(e)));
  /** @type {[TableName, string, ('upsert'|'delete')?][]} */
  const queue = [...oldIds].map((id) => /** @type {[TableName, string, 'delete']} */ (['books', id, 'delete']));
  /** @type {Book[]} */
  const books = data.books.map((/** @type {any} */ b, /** @type {number} */ i) => ({
    id: crypto.randomUUID(), title: clampTitle(b.title) || '名前のない冊',
    accent: ACCENTS.includes(b.accent) ? b.accent : ACCENTS[i % 2],
    sortOrder: i, updatedAt: null, deletedAt: null,
  }));
  S.write(S.KEYS.books, books);
  data.books.forEach((/** @type {any} */ src, /** @type {number} */ i) => {
    const id = books[i].id;
    /** @type {Word[]} */
    const words = (data.words[src.id] ?? []).map((/** @type {any} */ w, /** @type {number} */ j) => ({
      bookId: id, wordKey: w.wordKey, part: w.part ?? null, chapter: w.chapter ?? null, chapterTitle: w.chapterTitle ?? '',
      term: w.term, definition: w.definition, sortOrder: Number.isInteger(w.sortOrder) ? w.sortOrder : j,
      updatedAt: null, deletedAt: null,
    }));
    /** @type {Record<string, Progress>} */
    const progress = {};
    const keys = new Set(words.map((w) => w.wordKey));
    for (const [k, p] of Object.entries(data.progress?.[src.id] ?? {})) {
      if (!keys.has(k)) continue; // 語のない進捗は入れない
      progress[k] = { status: p.status, quizStreak: p.quizStreak ?? 0, updatedAt: null, deletedAt: null };
    }
    /** @type {Record<string, QuizStats>} */
    const quiz = {};
    for (const [d, q] of Object.entries(data.quiz?.[src.id] ?? {})) quiz[d] = { ...q, updatedAt: null, deletedAt: null };
    S.write(S.KEYS.words(id), words);
    S.write(S.KEYS.progress(id), progress);
    S.write(S.KEYS.quiz(id), quiz);
    queue.push(['books', id]);
    for (const w of words) queue.push(['words', `${id}|${w.wordKey}`]);
    for (const k of Object.keys(progress)) queue.push(['progress', `${id}|${k}`]);
    for (const d of Object.keys(quiz)) queue.push(['quiz_stats', `${id}|${d}`]);
  });
  enqueueMany(queue);
  state.view = { currentBookId: books[0]?.id ?? null, tab: 'data', perBook: {} };
  saveView(); saveOutbox();
  load();
}

// ---------------------------------------------------------------- 同期（sync.js から呼ぶ）

/**
 * まとめて送信待ちに積む（1 件ずつ enqueue するより速い）。同じ行は最新の 1 つだけ残す
 * @param {[TableName, string, ('upsert'|'delete')?][]} list
 */
function enqueueMany(list) {
  const keys = new Set(list.map(([t, pk]) => `${t}\n${pk}`));
  state.outbox = state.outbox.filter((e) => !keys.has(`${e.table}\n${e.pk}`));
  for (const [table, pk, op = 'upsert'] of list) state.outbox.push({ table, pk, op });
}

/** 同期の表示が変わったことを画面に知らせる */
export function notifySync() { emit('sync'); }

/** 同期の記録（ログイン中のユーザー・受け取った位置・最後に同期した時刻）を変えて保存する @param {Partial<SyncState>} patch */
export function setSyncMeta(patch) {
  Object.assign(state.sync, patch);
  S.write(S.KEYS.sync, state.sync);
}

/**
 * 送れた分を送信待ちから消す。
 * 送っている間に同じ行がまた変わったら、enqueue が別の物に入れ替えているので、それは消さずに残る（次の同期で送る）
 * @param {OutboxEntry[]} done
 */
export function ackOutbox(done) {
  if (!done.length) return;
  const set = new Set(done);
  const n = state.outbox.length;
  state.outbox = state.outbox.filter((e) => !set.has(e));
  if (state.outbox.length !== n) saveOutbox();
}

/**
 * サーバーから受け取った行を端末に入れる。
 * - 送信待ちに同じ行があれば、端末の変更を優先して受け取った行は捨てる（次の push で送る）
 * - ただし冊の削除だけは、端末の変更より優先する
 * - 端末にない冊の語・進捗・成績は捨てる（消した冊・まだ受け取っていない冊）
 * @param {TableName} table
 * @param {RemoteRow[]} rows
 * @returns {boolean} 端末のデータが変わったか
 */
export function applyRemote(table, rows) {
  if (!rows.length) return false;
  const pending = new Set(state.outbox.filter((e) => e.table === table).map((e) => e.pk));
  let changed = false;

  if (table === 'books') {
    for (const r of rows) {
      const local = state.books.find((b) => b.id === r.id);
      if (r.deleted_at) {
        if (local) { dropBookLocal(r.id); changed = true; }
        continue;
      }
      if (pending.has(r.id)) continue;
      if (local) {
        if (local.title !== r.title || local.accent !== r.accent || local.sortOrder !== r.sort_order) {
          Object.assign(local, { title: r.title, accent: r.accent, sortOrder: r.sort_order });
          changed = true;
        }
        local.updatedAt = r.updated_at;
      } else {
        state.books.push({ id: r.id, title: r.title, accent: r.accent, sortOrder: r.sort_order, updatedAt: r.updated_at, deletedAt: null });
        state.words[r.id] = []; state.progress[r.id] = {}; state.quiz[r.id] = {};
        changed = true;
      }
    }
    if (changed) {
      state.books.sort((a, b) => a.sortOrder - b.sortOrder);
      if (!state.books.some((b) => b.id === state.view.currentBookId)) state.view.currentBookId = state.books[0]?.id ?? null;
      saveBooks(); saveView(); saveOutbox();
    }
  } else {
    /** @type {Map<string, RemoteRow[]>} */
    const byBook = new Map();
    for (const r of rows) {
      const list = byBook.get(r.book_id);
      if (list) list.push(r); else byBook.set(r.book_id, [r]);
    }
    for (const [bookId, list] of byBook) {
      if (!state.books.some((b) => b.id === bookId)) continue;
      if (table === 'words') {
        const m = mergeWords(wordsOf(bookId), list, pending, bookId);
        if (!(m.added || m.removed || m.updated)) continue;
        state.words[bookId] = m.words;
        S.write(S.KEYS.words(bookId), m.words);
        if (m.added || m.removed) {
          // 語が増えた・減ったら山札を作り直す（消えた語のカードが残らないように）
          const v = state.view.perBook[bookId];
          if (v) { v.deck = null; v.index = 0; }
          if (state.ui.quiz?.bookId === bookId) state.ui.quiz = null;
          if (state.ui.undo?.bookId === bookId) state.ui.undo = null;
          saveView();
        }
        changed = true;
      } else if (table === 'progress') {
        const m = mergeRecord(progressOf(bookId), list, pending, bookId, 'word_key', progressFromRemote, sameProgress);
        if (!m.changed) continue;
        state.progress[bookId] = m.rec;
        saveProgress(bookId);
        changed = true;
      } else {
        const m = mergeRecord(state.quiz[bookId] ?? {}, list, pending, bookId, 'device_id', quizFromRemote, sameQuiz);
        if (!m.changed) continue;
        state.quiz[bookId] = m.rec;
        S.write(S.KEYS.quiz(bookId), m.rec);
        changed = true;
      }
    }
  }
  if (changed) emit('remote');
  return changed;
}

/** この端末のデータの量（初めてログインしたときの確認に出す） */
export function localSummary() {
  return { books: state.books.length, words: state.books.reduce((n, b) => n + wordsOf(b.id).length, 0) };
}

/** 端末のデータを全部消す（初めてログインしたときに「サーバーのデータを使う」を選んだとき） */
export function clearLocalData() {
  for (const b of state.books) {
    S.remove(S.KEYS.words(b.id)); S.remove(S.KEYS.progress(b.id)); S.remove(S.KEYS.quiz(b.id));
  }
  state.books = []; state.words = {}; state.progress = {}; state.quiz = {};
  state.view = { ...state.view, currentBookId: null, perBook: {} };
  state.outbox = [];
  state.ui.undo = null; state.ui.quiz = null;
  saveBooks(); saveView(); saveOutbox();
  emit('remote');
}

/**
 * 端末の冊を、サーバーにある同じ名前の冊と「同じ冊」にする（id を付け替える）。名前・色・並び順はサーバーのものにする
 * @param {string} localId
 * @param {{ id: string, title: string, accent: string, sort_order: number }} server
 */
export function adoptBookId(localId, server) {
  const b = state.books.find((x) => x.id === localId);
  if (!b || localId === server.id || state.books.some((x) => x.id === server.id)) return;
  const id = server.id;
  state.words[id] = wordsOf(localId).map((w) => ({ ...w, bookId: id }));
  state.progress[id] = progressOf(localId);
  state.quiz[id] = state.quiz[localId] ?? {};
  delete state.words[localId]; delete state.progress[localId]; delete state.quiz[localId];
  S.remove(S.KEYS.words(localId)); S.remove(S.KEYS.progress(localId)); S.remove(S.KEYS.quiz(localId));
  S.write(S.KEYS.words(id), state.words[id]); S.write(S.KEYS.progress(id), state.progress[id]); S.write(S.KEYS.quiz(id), state.quiz[id]);
  Object.assign(b, { id, title: server.title, accent: server.accent, sortOrder: server.sort_order, updatedAt: null });
  const v = state.view.perBook[localId];
  if (v) { state.view.perBook[id] = v; delete state.view.perBook[localId]; }
  if (state.view.currentBookId === localId) state.view.currentBookId = id;
  // 古い id の送信待ちは捨てる（このあと enqueueAllLocal で新しい id で積み直す）
  state.outbox = state.outbox.filter((e) => bookIdOf(e) !== localId);
  state.ui.undo = null; state.ui.quiz = null;
  state.books.sort((a, c) => a.sortOrder - c.sortOrder);
  saveBooks(); saveView(); saveOutbox();
}

/** 端末のデータを全部、送信待ちに積む（初めてログインしたときに「両方を合わせる」を選んだとき） */
export function enqueueAllLocal() {
  /** @type {[TableName, string][]} */
  const list = [];
  for (const b of state.books) {
    list.push(['books', b.id]);
    for (const w of wordsOf(b.id)) list.push(['words', `${b.id}|${w.wordKey}`]);
    for (const k of Object.keys(progressOf(b.id))) list.push(['progress', `${b.id}|${k}`]);
    for (const d of Object.keys(state.quiz[b.id] ?? {})) list.push(['quiz_stats', `${b.id}|${d}`]);
  }
  enqueueMany(list);
  saveOutbox();
}
