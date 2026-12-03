// @ts-check
// 同期（Supabase）：ログイン（メールに届くリンク）と、取得（pull）・送信（push）。
// 画面はここの関数だけを呼ぶ。端末のデータを書き換えるのは store.js の関数を通して行う。
// 設計：replica/2026-12-02_architecture.md「同期のしくみ」、replica/2026-12-03_backend.md
//
// ログイン：Supabase 標準のメール（文面は変えない）に入っているリンクを押すと、アプリの URL に戻ってくる。
//   戻ってきたときの # の後ろの値は、supabase-js に任せずにここで読んで、すぐ URL から消す（authlink.js）。
//   supabase-js の自動の読み取り（detectSessionInUrl）は、期限切れのリンクを開いただけで今のログインまで消すので使わない。
//   ほかのタブでログインしたことは、supabase-js がタブの間で知らせてくれる（SIGNED_IN が来る）。
//
// 1 回の同期の流れ
//   1. 取得（pull）：表ごとに、前回受け取った updated_at から 1 分さかのぼって取り直す。冊 → 語 → 進捗 → 成績の順
//      先に受け取るのは、ほかの端末で消された冊を先に知るため（消えた冊に書き込みに行かない）
//   2. 送信（push）：送信待ち（outbox）を冊 → 語 → 進捗 → 成績の順に送る。500 行ずつ upsert、消したものは soft_delete()
//
// supabase-js は index.html で読み込む（app/vendor/supabase.js、2.119.2 を固定）。読めなければ同期は使えないだけで、アプリは動く。

import * as store from './store.js';
import { PUSH_ORDER, SYNC_RULES } from './types.js';
import { TABLES, chunk, isRowError, remotePk, rowBuilder, sameTitlePairs, splitPk } from './syncrows.js';
import { appEntryUrl, authStorageKey, parseLoginLink, rateLimitMessage, readAuthRedirect, storedSessionUser } from './authlink.js';
import { SUPABASE_KEY, SUPABASE_URL } from '../config.js';

/** @typedef {import('./types.js').TableName} TableName */
/** @typedef {import('./types.js').OutboxEntry} OutboxEntry */
/** @typedef {import('./syncrows.js').RemoteRow} RemoteRow */

/**
 * synced 同期済み / syncing 同期中 / offline オフライン / local ログインしていない /
 * paused サーバーにつながらない（休止中かも） / error 同期できない / setup 初めての同期の前の確認待ち
 * @typedef {'synced'|'syncing'|'offline'|'local'|'paused'|'error'|'setup'} SyncUiState
 */

/**
 * 初めてログインしたとき、端末とサーバーの両方にデータがあったら、どうするか選んでもらう
 * @typedef {Object} FirstSyncPlan
 * @property {{ books: number, words: number }} local
 * @property {{ books: number, words: number }} server
 * @property {{ localId: string, serverId: string, title: string }[]} sameTitles  名前が同じ冊の組
 * @property {{ id: string, title: string, accent: string, sort_order: number }[]} serverBooks
 */

/** 変更のあとに同期を予約する理由（store の通知） */
const CHANGE_REASONS = new Set(['progress', 'quiz', 'words', 'books']);
/** 画面に戻ってきたとき、前の同期からこれより短ければ同期しない */
const REFRESH_AFTER_MS = 15_000;
/** 失敗したとき、もう一度ためすまでの時間 */
const RETRY_MS = 60_000;
/** 通行証を取り替えられなかったとき、もう一度ためすまでの時間（つながっていれば、すぐ直ることが多い） */
const AUTH_RETRY_MS = 15_000;
/** これより長くかかったら「同期中」を出す（すぐ終わる同期で表示がちらつかないように） */
const SHOW_SYNCING_AFTER_MS = 400;

class SyncFailure extends Error {
  /** @param {{ message?: string, code?: string }|null|undefined} err @param {number} [status] */
  constructor(err, status) {
    super(err?.message ?? '不明なエラー');
    this.code = String(err?.code ?? '');
    this.status = status ?? 0;
  }
}

