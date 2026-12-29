// Cloudflare の入口（Worker）。
// ・画面とほとんどの機能は、@opennextjs/cloudflare で Cloudflare 用に組み立てた Next.js（.open-next/worker.js）がそのまま動かす
// ・「AIで作る」の絵を描く部分だけは sharp（画像の切り貼り・縮小の部品）が要るので「コンテナ」で動かす（下の NoteAi）
//   使わない時間が続くとコンテナは眠り、費用はかからない。次に使うときは数秒で起き上がる（AIが描く時間に比べればわずか）
import { Container } from '@cloudflare/containers';
import { DurableObject } from 'cloudflare:workers';
import handler from '../.open-next/worker.js';
import { handleWs, handleStatus, handleShopbot } from './call.js';
// 2026-12-29 Supabase の代わり（D1・R2）。画面は /api/sb/、サーバーの処理は app/lib/sb-fetch.js から同じ Worker の中で呼ぶ
import { supa, EXTRA_SCHEMA } from './supa-config.mjs';

let schemaReady = null;
function prepare(env) {
  globalThis.__TABIBI_SUPA = supa;
  globalThis.__TABIBI_ENV = env;
  // 元の Supabase に無かった表（おみやげ・旅の予定）を、無ければ作る（1つの Worker で1回だけ）
  if (!schemaReady && env.DB) schemaReady = env.DB.exec(EXTRA_SCHEMA.trim()).catch((e) => { schemaReady = null; console.error('schema', e); });
  return schemaReady;
}

export class NoteAi extends Container {
  defaultPort = 8080;
  // 10分使われなければ眠る
  sleepAfter = '10m';
  // 画像AI（Gemini）と Supabase への通信に必要
  enableInternet = true;

  constructor(ctx, env) {
    super(ctx, env);
    // コンテナに渡すのは、絵を描くのに要る鍵だけ
    this.envVars = { GEMINI_API_KEY: env.GEMINI_API_KEY || '', PORT: '8080', NODE_ENV: 'production' };
    // 無料の人の「AIで作る」に使う安いAIの名前（入れていなければ draw.js の決まった名前）
    if (env.NOTEAI_MODEL_FREE) this.envVars.NOTEAI_MODEL_FREE = env.NOTEAI_MODEL_FREE;
  }

  // 届いた注文をコンテナに渡す。
  // （Next.js 側の仕組みが「Request」の形を入れ替えているため、そのままだと渡せない。中身を取り出して渡し直す）
  async fetch(request) {
    return this.containerFetch(request.url, { method: request.method, headers: request.headers, body: request.body });
  }
}

// タビビコールの会話を受け持つ部屋（電話1本につき1つ）。
// 2026-11-22 社長の電話テストで、ふつうの Worker のまま長い会話をつないでいたため、Cloudflare に途中で打ち切られた（loadShed・74秒で切断）。
// 長くつなぎっぱなしにする通話は、打ち切られにくい Durable Object で受け持つ
export class CallRoom extends DurableObject {
  async fetch(request) {
    await prepare(this.env);
    return handleWs(request, this.env, this.ctx);
  }
}

export default {
  async fetch(request, env, ctx) {
    // お店の写真（/api/photo）の転送先は、Vercel のときと同じく1日覚えておく（Google に何度も取りに行かず、費用を抑える）
    const url = new URL(request.url);
    await prepare(env);
    if (url.pathname.startsWith('/api/sb/')) return supa.handle(request, env, ctx);
    // タビビコール：電話の会話と電話の状態（Twilio から来る。中身は cloudflare/call.js）
    if (url.pathname === '/call/ws') {
      const c = url.searchParams.get('c') || '';
      if (!/^[0-9a-f-]{36}$/.test(c) || !env.CALLROOM) return handleWs(request, env, ctx);
      return env.CALLROOM.get(env.CALLROOM.idFromName(c)).fetch(request);
    }
    if (url.pathname === '/call/status') return handleStatus(request, env);
    if (url.pathname === '/call/shopbot') return handleShopbot(request, env); // 電話テスト用のお店役
    if (request.method === 'GET' && url.pathname === '/api/photo') {
      const cache = caches.default;
      const hit = await cache.match(request);
      if (hit) return hit;
      const res = await handler.fetch(request, env, ctx);
      if (res.status === 302) ctx.waitUntil(cache.put(request, res.clone()));
      return res;
    }
    return handler.fetch(request, env, ctx);
  },
};
