// @ts-check
// メールのログインリンクまわりの、副作用のない関数（テストあり）。使うのは sync.js
//
// ログインの流れ（Supabase 標準のメール送信をそのまま使う。メールの文面は変えない）
//   1. アプリが signInWithOtp でリンクを送る（戻り先 = このアプリの URL）
//   2. メールの「Log In」を押す → Supabase の /auth/v1/verify を通って、アプリに戻ってくる
//      うまくいったとき：URL の # の後ろに access_token と refresh_token が付く
//      だめだったとき　：# の後ろ（または ? の後ろ）に error・error_code・error_description が付く
//   3. リンクを押してもこのアプリが開かない端末（iPhone のホーム画面のアプリなど）では、
//      リンクをコピーして貼ってもらう → リンクの token（token_hash）で verifyOtp する

/** @typedef {'magiclink'|'signup'|'invite'|'email'} LinkType */

/** @type {readonly string[]} */
const LINK_TYPES = ['magiclink', 'signup', 'invite', 'email'];
const ERROR_KEYS = ['error', 'error_code', 'error_description'];
const VERIFY_PATH = '/auth/v1/verify';

/**
 * @typedef {{ kind: 'none' }
 *   | { kind: 'session', accessToken: string, refreshToken: string }
 *   | { kind: 'error', code: string, description: string }} AuthRedirect
 */

/**
 * ログインのリンクから戻ってきたときの URL を読む。
 * cleanUrl は、ログインの値を取り除いた URL（履歴を書き換えるのに使う）。取り除くものがなければ null
 * @param {string} href
 * @returns {{ result: AuthRedirect, cleanUrl: string|null }}
 */
export function readAuthRedirect(href) {
  const url = new URL(href);
  const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
  const query = url.searchParams;
  const inHash = hash.has('access_token') || hash.has('error_code') || hash.has('error_description');
  const inQuery = query.has('error_code') || query.has('error_description');
  if (!inHash && !inQuery) return { result: { kind: 'none' }, cleanUrl: null };

  /** @param {string} k */
  const get = (k) => (inHash ? hash.get(k) : null) ?? (inQuery ? query.get(k) : null) ?? '';
  const code = get('error_code') || get('error');
  const description = get('error_description');
  const accessToken = get('access_token');
  const refreshToken = get('refresh_token');

  if (inHash) url.hash = '';
  if (inQuery) for (const k of ERROR_KEYS) url.searchParams.delete(k);
  const cleanUrl = url.pathname + url.search + url.hash;

  if (code || description) return { result: { kind: 'error', code: code || 'unknown', description }, cleanUrl };
  if (accessToken && refreshToken) return { result: { kind: 'session', accessToken, refreshToken }, cleanUrl };
  return { result: { kind: 'error', code: 'incomplete', description: '' }, cleanUrl };
}

/**
 * 貼り付けられたログインのリンクから、確かめるための値を取り出す。
 * メールのリンクは https://<プロジェクト>.supabase.co/auth/v1/verify?token=…&type=magiclink&redirect_to=… の形で、
 * token は token_hash（ログインを確かめるための値。使えるのは 1 回だけ）
 * @param {string} text
 * @returns {{ tokenHash: string, type: LinkType }|null}  読めなければ null
 */