const st = {
  /** @type {any} supabase-js のクライアント */ client: null,
  /** @type {{ id: string, email: string }|null} */ user: null,
  /** @type {SyncUiState} */ state: 'local',
  /** @type {string|null} 画面に出す説明（エラーのときなど） */ message: null,
  /** @type {string|null} ログインできなかった理由（ログイン前の画面に出す。リンクが期限切れなど） */ authError: null,
  /** @type {FirstSyncPlan|null} */ plan: null,
  /** ログインは端末に残っているが、通行証（access token）を取り替えられていない（オフラインで開いたときなど） */
  waitingAuth: false,
  /** 通行証をサーバーに断られた（401）。次は期限に関係なく取り替える */
  forceRefresh: false,
  recovering: false,
  preparing: false,
  running: false,
  again: false,
  lastRun: 0,
  /** @type {number|undefined} */ timer: undefined,
  /** @type {number|undefined} */ retryTimer: undefined,
};

// ---------------------------------------------------------------- 画面から使う

/** @returns {{ state: SyncUiState, lastSyncedAt: string|null, signedIn: boolean, email: string|null, message: string|null, authError: string|null, pending: number }} */
export function syncStatus() {
  return {
    state: st.state,
    lastSyncedAt: store.state.sync.lastSyncedAt,
    signedIn: !!st.user,
    email: st.user?.email ?? null,
    message: st.message,
    authError: st.authError,
    pending: store.state.outbox.length,
  };
}

/** 同期の部品が読めていて、使えるか（ログイン画面を出すかどうか） */
export function syncAvailable() { return !!st.client; }

/** 初めての同期の前の確認（なければ null） */
export function firstSyncPlan() { return st.plan; }

/**
 * 起動時に 1 回呼ぶ
 * @param {(r: { ok: boolean, already?: boolean }) => void} [onLink]  ログインのリンクから開いたとき、結果を知らせる
 */
export function initSync(onLink) {
  // ログインのリンクから戻ってきたときの値は、すぐ URL から消す（履歴やアドレス欄に残さない・読み込み直しで二度使わない）
  const { result: link, cleanUrl } = readAuthRedirect(location.href);
  if (cleanUrl !== null) history.replaceState(history.state, '', cleanUrl);

  const lib = /** @type {any} */ (window).supabase;
  if (!lib?.createClient || !SUPABASE_URL || !SUPABASE_KEY) {
    setState('local');
    if (link.kind !== 'none') onLink?.({ ok: false });
    return;
  }
  st.client = lib.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
  });
  st.client.auth.onAuthStateChange((/** @type {string} */ event, /** @type {any} */ session) => {
    // この中で supabase-js を待つと止まることがあるので、処理は後に回す
    window.setTimeout(() => onSession(event, session), 0);
  });
  window.addEventListener('online', () => schedule(0));
  window.addEventListener('offline', () => { if (st.user && !st.plan) setState('offline'); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedule(0, true); });
  window.addEventListener('focus', () => schedule(0, true));
  store.subscribe((reason) => {
    // ほかのタブで初めての同期の確認が済んだら、このタブの確認は要らない（両方のタブで選ぶと二重になる）
    if (reason === 'load' && st.plan && st.user && store.state.sync.userId === st.user.id) {
      st.plan = null;
      setState('syncing');
      schedule(0);
      return;
    }
    if (CHANGE_REASONS.has(reason) && store.state.outbox.length) schedule(SYNC_RULES.debounceMs);
  });
  // 端末にログインが残っていれば、開いた瞬間から「ログイン中」と出す。
  // supabase-js の確認（INITIAL_SESSION）は、オフラインだと通行証の取り替えを 30 秒ほど粘ってから来るので、それを待たない。
  // 確認が済むまでは同期しない（waitingAuth）。済んだら onSession が同期を始める
  const saved = savedUser();
  if (saved) {
    st.user = saved;
    st.waitingAuth = true;
    setState(navigator.onLine ? 'syncing' : 'offline');
  } else {
    setState('local');
  }

  if (link.kind === 'session') finishLinkLogin(link.accessToken, link.refreshToken, onLink);
  else if (link.kind === 'error') showLinkError(link.code, link.description, onLink);
}

