// cfsupa（サーバー側）：Supabase の代わりを Cloudflare（D1・R2・Workers）だけで動かす部品。
// 画面は今までの supabase-js と同じ書き方のまま（client.mjs）。権限（RLS の代わり）は各アプリの rules で決める。
// 使い方：const supa = createSupa({ tables, rpc, buckets, functions, auth }); worker の fetch で
//   if (url.pathname.startsWith('/api/sb/')) return supa.handle(request, env, ctx);
// サーバーのプログラムから管理者として使うとき：supa.admin(env) が supabase-js と同じ形のものを返す。
import bcrypt from 'bcryptjs';
import { makeBuilder } from './builder.mjs';
export { makeBuilder };

const enc = new TextEncoder();
const NOW = () => new Date().toISOString();
const ID_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const randToken = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => b64u(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const EMAIL_RE = /^[^\s@]{1,100}@[^\s@]{1,100}\.[^\s@]{1,50}$/;

export class SupaError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || String(status); }
}
const deny = (m = '権限がありません') => { throw new SupaError(403, m, '42501'); };

/* ---------------- 署名（JWT HS256・URLの署名） ---------------- */
async function hmacKey(secret) {
  if (!secret || secret.length < 32) throw new SupaError(500, 'AUTH_SECRET が設定されていません');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function sign(secret, data) { return b64u(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data))); }
async function verifySig(secret, data, sig) {
  try { return await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64u(sig), enc.encode(data)); } catch { return false; }
}
export async function signJwt(secret, payload) {
  const h = b64u(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const p = b64u(enc.encode(JSON.stringify(payload)));
  return `${h}.${p}.${await sign(secret, h + '.' + p)}`;
}
export async function verifyJwt(secret, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  if (!(await verifySig(secret, parts[0] + '.' + parts[1], parts[2]))) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(fromB64u(parts[1])));
    if (!p.exp || p.exp * 1000 < Date.now()) return null;
    return p;
  } catch { return null; }
}

/* ---------------- パスワード ---------------- */
// 新しいパスワードは PBKDF2（Workers の標準機能・回数は上限の10万回）。Supabase から移した bcrypt もそのまま確かめられる。
export async function hashPassword(pw) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return `pbkdf2$100000$${b64u(salt)}$${b64u(bits)}`;
}
export async function checkPassword(pw, stored) {
  if (!stored || !pw) return false;
  if (/^\$2[aby]\$/.test(stored)) return bcrypt.compare(pw, stored);
  const m = /^pbkdf2\$(\d+)\$([^$]+)\$([^$]+)$/.exec(stored);
  if (!m) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = b64u(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromB64u(m[2]), iterations: +m[1] }, key, 256));
  return bits.length === m[3].length && crypto.subtle.timingSafeEqual
    ? crypto.subtle.timingSafeEqual(enc.encode(bits), enc.encode(m[3])) : bits === m[3];
}

/* ---------------- 認証アプリの6桁（TOTP・RFC 6238） ---------------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(bytes) { let bits = 0, v = 0, out = ''; for (const b of bytes) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) out += B32[(v << (5 - bits)) & 31]; return out; }
function unbase32(s) { const clean = String(s).toUpperCase().replace(/=+$/, '').replace(/\s/g, ''); let bits = 0, v = 0; const out = []; for (const c of clean) { const i = B32.indexOf(c); if (i < 0) continue; v = (v << 5) | i; bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return new Uint8Array(out); }
export async function totpCode(secret, step) {
  const key = await crypto.subtle.importKey('raw', unbase32(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new ArrayBuffer(8); new DataView(msg).setUint32(4, step); new DataView(msg).setUint32(0, Math.floor(step / 2 ** 32));
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
}
// 前後30秒までずれを許す。同じ番号の使い回し（last 以下の時刻）は断る
async function totpCheck(secret, code, last) {
  if (!/^\d{6}$/.test(code)) return 0;
  const now = Math.floor(Date.now() / 30000);
  for (const s of [now, now - 1, now + 1]) if (s > last && await totpCode(secret, s) === code) return s;
  return 0;
}

/* ---------------- 署名の鍵 ---------------- */
// シークレット AUTH_SECRET があればそれを使う。無ければ最初の1回だけ D1 に強い乱数を作って使い回す（外からは読めない）
let secretCache = null;
async function withSecret(env, dbBinding) {
  if (env.AUTH_SECRET) return env;
  if (!secretCache) {
    const db = env[dbBinding || 'DB'];
    await db.prepare('create table if not exists _kv (k text primary key, v text)').run();
    await db.prepare('insert or ignore into _kv (k, v) values (?, ?)').bind('auth_secret', randToken(48)).run();
    secretCache = (await db.prepare("select v from _kv where k='auth_secret'").first()).v;
  }
  const e = Object.create(env); Object.defineProperty(e, 'AUTH_SECRET', { value: secretCache }); return e;
}

/* ---------------- 表の土台（auth と変更の記録） ---------------- */
import { BASE_SCHEMA } from './base-schema.mjs';
export { BASE_SCHEMA };

/* ---------------- 表の作業（PostgREST の代わり） ---------------- */
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like', ilike: 'like' };

