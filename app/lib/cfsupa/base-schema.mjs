// ログインの登録・ログインの鍵・回数制限・変更の記録（Realtime の代わり）の表
export const BASE_SCHEMA = `
create table if not exists auth_users (id text primary key, email text unique, password_hash text, email_confirmed_at text, created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at text, last_sign_in_at text, provider text default 'email', google_sub text unique, user_metadata text default '{}', app_metadata text default '{}', banned integer not null default 0);
create table if not exists auth_tokens (token_hash text primary key, user_id text, email text, kind text not null, expires_at text not null, used integer not null default 0, created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
create index if not exists auth_tokens_user on auth_tokens(user_id, kind);
create table if not exists auth_attempts (k text not null, at integer not null);
create index if not exists auth_attempts_k on auth_attempts(k, at);
create table if not exists auth_mfa (id text primary key, user_id text not null, friendly_name text, factor_type text not null default 'totp', status text not null default 'unverified', secret text not null, created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), last_used integer);
create index if not exists auth_mfa_user on auth_mfa(user_id);
create table if not exists _broadcast (id integer primary key autoincrement, topic text not null, event text not null, payload text not null, sender text, ip text, at integer not null);
create index if not exists _broadcast_at on _broadcast(at);
create table if not exists _changes (id integer primary key autoincrement, tbl text not null, op text not null, row text not null, old text, at integer not null);
create index if not exists _changes_tbl on _changes(tbl, id);
`;
