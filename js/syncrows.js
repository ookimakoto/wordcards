// @ts-check
// 同期で使う、副作用のない関数。sync.js と store.js から使う（テストできるように分けてある）。
// サーバー（Supabase）の行は snake_case、端末の行は camelCase。ここで行き来させる。

/** @typedef {import('./types.js').TableName} TableName */
/** @typedef {import('./types.js').OutboxEntry} OutboxEntry */
/** @typedef {import('./types.js').Word} Word */
/** @typedef {import('./types.js').Progress} Progress */
/** @typedef {import('./types.js').QuizStats} QuizStats */
/** @typedef {import('./types.js').Book} Book */

/**
 * サーバーから受け取る行（必要な列だけ）
 * @typedef {Record<string, any> & { updated_at: string, deleted_at: string|null }} RemoteRow
 */

/** 表ごとに、受け取る列と主キー */
export const TABLES = Object.freeze({
  books: { cols: 'id,title,accent,sort_order,updated_at,deleted_at', pk: ['id'] },
  words: { cols: 'book_id,word_key,part,chapter,chapter_title,term,definition,sort_order,updated_at,deleted_at', pk: ['book_id', 'word_key'] },
  progress: { cols: 'book_id,word_key,status,quiz_streak,updated_at,deleted_at', pk: ['book_id', 'word_key'] },
  quiz_stats: { cols: 'book_id,device_id,asked,correct,updated_at,deleted_at', pk: ['book_id', 'device_id'] },
});

/**
 * outbox の pk を [冊の id, 2 つ目の鍵] に分ける。
 * 語の鍵（word_key）には | が入ることがあるので、最初の | で分ける（冊の id は UUID なので | を含まない）
 * @param {string} pk
 * @returns {[string, string]}
 */
export function splitPk(pk) {
  const i = pk.indexOf('|');
  return i < 0 ? [pk, ''] : [pk.slice(0, i), pk.slice(i + 1)];
}

/** outbox の 1 件がどの冊のものか @param {OutboxEntry} e */
export function bookIdOf(e) {
  return e.table === 'books' ? e.pk : splitPk(e.pk)[0];
}

/** サーバーの行の pk（outbox と同じ形） @param {TableName} table @param {RemoteRow} r */
export function remotePk(table, r) {
  if (table === 'books') return String(r.id);
  return `${r.book_id}|${table === 'quiz_stats' ? r.device_id : r.word_key}`;
}

/**
 * 送信待ちの 1 件から、サーバーに送る行を作る関数を返す。端末にもうない行なら null（送らずに捨てる）。
 * - 冊には deleted_at を送らない（消した冊は生き返らせない）
 * - 語・進捗・成績は deleted_at: null を送る（取り込み直しで消した語をまた入れたとき、生き返らせる）
 * @param {{ books: Book[], words: Record<string, Word[]>, progress: Record<string, Record<string, Progress>>, quiz: Record<string, Record<string, QuizStats>> }} st
 */
export function rowBuilder(st) {
  /** @type {Map<string, Map<string, Word>>} */
  const wordMaps = new Map();
  /** @param {string} bookId @param {string} key */
  const wordOf = (bookId, key) => {
    let m = wordMaps.get(bookId);
    if (!m) {
      m = new Map((st.words[bookId] ?? []).map((w) => [w.wordKey, w]));
      wordMaps.set(bookId, m);
    }
    return m.get(key);
  };
  /** @param {OutboxEntry} e @returns {Record<string, unknown>|null} */
  return (e) => {
    if (e.table === 'books') {
      const b = st.books.find((x) => x.id === e.pk);
      return b ? { id: b.id, title: b.title, accent: b.accent, sort_order: b.sortOrder } : null;
    }
    const [bookId, key] = splitPk(e.pk);
    if (!st.books.some((b) => b.id === bookId)) return null;
    if (e.table === 'words') {
      const w = wordOf(bookId, key);
      return w ? {
        book_id: bookId, word_key: key, part: w.part, chapter: w.chapter, chapter_title: w.chapterTitle ?? '',
        term: w.term, definition: w.definition, sort_order: w.sortOrder, deleted_at: null,
      } : null;
    }
    if (e.table === 'progress') {
      const p = st.progress[bookId]?.[key];
      return p ? { book_id: bookId, word_key: key, status: p.status, quiz_streak: p.quizStreak, deleted_at: null } : null;
    }
    const q = st.quiz[bookId]?.[key];
    return q ? { book_id: bookId, device_id: key, asked: q.asked, correct: q.correct, deleted_at: null } : null;
  };
}

/**
 * 何度送っても失敗する種類のエラーか（長すぎる・決まりに合わない・親の行がない・消した冊への書き込み）。
 * こういう行は outbox から外す。それ以外（つながらない・権限の設定まちがいなど）は、行を残して次の同期でもう一度送る。
 * @param {{ code?: string, message?: string }|null|undefined} err
 */
