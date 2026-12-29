// サーバー側の「Supabase への通信」を、同じ Worker の中の Cloudflare 版（D1・R2）に回す（2026-12-29 全部 Cloudflare 一本）。
// 今までの書き方（/rest/v1/rpc/… ・/rest/v1/表?… ・/auth/v1/user）はそのまま使えるようにして、外には出さない。
// worker.js（cloudflare/worker.js）が globalThis.__TABIBI_SUPA と __TABIBI_ENV を入れる。無いとき（自分のPCの next dev）は今までどおり外へ。
import { SUPABASE_URL, SUPABASE_KEY } from './supabase-public.js';

const res = (body, status = 200) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// PostgREST の「列=演算子.値」を、cfsupa の書き方に直す
function applyFilters(b, sp) {
  for (const [k, v] of sp) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    const i = v.indexOf('.');
    const op = v.slice(0, i), val = v.slice(i + 1);
    if (['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike'].includes(op)) b = b[op](k, val);
    else if (op === 'is') b = b.is(k, val === 'null' ? null : val === 'true');
    else if (op === 'in') b = b.in(k, val.replace(/^\(|\)$/g, '').split(','));
    else throw new Error('使えない条件 ' + op);
  }
  return b;
}

export async function sbFetch(url, init = {}) {
  const supa = globalThis.__TABIBI_SUPA, env = globalThis.__TABIBI_ENV;
  if (!supa || !env || !String(url).startsWith(SUPABASE_URL)) return fetch(url, init);
  try {
    const u = new URL(url);
    const h = new Headers(init.headers || {});
    const apikey = h.get('apikey') || '';
    const token = (h.get('authorization') || '').replace(/^Bearer\s+/i, '');
    // 公開用の鍵でないもの＝管理用（このつなぎは同じ Worker の中からしか呼べないので、外からは入れない）
    const isAdmin = !!apikey && apikey !== SUPABASE_KEY;
    const user = !isAdmin && token && token !== SUPABASE_KEY ? await supa.userFromToken(env, token) : null;
    if (u.pathname === '/auth/v1/user') return user ? res(user) : res({ message: 'invalid token' }, 401);
    if (!isAdmin && token && token !== SUPABASE_KEY && !user) return res({ message: 'JWT expired' }, 401);
    const client = isAdmin ? supa.admin(env, u.origin) : supa.asUser(env, user, u.origin);
    const body = init.body ? JSON.parse(init.body) : undefined;
    let m;
    if ((m = /^\/rest\/v1\/rpc\/([a-z_0-9]+)$/.exec(u.pathname))) {
      const r = await client.rpc(m[1], body || {});
      if (r.error) return res({ message: r.error.message, code: r.error.code }, r.error.code === '42501' ? 403 : 400);
      return res(r.data ?? null);
    }
    if ((m = /^\/rest\/v1\/([a-z_0-9]+)$/.exec(u.pathname))) {
      const t = m[1], sp = u.searchParams, method = (init.method || 'GET').toUpperCase();
      const prefer = h.get('prefer') || '';
      let b = client.from(t);
      if (method === 'GET') {
        b = b.select(sp.get('select') || '*');
        b = applyFilters(b, sp);
        for (const o of (sp.get('order') || '').split(',').filter(Boolean)) { const [c, dir] = o.split('.'); b = b.order(c, { ascending: dir !== 'desc' }); }
        if (sp.get('limit')) b = b.limit(+sp.get('limit'));
      } else if (method === 'POST') {
        b = /merge-duplicates/.test(prefer) ? b.upsert(body, { onConflict: sp.get('on_conflict') || undefined }) : b.insert(body);
      } else if (method === 'PATCH') {
        b = applyFilters(b.update(body), sp);
      } else if (method === 'DELETE') {
        b = applyFilters(b.delete(), sp);
      } else return res({ message: 'method' }, 405);
      if (method !== 'GET' && !/return=minimal/.test(prefer)) b = b.select();
      const r = await b;
      if (r.error) return res({ message: r.error.message, code: r.error.code }, r.error.code === '42501' ? 403 : 400);
      if (method !== 'GET' && /return=minimal/.test(prefer)) return new Response(null, { status: 204 });
      return res(r.data ?? []);
    }
    return res({ message: 'not found' }, 404);
  } catch (e) {
    console.error('sbFetch', e && e.stack || e);
    return res({ message: 'サーバーで問題が起きました' }, 500);
  }
}
