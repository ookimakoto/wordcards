// @ts-check
// 単語カード（自分用）の端末の中のデータ形（localStorage）。Supabase 側は replica/2026-12-02_schema.sql。
// もとは replica/2026-12-02_schema.js。設計の説明は replica/2026-12-02_architecture.md を参照。

export const SCHEMA_VERSION = 1;
export const KEY_PREFIX = 'wc:v1:';

/** @typedef {'learned' | 'not_yet'} Status */
/** @typedef {'card' | 'quiz' | 'list' | 'progress' | 'data'} Tab */
/** 下タブの並び（index.html の .nav-btn と同じ順） */
export const TABS = /** @type {const} */ (['card', 'quiz', 'list', 'progress', 'data']);
/** @typedef {'all' | 'not_yet' | 'learned'} StatusFilter */
/** @typedef {'books' | 'words' | 'progress' | 'quiz_stats'} TableName */

/**
 * 同期する行に共通の項目。
 * updatedAt はサーバーの時刻（pull で受け取った値）。端末で作って、まだ送っていない行は null。
 * @typedef {Object} SyncFields
 * @property {string|null} updatedAt
 * @property {string|null} deletedAt   消した時刻（ISO 8601）。入っていたら画面には出さない
 */

/**
 * 冊。key: wc:v1:books に Book[] で入れる。  ⇔ public.books
 * @typedef {SyncFields & {
 *   id: string,          // crypto.randomUUID()
 *   title: string,       // 自分で付ける名前
 *   accent: string,      // 色の役割名（'blue' | 'green' など）。実際の色は css/tokens.css
 *   sortOrder: number,
 * }} Book
 */

/**
 * 語。key: wc:v1:words:<bookId> に Word[] で入れる。  ⇔ public.words
 * @typedef {SyncFields & {
 *   bookId: string,
 *   wordKey: string,       // CSV の id 列。なければ wordKey(part, chapter, term)
 *   part: number|null,
 *   chapter: number|null,  // part が null なら必ず null
 *   chapterTitle: string,
 *   term: string,          // 表
 *   definition: string,    // 裏
 *   sortOrder: number,
 * }} Word
 */

/**
 * 進捗。key: wc:v1:progress:<bookId> に { [wordKey]: Progress } で入れる。  ⇔ public.progress
 * 入っていない語は { status: 'not_yet', quizStreak: 0 } とみなす。
 * @typedef {SyncFields & {
 *   status: Status,
 *   quizStreak: number,   // 2 になったら learned。不正解か「まだ」にしたら 0
 * }} Progress
 */

/**
 * クイズの成績（冊 × 端末）。key: wc:v1:quiz:<bookId> に { [deviceId]: QuizStats } で入れる。  ⇔ public.quiz_stats
 * この端末の行だけ書き換える。ほかの端末の行は pull で受け取るだけ。表示は全部の合計。
 * @typedef {SyncFields & { asked: number, correct: number }} QuizStats
 */

/**
 * 冊ごとの表示状態（同期しない）。
 * @typedef {Object} BookView
 * @property {{ part: number|null, chapter: number|null, status: StatusFilter }} filter
 * @property {boolean} shuffled
 * @property {string[]|null} deck   山札（wordKey の並び）。null はまだ作っていない。絞り込みかシャッフルを変えたときだけ作り直す
 * @property {number} index    deck.length と同じなら「一周おわり」
 * @property {StatusFilter} [statusBefore]  「まだの単語だけでもう一周」で状態を「まだの語」に変える前の状態。
 *   「最初から」でここに戻す。上の欄で状態を選び直したら消す
 */

/**
 * key: wc:v1:view（同期しない）
 * @typedef {Object} ViewState
 * @property {string|null} currentBookId
 * @property {Tab} tab
 * @property {Record<string, BookView>} perBook
 */

/**
 * key: wc:v1:sync
 * @typedef {Object} SyncState
 * @property {string} deviceId                         この端末の ID（初回起動時に作る）
 * @property {string|null} userId                      ログイン中のユーザー（未ログインなら null）
 * @property {Record<TableName, string|null>} cursors  テーブルごとに、受け取った updated_at の最大値
 * @property {string|null} lastSyncedAt                画面に出す「最後に同期した時刻」
 */

/**
 * 送信待ちリスト。key: wc:v1:outbox に OutboxEntry[] で入れる。
 * 同じ table + pk の変更は最新のものだけ残す。push で成功したら消す。
 * @typedef {Object} OutboxEntry
 * @property {TableName} table
 * @property {string} pk          'books' は id、それ以外は 'bookId|wordKey' か 'bookId|deviceId'
 * @property {'upsert'|'delete'} op  delete は端末から消した行（サーバーには deleted_at を入れて送る）
 */

/**
 * 取り消し用。メモリにだけ持ち、保存しない。1 回分だけ。
 * @typedef {Object} UndoEntry
 * @property {string} bookId
 * @property {string} wordKey
 * @property {Progress|undefined} before
 * @property {number} indexBefore
 */

/**
 * CSV に id 列がないときの語の ID。説明文を直して取り込み直しても同じになるように、内容から作る。
 * @param {number|null} part
 * @param {number|null} chapter
 * @param {string} term
 * @returns {string}
 */
export function wordKey(part, chapter, term) {
  const t = term.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  return `${part ?? '-'}-${chapter ?? '-'}-${t}`;
}

/** 送る順番（外部キーがあるので親から） */
export const PUSH_ORDER = /** @type {const} */ (['books', 'words', 'progress', 'quiz_stats']);

export const SYNC_RULES = Object.freeze({
  pushBatch: 500,            // 1 回の upsert で送る行数
  pullPage: 1000,            // Supabase が 1 回に返す最大の行数
  pullOverlapMs: 60_000,     // 取り直すときに 1 分さかのぼる
  debounceMs: 2_000,         // 変更から 2 秒待って、まとめて送る
});

export const IMPORT_LIMITS = Object.freeze({
  maxRows: 5000,
  maxBytes: 2 * 1024 * 1024,
});

/** CSV の見出しの別名 → 項目名 */
export const COLUMN_ALIASES = Object.freeze({
  term: ['term', '用語'],
  definition: ['definition', '意味'],
  part: ['part', '部'],
  chapter: ['chapter', '章'],
  chapterTitle: ['chapter_title', '章タイトル'],
  id: ['id'],
});

export const QUIZ_RULES = Object.freeze({
  choices: 4,
  streakToLearn: 2,
  minWords: 4,
});
