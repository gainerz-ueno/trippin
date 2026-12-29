// Tabibi：Supabase の表・権限（RLS）・関数を、Cloudflare（D1・R2）で同じに動かす設定（2026-12-29 社長「全部 Cloudflare 一本」）。
// 元の決まりは supabase/migrations/*.sql と、Supabase の中にあった関数・権限（移し替えのときに D1 の _dump に写したもの）。ここはそれを1対1で写したもの。
import { createSupa, SupaError } from '../app/lib/cfsupa/server.mjs';

const OWNER = 'be07854d-c007-4404-85cd-fddc9867e5ff';   // call_is_owner（社長は通話・ポイントの支払いなし）
const isOwner = (uid) => uid === OWNER;
const now = () => new Date().toISOString();
const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const COST = { search: 2, reviews: 1, details: 1, recommend: 1, screenshot: 3, image: 3, call: 45 };
const sha256hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
const deny = (t) => { throw new SupaError(403, `new row violates row-level security policy for table "${t}"`, '42501'); };

// 「自分の行だけ読める・書ける」（auth.uid() = user_id）の決まり
const own = (t, extra = {}) => ({
  defaults: (ctx) => ({ user_id: ctx.uid }),
  rules: {
    select: (ctx) => ctx.uid ? { where: 'user_id = ?', params: [ctx.uid] } : false,
    insert: (ctx, row) => { if (!ctx.uid || row.user_id !== ctx.uid) deny(t); return extra.insert ? extra.insert(ctx, row) : row; },
    update: (ctx, old, p) => { if (p.user_id !== undefined && p.user_id !== ctx.uid) deny(t); return extra.update ? extra.update(ctx, old, p) : p; },
    delete: (ctx, row) => row.user_id === ctx.uid
  },
  beforeUpdate: extra.touch ? (ctx, old, p) => ({ ...p, updated_at: now() }) : undefined
});
// 読むだけ（書くのは関数だけ）
const readOwn = { rules: { select: (ctx) => ctx.uid ? { where: 'user_id = ?', params: [ctx.uid] } : false } };

const sizeCheck = (max) => (ctx, row) => { if (JSON.stringify(row.data ?? {}).length > max) throw new SupaError(400, '大きすぎます', '23514'); return row; };

async function myPoints(ctx) {
  const me = ctx.uid;
  if (!me) return null;
  if (isOwner(me)) return { balance: 9999, owner: true };
  const ins = await ctx.db.prepare('insert into points (user_id, balance, trial_given) values (?, 10, 1) on conflict (user_id) do nothing').bind(me).run();
  if (ins.meta && ins.meta.changes) await ctx.db.prepare("insert into point_log (id, user_id, delta, kind) values (?, ?, 10, 'trial')").bind(crypto.randomUUID(), me).run();
  const b = await ctx.db.prepare('select balance from points where user_id=?').bind(me).first();
  return { balance: b ? b.balance : 0, owner: false, cost: { search: 2, reviews: 1, image: 3, call: 45 } };
}
// 残高から引く（足りなければ false）。D1 は1文ずつ順に動くので、「balance >= c」の条件つき更新で取り合いを防ぐ
async function spend(ctx, uid, c) {
  const r = await ctx.db.prepare('update points set balance = balance - ?, updated_at = ? where user_id = ? and balance >= ?').bind(c, now(), uid, c).run();
  return !!(r.meta && r.meta.changes);
}
async function give(ctx, uid, n) {
  await ctx.db.prepare('insert into points (user_id, balance) values (?, ?) on conflict (user_id) do update set balance = points.balance + excluded.balance, updated_at = ?').bind(uid, n, now()).run();
}
const logPoint = (ctx, uid, delta, kind, ref = null) => ctx.db.prepare('insert into point_log (id, user_id, delta, kind, ref) values (?,?,?,?,?)').bind(crypto.randomUUID(), uid, delta, kind, ref).run();
async function callBySecret(ctx, cid, secret) {
  if (!/^[0-9a-f-]{36}$/.test(String(cid || ''))) return null;
  const c = await ctx.db.prepare('select * from calls where id=?').bind(cid).first();
  if (!c || c.secret_hash !== await sha256hex(String(secret ?? ''))) return null;
  return c;
}
const jsonOf = (v, d) => { if (v === null || v === undefined) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };

export const supa = createSupa({
  auth: { allowSignup: false, appName: 'Tabibi', mailFrom: 'no-reply@tabibi.app', mailFromName: 'Tabibi' },
  tables: {
    items: { pk: ['user_id', 'id'], json: ['data'], ...own('items', { insert: sizeCheck(300000), update: (ctx, old, p) => { delete p.user_id; return p; }, touch: true }) },
    settings: { pk: ['user_id'], json: ['data'], ...own('settings', { touch: true }) },
    photos: { ...own('photos') },
    shares: { ...own('shares') },
    note_pages: {
      ...own('note_pages', {
        insert: (ctx, row) => { if (!String(row.path || '').startsWith(ctx.uid + '/')) deny('note_pages'); return row; },
        update: () => false   // 元にも update の決まりは無い（読む・作る・消すだけ）
      })
    },
    guidebooks: { json: ['page_ids'], bool: ['published'], ...own('guidebooks', { touch: true }) },
    souvenirs: { pk: ['user_id', 'id'], json: ['data'], ...own('souvenirs', { insert: sizeCheck(300000), touch: true }) },
    trip_plans: { pk: ['user_id', 'trip'], json: ['data'], ...own('trip_plans', { insert: sizeCheck(100000), touch: true }) },
    consents: { pk: ['user_id'], ...readOwn },
    calls: { json: ['request', 'result', 'transcript'], bool: ['charged', 'is_test'], ...readOwn },
    call_credits: { pk: ['user_id'], ...readOwn },
    point_log: { bool: ['refunded'], ...readOwn },
    point_orders: { ...readOwn },
    points: { pk: ['user_id'], bool: ['trial_given'], ...readOwn },
    security_events: { autoId: true, bool: ['mailed'], ...readOwn },
    ai_tickets: { bool: ['refunded'], rules: {} },
    login_fails: { pk: ['k'], rules: {} }
  },
  rpc: {
    async record_consent(ctx, { v }) {
      if (!ctx.uid || typeof v !== 'string' || v.length < 1 || v.length > 20) return false;
      const u = await ctx.db.prepare('select email from auth_users where id=?').bind(ctx.uid).first();
      await ctx.db.prepare('insert into consents (user_id, version, email, accepted_at) values (?,?,?,?) on conflict (user_id) do update set version=excluded.version, email=excluded.email, accepted_at=excluded.accepted_at').bind(ctx.uid, v, (u && u.email) || '', now()).run();
      return true;
    },
    async shared_folder(ctx, { share_id }) {
      const s = await ctx.db.prepare('select user_id, folder from shares where id=?').bind(String(share_id || '')).first();
      if (!s) return null;
      const rows = (await ctx.db.prepare('select data from items where user_id=? order by updated_at desc').bind(s.user_id).all()).results || [];
      const items = rows.map(r => jsonOf(r.data, {})).filter(d => d && d.trip === s.folder).map(d => { const { memo, srcUrl, ...rest } = d; return rest; });
      return { folder: s.folder, items };
    },
    async shared_extras(ctx, { share_id }) {
      const s = await ctx.db.prepare('select user_id, folder from shares where id=? limit 1').bind(String(share_id || '')).first();
      if (!s || !s.user_id) return null;
      const p = await ctx.db.prepare('select data from trip_plans where user_id=? and trip=?').bind(s.user_id, s.folder).first();
      let plan = p ? jsonOf(p.data, null) : null;
      if (plan && typeof plan === 'object') { const { hotel, ...rest } = plan; plan = rest; }
      const sv = (await ctx.db.prepare('select data from souvenirs where user_id=? and trip=? order by created_at').bind(s.user_id, s.folder).all()).results || [];
      return { plan, souvenirs: sv.map(r => jsonOf(r.data, {})) };
    },
    async guidebook_view(ctx, { gid }) {
      const g = await ctx.db.prepare('select * from guidebooks where id=? and published=1').bind(String(gid || '')).first();
      if (!g) return null;
      const ids = jsonOf(g.page_ids, []);
      const pageOf = async (id) => { const p = await ctx.db.prepare('select path from note_pages where id=? and user_id=?').bind(id, g.user_id).first(); return p ? p.path : null; };
      const pages = [];
      for (const id of Array.isArray(ids) ? ids : []) { const p = await pageOf(id); if (p) pages.push(p); }
      return { title: g.title, author: g.author, description: g.description, price: g.price, cover: g.cover_id ? await pageOf(g.cover_id) : null, pages };
    },
    async ai_credits_left(ctx) {
      if (!ctx.uid) return 0;
      const r = await ctx.db.prepare('select count(*) n from ai_tickets where user_id=? and day=? and refunded=0').bind(ctx.uid, jstDay()).first();
      return Math.max(0, 3 - r.n);
    },
    async use_ai_credit(ctx) {
      if (!ctx.uid) return null;
      const id = crypto.randomUUID();
      // 1日3回まで。数えると入れるを1つの文にして、同時に押しても超えないようにする
      const r = await ctx.db.prepare('insert into ai_tickets (id, user_id, day) select ?, ?, ? where (select count(*) from ai_tickets where user_id=? and day=? and refunded=0) < 3').bind(id, ctx.uid, jstDay(), ctx.uid, jstDay()).run();
      return r.meta && r.meta.changes ? id : null;
    },
    async refund_ai_credit(ctx, { ticket }) {
      if (ctx.uid) await ctx.db.prepare('update ai_tickets set refunded=1 where id=? and user_id=?').bind(String(ticket || ''), ctx.uid).run();
      return null;
    },
    async log_security_event(ctx, { k, dev }) {
      if (!ctx.uid || !['login', 'share_create', 'share_delete', 'guide_publish'].includes(k)) return null;
      const t = new Date(Date.now() - 600000).toISOString();
      if (await ctx.db.prepare('select 1 from security_events where user_id=? and kind=? and created_at > ?').bind(ctx.uid, k, t).first()) return null;
      const r = await ctx.db.prepare('insert into security_events (user_id, kind, device) values (?,?,?) returning id').bind(ctx.uid, k, String(dev || '').slice(0, 80)).first();
      return r ? r.id : null;
    },
    async mark_security_event_mailed(ctx, { eid }) {
      if (!ctx.uid) return false;
      const r = await ctx.db.prepare('update security_events set mailed=1 where id=? and user_id=?').bind(+eid || 0, ctx.uid).run();
      return !!(r.meta && r.meta.changes);
    },
    async login_try(ctx, { key }) {
      if (typeof key !== 'string' || key.length < 8 || key.length > 64) return 0;
      const day = new Date(Date.now() - 86400e3).toISOString();
      await ctx.db.prepare('delete from login_fails where last_at < ?').bind(day).run();
      await ctx.db.prepare('insert into login_fails (k, n, last_at) values (?, 0, ?) on conflict (k) do nothing').bind(key, now()).run();
      const r = await ctx.db.prepare('select * from login_fails where k=?').bind(key).first();
      if (r.until_at && r.until_at > now()) return Math.ceil((Date.parse(r.until_at) - Date.now()) / 1000);
      let n = Date.now() - Date.parse(r.last_at) >= 30 * 60e3 ? 0 : r.n;
      n += 1;
      if (n >= 5) { await ctx.db.prepare('update login_fails set n=0, last_at=?, until_at=? where k=?').bind(now(), new Date(Date.now() + 30 * 60e3).toISOString(), key).run(); return 1800; }
      await ctx.db.prepare('update login_fails set n=?, last_at=? where k=?').bind(n, now(), key).run();
      return 0;
    },
    async login_ok(ctx, { key }) {
      if (typeof key !== 'string' || key.length < 8 || key.length > 64) return 0;
      await ctx.db.prepare('update login_fails set n=0, until_at=null where k=?').bind(key).run();
      return 0;
    },
    point_cost(ctx, { kind }) { return COST[kind] ?? null; },
    my_points: (ctx) => myPoints(ctx),
    async my_call_credits(ctx) {
      if (!ctx.uid) return null;
      if (isOwner(ctx.uid)) return { left: 999, owner: true, points: 9999 };
      const p = await myPoints(ctx);
      return { left: Math.floor(p.balance / 45), owner: false, points: p.balance };
    },
    async points_spend(ctx, { kind }) {
      const c = COST[kind];
      if (!ctx.uid || c == null || kind === 'call') return null;
      if (isOwner(ctx.uid)) return 'owner';
      await myPoints(ctx);
      if (!(await spend(ctx, ctx.uid, c))) return null;
      const id = crypto.randomUUID();
      await ctx.db.prepare('insert into point_log (id, user_id, delta, kind) values (?,?,?,?)').bind(id, ctx.uid, -c, kind).run();
      return id;
    },
    async points_refund(ctx, { ticket }) {
      if (!ctx.uid || !/^[0-9a-f-]{36}$/.test(String(ticket || ''))) return false;
      const t = new Date(Date.now() - 600000).toISOString();
      const l = await ctx.db.prepare("select * from point_log where id=? and user_id=? and delta<0 and refunded=0 and kind in ('search','reviews','image') and created_at > ?").bind(ticket, ctx.uid, t).first();
      if (!l) return false;
      const r = await ctx.db.prepare('update point_log set refunded=1 where id=? and refunded=0').bind(l.id).run();
      if (!(r.meta && r.meta.changes)) return false;
      await ctx.db.prepare('update points set balance = balance - ?, updated_at=? where user_id=?').bind(l.delta, now(), ctx.uid).run();
      await logPoint(ctx, ctx.uid, -l.delta, 'refund', l.id);
      return true;
    },
    // 買ったポイントを足す（Stripe で支払い済みを確かめたサーバーだけが呼ぶ。管理者の権限のときだけ）
    async points_grant(ctx, { order_id }) {
      if (!ctx.admin) throw new SupaError(403, 'permission denied for function points_grant', '42501');
      const o = await ctx.db.prepare('select * from point_orders where id=?').bind(String(order_id || '')).first();
      if (!o || o.status === 'paid') return false;
      const r = await ctx.db.prepare("update point_orders set status='paid', paid_at=? where id=? and status <> 'paid'").bind(now(), o.id).run();
      if (!(r.meta && r.meta.changes)) return false;
      await give(ctx, o.user_id, o.points);
      await logPoint(ctx, o.user_id, o.points, 'buy', o.id);
      return true;
    },
    // ---- タビビコール ----
    async call_start(ctx, { p, secret }) {
      const me = ctx.uid;
      if (!me || typeof secret !== 'string' || secret.length < 32) return null;
      p = p || {};
      const owner = isOwner(me), test = p.is_test === true || p.is_test === 'true';
      if (test && !owner) return null;
      const pays = !owner || test;
      const t10 = new Date(Date.now() - 600000).toISOString();
      if (await ctx.db.prepare("select 1 from calls where user_id=? and status in ('calling','ringing','talking') and created_at > ?").bind(me, t10).first()) return null;
      if (pays) {
        if (!owner) await myPoints(ctx);
        if (!(await spend(ctx, me, 45))) return null;
      }
      const id = crypto.randomUUID();
      await ctx.db.prepare('insert into calls (id, user_id, place_id, place_name, phone, lang, request, secret_hash, charged, is_test) values (?,?,?,?,?,?,?,?,?,?)')
        .bind(id, me, String(p.place_id || '').slice(0, 300), String(p.place_name || '').slice(0, 200), String(p.phone || ''), String(p.lang || ''), JSON.stringify(p.request ?? {}), await sha256hex(secret), pays ? 1 : 0, test ? 1 : 0).run();
      if (pays) await logPoint(ctx, me, -45, 'call', id);
      return id;
    },
    async call_brief(ctx, { cid, secret }) {
      const c = await callBySecret(ctx, cid, secret);
      return c ? { place_name: c.place_name, lang: c.lang, request: jsonOf(c.request, {}), is_test: !!c.is_test, status: c.status } : null;
    },
    async call_update(ctx, { cid, secret, patch }) {
      const c = await callBySecret(ctx, cid, secret);
      if (!c) return false;
      patch = patch || {};
      let st = patch.status ?? null;
      if (st && ['done', 'no_answer', 'busy', 'failed', 'canceled'].includes(c.status) && ['calling', 'ringing', 'talking'].includes(st)) st = null;
      if (st && !['calling', 'ringing', 'talking', 'done', 'no_answer', 'busy', 'failed', 'canceled'].includes(st)) st = null;
      const outcome = ['booked', 'declined', 'alternative', 'unclear'].includes(patch.outcome) ? patch.outcome : c.outcome;
      const dur = patch.duration !== undefined && patch.duration !== null && !isNaN(parseInt(patch.duration)) ? parseInt(patch.duration) : c.duration;
      await ctx.db.prepare('update calls set status=?, outcome=?, result=?, transcript=?, call_sid=?, duration=?, updated_at=? where id=?')
        .bind(st || c.status, outcome ?? null, patch.result !== undefined && patch.result !== null ? JSON.stringify(patch.result) : c.result, patch.transcript !== undefined && patch.transcript !== null ? JSON.stringify(patch.transcript) : c.transcript,
          patch.call_sid != null ? String(patch.call_sid).slice(0, 64) : c.call_sid, dur ?? null, now(), c.id).run();
      if (['no_answer', 'busy', 'failed', 'canceled'].includes(st) && c.charged) {
        const back = 45 * Math.max(c.tickets, 1);
        const r = await ctx.db.prepare('update calls set charged=0, tickets=0 where id=? and charged=1').bind(c.id).run();
        if (r.meta && r.meta.changes) { await give(ctx, c.user_id, back); await logPoint(ctx, c.user_id, back, 'refund', c.id); }
      }
      return true;
    },
    async call_extend(ctx, { cid, secret, use }) {
      const c = await callBySecret(ctx, cid, secret);
      if (!c || !['calling', 'ringing', 'talking'].includes(c.status) || c.tickets >= 10) return false;
      const owner = isOwner(c.user_id) && !c.is_test;
      if (!use) {
        if (owner) return true;
        const b = await ctx.db.prepare('select balance from points where user_id=?').bind(c.user_id).first();
        return (b ? b.balance : 0) >= 45;
      }
      if (!owner) {
        if (!(await spend(ctx, c.user_id, 45))) return false;
        await logPoint(ctx, c.user_id, -45, 'call', c.id);
      }
      await ctx.db.prepare('update calls set tickets = tickets + 1, updated_at=? where id=?').bind(now(), c.id).run();
      return true;
    }
  },
  buckets: {
    photos: {
      binding: 'FILES', prefix: 'photos/', maxBytes: 5242880, mime: ['image/jpeg'],
      read: (ctx, path) => !!ctx.uid && path.split('/')[0] === ctx.uid,
      list: (ctx, prefix) => !!ctx.uid && prefix.split('/')[0] === ctx.uid,
      write: (ctx, path) => !!ctx.uid && path.split('/')[0] === ctx.uid
    },
    guide: {
      binding: 'FILES', prefix: 'guide/', maxBytes: 5242880, mime: ['image/jpeg'],
      // 自分の物か、公開したガイドブックに使っている絵（guide_object_public）
      read: async (ctx, path) => {
        if (ctx.uid && path.split('/')[0] === ctx.uid) return true;
        const gs = (await ctx.db.prepare('select g.user_id, g.cover_id, g.page_ids from guidebooks g join note_pages p on p.user_id = g.user_id where g.published = 1 and p.path = ?').bind(path).all()).results || [];
        const page = await ctx.db.prepare('select id from note_pages where path=?').bind(path).first();
        return !!page && gs.some(g => g.cover_id === page.id || jsonOf(g.page_ids, []).includes(page.id));
      },
      list: (ctx, prefix) => !!ctx.uid && prefix.split('/')[0] === ctx.uid,
      write: (ctx, path) => !!ctx.uid && path.split('/')[0] === ctx.uid
    }
  }
});

// D1 に無い表（Supabase には未適用だったが、画面が使う表）を作る
export const EXTRA_SCHEMA = `
create table if not exists souvenirs (user_id text not null, id text not null check (length(id) between 1 and 64), trip text not null default '' check (length(trip) <= 60), data text not null, created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), primary key (user_id, id));
create index if not exists souvenirs_user_trip on souvenirs (user_id, trip);
create table if not exists trip_plans (user_id text not null, trip text not null check (length(trip) between 1 and 60), data text not null, created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')), primary key (user_id, trip));
`;