/**
 * ログインのリンクをメールで送る。登録済みのアドレスだけ（アプリからは新しいユーザーを作らない）。
 * リンクを押すと、このアプリ（今開いているのと同じ URL）に戻ってくる
 * @param {string} email
 */
export async function sendLink(email) {
  if (!st.client) throw new Error('同期の準備ができていません');
  const { error } = await st.client.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: false, emailRedirectTo: appEntryUrl(location.href) },
  });
  if (error) throw new Error(authMessage(error));
  st.authError = null;
}

/**
 * メールアドレスとパスワードでログインする（メールを使わないので、メールの回数の上限に関係しない）
 * @param {string} email
 * @param {string} password
 */
export async function loginWithPassword(email, password) {
  if (!st.client) throw new Error('同期の準備ができていません');
  const { error } = await st.client.auth.signInWithPassword({ email, password });
  if (error) throw new Error(authMessage(error));
  st.authError = null;
}

/**
 * ログイン中に、パスワードを決める・変える。
 * Supabase は、パスワードを変えると、ほかの端末のログインを外すことがある（その端末ではパスワードでログインし直す）
 * @param {string} password
 */
export async function setPassword(password) {
  if (!st.client || !st.user || st.waitingAuth) throw new Error('ログインを確かめられていません。つながってから、もう一度ためしてください');
  const { error } = await st.client.auth.updateUser({ password });
  if (error) throw new Error(passwordMessage(error));
}

/**
 * 貼り付けられたログインのリンクでログインする（リンクを押してもこのアプリが開かない端末のため）
 * @param {string} text
 */
export async function loginWithPastedLink(text) {
  if (!st.client) throw new Error('同期の準備ができていません');
  const link = parseLoginLink(text);
  if (!link) {
    throw new Error('ログインのリンクとして読めませんでした。メールの「Log In」を長押し（パソコンでは右クリック）して「リンクをコピー」し、そのまま貼ってください');
  }
  const { error } = await st.client.auth.verifyOtp({ token_hash: link.tokenHash, type: link.type });
  if (error) throw new Error(authMessage(error));
  st.authError = null;
}

/**
 * リンクから戻ってきた値でログインする（値はサーバーで確かめてから使う）
 * @param {string} accessToken @param {string} refreshToken
 * @param {(r: { ok: boolean }) => void} [onLink]
 */
async function finishLinkLogin(accessToken, refreshToken, onLink) {
  try {
    const { error } = await st.client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
    if (error) throw error;
    st.authError = null;
    onLink?.({ ok: true });
  } catch (e) {
    st.authError = authMessage(/** @type {any} */ (e) ?? {});
    store.notifySync();
    onLink?.({ ok: false });
  }
}

/**
 * リンクが使えなかったとき（期限切れ・もう使ったリンクなど）。もうログインしていれば、何もしない
 * @param {string} code @param {string} description
 * @param {(r: { ok: boolean, already?: boolean }) => void} [onLink]
 */
async function showLinkError(code, description, onLink) {
  const { data } = await st.client.auth.getSession();
  if (data?.session) { onLink?.({ ok: true, already: true }); return; }
  st.authError = authMessage({ code, message: description });
  store.notifySync();
  onLink?.({ ok: false });
}

/** この端末だけログアウトする。端末のデータは残す（同じアカウントでログインし直したら、たまった変更を送る） */
export async function signOut() {
  window.clearTimeout(st.timer);
  window.clearTimeout(st.retryTimer);
  st.plan = null;
  if (st.client) await st.client.auth.signOut({ scope: 'local' });
  st.user = null;
  st.waitingAuth = false;
  st.forceRefresh = false;
  st.message = null;
  st.authError = null;
  setState('local');
}

