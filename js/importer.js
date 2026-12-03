// @ts-check
// 単語の取り込み：文字コードの判定、CSV/TSV の読み取り、チェック、取り込み直しの差分。
// 画面にもストレージにも触らない（ファイルを読む decodeFile だけブラウザの API を使う）。

import { COLUMN_ALIASES, IMPORT_LIMITS, wordKey } from './types.js';
import { CsvError, detectDelimiter, parseCsv } from './csv.js';

/** @typedef {import('./types.js').Word} Word */

/**
 * @typedef {Object} ImportRow
 * @property {string} wordKey
 * @property {number|null} part
 * @property {number|null} chapter
 * @property {string} chapterTitle
 * @property {string} term
 * @property {string} definition
 * @property {number} sortOrder
 * @property {number} line
 */

/**
 * @typedef {Object} ImportPreview
 * @property {ImportRow[]} rows
 * @property {string[]} warnings
 * @property {string[]} errors
 * @property {{ count: number, parts: number, chapters: number }} stats
 */

/** 1 語の文字数の上限（サーバーの制約と同じ） */
export const LIMITS = { term: 200, definition: 2000, chapterTitle: 200, wordKey: 300 };

/**
 * バイト列を文字列にする。まず UTF-8 として厳しめに読み、だめなら Shift_JIS（日本語版 Excel の CSV）
 * @param {ArrayBuffer} buf
 * @returns {{ text: string, encoding: 'utf-8' | 'shift_jis' }}
 */
export function decodeBytes(buf) {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('shift_jis').decode(buf), encoding: 'shift_jis' };
  }
}

/** @param {File} file */
export async function decodeFile(file) {
  if (file.size > IMPORT_LIMITS.maxBytes) {
    throw new Error(`ファイルが大きすぎます（${Math.ceil(file.size / 1024)} KB）。2 MB までにしてください`);
  }
  return decodeBytes(await file.arrayBuffer());
}

/** @param {string} s */
const clean = (s) => s.replace(/^﻿/, '').trim();

/**
 * 「第1部」「１」「1」などから数を取り出す。空なら null、数がなければ NaN
 * @param {string} v
 */
function toPositiveInt(v) {
  const s = v.normalize('NFKC').trim();
  if (!s) return null;
  const m = s.match(/\d+/);
  if (!m) return NaN;
  const n = Number(m[0]);
  return n > 0 ? n : NaN;
}

/**
 * 見出しの行から、どの列が何かを決める
 * @param {string[]} header
 */
function mapColumns(header) {
  /** @type {Partial<Record<keyof typeof COLUMN_ALIASES, number>>} */
  const cols = {};
  header.forEach((h, i) => {
    const name = clean(h).normalize('NFKC').toLowerCase();
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (aliases.some((a) => a.toLowerCase() === name) && cols[/** @type {keyof typeof COLUMN_ALIASES} */ (field)] == null) {
        cols[/** @type {keyof typeof COLUMN_ALIASES} */ (field)] = i;
      }
    }
  });
  return cols;
}

/**
 * 取り込むテキストを読んで、確認画面に出す内容を作る
 * @param {string} rawText
 * @param {{ encoding?: string }} [opts]
 * @returns {ImportPreview}
 */