export function parseLoginLink(text) {
  const m = String(text ?? '').match(/https?:\/\/[^\s<>"'「」]+/);
  if (!m) return null;
  /** @type {URL} */
  let url;
  try { url = new URL(m[0]); } catch { return null; }
  // 転送用のリンク（https://www.google.com/url?q=元のリンク など）なら、中のリンクを見る
  for (let i = 0; i < 3 && !url.pathname.endsWith(VERIFY_PATH); i++) {
    const inner = url.searchParams.get('q') ?? url.searchParams.get('url');
    if (!inner) return null;
    try { url = new URL(inner); } catch { return null; }
  }
  if (!url.pathname.endsWith(VERIFY_PATH)) return null;
  const tokenHash = url.searchParams.get('token') ?? '';
  const type = url.searchParams.get('type') ?? 'magiclink';
  if (!/^[0-9A-Za-z_-]{10,}$/.test(tokenHash) || !LINK_TYPES.includes(type)) return null;
  return { tokenHash, type: /** @type {LinkType} */ (type) };
}

/**
 * 回数の制限に当たったとき（429・over_…）の説明。Supabase の返す文から、待つ時間が分かればそれを出す
 *   「For security purposes, you can only request this after 37 seconds.」… 同じアドレスに続けて送った（1 通ごとに少しあける）
 *   「… only request this once every 60 seconds」… 同じ（古い書き方）
 *   「email rate limit exceeded」… プロジェクト全体で、1 時間に送れるメールの数を超えた
 * @param {string} code @param {string} message
 */
export function rateLimitMessage(code, message) {
  const after = message.match(/after (\d+) seconds?/i);
  if (after) return `続けては送れません。あと ${after[1]} 秒待ってから、もう一度ためしてください`;
  const every = message.match(/every (\d+) seconds?/i);
  if (every) return `続けては送れません（${every[1]} 秒に 1 回まで）。少し待ってから、もう一度ためしてください`;
  if (code === 'over_email_send_rate_limit' || /email rate limit/i.test(message)) {
    return 'メールを送れる数を超えました。Supabase 標準のメールは 1 時間に数通までです。1 時間ほど待ってから、もう一度ためしてください（もうログインしている端末は、そのまま使えます）';
  }
  return '回数が多すぎます。しばらく待ってから、もう一度ためしてください';
}

/** パスワードの最短の長さ（Supabase の初期設定は 6 文字。自分のデータを守るので長めにする） */
export const PASSWORD_MIN = 10;

/**
 * 新しいパスワードを確かめる。問題があれば、その説明を返す（なければ null）
 * Supabase（bcrypt）は 72 バイトより後ろを使わないので、それより長いものは止める
 * @param {string} password @param {string} confirm  確認のためにもう一度入れたもの
 * @returns {string|null}
 */
export function checkNewPassword(password, confirm) {
  if ([...password].length < PASSWORD_MIN) return `パスワードは ${PASSWORD_MIN} 文字以上にしてください`;
  if (new TextEncoder().encode(password).length > 72) return 'パスワードが長すぎます（72 バイトまで。英数字なら 72 文字、日本語なら 24 文字ほど）';
  if (/^\s|\s$/.test(password)) return 'パスワードの最初と最後に空白は使えません';
  if (password !== confirm) return '確認のパスワードが合っていません';
  return null;
}

/**
 * supabase-js がログインを保存する場所の名前（初期設定：sb-<プロジェクトの ID>-auth-token）
 * @param {string} supabaseUrl
 */
export function authStorageKey(supabaseUrl) {
  return `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`;
}

/**
 * 端末に保存されているログイン（supabase-js が書いた JSON）から、ユーザーを読む。
 * オフラインで開いて通行証（access token）を取り替えられなかったとき、supabase-js は「ログインなし」と知らせてくるが、
 * 保存されたログインは残っている。本当のログアウトと見分けるために使う
 * @param {string|null} json
 * @returns {{ id: string, email: string }|null}
 */
export function storedSessionUser(json) {
  if (!json) return null;
  try {
    const s = JSON.parse(json);
    const id = s?.user?.id;
    if (!s?.refresh_token || typeof id !== 'string' || !id) return null;
    return { id, email: String(s.user.email ?? '') };
  } catch {
    return null;
  }
}

/**
 * リンクを送るときの戻り先（このアプリの入り口の URL。? や # の後ろは付けない）
 * @param {string} href  今のページの URL
 */
export function appEntryUrl(href) {
  return new URL('./', href).href;
}