/** 「いま同期する」 */
export async function syncNow() {
  window.clearTimeout(st.timer);
  if (st.waitingAuth) await recoverAuth();
  else if (st.user && !st.plan && store.state.sync.userId !== st.user.id) await start();
  else await runSync();
}

/**
 * 初めての同期の方法を決めて、同期を始める
 * @param {'merge'|'server'} mode  merge：両方を合わせる／server：サーバーのデータを使う（この端末のデータは消える）
 * @param {string[]} mergeLocalIds  同じ冊として合わせる端末の冊の id
 */
export async function finishFirstSync(mode, mergeLocalIds) {
  if (!st.user) return;
  const plan = st.plan;
  if (mode === 'server') {
    store.clearLocalData();
  } else {
    for (const localId of mergeLocalIds) {
      const pair = plan?.sameTitles.find((p) => p.localId === localId);
      const server = pair && plan?.serverBooks.find((b) => b.id === pair.serverId);
      if (server) store.adoptBookId(localId, server);
    }
    store.enqueueAllLocal();
  }
  store.setSyncMeta({ userId: st.user.id, cursors: { books: null, words: null, progress: null, quiz_stats: null }, lastSyncedAt: null });
  st.plan = null;
  // prepareFirstSync の中から呼ばれたときは、start() の最後で同期を始める
  if (!st.preparing) await runSync();
}

// ---------------------------------------------------------------- ログインの状態

/**
 * ログインの状態が変わったとき（supabase-js の知らせ、またはこのファイルの中から）
 * @param {string} event  INITIAL_SESSION / SIGNED_IN / TOKEN_REFRESHED / SIGNED_OUT など。NO_SESSION は「確かめたら通行証がなかった」
 * @param {any} session
 */
function onSession(event, session) {
  /** @type {{ id: string, email: string }|null} */
  let u = session?.user ? { id: String(session.user.id), email: String(session.user.email ?? '') } : null;
  // 通行証を取り替えられなかっただけ（オフラインで開いたときなど）なら、ログアウトにしない。
  // supabase-js は「ログインなし」と知らせてくるが、端末にはログインが残っている。本当のログアウトなら SIGNED_OUT が来て、保存も消える
  let waiting = false;
  if (!u && event !== 'SIGNED_OUT') {
    u = savedUser();
    waiting = !!u;
  }
  const wasWaiting = st.waitingAuth;
  const hadUser = !!st.user;
  const changed = u?.id !== st.user?.id;
  st.waitingAuth = waiting;
  st.user = u;
  if (u) st.authError = null;
  if (!u) {
    st.plan = null;
    st.forceRefresh = false;
    if (changed) st.message = null;
    // ログアウトを押していないのに外れた（ほかのタブでログアウトした・ログインが無効になった）
    if (hadUser) st.authError = 'ログインが外れました。同期するには、もう一度ログインしてください';
    setState('local');
    return;
  }
  if (waiting) {
    window.clearTimeout(st.timer);
    if (navigator.onLine) {
      st.message = 'ログインの確認ができませんでした。少し待つと、自動でやり直します（ログアウトはしなくて大丈夫です）';
      setState('paused');
      retryLater();
    } else {
      st.message = null;
      setState('offline');
    }
    return;
  }
  // 通行証の更新などで同じ人の通知が来たときは、何もしない（画面に戻ったときの同期は別に動く）。
  // ただし、通行証の取り替えを待っていたなら、ここから同期を始める
  if (!changed && !wasWaiting && event !== 'INITIAL_SESSION') return;
  st.message = null;
  start();
}

/** 端末に保存されているログインのユーザー（なければ null） */
function savedUser() {
  try {
    return storedSessionUser(localStorage.getItem(authStorageKey(SUPABASE_URL)));
  } catch {
    return null;
  }
}