export function analyze(rawText, opts = {}) {
  /** @type {string[]} */ const warnings = [];
  /** @type {string[]} */ const errors = [];
  /** @type {ImportRow[]} */ const rows = [];
  const empty = { rows, warnings, errors, stats: { count: 0, parts: 0, chapters: 0 } };

  const text = rawText.replace(/^﻿/, '');
  if (opts.encoding === 'shift_jis') warnings.push('文字コードを Shift_JIS として読みました（Excel の CSV）');
  if (new Blob([text]).size > IMPORT_LIMITS.maxBytes) {
    errors.push('大きすぎます。2 MB までにしてください');
    return empty;
  }
  if (!text.trim()) {
    errors.push('何も入っていません');
    return empty;
  }

  let parsed;
  try {
    parsed = parseCsv(text, detectDelimiter(text));
  } catch (e) {
    if (e instanceof CsvError) errors.push(`${e.line} 行目：${e.message}`);
    else errors.push('読み取れませんでした');
    return empty;
  }

  const [headerRow, ...body] = parsed;
  // 最後の空の行（表計算ソフトからのコピーでよく付く）は、知らせずに捨てる
  while (body.length && body[body.length - 1].cells.every((c) => !clean(c))) body.pop();
  const cols = mapColumns(headerRow.cells);
  if (cols.term == null || cols.definition == null) {
    errors.push('1 行目（見出し）に「用語」と「意味」の列が必要です（英語なら term と definition）');
    return empty;
  }
  if (body.length > IMPORT_LIMITS.maxRows) {
    errors.push(`行が多すぎます（${body.length} 行）。${IMPORT_LIMITS.maxRows} 行までにしてください`);
    return empty;
  }

  /** @param {CsvRow} r @param {number|undefined} i */
  const cell = (r, i) => (i == null ? '' : clean(r.cells[i] ?? ''));
  /** @type {Map<string, number>} */
  const seen = new Map();
  let blank = 0;

  for (const r of body) {
    if (r.cells.every((c) => !clean(c))) { blank++; continue; }
    const term = cell(r, cols.term);
    const definition = cell(r, cols.definition);
    const part = toPositiveInt(cell(r, cols.part));
    let chapter = toPositiveInt(cell(r, cols.chapter));
    const chapterTitle = cell(r, cols.chapterTitle);
    const at = `${r.line} 行目`;

    if (!term) { errors.push(`${at}：用語が空です`); continue; }
    if (!definition) { errors.push(`${at}：「${term}」の意味が空です`); continue; }
    if (Number.isNaN(part)) { errors.push(`${at}：部は 1 以上の数で書いてください`); continue; }
    if (Number.isNaN(chapter)) { errors.push(`${at}：章は 1 以上の数で書いてください`); continue; }
    if (chapter != null && part == null) { errors.push(`${at}：章があるときは部も書いてください`); continue; }
    if ([...term].length > LIMITS.term) { errors.push(`${at}：用語が長すぎます（${LIMITS.term} 字まで）`); continue; }
    if ([...definition].length > LIMITS.definition) { errors.push(`${at}：意味が長すぎます（${LIMITS.definition} 字まで）`); continue; }
    if ([...chapterTitle].length > LIMITS.chapterTitle) { errors.push(`${at}：章タイトルが長すぎます（${LIMITS.chapterTitle} 字まで）`); continue; }

    const id = cell(r, cols.id);
    const key = id || wordKey(part, chapter, term);
    if (key.length > LIMITS.wordKey) { errors.push(`${at}：id が長すぎます`); continue; }
    const first = seen.get(key);
    if (first != null) { errors.push(`用語が重なっています：${first} 行目と ${r.line} 行目「${term}」`); continue; }
    seen.set(key, r.line);

    rows.push({ wordKey: key, part, chapter, chapterTitle, term, definition, sortOrder: rows.length, line: r.line });
  }

  if (blank) warnings.push(`空の行を ${blank} 行とばしました`);
  if (!rows.length && !errors.length) errors.push('取り込める行がありません');

  return {
    rows, warnings, errors,
    stats: {
      count: rows.length,
      parts: new Set(rows.map((r) => r.part).filter((p) => p != null)).size,
      chapters: new Set(rows.filter((r) => r.chapter != null).map((r) => `${r.part}-${r.chapter}`)).size,
    },
  };
}

/** @typedef {import('./csv.js').CsvRow} CsvRow */

/**
 * 取り込み直しのとき、今ある語との違いを数える
 * @param {Word[]} existing
 * @param {ImportRow[]} rows
 */
export function diffWords(existing, rows) {
  const old = new Map(existing.map((w) => [w.wordKey, w]));
  const next = new Set(rows.map((r) => r.wordKey));
  let added = 0, updated = 0, same = 0;
  for (const r of rows) {
    const o = old.get(r.wordKey);
    if (!o) added++;
    else if (o.term !== r.term || o.definition !== r.definition || o.part !== r.part ||
             o.chapter !== r.chapter || o.chapterTitle !== r.chapterTitle || o.sortOrder !== r.sortOrder) updated++;
    else same++;
  }
  const removed = existing.filter((w) => !next.has(w.wordKey)).map((w) => w.wordKey);
  return { added, updated, same, removed };
}
