// @ts-check
// Supabase の接続先。
// ここに書くのは「公開してよい鍵」（publishable キー。アプリに入れて使う前提の鍵）だけ。
// データは RLS（ログインした本人の行しか読み書きできない決まり）で守っている。
// secret キー（service_role キー）や、データベースのパスワードは、絶対にここに書かない。

export const SUPABASE_URL = 'https://qhbujekqjbarpmvjinyp.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_s24j1VHLL7nd4lksflmoKQ_K15Dz-KP';