/** 通行証の取り替えを待っているとき：もう一度ためす。うまくいけば同期を始める */
async function recoverAuth() {
  if (!st.waitingAuth || st.recovering) return;
  if (!navigator.onLine) { setState('offline'); return; }
  st.recovering = true;
  try {
    // getSession は、期限が切れていればここで取り替える。サーバーに断られたあと（401）は、期限に関係なく取り替える
    const r = st.forceRefresh ? await st.client.auth.refreshSession() : await st.client.auth.getSession();
    const session = r?.data?.session ?? null;
    if (session) {
      st.forceRefresh = false;
      onSession('TOKEN_REFRESHED', session);
    } else if (!savedUser()) {
      onSession('SIGNED_OUT', null); // 保存されたログインも消えていた（ログインが無効になった）
    } else {
      retryLater();
    }
  } catch {
    retryLater();
  } finally {
    st.recovering = false;
  }
}

/**
 * 少し待って、もう一度ためす（その前に画面に戻ったり、つながったりしたら、そのときにもためす）
 * @param {number} [ms]
 */
function retryLater(ms = st.waitingAuth ? AUTH_RETRY_MS : RETRY_MS) {
  window.clearTimeout(st.retryTimer);
  st.retryTimer = window.setTimeout(() => schedule(0), ms);
}

async function start() {
  if (!st.user) return;
  if (store.state.sync.userId === st.user.id) { schedule(0); return; }
  // この端末で、このアカウントの同期は初めて
  if (st.preparing) return;
  st.preparing = true;
  try {
    await prepareFirstSync();
  } catch (e) {
    fail(e);
  } finally {
    st.preparing = false;
  }
  if (ready()) schedule(0);
}

/** 端末とサーバーのデータの量を比べて、両方にあれば選んでもらう。片方だけなら、聞かずに始める */
async function prepareFirstSync() {
  if (!navigator.onLine) { setState('offline'); return; }
  setState('syncing');
  const books = await st.client.from('books').select('id,title,accent,sort_order').is('deleted_at', null);
  if (books.error) throw new SyncFailure(books.error, books.status);
  const serverBooks = /** @type {FirstSyncPlan['serverBooks']} */ (books.data ?? []);
  const local = store.localSummary();
  if (!serverBooks.length || !local.books) {
    await finishFirstSync(local.books ? 'merge' : 'server', []);
    return;
  }
  const words = await st.client.from('words').select('word_key', { count: 'exact', head: true }).is('deleted_at', null);
  if (words.error) throw new SyncFailure(words.error, words.status);
  st.plan = {
    local,
    server: { books: serverBooks.length, words: words.count ?? 0 },
    sameTitles: sameTitlePairs(store.state.books, serverBooks),
    serverBooks,
  };
  st.message = null;
  setState('setup');
}

// ---------------------------------------------------------------- 同期の実行

/**
 * 同期を予約する
 * @param {number} ms
 * @param {boolean} [onlyIfStale]  前の同期から少ししかたっていなければ、しない
 */
function schedule(ms, onlyIfStale = false) {
  if (!st.client || !st.user || st.plan || st.preparing) return;
  if (onlyIfStale && Date.now() - st.lastRun < REFRESH_AFTER_MS) return;
  window.clearTimeout(st.timer);
  st.timer = window.setTimeout(() => {
    // 通行証の取り替えを待っているなら、まずそれをためす
    if (st.waitingAuth) recoverAuth();
    // 初めての同期の確認がまだ（前にためして失敗した）なら、そこからやり直す
    else if (st.user && store.state.sync.userId !== st.user.id) start();
    else runSync();
  }, ms);
}

/** ログインしていて、初めての同期の確認も済んでいるか */
function ready() {
  return !!(st.client && st.user && !st.waitingAuth && !st.plan && !st.preparing && store.state.sync.userId === st.user.id);
}

