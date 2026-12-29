// cfsupa（画面側）：supabase-js と同じ書き方で、同じサイトの /api/sb/ に問い合わせる。
// createClient(url, key) の url と key は使わない（今までの呼び方のまま動くように受け取るだけ）。
import { makeBuilder } from './builder.mjs';

export function createClient(_url, _key, opts = {}) {
  const base = (opts.cfsupaBase || '') + '/api/sb';
  const SKEY = 'cfsupa.auth.' + (typeof location !== 'undefined' ? location.host : 'x');
  const store = opts.auth && opts.auth.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  const listeners = new Set();
  let session = null;
  try { session = JSON.parse(store && store.getItem(SKEY) || 'null'); } catch { session = null; }

  const authErr = (j, status) => { const e = new Error((j && (j.error && j.error.message || j.message)) || 'エラー'); e.name = 'AuthApiError'; e.status = status; e.code = j && j.error && j.error.code; return e; };
  function save(s) { session = s; try { s ? store.setItem(SKEY, JSON.stringify(s)) : store.removeItem(SKEY); } catch { } }
  function emit(ev, s) { for (const cb of [...listeners]) { try { cb(ev, s); } catch (e) { console.error(e); } } }

  let refreshing = null;
  async function refresh() {
    if (!session || !session.refresh_token) return null;
    if (!refreshing) refreshing = (async () => {
      const r = await fetch(base + '/auth/token?grant_type=refresh_token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: session.refresh_token }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { if (r.status === 400) { save(null); emit('SIGNED_OUT', null); } return null; }
      save(j); emit('TOKEN_REFRESHED', j); return j;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  async function current() {
    if (session && session.expires_at && session.expires_at * 1000 < Date.now() + 60000) await refresh();
    return session;
  }
  async function headers(extra = {}) {
    const s = await current();
    return { ...extra, ...(s ? { Authorization: 'Bearer ' + s.access_token } : {}) };
  }
  async function call(path, body, method = 'POST') {
    const r = await fetch(base + path, { method, headers: await headers({ 'Content-Type': 'application/json' }), body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return { r, j };
  }

  // メールのリンク・Google から戻ったとき（#access_token=…）にログインの状態を受け取る
  let initType = null, initError = null;
  if (typeof location !== 'undefined' && /access_token=|error=/.test(location.hash)) {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get('access_token')) {
      const now = Math.floor(Date.now() / 1000);
      save({ access_token: p.get('access_token'), refresh_token: p.get('refresh_token'), token_type: 'bearer', expires_in: +p.get('expires_in') || 3600, expires_at: +p.get('expires_at') || now + 3600, user: null });
      initType = p.get('type');
    } else initError = { message: p.get('error_description') || p.get('error'), code: p.get('error_code') };
    try { history.replaceState(null, '', location.pathname + location.search); } catch { }
  }
  const ready = (async () => {
    if (session && !session.user) {
      const { r, j } = await call('/auth/user', undefined, 'GET');
      if (r.ok) save({ ...session, user: j }); else save(null);
    }
  })();

  const auth = {
    async getSession() { await ready; return { data: { session: await current() }, error: null }; },
    async getUser(jwt) {
      await ready;
      const r = await fetch(base + '/auth/user', { headers: jwt ? { Authorization: 'Bearer ' + jwt } : await headers() });
      const j = await r.json().catch(() => ({}));
      return r.ok ? { data: { user: j }, error: null } : { data: { user: null }, error: authErr(j, r.status) };
    },
    onAuthStateChange(cb) {
      listeners.add(cb);
      ready.then(async () => {
        const s = await current();
        if (!listeners.has(cb)) return;
        cb('INITIAL_SESSION', s);
        if (initType && s) cb(initType === 'recovery' ? 'PASSWORD_RECOVERY' : 'SIGNED_IN', s);
      });
      return { data: { subscription: { id: Math.random(), unsubscribe: () => listeners.delete(cb) } } };
    },
    async signInWithPassword({ email, password }) {
      const { r, j } = await call('/auth/token?grant_type=password', { email, password });
      if (!r.ok) return { data: { user: null, session: null }, error: authErr(j, r.status) };
      save(j); emit('SIGNED_IN', j); return { data: { user: j.user, session: j }, error: null };
    },
    async signUp({ email, password, options = {} }) {
      const { r, j } = await call('/auth/signup', { email, password, data: options.data, redirect_to: options.emailRedirectTo });
      if (!r.ok) return { data: { user: null, session: null }, error: authErr(j, r.status) };
      if (j.access_token) { save(j); emit('SIGNED_IN', j); return { data: { user: j.user, session: j }, error: null }; }
      return { data: { user: j.user, session: null }, error: null };
    },
    async signInWithOtp({ email, options = {} }) {
      const { r, j } = await call('/auth/otp', { email, create_user: options.shouldCreateUser !== false, redirect_to: options.emailRedirectTo });
      return r.ok ? { data: { user: null, session: null }, error: null } : { data: {}, error: authErr(j, r.status) };
    },
    async resetPasswordForEmail(email, options = {}) {
      const { r, j } = await call('/auth/recover', { email, redirect_to: options.redirectTo });
      return r.ok ? { data: {}, error: null } : { data: null, error: authErr(j, r.status) };
    },
    async updateUser(attrs) {
      const { r, j } = await call('/auth/user', attrs, 'PUT');
      if (!r.ok) return { data: { user: null }, error: authErr(j, r.status) };
      if (session) { save({ ...session, user: j }); emit('USER_UPDATED', session); }
      return { data: { user: j }, error: null };
    },
    async setSession({ access_token, refresh_token }) {
      save({ access_token, refresh_token, expires_at: Math.floor(Date.now() / 1000) + 60, user: null });
      const s = await refresh();
      if (!s) return { data: { session: null, user: null }, error: authErr({ message: 'Invalid session' }, 400) };
      emit('SIGNED_IN', s); return { data: { session: s, user: s.user }, error: null };
    },
    async refreshSession() { const s = await refresh(); return { data: { session: s, user: s && s.user }, error: s ? null : authErr({ message: 'no session' }, 400) }; },
    async signInWithOAuth({ provider, options = {} }) {
      const u = base + '/auth/authorize?provider=' + encodeURIComponent(provider) + '&redirect_to=' + encodeURIComponent(options.redirectTo || location.href);
      if (!options.skipBrowserRedirect) location.assign(u);
      return { data: { provider, url: u }, error: null };
    },
    async signOut() {
      try { await call('/auth/logout', {}); } catch { }
      save(null); emit('SIGNED_OUT', null); return { error: null };
    },
    mfa: {
      async listFactors() {
        const { r, j } = await call('/auth/factors', undefined, 'GET');
        if (!r.ok) return { data: null, error: authErr(j, r.status) };
        const all = j.map(f => ({ ...f, factor_type: f.factor_type || 'totp' }));
        return { data: { all, totp: all.filter(f => f.status === 'verified'), phone: [] }, error: null };
      },
      async enroll({ factorType = 'totp', friendlyName } = {}) {
        const { r, j } = await call('/auth/factors', { factor_type: factorType, friendly_name: friendlyName });
        return r.ok ? { data: j, error: null } : { data: null, error: authErr(j, r.status) };
      },
      async unenroll({ factorId }) {
        const { r, j } = await call('/auth/factors/' + encodeURIComponent(factorId), undefined, 'DELETE');
        return r.ok ? { data: j, error: null } : { data: null, error: authErr(j, r.status) };
      },
      async challenge({ factorId }) { return { data: { id: 'c-' + factorId, type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 }, error: null }; },
      async verify({ factorId, code }) { return auth.mfa.challengeAndVerify({ factorId, code }); },
      async challengeAndVerify({ factorId, code }) {
        const { r, j } = await call('/auth/factors/' + encodeURIComponent(factorId) + '/verify', { code });
        if (!r.ok) return { data: null, error: authErr(j, r.status) };
        save(j); emit('MFA_CHALLENGE_VERIFIED', j); return { data: j, error: null };
      },
      async getAuthenticatorAssuranceLevel() {
        const s = await current();
        let aal = null;
        try { aal = s ? JSON.parse(atob(s.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).aal || 'aal1' : null; } catch { }
        let next = aal;
        if (s) { const f = await auth.mfa.listFactors(); if (f.data && f.data.totp.length) next = 'aal2'; }
        return { data: { currentLevel: aal, nextLevel: next, currentAuthenticationMethods: [] }, error: null };
      }
    },
    async exchangeCodeForSession() { await ready; return { data: { session: await current() }, error: initError }; },
    _initError: () => initError
  };

  const run = async (q) => {
    const body = { ...q }; const signal = body._signal; delete body._signal; delete body._throw;
    try {
      const r = await fetch(base + '/query', { method: 'POST', headers: await headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body), signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) return { data: null, error: j.error || { message: 'error ' + r.status }, count: null, status: r.status, statusText: '' };
      return { data: j.data, error: null, count: j.count ?? null, status: r.status, statusText: 'OK' };
    } catch (e) { return { data: null, error: { message: String(e && e.message || e), name: e && e.name }, count: null, status: 0 }; }
  };

  async function rpc(name, args) {
    const p = call('/rpc/' + encodeURIComponent(name), args || {}).then(({ r, j }) => r.ok && !j.error ? { data: j.data, error: null, status: r.status } : { data: null, error: j.error || { message: 'error ' + r.status }, status: r.status });
    // supabase-js では rpc(...).single() / .maybeSingle() と書けるので、それも受け取る
    const pick = (single) => p.then(x => {
      if (x.error) return x;
      const d = Array.isArray(x.data) ? x.data : (x.data == null ? [] : [x.data]);
      if (d.length > 1 || (single && !d.length)) return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } };
      return { data: d[0] ?? null, error: null };
    });
    return Object.assign(p, { single: () => pick(true), maybeSingle: () => pick(false), throwOnError: () => p.then(x => { if (x.error) throw x.error; return x; }) });
  }

  const storage = {
    from(bucket) {
      const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
      return {
        async upload(path, file, o = {}) {
          const r = await fetch(`${base}/storage/object/${bucket}/${enc(path)}`, { method: 'POST', headers: await headers({ 'Content-Type': o.contentType || (file && file.type) || 'application/octet-stream', 'x-upsert': o.upsert ? 'true' : 'false', ...(o.cacheControl ? { 'cache-control': 'max-age=' + o.cacheControl } : {}) }), body: file });
          const j = await r.json().catch(() => ({}));
          return r.ok ? { data: j, error: null } : { data: null, error: { message: j.error && j.error.message || 'upload error', statusCode: String(r.status) } };
        },
        async update(path, file, o = {}) { return this.upload(path, file, { ...o, upsert: true }); },
        async list(prefix = '', o = {}) {
          const { r, j } = await call(`/storage/list/${bucket}`, { prefix, ...o });
          return r.ok ? { data: j, error: null } : { data: null, error: j.error || { message: 'list error' } };
        },
        async createSignedUrl(path, expiresIn, o = {}) {
          const { r, j } = await call(`/storage/sign/${bucket}`, { paths: [path], expiresIn });
          const x = r.ok && Array.isArray(j) ? j[0] : null;
          if (!x || x.error) return { data: null, error: { message: (x && x.error) || (j.error && j.error.message) || 'Object not found' } };
          return { data: { signedUrl: x.signedUrl + (o.download ? '&download' : '') }, error: null };
        },
        async createSignedUrls(paths, expiresIn) {
          const { r, j } = await call(`/storage/sign/${bucket}`, { paths, expiresIn });
          return r.ok ? { data: j, error: null } : { data: null, error: j.error || { message: 'sign error' } };
        },
        getPublicUrl(path) { return { data: { publicUrl: `${location.origin}${base}/storage/public/${bucket}/${enc(path)}` } }; },
        async download(path) {
          const s = await this.createSignedUrl(path, 60);
          if (s.error) return { data: null, error: s.error };
          const r = await fetch(s.data.signedUrl);
          return r.ok ? { data: await r.blob(), error: null } : { data: null, error: { message: 'download error' } };
        },
        async remove(paths) {
          const { r, j } = await call(`/storage/remove/${bucket}`, { paths });
          return r.ok ? { data: j, error: null } : { data: null, error: j.error || { message: 'remove error' } };
        }
      };
    }
  };

  const functions = {
    async invoke(name, o = {}) {
      const isJson = o.body === undefined || (typeof o.body === 'object' && !(o.body instanceof Blob) && !(o.body instanceof FormData));
      const r = await fetch(base + '/functions/' + encodeURIComponent(name), { method: 'POST', headers: await headers({ ...(isJson ? { 'Content-Type': 'application/json' } : {}), ...(o.headers || {}) }), body: isJson ? JSON.stringify(o.body || {}) : o.body });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) { const e = new Error(j.error && j.error.message || 'Edge Function returned a non-2xx status code'); e.name = 'FunctionsHttpError'; e.context = { status: r.status, json: async () => j }; return { data: null, error: e }; }
      return { data: j.data !== undefined ? j.data : j, error: null };
    }
  };

  // Realtime の代わり：購読があるあいだ、数秒ごとに変わった行を聞きに行く
  const channels = new Set();
  let since = null, bsince = null, timer = null, keySeq = 0;
  const sender = Math.random().toString(36).slice(2, 12);
  const POLL = opts.realtimePollMs || 2000;
  async function poll() {
    timer = null;
    const subs = [];
    const topics = [];
    for (const ch of channels) for (const h of ch._handlers) {
      if (h.kind === 'broadcast') topics.push({ key: h.key, topic: ch.topic, event: h.filter.event || '*' });
      else subs.push({ key: h.key, table: h.filter.table, event: h.filter.event, filter: h.filter.filter });
    }
    if (!subs.length && !topics.length) return;
    try {
      const { r, j } = await call('/changes', { since, subs, topics, bsince, sender });
      if (r.ok) {
        since = j.since; if (j.bsince !== undefined) bsince = j.bsince;
        for (const c of j.changes || []) for (const ch of channels) for (const h of ch._handlers) if (h.key === c.key) { try { h.cb(c); } catch (e) { console.error(e); } }
        for (const b of j.broadcasts || []) for (const ch of channels) for (const h of ch._handlers) if (h.key === b.key) { try { h.cb({ type: 'broadcast', event: b.event, payload: b.payload }); } catch (e) { console.error(e); } }
      }
    } catch { }
    if (channels.size && typeof document !== 'undefined') timer = setTimeout(poll, document.hidden ? POLL * 4 : POLL);
  }
  function channel(name) {
    const ch = {
      topic: name, _handlers: [], _status: 'closed',
      on(type, filter, cb) {
        if (type === 'postgres_changes' || type === 'broadcast') ch._handlers.push({ key: 'k' + (++keySeq), kind: type, filter: filter || {}, cb });
        return ch;   // presence は使っていないので受け取るだけ
      },
      subscribe(cb) {
        channels.add(ch); ch._status = 'joined';
        (since !== null && bsince !== null ? Promise.resolve() : call('/changes', { since: null, subs: [], bsince: null, sender }).then(({ j }) => { if (since === null) since = j.since || 0; if (bsince === null) bsince = j.bsince || 0; })).then(() => {
          if (cb) cb('SUBSCRIBED');
          if (!timer) timer = setTimeout(poll, POLL);
        });
        return ch;
      },
      async unsubscribe() { channels.delete(ch); ch._status = 'closed'; return 'ok'; },
      async send(msg) {
        if (!msg || msg.type !== 'broadcast') return 'ok';
        const { r } = await call('/broadcast', { topic: name, event: msg.event, payload: msg.payload, sender });
        if (r.ok && !timer && channels.size) timer = setTimeout(poll, 300);
        return r.ok ? 'ok' : 'error';
      }
    };
    return ch;
  }

  return {
    auth, rpc, storage, functions, channel,
    from: (t) => makeBuilder(t, run),
    schema: () => ({ from: (t) => makeBuilder(t, run), rpc }),
    removeChannel: async (ch) => { if (ch) await ch.unsubscribe(); return 'ok'; },
    removeAllChannels: async () => { channels.clear(); return []; },
    getChannels: () => [...channels]
  };
}
export default { createClient };