export function isRowError(err) {
  const c = String(err?.code ?? '');
  // 42501 は「RLS の決まりに合わない」と「表の権限がない（設定まちがい）」の両方に使われる。前者だけ行のせいにする
  if (c === '42501') return /row-level security/i.test(String(err?.message ?? ''));
  return /^(22|23)/.test(c);
}

/** @template T @param {T[]} list @param {number} n @returns {T[][]} */
export function chunk(list, n) {
  /** @type {T[][]} */
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

// ---------------------------------------------------------------- 受け取った行を端末に合わせる

/** @param {RemoteRow} r @returns {Word} */
export function wordFromRemote(r) {
  return {
    bookId: r.book_id, wordKey: r.word_key, part: r.part ?? null, chapter: r.chapter ?? null,
    chapterTitle: r.chapter_title ?? '', term: r.term, definition: r.definition, sortOrder: r.sort_order,
    updatedAt: r.updated_at, deletedAt: null,
  };
}

/** @param {Word} a @param {Word} b */
function sameWord(a, b) {
  return a.term === b.term && a.definition === b.definition && a.part === b.part && a.chapter === b.chapter &&
    a.chapterTitle === b.chapterTitle && a.sortOrder === b.sortOrder;
}

/**
 * 1 冊の語に、サーバーから受け取った行を合わせる。送信待ち（pending）にある語は端末の変更を優先して飛ばす
 * @param {Word[]} words  端末の語
 * @param {RemoteRow[]} rows  同じ冊の行だけ
 * @param {Set<string>} pending  'words' の送信待ちの pk
 * @param {string} bookId
 */
export function mergeWords(words, rows, pending, bookId) {
  const m = new Map(words.map((w) => [w.wordKey, w]));
  let added = 0, removed = 0, updated = 0;
  for (const r of rows) {
    if (pending.has(`${bookId}|${r.word_key}`)) continue;
    const old = m.get(r.word_key);
    if (r.deleted_at) {
      if (old) { m.delete(r.word_key); removed++; }
      continue;
    }
    const w = wordFromRemote(r);
    if (!old) added++;
    else if (!sameWord(old, w)) updated++;
    m.set(r.word_key, w);
  }
  const out = [...m.values()].sort((a, b) => a.sortOrder - b.sortOrder);
  return { words: out, added, removed, updated };
}

/**
 * 進捗か成績（{ 鍵: 値 } の形）に、サーバーから受け取った行を合わせる
 * @template V
 * @param {Record<string, V>} rec  端末の値
 * @param {RemoteRow[]} rows  同じ冊の行だけ
 * @param {Set<string>} pending  その表の送信待ちの pk
 * @param {string} bookId
 * @param {'word_key'|'device_id'} keyField
 * @param {(r: RemoteRow) => V} toLocal
 * @param {(a: V, b: V) => boolean} same
 */
export function mergeRecord(rec, rows, pending, bookId, keyField, toLocal, same) {
  /** @type {Record<string, V>} */
  const out = { ...rec };
  let changed = false;
  for (const r of rows) {
    const k = String(r[keyField]);
    if (pending.has(`${bookId}|${k}`)) continue;
    if (r.deleted_at) {
      if (Object.hasOwn(out, k)) { delete out[k]; changed = true; }
      continue;
    }
    const v = toLocal(r);
    if (!Object.hasOwn(out, k) || !same(out[k], v)) changed = true;
    out[k] = v;
  }
  return { rec: out, changed };
}

/** @param {RemoteRow} r @returns {Progress} */
export const progressFromRemote = (r) => ({ status: r.status, quizStreak: r.quiz_streak, updatedAt: r.updated_at, deletedAt: null });
/** @param {Progress} a @param {Progress} b */
export const sameProgress = (a, b) => a.status === b.status && a.quizStreak === b.quizStreak;
/** @param {RemoteRow} r @returns {QuizStats} */
export const quizFromRemote = (r) => ({ asked: r.asked, correct: r.correct, updatedAt: r.updated_at, deletedAt: null });
/** @param {QuizStats} a @param {QuizStats} b */
export const sameQuiz = (a, b) => a.asked === b.asked && a.correct === b.correct;

/**
 * 初めてログインしたとき、名前が同じで id がちがう冊の組を探す（「同じ冊として合わせる？」と聞くため）
 * @param {Book[]} localBooks
 * @param {{ id: string, title: string }[]} serverBooks
 * @returns {{ localId: string, serverId: string, title: string }[]}
 */
export function sameTitlePairs(localBooks, serverBooks) {
  const serverIds = new Set(serverBooks.map((b) => b.id));
  const used = new Set();
  /** @type {{ localId: string, serverId: string, title: string }[]} */
  const out = [];
  for (const lb of localBooks) {
    if (serverIds.has(lb.id)) continue; // もう同じ冊
    const sb = serverBooks.find((b) => b.title.trim() === lb.title.trim() && !used.has(b.id) && !localBooks.some((x) => x.id === b.id));
    if (!sb) continue;
    used.add(sb.id);
    out.push({ localId: lb.id, serverId: sb.id, title: lb.title });
  }
  return out;
}