async function runSync() {
  if (!ready()) return;
  if (!navigator.onLine) { setState('offline'); return; }
  if (st.running) { st.again = true; return; }
  st.running = true;
  st.lastRun = Date.now();
  window.clearTimeout(st.retryTimer);
  const slow = window.setTimeout(() => setState('syncing'), SHOW_SYNCING_AFTER_MS);
  try {
    // 通行証を取り替えられないまま送ると、ログインなし（anon）として扱われて弾かれる。先に確かめる
    const { data: auth } = await st.client.auth.getSession();
    if (!auth?.session) {
      window.clearTimeout(slow);
      onSession('NO_SESSION', null);
      return;
    }
    let dropped = 0;
    await withLock(async () => {
      await pullAll();
      dropped = await pushAll();
    });
    store.setSyncMeta({ lastSyncedAt: new Date().toISOString() });
    st.message = dropped
      ? `送れなかった変更が ${dropped} 件ありました（長すぎる・形が合わないなど）。この端末には残っています`
      : null;
    setState('synced');
  } catch (e) {
    fail(e);
  } finally {
    window.clearTimeout(slow);
    st.running = false;
    if (st.again) { st.again = false; schedule(0); }
  }
}

/** 同期を同時に 2 つ動かさない（タブを 2 つ開いているとき） @param {() => Promise<void>} fn */
async function withLock(fn) {
  const locks = navigator.locks;
  if (!locks) return fn();
  await locks.request('wc-sync', fn);
}

// ---------------------------------------------------------------- 取得（pull）

async function pullAll() {
  for (const table of PUSH_ORDER) await pullTable(table);
}

/**
 * 1 つの表の差分を受け取る。
 * 「updated_at が since 以降」を updated_at の順に 1,000 行ずつ取る。
 * 次のページは最後の行と同じ時刻から取り直して、もう受け取った行は飛ばす（行の数がずれても取りこぼさない）
 * @param {TableName} table
 */
async function pullTable(table) {
  const t = TABLES[table];
  const cursor = store.state.sync.cursors[table];
  /** @type {string|null} */
  let since = cursor ? new Date(Date.parse(cursor) - SYNC_RULES.pullOverlapMs).toISOString() : null;
  let max = cursor;
  /** @type {Set<string>} since と同じ時刻で、もう受け取った行 */
  let seen = new Set();
  for (let page = 0; page < 10_000; page++) {
    let q = st.client.from(table).select(t.cols);
    if (since) q = q.gte('updated_at', since);
    q = q.order('updated_at', { ascending: true });
    for (const k of t.pk) q = q.order(k, { ascending: true });
    const { data, error, status } = await q.limit(SYNC_RULES.pullPage);
    if (error) throw new SyncFailure(error, status);
    const rows = /** @type {RemoteRow[]} */ (data ?? []);
    const fresh = rows.filter((r) => !(r.updated_at === since && seen.has(remotePk(table, r))));
    store.applyRemote(table, fresh);
    const last = rows[rows.length - 1];
    if (last && (!max || Date.parse(last.updated_at) >= Date.parse(max))) max = last.updated_at;
    if (rows.length < SYNC_RULES.pullPage) break;
    if (!fresh.length) {
      // 同じ時刻の行が 1,000 行を超えている（送るのは 500 行ずつなので、起きないはず）
      console.warn(`同期：${table} で同じ時刻の行が多すぎて、続きを取れませんでした`);
      break;
    }
    if (last.updated_at !== since) seen = new Set();
    for (const r of rows) if (r.updated_at === last.updated_at) seen.add(remotePk(table, r));
    since = last.updated_at;
  }
  if (max !== cursor) {
    store.setSyncMeta({ cursors: { ...store.state.sync.cursors, [table]: max } });
  }
}

// ---------------------------------------------------------------- 送信（push）