export function createSupa(cfg) {
  const tables = cfg.tables || {};
  const colCache = new Map();

  async function columns(db, t) {
    if (colCache.has(t)) return colCache.get(t);
    const r = await db.prepare(`pragma table_info(${t})`).all();
    const cols = new Set((r.results || []).map(x => x.name));
    if (!cols.size) throw new SupaError(404, `表 ${t} がありません`, '42P01');
    colCache.set(t, cols); return cols;
  }
  const tdef = (t) => {
    if (!ID_RE.test(t) || !tables[t]) throw new SupaError(404, `表 ${t} は使えません`, '42P01');
    return tables[t];
  };
  const pkOf = (d) => [].concat(d.pk || 'id');

  // 値の変換（JSON の列は文字に、真偽は 1/0 に）
  function toDb(d, row) {
    const o = {};
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined) continue;
      if ((d.json || []).includes(k)) o[k] = v === null ? null : JSON.stringify(v);
      else if ((d.bool || []).includes(k)) o[k] = v === null ? null : (v === true || v === 'true' || v === 1) ? 1 : 0;
      else if (v !== null && typeof v === 'object') o[k] = JSON.stringify(v);
      else o[k] = v;
    }
    return o;
  }
  function fromDb(d, row) {
    if (!row) return row;
    for (const k of d.json || []) if (typeof row[k] === 'string') { try { row[k] = JSON.parse(row[k]); } catch { } }
    for (const k of d.bool || []) if (row[k] !== null && row[k] !== undefined) row[k] = !!row[k];
    return row;
  }
  function fval(d, col, v) {
    if ((d.bool || []).includes(col)) return v === true || v === 'true' || v === 1 ? 1 : 0;
    if (v !== null && typeof v === 'object') return JSON.stringify(v);
    return v;
  }

  function whereSql(d, cols, filters) {
    const parts = [], params = [];
    for (const f of filters || []) {
      let [col, op, val, neg] = f;
      if (!cols.has(col)) throw new SupaError(400, `列 ${col} はありません`, '42703');
      let s;
      if (op === 'in') {
        const arr = Array.isArray(val) ? val : [];
        if (arr.length > 500) throw new SupaError(400, 'in が多すぎます');
        s = arr.length ? `${col} in (${arr.map(() => '?').join(',')})` : '0';
        params.push(...arr.map(v => fval(d, col, v)));
      } else if (op === 'is') {
        s = val === null || val === 'null' ? `${col} is null` : `${col} = ?`;
        if (!(val === null || val === 'null')) params.push(fval(d, col, val));
      } else if (op === 'ilike') { s = `lower(${col}) like lower(?)`; params.push(String(val).replace(/\*/g, '%')); }
      else if (op === 'like') { s = `${col} like ?`; params.push(String(val).replace(/\*/g, '%')); }
      else if (OPS[op]) { s = `${col} ${OPS[op]} ?`; params.push(fval(d, col, val)); }
      else throw new SupaError(400, `条件 ${op} は使えません`);
      parts.push(neg ? `not (${s})` : s);
    }
    return { parts, params };
  }

  // 権限：rules.select(ctx) が返す { where, params } を足す（true＝全部／false＝何も見せない）
  async function ruleWhere(ctx, d, kind = 'select') {
    if (ctx.admin) return { sql: '1', params: [] };
    const r = d.rules && d.rules[kind] !== undefined ? d.rules[kind] : (kind === 'select' ? false : undefined);
    const v = typeof r === 'function' ? await r(ctx) : r;
    if (v === true) return { sql: '1', params: [] };
    if (!v) return { sql: '0', params: [] };
    return { sql: v.where, params: v.params || [] };
  }

  async function selectRows(ctx, t, q, opts = {}) {
    const d = tdef(t), db = ctx.db, cols = await columns(db, t);
    const w = whereSql(d, cols, q.filters);
    const rw = await ruleWhere(ctx, d, opts.rule || 'select');
    const where = [...w.parts, `(${rw.sql})`].join(' and ');
    const params = [...w.params, ...rw.params];
    let list = '*';
    if (q.columns && q.columns.trim() !== '*') {
      const cs = q.columns.split(',').map(s => s.trim()).filter(Boolean);
      for (const c of cs) if (c !== '*' && !cols.has(c)) throw new SupaError(400, `列 ${c} はありません`, '42703');
      list = cs.join(',');
    }
    if (q.head) {
      const r = await db.prepare(`select count(*) n from ${t} where ${where}`).bind(...params).first();
      return { rows: null, count: r.n };
    }
    let sql = `select ${list} from ${t} where ${where}`;
    if (q.order && q.order.length) {
      sql += ' order by ' + q.order.map(o => {
        if (!cols.has(o.col)) throw new SupaError(400, `列 ${o.col} はありません`, '42703');
        return `${o.col} is null ${o.nullsFirst ? 'desc' : 'asc'}, ${o.col} ${o.asc === false ? 'desc' : 'asc'}`;
      }).join(',');
    }
    const lim = Math.min(Number.isFinite(q.limit) ? q.limit : (opts.max || 1000), opts.max || 5000);
    sql += ` limit ${Math.max(0, lim | 0)}`;
    if (q.offset) sql += ` offset ${Math.max(0, q.offset | 0)}`;
    const r = await db.prepare(sql).bind(...params).all();
    const rows = (r.results || []).map(x => fromDb(d, x));
    let count;
    if (q.count) count = (await db.prepare(`select count(*) n from ${t} where ${where}`).bind(...params).first()).n;
    return { rows, count };
  }

  async function logChange(ctx, t, op, row, old) {
    const d = tables[t];
    if (!d || !d.realtime) return;
    await ctx.db.prepare('insert into _changes (tbl, op, row, old, at) values (?,?,?,?,?)')
      .bind(t, op, JSON.stringify(row), old ? JSON.stringify(old) : null, Date.now()).run();
  }

  async function insertRow(ctx, t, d, cols, row) {
    row = { ...(d.defaults ? await d.defaults(ctx) : {}), ...row };
    for (const k of pkOf(d)) if (row[k] === undefined && d.uuid !== false && k === 'id' && !d.autoId) row[k] = crypto.randomUUID();
    if (!ctx.admin) {
      const fn = d.rules && d.rules.insert;
      if (!fn) deny();
      const out = await fn(ctx, row);
      if (out === false) deny();
      if (out && typeof out === 'object') row = out;
    }
    if (d.beforeInsert) row = (await d.beforeInsert(ctx, row)) || row;
    const o = toDb(d, row);
    for (const k of Object.keys(o)) if (!cols.has(k)) throw new SupaError(400, `列 ${k} はありません`, 'PGRST204');
    const ks = Object.keys(o);
    const r = await ctx.db.prepare(`insert into ${t} (${ks.join(',')}) values (${ks.map(() => '?').join(',')}) returning *`)
      .bind(...ks.map(k => o[k])).first();
    const res = fromDb(d, r);
    await logChange(ctx, t, 'INSERT', res);
    if (d.afterInsert) await d.afterInsert(ctx, res);
    return res;
  }

  async function updateRow(ctx, t, d, cols, old, patch) {
    let p = { ...patch };
    if (!ctx.admin) {
      const fn = d.rules && d.rules.update;
      if (!fn) deny();
      const out = await fn(ctx, old, p);
      if (out === false) deny();
      if (out && typeof out === 'object') p = out;
    }
    if (d.beforeUpdate) p = (await d.beforeUpdate(ctx, old, p)) || p;
    const o = toDb(d, p);
    for (const k of Object.keys(o)) if (!cols.has(k)) throw new SupaError(400, `列 ${k} はありません`, 'PGRST204');
    const ks = Object.keys(o);
    const pk = pkOf(d);
    if (!ks.length) return old;
    const r = await ctx.db.prepare(`update ${t} set ${ks.map(k => k + '=?').join(',')} where ${pk.map(k => k + '=?').join(' and ')} returning *`)
      .bind(...ks.map(k => o[k]), ...pk.map(k => fval(d, k, old[k]))).first();
    const res = fromDb(d, r);
    await logChange(ctx, t, 'UPDATE', res, old);
    if (d.afterUpdate) await d.afterUpdate(ctx, res, old);
    return res;
  }

  // q: { table, op, columns, filters, order, limit, offset, single, maybeSingle, values, onConflict, ignoreDuplicates, returning, count, head }
  async function exec(ctx, q) {
    const t = q.table, d = tdef(t), cols = await columns(ctx.db, t);
    let rows = null, count;
    if (q.op === 'select') {
      ({ rows, count } = await selectRows(ctx, t, q));
    } else if (q.op === 'insert' || q.op === 'upsert') {
      const vals = Array.isArray(q.values) ? q.values : [q.values || {}];
      if (vals.length > 500) throw new SupaError(400, '一度に入れられるのは500行までです');
      rows = [];
      const conflict = q.onConflict ? q.onConflict.split(',').map(s => s.trim()) : pkOf(d);
      for (const v of vals) {
        if (!v || typeof v !== 'object') throw new SupaError(400, '入れる値がありません');
        if (q.op === 'upsert' && conflict.every(k => v[k] !== undefined)) {
          for (const k of conflict) if (!cols.has(k)) throw new SupaError(400, `列 ${k} はありません`);
          const ex = await ctx.db.prepare(`select * from ${t} where ${conflict.map(k => k + '=?').join(' and ')}`)
            .bind(...conflict.map(k => fval(d, k, v[k]))).first();
          if (ex) {
            if (q.ignoreDuplicates) continue;
            const old = fromDb(d, ex);
            if (!ctx.admin) {   // 見えない行は書き換えさせない（RLS の update の using と同じ）
              const rw = await ruleWhere(ctx, d, d.rules && d.rules.updateWhere ? 'updateWhere' : 'select');
              const pk = pkOf(d);
              const ok = await ctx.db.prepare(`select 1 from ${t} where ${pk.map(k => k + '=?').join(' and ')} and (${rw.sql})`)
                .bind(...pk.map(k => fval(d, k, old[k])), ...rw.params).first();
              if (!ok) deny();
            }
            const patch = { ...v }; for (const k of pkOf(d)) delete patch[k];
            rows.push(await updateRow(ctx, t, d, cols, old, patch));
            continue;
          }
        }
        rows.push(await insertRow(ctx, t, d, cols, v));
      }
    } else if (q.op === 'update' || q.op === 'delete') {
      if (!q.filters || !q.filters.length) throw new SupaError(400, '条件のない書き換えはできません', '21000');
      const kind = d.rules && d.rules[q.op === 'update' ? 'updateWhere' : 'deleteWhere'] ? (q.op === 'update' ? 'updateWhere' : 'deleteWhere') : 'select';
      const found = await selectRows(ctx, t, { filters: q.filters, limit: 5000 }, { rule: kind, max: 5000 });
      rows = [];
      for (const old of found.rows) {
        if (q.op === 'update') rows.push(await updateRow(ctx, t, d, cols, old, q.values || {}));
        else {
          if (!ctx.admin) {
            const fn = d.rules && d.rules.delete;
            if (!fn || !(await fn(ctx, old))) continue;   // RLS と同じく、消せない行は黙って残す
          }
          const pk = pkOf(d);
          await ctx.db.prepare(`delete from ${t} where ${pk.map(k => k + '=?').join(' and ')}`).bind(...pk.map(k => fval(d, k, old[k]))).run();
          await logChange(ctx, t, 'DELETE', old, old);
          if (d.afterDelete) await d.afterDelete(ctx, old);
          rows.push(old);
        }
      }
    } else throw new SupaError(400, '使えない操作です');

    if (q.op !== 'select' && !q.returning) rows = null;
    else if (rows && q.columns && q.columns.trim() !== '*' && q.op !== 'select') {
      const cs = q.columns.split(',').map(s => s.trim());
      rows = rows.map(r => Object.fromEntries(cs.filter(c => c in r).map(c => [c, r[c]])));
    }
    if (q.single || q.maybeSingle) {
      const n = rows ? rows.length : 0;
      if (n > 1) throw new SupaError(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116');
      if (n === 0 && q.single) throw new SupaError(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116');
      return { data: n ? rows[0] : null, count };
    }
    return { data: rows, count };
  }

  /* ---------------- ログイン ---------------- */
  const authCfg = cfg.auth || {};
  const ACCESS_TTL = authCfg.accessTtl || 3600;
  const REFRESH_TTL = authCfg.refreshTtl || 60 * 60 * 24 * 30;

  function publicUser(u) {
    if (!u) return null;
    let um = {}, am = {};
    try { um = JSON.parse(u.user_metadata || '{}'); } catch { }
    try { am = JSON.parse(u.app_metadata || '{}'); } catch { }
    return { id: u.id, email: u.email, aud: 'authenticated', role: 'authenticated', email_confirmed_at: u.email_confirmed_at, created_at: u.created_at, last_sign_in_at: u.last_sign_in_at, app_metadata: { provider: u.provider || 'email', ...am }, user_metadata: um };
  }
  async function makeSession(env, db, u, aal = 'aal1') {
    const now = Math.floor(Date.now() / 1000);
    await db.prepare('update auth_users set last_sign_in_at=? where id=?').bind(NOW(), u.id).run();
    const access_token = await signJwt(env.AUTH_SECRET, { sub: u.id, email: u.email, role: 'authenticated', aud: 'authenticated', aal, amr: [{ method: aal === 'aal2' ? 'totp' : 'password', timestamp: now }], iat: now, exp: now + ACCESS_TTL });
    const refresh_token = randToken(32);
    // 二段階認証の済み（aal2）は、延長しても引き継ぐ（auth_tokens.email の欄に aal を入れる）
    await db.prepare('insert into auth_tokens (token_hash, user_id, email, kind, expires_at) values (?,?,?,?,?)')
      .bind(await sha256(refresh_token), u.id, aal, 'refresh', new Date(Date.now() + REFRESH_TTL * 1000).toISOString()).run();
    return { access_token, refresh_token, token_type: 'bearer', expires_in: ACCESS_TTL, expires_at: now + ACCESS_TTL, user: publicUser(u) };
  }
  async function userFromReq(env, db, req) {
    const h = req.headers.get('authorization') || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!tok) return null;
    const p = await verifyJwt(env.AUTH_SECRET, tok);
    if (!p || !p.sub) return null;
    const u = await db.prepare('select * from auth_users where id=? and banned=0').bind(p.sub).first();
    return u ? { ...publicUser(u), aal: p.aal || 'aal1', jwt: p } : null;
  }
  // 回数制限（15分で上限を超えたら 429）
  async function limit(db, key, max, windowSec = 900) {
    const now = Date.now();
    await db.prepare('delete from auth_attempts where at < ?').bind(now - windowSec * 1000).run();
    const r = await db.prepare('select count(*) n from auth_attempts where k=?').bind(key).first();
    if (r.n >= max) throw new SupaError(429, 'Too many requests. Rate limit exceeded', 'over_request_rate_limit');
    await db.prepare('insert into auth_attempts (k, at) values (?,?)').bind(key, now).run();
  }
  function safeRedirect(req, to, fallback = '/') {
    const origin = new URL(req.url).origin;
    try { const u = new URL(to || fallback, origin); if (u.origin === origin) return u.toString(); } catch { }
    return origin + fallback;
  }
  async function sendMail(env, to, subject, text) {
    if (authCfg.sendMail) return authCfg.sendMail(env, to, subject, text);
    if (env.AUTH_LOG_LINKS === '1') { console.log('[auth mail]', to, subject, text); return; }   // 手元の試験だけ
    const addr = env.MAIL_FROM || authCfg.mailFrom, name = env.MAIL_FROM_NAME || authCfg.mailFromName;
    if (!env.RESEND_API_KEY || !addr) throw new SupaError(500, 'メールの送り先の設定がありません');
    const from = name ? `${name} <${addr}>` : addr;
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.RESEND_API_KEY }, body: JSON.stringify({ from, to: [to], subject, text }) });
    if (!r.ok) throw new SupaError(502, 'メールを送れませんでした');
  }
  async function emailLink(env, db, req, email, kind, redirectTo, user) {
    const token = randToken(32);
    await db.prepare('insert into auth_tokens (token_hash, user_id, email, kind, expires_at) values (?,?,?,?,?)')
      .bind(await sha256(token), user ? user.id : null, email, kind, new Date(Date.now() + 3600 * 1000).toISOString()).run();
    const origin = new URL(req.url).origin;
    const link = `${origin}/api/sb/auth/verify?token=${token}&type=${kind}&redirect_to=${encodeURIComponent(safeRedirect(req, redirectTo))}`;
    const name = authCfg.appName || 'サービス';
    const t = kind === 'recovery'
      ? { s: `【${name}】パスワードの再設定`, b: `次のリンクを押して、新しいパスワードを決めてください（1時間有効）。\n\n${link}\n\n心当たりがない場合は、このメールを無視してください。` }
      : { s: `【${name}】ログイン用のリンク`, b: `次のリンクを押すとログインできます（1時間有効・1回だけ使えます）。\n\n${link}\n\n心当たりがない場合は、このメールを無視してください。` };
    await sendMail(env, email, t.s, t.b);
  }
  const findByEmail = (db, email) => db.prepare('select * from auth_users where email=?').bind(email.toLowerCase()).first();
  async function createUser(db, email, extra = {}) {
    const id = crypto.randomUUID();
    await db.prepare('insert into auth_users (id, email, provider, email_confirmed_at, google_sub, user_metadata) values (?,?,?,?,?,?)')
      .bind(id, email.toLowerCase(), extra.provider || 'email', extra.confirmed ? NOW() : null, extra.google_sub || null, JSON.stringify(extra.meta || {})).run();
    const u = await db.prepare('select * from auth_users where id=?').bind(id).first();
    if (authCfg.onUserCreated) await authCfg.onUserCreated({ db, admin: true, env: null }, publicUser(u));
    return u;
  }
  const hashRedirect = (to, s, type) => to.split('#')[0] + '#' + new URLSearchParams({ access_token: s.access_token, refresh_token: s.refresh_token, expires_in: String(s.expires_in), expires_at: String(s.expires_at), token_type: 'bearer', type }).toString();

  async function authRoute(env, req, path) {
    const db = env[cfg.dbBinding || 'DB'];
    const url = new URL(req.url);
    const ip = req.headers.get('cf-connecting-ip') || 'x';
    const body = req.method === 'POST' || req.method === 'PUT' ? await req.json().catch(() => ({})) : {};
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

    if (path === 'token' && url.searchParams.get('grant_type') === 'password') {
      if (!EMAIL_RE.test(email) || typeof body.password !== 'string' || body.password.length > 200) throw new SupaError(400, 'Invalid login credentials', 'invalid_credentials');
      await limit(db, 'pw:' + ip, 30); await limit(db, 'pwe:' + email, 10);
      const u = await findByEmail(db, email);
      const ok = u && !u.banned && await checkPassword(body.password, u.password_hash);
      if (!ok) throw new SupaError(400, 'Invalid login credentials', 'invalid_credentials');
      if (!u.email_confirmed_at) throw new SupaError(400, 'Email not confirmed', 'email_not_confirmed');
      return makeSession(env, db, u);
    }
    if (path === 'token' && url.searchParams.get('grant_type') === 'refresh_token') {
      const h = await sha256(String(body.refresh_token || ''));
      const row = await db.prepare("select * from auth_tokens where token_hash=? and kind='refresh'").bind(h).first();
      if (!row || row.used || row.expires_at < NOW()) throw new SupaError(400, 'Invalid Refresh Token', 'refresh_token_not_found');
      await db.prepare('update auth_tokens set used=1 where token_hash=?').bind(h).run();
      const u = await db.prepare('select * from auth_users where id=? and banned=0').bind(row.user_id).first();
      if (!u) throw new SupaError(400, 'Invalid Refresh Token', 'refresh_token_not_found');
      return makeSession(env, db, u, row.email === 'aal2' ? 'aal2' : 'aal1');
    }
    if (path === 'signup') {
      if (authCfg.allowSignup === false) throw new SupaError(403, 'Signups not allowed', 'signup_disabled');
      if (!EMAIL_RE.test(email) || typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 200) throw new SupaError(400, 'メールアドレスかパスワードの形が正しくありません', 'validation_failed');
      await limit(db, 'su:' + ip, 10, 3600);
      let u = await findByEmail(db, email);
      if (!u) {
        u = await createUser(db, email, { meta: body.data || {}, confirmed: authCfg.autoConfirm });
        await db.prepare('update auth_users set password_hash=? where id=?').bind(await hashPassword(body.password), u.id).run();
        u = await findByEmail(db, email);
      }
      if (u.email_confirmed_at && authCfg.autoConfirm) return makeSession(env, db, u);
      if (!u.email_confirmed_at) await emailLink(env, db, req, email, 'signup', body.redirect_to, u);
      return { user: publicUser(u), session: null };
    }
    if (path === 'otp') {
      if (!EMAIL_RE.test(email)) throw new SupaError(400, 'メールアドレスの形が正しくありません', 'validation_failed');
      await limit(db, 'otp:' + ip, 10, 3600); await limit(db, 'otpe:' + email, 5, 3600);
      let u = await findByEmail(db, email);
      if (!u && body.create_user !== false && authCfg.allowSignup !== false) u = await createUser(db, email, {});
      if (u && !u.banned) await emailLink(env, db, req, email, 'magiclink', body.redirect_to, u);
      return {};
    }
    if (path === 'recover') {
      if (!EMAIL_RE.test(email)) throw new SupaError(400, 'メールアドレスの形が正しくありません', 'validation_failed');
      await limit(db, 'rc:' + ip, 10, 3600); await limit(db, 'rce:' + email, 5, 3600);
      const u = await findByEmail(db, email);
      if (u && !u.banned) await emailLink(env, db, req, email, 'recovery', body.redirect_to, u);
      return {};
    }
    if (path === 'verify' && req.method === 'GET') {
      const to = safeRedirect(req, url.searchParams.get('redirect_to'));
      const h = await sha256(url.searchParams.get('token') || '');
      const row = await db.prepare("select * from auth_tokens where token_hash=? and kind in ('magiclink','recovery','signup')").bind(h).first();
      if (!row || row.used || row.expires_at < NOW()) return Response.redirect(to.split('#')[0] + '#error=access_denied&error_code=otp_expired&error_description=' + encodeURIComponent('リンクの期限が切れているか、もう使われています'), 302);
      await db.prepare('update auth_tokens set used=1 where token_hash=?').bind(h).run();
      let u = await db.prepare('select * from auth_users where id=?').bind(row.user_id).first();
      if (!u || u.banned) return Response.redirect(to.split('#')[0] + '#error=access_denied', 302);
      if (!u.email_confirmed_at) { await db.prepare('update auth_users set email_confirmed_at=? where id=?').bind(NOW(), u.id).run(); u = await db.prepare('select * from auth_users where id=?').bind(u.id).first(); }
      const s = await makeSession(env, db, u);
      return Response.redirect(hashRedirect(to, s, row.kind === 'recovery' ? 'recovery' : row.kind), 302);
    }
    if (path === 'user') {
      const user = await userFromReq(env, db, req);
      if (!user) throw new SupaError(401, 'Auth session missing!', 'session_not_found');
      if (req.method === 'PUT') {
        if (body.password !== undefined) {
          if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 200) throw new SupaError(422, 'Password should be at least 8 characters.', 'weak_password');
          await db.prepare('update auth_users set password_hash=?, updated_at=? where id=?').bind(await hashPassword(body.password), NOW(), user.id).run();
        }
        if (body.data && typeof body.data === 'object') {
          const u = await db.prepare('select user_metadata from auth_users where id=?').bind(user.id).first();
          const m = { ...JSON.parse(u.user_metadata || '{}'), ...body.data };
          if (JSON.stringify(m).length > 4000) throw new SupaError(400, 'データが大きすぎます');
          await db.prepare('update auth_users set user_metadata=?, updated_at=? where id=?').bind(JSON.stringify(m), NOW(), user.id).run();
        }
        return publicUser(await db.prepare('select * from auth_users where id=?').bind(user.id).first());
      }
      return user;
    }
    // 二段階認証（認証アプリの6桁・TOTP）。Supabase の auth.mfa と同じ使い方
    if (path === 'factors' || path.startsWith('factors/')) {
      const user = await userFromReq(env, db, req);
      if (!user) throw new SupaError(401, 'Auth session missing!', 'session_not_found');
      const fid = path.split('/')[1];
      if (path === 'factors' && req.method === 'GET') {
        const r = await db.prepare('select id, friendly_name, factor_type, status, created_at from auth_mfa where user_id=? order by created_at').bind(user.id).all();
        return (r.results || []).map(f => ({ ...f, updated_at: f.created_at }));
      }
      if (path === 'factors' && req.method === 'POST') {
        const n = await db.prepare('select count(*) n from auth_mfa where user_id=?').bind(user.id).first();
        if (n.n >= 10) throw new SupaError(422, '登録が多すぎます');
        const secret = base32(crypto.getRandomValues(new Uint8Array(20)));
        const id = crypto.randomUUID();
        const name = String(body.friendly_name || body.friendlyName || '').slice(0, 60);
        await db.prepare("insert into auth_mfa (id, user_id, friendly_name, factor_type, status, secret) values (?,?,?,'totp','unverified',?)").bind(id, user.id, name, secret).run();
        const uri = `otpauth://totp/${encodeURIComponent((authCfg.appName || 'app') + ':' + user.email)}?secret=${secret}&issuer=${encodeURIComponent(authCfg.appName || 'app')}`;
        return { id, type: 'totp', friendly_name: name, totp: { secret, uri, qr_code: authCfg.qrSvg ? 'data:image/svg+xml;utf-8,' + authCfg.qrSvg(uri) : null } };
      }
      if (fid && req.method === 'DELETE') {
        const f = await db.prepare('select * from auth_mfa where id=? and user_id=?').bind(fid, user.id).first();
        if (!f) throw new SupaError(404, 'Factor not found');
        if (f.status === 'verified' && user.aal !== 'aal2') throw new SupaError(403, 'AAL2 required to unenroll verified factor', 'insufficient_aal');
        await db.prepare('delete from auth_mfa where id=?').bind(fid).run();
        return { id: fid };
      }
      if (fid && path.endsWith('/verify') && req.method === 'POST') {
        await limit(db, 'mfa:' + user.id, 10, 900);
        const f = await db.prepare('select * from auth_mfa where id=? and user_id=?').bind(fid, user.id).first();
        if (!f) throw new SupaError(404, 'Factor not found');
        const step = await totpCheck(f.secret, String(body.code || ''), f.last_used || 0);
        if (!step) throw new SupaError(422, 'Invalid TOTP code entered', 'mfa_verification_failed');
        await db.prepare("update auth_mfa set status='verified', last_used=? where id=?").bind(step, fid).run();
        const u = await db.prepare('select * from auth_users where id=?').bind(user.id).first();
        return makeSession(env, db, u, 'aal2');
      }
      throw new SupaError(404, 'not found');
    }
    if (path === 'logout') {
      const user = await userFromReq(env, db, req);
      if (user) await db.prepare("update auth_tokens set used=1 where user_id=? and kind='refresh'").bind(user.id).run();
      return {};
    }
    if (path === 'authorize' && req.method === 'GET') {
      if (url.searchParams.get('provider') !== 'google' || !env.GOOGLE_CLIENT_ID) throw new SupaError(400, 'このログイン方法は使えません');
      const to = safeRedirect(req, url.searchParams.get('redirect_to'));
      const verifier = randToken(32);
      const challenge = b64u(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
      const st = b64u(enc.encode(JSON.stringify({ to, exp: Date.now() + 600000, n: randToken(8) })));
      const state = st + '.' + await sign(env.AUTH_SECRET, st);
      const origin = new URL(req.url).origin;
      const g = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      g.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: origin + '/api/sb/auth/callback', response_type: 'code', scope: 'openid email profile', state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account' }).toString();
      return new Response(null, { status: 302, headers: { Location: g.toString(), 'Set-Cookie': `sb_pkce=${verifier}; Path=/api/sb/auth/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600` } });
    }
    if (path === 'callback' && req.method === 'GET') {
      const [st, sig] = String(url.searchParams.get('state') || '').split('.');
      if (!st || !(await verifySig(env.AUTH_SECRET, st, sig || ''))) throw new SupaError(400, '不正なログインです');
      const s = JSON.parse(new TextDecoder().decode(fromB64u(st)));
      if (s.exp < Date.now()) return Response.redirect(s.to.split('#')[0] + '#error=access_denied&error_description=' + encodeURIComponent('時間切れです'), 302);
      const verifier = (/(?:^|;\s*)sb_pkce=([^;]+)/.exec(req.headers.get('cookie') || '') || [])[1];
      const origin = new URL(req.url).origin;
      const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code: url.searchParams.get('code') || '', client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: origin + '/api/sb/auth/callback', grant_type: 'authorization_code', code_verifier: verifier || '' }) });
      const tj = await tr.json().catch(() => ({}));
      if (!tr.ok || !tj.id_token) return Response.redirect(s.to.split('#')[0] + '#error=access_denied', 302);
      // id_token は Google のトークン窓口から TLS で直接受け取ったもの（OpenID Connect の決まりどおり、署名の確認は省ける）。中身の宛先だけ確かめる
      const claims = JSON.parse(new TextDecoder().decode(fromB64u(tj.id_token.split('.')[1])));
      if (claims.aud !== env.GOOGLE_CLIENT_ID || !claims.email || claims.email_verified === false) return Response.redirect(s.to.split('#')[0] + '#error=access_denied', 302);
      let u = await db.prepare('select * from auth_users where google_sub=?').bind(claims.sub).first() || await findByEmail(db, claims.email);
      if (!u) {
        if (authCfg.allowSignup === false) return Response.redirect(s.to.split('#')[0] + '#error=access_denied&error_description=signup_disabled', 302);
        u = await createUser(db, claims.email, { provider: 'google', confirmed: true, google_sub: claims.sub, meta: { full_name: claims.name, avatar_url: claims.picture, email: claims.email } });
      } else if (!u.google_sub || !u.email_confirmed_at) {
        await db.prepare('update auth_users set google_sub=coalesce(google_sub, ?), email_confirmed_at=coalesce(email_confirmed_at, ?) where id=?').bind(claims.sub, NOW(), u.id).run();
        u = await db.prepare('select * from auth_users where id=?').bind(u.id).first();
      }
      if (u.banned) return Response.redirect(s.to.split('#')[0] + '#error=access_denied', 302);
      const sess = await makeSession(env, db, u);
      return new Response(null, { status: 302, headers: { Location: hashRedirect(s.to, sess, 'signin'), 'Set-Cookie': 'sb_pkce=; Path=/api/sb/auth/callback; Max-Age=0; HttpOnly; Secure; SameSite=Lax' } });
    }
    throw new SupaError(404, 'not found');
  }

  /* ---------------- 保存（R2・Supabase Storage の代わり） ---------------- */
  const buckets = cfg.buckets || {};
  const PATH_RE = /^[A-Za-z0-9_\-./ ()\u3000-\u9fff\uff00-\uffef]{1,400}$/;
  function bucketOf(env, name) {
    const b = buckets[name];
    if (!b) throw new SupaError(404, 'Bucket not found');
    const r2 = env[b.binding];
    if (!r2) throw new SupaError(500, '保存場所の設定がありません');
    return { b, r2, key: (p) => (b.prefix || name + '/') + p };
  }
  const checkPath = (p) => { if (!PATH_RE.test(p) || p.includes('..') || p.startsWith('/')) throw new SupaError(400, 'ファイルの名前が正しくありません'); return p; };
  async function allowed(ctx, b, kind, path) {
    if (ctx.admin) return true;
    const fn = b[kind];
    if (fn === true) return true;
    if (!fn) return false;
    return !!(await fn(ctx, path));
  }
  async function signUrl(env, req, bucket, path, sec) {
    const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(sec | 0, 60), 60 * 60 * 24 * 7);
    const sig = await sign(env.AUTH_SECRET, `${bucket}|${path}|${exp}`);
    const origin = typeof req === 'string' ? req : new URL(req.url).origin;
    return `${origin}/api/sb/storage/file/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}?exp=${exp}&sig=${sig}`;
  }
  async function storageRoute(ctx, req, rest) {
    const { env } = ctx;
    const m = /^(object|list|sign|file|public|remove)\/([a-z0-9_-]+)\/?(.*)$/.exec(rest);
    if (!m) throw new SupaError(404, 'not found');
    const [, act, bucket, rawPath] = m;
    const path = rawPath ? decodeURIComponent(rawPath) : '';
    const { b, r2, key } = bucketOf(env, bucket);
    if (act === 'file' || act === 'public') {
      checkPath(path);
      const url = new URL(req.url);
      if (act === 'public') { if (!b.public) throw new SupaError(404, 'Object not found'); }
      else {
        const exp = +url.searchParams.get('exp');
        if (!exp || exp * 1000 < Date.now() || !(await verifySig(env.AUTH_SECRET, `${bucket}|${path}|${exp}`, url.searchParams.get('sig') || ''))) throw new SupaError(400, 'InvalidSignature');
      }
      const o = await r2.get(key(path));
      if (!o) throw new SupaError(404, 'Object not found');
      const h = new Headers(); o.writeHttpMetadata(h); h.set('etag', o.httpEtag);
      h.set('Cache-Control', act === 'public' ? 'public, max-age=3600' : 'private, max-age=3600');
      h.set('X-Content-Type-Options', 'nosniff');
      h.set('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
      if (url.searchParams.get('download') !== null) h.set('Content-Disposition', 'attachment');
      return new Response(o.body, { headers: h });
    }
    if (act === 'object' && (req.method === 'POST' || req.method === 'PUT')) {
      checkPath(path);
      if (!(await allowed(ctx, b, 'write', path))) deny('new row violates row-level security policy');
      const type = (req.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
      if (b.mime && !b.mime.includes(type)) throw new SupaError(415, 'このファイルの種類は上げられません', 'invalid_mime_type');
      const buf = await req.arrayBuffer();
      if (buf.byteLength > (b.maxBytes || 10485760)) throw new SupaError(413, 'ファイルが大きすぎます', 'Payload too large');
      const upsert = req.method === 'PUT' || req.headers.get('x-upsert') === 'true';
      if (!upsert && await r2.head(key(path))) throw new SupaError(409, 'The resource already exists', 'Duplicate');
      await r2.put(key(path), buf, { httpMetadata: { contentType: type, cacheControl: req.headers.get('cache-control') || undefined } });
      return { path, id: path, fullPath: bucket + '/' + path, Key: bucket + '/' + path };
    }
    const body = await req.json().catch(() => ({}));
    if (act === 'list') {
      const prefix = String(body.prefix || '').replace(/^\/+|\/+$/g, '');
      if (prefix) checkPath(prefix);
      if (!(await allowed(ctx, b, 'list', prefix))) return [];
      const r = await r2.list({ prefix: key(prefix ? prefix + '/' : ''), delimiter: '/', limit: Math.min(body.limit || 100, 1000) });
      const base = key(prefix ? prefix + '/' : '');
      let items = [
        ...(r.delimitedPrefixes || []).map(p => ({ name: p.slice(base.length).replace(/\/$/, ''), id: null, metadata: null })),
        ...r.objects.map(o => ({ name: o.key.slice(base.length), id: o.key, updated_at: o.uploaded.toISOString(), created_at: o.uploaded.toISOString(), metadata: { size: o.size, mimetype: o.httpMetadata && o.httpMetadata.contentType } }))
      ];
      if (body.search) items = items.filter(x => x.name.includes(String(body.search)));
      const sb = body.sortBy || { column: 'name', order: 'asc' };
      items.sort((a, z) => { const k = sb.column === 'name' ? 'name' : 'updated_at'; const c = String(a[k] || '').localeCompare(String(z[k] || '')); return sb.order === 'desc' ? -c : c; });
      return items.slice(body.offset || 0);
    }
    if (act === 'sign') {
      const paths = Array.isArray(body.paths) ? body.paths : [body.path];
      if (paths.length > 200) throw new SupaError(400, '多すぎます');
      const out = [];
      for (const p of paths) {
        try { checkPath(String(p)); } catch { out.push({ path: p, error: 'invalid', signedUrl: null }); continue; }
        if (!(await allowed(ctx, b, 'read', p))) { out.push({ path: p, error: 'Object not found', signedUrl: null }); continue; }
        out.push({ path: p, error: null, signedUrl: await signUrl(env, req, bucket, p, body.expiresIn || 3600) });
      }
      return out;
    }
    if (act === 'remove') {
      const paths = (Array.isArray(body.paths) ? body.paths : []).slice(0, 1000);
      const done = [];
      for (const p of paths) {
        try { checkPath(String(p)); } catch { continue; }
        if (!(await allowed(ctx, b, 'write', p))) continue;
        await r2.delete(key(p)); done.push({ name: p });
      }
      return done;
    }
    throw new SupaError(404, 'not found');
  }

  /* ---------------- 変更の知らせ（Realtime の代わり：画面が数秒ごとに聞きに来る） ---------------- */
  async function changesRoute(ctx, body) {
    const since = +body.since || 0;
    const subs = Array.isArray(body.subs) ? body.subs.slice(0, 20) : [];
    if (body.since === null || body.since === undefined) {   // はじめの1回：今の位置だけ返す
      const r = await ctx.db.prepare('select max(id) m from _changes').first();
      return { since: r.m || 0, changes: [] };
    }
    const out = [];
    let last = since;
    const r = await ctx.db.prepare('select * from _changes where id > ? order by id limit 500').bind(since).all();
    for (const c of r.results || []) {
      last = c.id;
      const want = subs.filter(s => s.table === c.tbl && (!s.event || s.event === '*' || s.event === c.op));
      if (!want.length) continue;
      const d = tables[c.tbl]; if (!d) continue;
      const row = JSON.parse(c.row), old = c.old ? JSON.parse(c.old) : null;
      // 見てよい行か（select の権限で確かめる。消えた行は、消す前に見えていたかで判断）
      if (!ctx.admin) {
        const pk = pkOf(d);
        let visible = false;
        if (c.op === 'DELETE') visible = d.rules && typeof d.rules.realtimeDelete === 'function' ? await d.rules.realtimeDelete(ctx, old) : false;
        else {
          const rw = await ruleWhere(ctx, d, 'select');
          visible = !!(await ctx.db.prepare(`select 1 from ${c.tbl} where ${pk.map(k => k + '=?').join(' and ')} and (${rw.sql})`).bind(...pk.map(k => fval(d, k, row[k])), ...rw.params).first());
        }
        if (!visible) continue;
      }
      for (const s of want) {
        if (s.filter) {
          const fm = /^([a-z_0-9]+)=eq\.(.*)$/.exec(s.filter);
          if (!fm || String(row[fm[1]]) !== fm[2]) continue;
        }
        out.push({ key: s.key, eventType: c.op, table: c.tbl, schema: 'public', new: c.op === 'DELETE' ? {} : row, old: c.op === 'INSERT' ? {} : (old || {}), commit_timestamp: new Date(c.at).toISOString() });
      }
    }
    return { since: last, changes: out };
  }

  /* ---------------- 入口 ---------------- */
  const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra } });

  async function ctxFor(env, req, executionCtx) {
    const db = env[cfg.dbBinding || 'DB'];
    const user = await userFromReq(env, db, req);
    const ctx = { env, db, user, uid: user ? user.id : null, admin: false, req, waitUntil: executionCtx ? (p) => executionCtx.waitUntil(p) : () => { } };
    ctx.supa = adminClient(env, new URL(req.url).origin);   // ルールの中から、管理者として別の表を読むとき
    return ctx;
  }

  async function handle(req, env, executionCtx) {
    env = await withSecret(env, cfg.dbBinding);
    const url = new URL(req.url);
    const rest = url.pathname.replace(/^\/api\/sb\//, '');
    try {
      // 別のサイトからの書き込みを止める（ブラウザが Origin を付けたとき）
      const origin = req.headers.get('origin');
      if (origin && req.method !== 'GET' && new URL(origin).host !== url.host && !(cfg.allowOrigins || []).includes(origin)) throw new SupaError(403, 'forbidden');
      if (rest.startsWith('auth/')) {
        const r = await authRoute(env, req, rest.slice(5));
        return r instanceof Response ? r : json(r);
      }
      const ctx = await ctxFor(env, req, executionCtx);
      if (rest.startsWith('storage/')) {
        const r = await storageRoute(ctx, req, rest.slice(8));
        return r instanceof Response ? r : json(r);
      }
      let fm;
      if ((fm = /^functions\/([a-z0-9_-]+)$/.exec(rest))) {   // Edge Function の代わり：Request をそのまま渡す
        const fn = (cfg.functions || {})[fm[1]];
        if (!fn) throw new SupaError(404, 'Function not found');
        const r = await fn(ctx, req);
        return r instanceof Response ? r : json(r);
      }
      if (req.method !== 'POST') throw new SupaError(405, 'method not allowed');
      const len = +(req.headers.get('content-length') || 0);
      if (len > 2_000_000) throw new SupaError(413, '大きすぎます');
      const body = await req.json().catch(() => { throw new SupaError(400, 'JSON が正しくありません'); });
      if (rest === 'query') return json(await exec(ctx, body));
      if (rest === 'changes') {
        const out = await changesRoute(ctx, body);
        // broadcast（端末どうしの知らせ。Supabase の公開チャンネルと同じく、名前を知っている人どうしで届く）
        const topics = Array.isArray(body.topics) ? body.topics.slice(0, 20) : [];
        if (topics.length || body.bsince === null) {
          const bs = +body.bsince || 0;
          if (body.bsince === null || body.bsince === undefined) out.bsince = (await ctx.db.prepare('select max(id) m from _broadcast').first()).m || 0;
          else {
            const r = await ctx.db.prepare('select * from _broadcast where id > ? order by id limit 200').bind(bs).all();
            out.bsince = bs; out.broadcasts = [];
            for (const b of r.results || []) {
              out.bsince = b.id;
              for (const t of topics) if (t.topic === b.topic && (t.event === '*' || t.event === b.event) && b.sender !== body.sender) out.broadcasts.push({ key: t.key, event: b.event, payload: JSON.parse(b.payload), type: 'broadcast' });
            }
          }
        }
        return json(out);
      }
      if (rest === 'broadcast') {
        const topic = String(body.topic || ''), event = String(body.event || ''), payload = JSON.stringify(body.payload ?? {});
        if (!topic || topic.length > 200 || !event || event.length > 60 || payload.length > 65536) throw new SupaError(400, '知らせの形が正しくありません');
        const ip = req.headers.get('cf-connecting-ip') || 'x';
        const now = Date.now();
        const n = await ctx.db.prepare('select count(*) n from _broadcast where ip=? and at > ?').bind(ip, now - 60000).first();
        if (n.n > 300) throw new SupaError(429, '送る回数が多すぎます');
        await ctx.db.prepare('insert into _broadcast (topic, event, payload, sender, ip, at) values (?,?,?,?,?,?)').bind(topic, event, payload, String(body.sender || '').slice(0, 40), ip, now).run();
        if (Math.random() < 0.05) await ctx.db.prepare('delete from _broadcast where at < ?').bind(now - 600000).run();
        return json({ ok: true });
      }
      let m;
      if ((m = /^rpc\/([a-z_0-9]+)$/.exec(rest))) {
        const fn = (cfg.rpc || {})[m[1]];
        if (!fn) throw new SupaError(404, `Could not find the function public.${m[1]}`, 'PGRST202');
        return json({ data: await fn(ctx, body || {}) });
      }
      throw new SupaError(404, 'not found');
    } catch (e) {
      const status = e instanceof SupaError ? e.status : 500;
      if (!(e instanceof SupaError)) console.error('cfsupa', e && e.stack || e);
      const msg = e instanceof SupaError ? e.message : (/constraint|UNIQUE/i.test(String(e && e.message)) ? 'duplicate key value violates unique constraint' : 'サーバーで問題が起きました');
      const code = e instanceof SupaError ? e.code : (/UNIQUE/i.test(String(e && e.message)) ? '23505' : /CHECK|NOT NULL|FOREIGN/i.test(String(e && e.message)) ? '23514' : '500');
      return json({ error: { message: msg, code, status } }, /UNIQUE|CHECK|NOT NULL|FOREIGN/i.test(String(e && e.message)) ? 409 : status);
    }
  }

  /* ---------------- サーバー用（管理者として・supabase-js と同じ書き方） ---------------- */
  function adminClient(env, origin) { return makeClient(env, origin, null); }
  // user を渡すと、その人の権限（rules）で動く（画面から届いたトークンで動かすサーバーの処理用）
  function makeClient(env, origin, user) {
    origin = origin || env.SITE_URL || '';
    const db = env[cfg.dbBinding || 'DB'];
    const actx = { env, db, user, uid: user ? user.id : null, admin: !user };
    actx.supa = null;
    const run = async (q) => {
      try { const r = await exec(actx, q); return { data: r.data, error: null, count: r.count ?? null }; }
      catch (e) { return { data: null, error: { message: e.message, code: e.code }, count: null }; }
    };
    const client = {
      from: (t) => makeBuilder(t, run),
      rpc: async (name, args) => {
        const fn = (cfg.rpc || {})[name];
        if (!fn) return { data: null, error: { message: 'no function ' + name } };
        try { return { data: await fn({ ...actx, supa: client }, args || {}), error: null }; } catch (e) { return { data: null, error: { message: e.message, code: e.code } }; }
      },
      auth: {
        getUser: async (token) => {
          const p = await verifyJwt((await withSecret(env, cfg.dbBinding)).AUTH_SECRET, token);
          if (!p) return { data: { user: null }, error: { message: 'invalid token' } };
          const u = await db.prepare('select * from auth_users where id=? and banned=0').bind(p.sub).first();
          return u ? { data: { user: publicUser(u) }, error: null } : { data: { user: null }, error: { message: 'user not found' } };
        },
        admin: {
          getUserById: async (id) => { const u = await db.prepare('select * from auth_users where id=?').bind(id).first(); return { data: { user: publicUser(u) }, error: u ? null : { message: 'not found' } }; },
          listUsers: async ({ page = 1, perPage = 50 } = {}) => { const r = await db.prepare('select * from auth_users order by created_at limit ? offset ?').bind(perPage, (page - 1) * perPage).all(); return { data: { users: (r.results || []).map(publicUser) }, error: null }; }
        }
      },
      storage: {
        from: (bucket) => ({
          upload: async (path, data, o = {}) => {
            try {
              const { b, r2, key } = bucketOf(env, bucket); checkPath(path);
              if (!o.upsert && await r2.head(key(path))) return { data: null, error: { message: 'The resource already exists', statusCode: '409' } };
              await r2.put(key(path), data, { httpMetadata: { contentType: o.contentType || 'application/octet-stream' } });
              return { data: { path }, error: null };
            } catch (e) { return { data: null, error: { message: e.message } }; }
          },
          download: async (path) => {
            try { const { r2, key } = bucketOf(env, bucket); checkPath(path); const o = await r2.get(key(path)); if (!o) return { data: null, error: { message: 'Object not found' } }; return { data: new Blob([await o.arrayBuffer()], { type: (o.httpMetadata && o.httpMetadata.contentType) || '' }), error: null }; }
            catch (e) { return { data: null, error: { message: e.message } }; }
          },
          createSignedUrl: async (path, sec) => { checkPath(path); return { data: { signedUrl: await signUrl(await withSecret(env, cfg.dbBinding), origin, bucket, path, sec || 3600) }, error: null }; },
          createSignedUrls: async (paths, sec) => { const out = []; for (const p of paths) { checkPath(p); out.push({ path: p, error: null, signedUrl: await signUrl(await withSecret(env, cfg.dbBinding), origin, bucket, p, sec || 3600) }); } return { data: out, error: null }; },
          remove: async (paths) => { const { r2, key } = bucketOf(env, bucket); for (const p of paths) { checkPath(p); await r2.delete(key(p)); } return { data: paths.map(name => ({ name })), error: null }; },
          list: async (prefix = '', o = {}) => {
            const { r2, key } = bucketOf(env, bucket); const base = key(prefix ? prefix.replace(/\/+$/, '') + '/' : '');
            const r = await r2.list({ prefix: base, delimiter: '/', limit: Math.min(o.limit || 100, 1000) });
            return { data: [...(r.delimitedPrefixes || []).map(p => ({ name: p.slice(base.length).replace(/\/$/, ''), id: null })), ...r.objects.map(x => ({ name: x.key.slice(base.length), id: x.key, metadata: { size: x.size } }))], error: null };
          }
        })
      }
    };
    actx.supa = client;
    return client;
  }

  const setFunction = (name, fn) => { (cfg.functions ||= {})[name] = fn; };
  return { handle, setFunction, admin: adminClient, asUser: (env, user, origin) => makeClient(env, origin, user), userFromToken: async (env, token) => { const p = await verifyJwt((await withSecret(env, cfg.dbBinding)).AUTH_SECRET, token); if (!p) return null; const u = await env[cfg.dbBinding || 'DB'].prepare('select * from auth_users where id=? and banned=0').bind(p.sub).first(); return u ? { ...publicUser(u), aal: p.aal || 'aal1', jwt: p } : null; }, exec, ctxFor, publicUser, BASE_SCHEMA, sendMail };
}

