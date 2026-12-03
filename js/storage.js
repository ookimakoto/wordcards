// @ts-check
// localStorage の読み書き。画面やストアから直接 localStorage を触らず、必ずここを通す。

import { KEY_PREFIX, SCHEMA_VERSION } from './types.js';

export const KEYS = {
  meta: KEY_PREFIX + 'meta',
  books: KEY_PREFIX + 'books',
  /** @param {string} bookId */ words: (bookId) => `${KEY_PREFIX}words:${bookId}`,
  /** @param {string} bookId */ progress: (bookId) => `${KEY_PREFIX}progress:${bookId}`,
  /** @param {string} bookId */ quiz: (bookId) => `${KEY_PREFIX}quiz:${bookId}`,
  view: KEY_PREFIX + 'view',
  sync: KEY_PREFIX + 'sync',
  outbox: KEY_PREFIX + 'outbox',
};

export class StorageError extends Error {
  /**
   * @param {'read'|'write'|'quota'} kind
   * @param {string} key
   * @param {unknown} cause
   */
  constructor(kind, key, cause) {
    super(`${kind}: ${key}`);
    this.kind = kind;
    this.key = key;
    this.cause = cause;
  }
}

/** @type {(e: StorageError) => void} */
let onError = (e) => console.error(e);
/** @param {(e: StorageError) => void} fn */
export function setErrorHandler(fn) { onError = fn; }

/**
 * @template T
 * @param {string} key
 * @param {T} fallback
 * @returns {T}
 */
export function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch (e) {
    onError(new StorageError('read', key, e));
    return fallback;
  }
}

/**
 * @param {string} key
 * @param {unknown} value
 * @returns {boolean} 保存できたら true
 */
export function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    onError(new StorageError(isQuota(e) ? 'quota' : 'write', key, e));
    return false;
  }
}

/** @param {string} key */
export function remove(key) {
  try { localStorage.removeItem(key); } catch { /* 消せなくても困らない */ }
}

/** @param {unknown} e */
function isQuota(e) {
  return e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22);
}

/** このアプリのキーかどうか（ほかのタブの変更を受け取るときに使う） */
/** @param {string|null} key */
export function isOurKey(key) { return key == null || key.startsWith(KEY_PREFIX); }

/** 起動時に呼ぶ。データの形が古ければ新しい形に直す */
export function migrate() {
  const meta = read(KEYS.meta, /** @type {{schemaVersion:number}|null} */ (null));
  if (!meta) {
    write(KEYS.meta, { schemaVersion: SCHEMA_VERSION });
    return;
  }
  // 例: if (meta.schemaVersion < 2) { ...変換...; write(KEYS.meta, { schemaVersion: 2 }); }
}

/** ブラウザにデータを消されにくくするよう頼む（iPhone の Safari 対策）。一度だけでいい */
let persistAsked = false;
export function requestPersist() {
  if (persistAsked) return;
  persistAsked = true;
  navigator.storage?.persist?.().catch(() => {});
}