/** @returns {Promise<number>} 送れずに捨てた行の数 */
async function pushAll() {
  const snapshot = store.state.outbox.slice();
  if (!snapshot.length) return 0;
  const build = rowBuilder(store.state);
  let dropped = 0;
  for (const table of PUSH_ORDER) {
    const entries = snapshot.filter((e) => e.table === table);
    if (!entries.length) continue;
    /** @type {{ e: OutboxEntry, row: Record<string, unknown> }[]} */
    const ups = [];
    /** @type {OutboxEntry[]} */
    const dels = [];
    /** @type {OutboxEntry[]} */
    const gone = [];
    for (const e of entries) {
      if (e.op === 'delete') { dels.push(e); continue; }
      const row = build(e);
      if (row) ups.push({ e, row }); else gone.push(e);
    }
    store.ackOutbox(gone); // 端末にもうない行（冊ごと消したなど）は送らない
    for (const part of chunk(ups, SYNC_RULES.pushBatch)) dropped += await upsertPart(table, part);
    dropped += await deleteEntries(table, dels);
  }
  return dropped;
}

/**
 * まとめて upsert する。行のせいで失敗したら 1 行ずつ送り直して、悪い行だけ捨てる
 * @param {TableName} table
 * @param {{ e: OutboxEntry, row: Record<string, unknown> }[]} part
 * @returns {Promise<number>} 捨てた行の数
 */
async function upsertPart(table, part) {
  const onConflict = TABLES[table].pk.join(',');
  const r = await st.client.from(table).upsert(part.map((p) => p.row), { onConflict });
  if (!r.error) { store.ackOutbox(part.map((p) => p.e)); return 0; }
  if (!isRowError(r.error)) throw new SyncFailure(r.error, r.status);
  let dropped = 0;
  for (const p of part) {
    const one = await st.client.from(table).upsert([p.row], { onConflict });
    if (one.error && !isRowError(one.error)) throw new SyncFailure(one.error, one.status);
    if (one.error) {
      console.warn('同期：送れなかった行', table, p.e.pk, one.error);
      dropped++;
    }
    store.ackOutbox([p.e]);
  }
  return dropped;
}

/**
 * 消したことを送る（サーバーの soft_delete() で deleted_at を入れる）。冊ごとに 500 件ずつ
 * @param {TableName} table
 * @param {OutboxEntry[]} dels
 * @returns {Promise<number>} 捨てた件数
 */
async function deleteEntries(table, dels) {
  if (!dels.length) return 0;
  /** @type {Map<string, OutboxEntry[]>} */
  const byBook = new Map();
  for (const e of dels) {
    const bookId = table === 'books' ? e.pk : splitPk(e.pk)[0];
    const list = byBook.get(bookId);
    if (list) list.push(e); else byBook.set(bookId, [e]);
  }
  let dropped = 0;
  for (const [bookId, list] of byBook) {
    for (const part of chunk(list, SYNC_RULES.pushBatch)) {
      const keys = table === 'books' ? null : part.map((e) => splitPk(e.pk)[1]);
      const r = await st.client.rpc('soft_delete', { p_table: table, p_book_id: bookId, p_keys: keys });
      if (r.error && !isRowError(r.error)) throw new SyncFailure(r.error, r.status);
      if (r.error) {
        console.warn('同期：消したことを送れなかった', table, bookId, r.error);
        dropped += part.length;
      }
      store.ackOutbox(part);
    }
  }
  return dropped;
}

// ---------------------------------------------------------------- 状態とエラー

/** @param {SyncUiState} s */
function setState(s) {
  st.state = s;
  store.notifySync();
}

/** @param {unknown} e */
function fail(e) {
  console.warn('同期できませんでした', e);
  if (!navigator.onLine) { setState('offline'); return; }
  const f = e instanceof SyncFailure ? e : null;
  const status = f?.status ?? 0;
  const code = f?.code ?? '';
  if (status === 0 || status >= 500) {
    st.message = 'サーバーにつながりません。Supabase のプロジェクトが休止しているかもしれません（Supabase の管理画面から再開できます）';
    setState('paused');
  } else if (code === '42P01' || code === 'PGRST205' || code === 'PGRST202' || status === 404) {
    st.message = 'サーバーに表がありません。schema.sql を Supabase の SQL Editor で実行してください';
    setState('error');
  } else if (status === 401 || code === 'PGRST301' || code === 'PGRST303') {
    // 通行証を断られた。ログアウトはさせず、通行証を取り替えてやり直す（ログインし直すにはメールが要るので）
    st.waitingAuth = true;
    st.forceRefresh = true;
    st.message = 'ログインの確認ができませんでした。少し待つと、自動でやり直します（ログアウトはしなくて大丈夫です）';
    setState('paused');
  } else if (code === '42501') {
    st.message = 'サーバーの権限の設定が合っていません。schema.sql の最後の grant まで実行したか確かめてください';
    setState('error');
  } else {
    st.message = `同期できませんでした（${e instanceof Error ? e.message : String(e)}）`;
    setState('error');
  }
  // 少し待って、もう一度ためす（その前に画面に戻ったり、変更したりしたら、そのときにも同期する）
  retryLater();
}

/**
 * パスワードを決めるときのエラーを、何をすればいいか分かる文にする
 * @param {{ message?: string, code?: string, status?: number }} error
 */
function passwordMessage(error) {
  const code = String(error.code ?? '');
  const msg = String(error.message ?? '');
  if (code === 'same_password') return '今と同じパスワードです。別のものにしてください';
  if (code === 'weak_password') return 'パスワードが弱すぎます。もっと長くするか、文字の種類（大文字・数字・記号など）を増やしてください';
  if (code.startsWith('reauthentication')) {
    return 'Supabase の設定で、パスワードを変える前の再確認が必要になっています。管理画面の Authentication → Sign In / Providers → Email の「Secure password change」をオフにしてから、もう一度ためしてください';
  }
  if (Number(error.status) === 401 || code === 'session_not_found' || code === 'bad_jwt') {
    return 'ログインを確かめられませんでした。少し待ってから、もう一度ためしてください';
  }
  if (!navigator.onLine) return 'オフラインです。つながってから、もう一度ためしてください';
  return `パスワードを保存できませんでした（${msg || code || error.status}）`;
}

/**
 * ログインのエラーを、何をすればいいか分かる文にする
 * @param {{ message?: string, code?: string, status?: number }} error
 */
function authMessage(error) {
  const code = String(error.code ?? '');
  const msg = String(error.message ?? '');
  const status = Number(error.status ?? 0);
  if (code === 'email_address_not_authorized') {
    return 'このアドレスにはメールを送れません。Supabase 標準のメール送信は、Supabase のアカウントと同じメールアドレスにしか送れません';
  }
  if (code === 'otp_disabled' || code === 'signup_disabled' || code === 'user_not_found' || /signups not allowed/i.test(msg)) {
    return 'このメールアドレスは登録されていません。Supabase の管理画面（Authentication → Users）で登録したアドレスを入れてください';
  }
  if (code === 'otp_expired' || code === 'access_denied' || /expired|invalid/i.test(msg) && /token|otp|link/i.test(msg)) {
    return 'このリンクは使えません（期限の 1 時間が過ぎたか、もう使ったリンクです）。もう一度リンクを送ってください';
  }
  if (status === 429 || code.startsWith('over_')) return rateLimitMessage(code, msg);
  if (code === 'email_address_invalid' || code === 'validation_failed') {
    return 'メールアドレスの形が正しくありません';
  }
  if (code === 'incomplete') return 'ログインのリンクの値が足りませんでした。もう一度リンクを送ってください';
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) {
    return 'メールアドレスかパスワードが違います。パスワードをまだ決めていない・忘れたときは、メールのリンクでログインしてください';
  }
  if (!navigator.onLine) return 'オフラインです。つながってから、もう一度ためしてください';
  if (status === 0 || /fetch/i.test(msg)) return 'サーバーにつながりません。Supabase のプロジェクトが休止していないか確かめてください';
  return `うまくいきませんでした（${msg || code || status}）`;
}
