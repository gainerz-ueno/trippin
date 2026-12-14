// 「行ったお店まとめ画像」を HTML 文字列にする（画像づくりに AI は使わない。決まった型に写真と文字を流し込むだけ）
// 画面（MatomeMaker）では、この文字列をそのまま html-to-image で画像にする。試験でも同じ関数を使う
import { makeQr, qrPath } from '../../lib/qr.js';
import { bboxOf, fitBbox, cuteMapSvg, OSM_CREDIT } from '../../lib/osmmap.js';
import { esc, polaroid, brandFooter, sticker, iconKind, TILTS, TAPES } from './kit.js';

export const MATOME_SIZE = { w: 1080, h: 1920 }; // スマホ縦長（Threads・インスタのストーリー）
export const MATOME_MAX = 6;
export const APP_URL = 'https://tabibi.jp/';
const HEAD_H = 220, MAP_MIN = 310, FOOT_H = 250, GAPS = 70;
const MAP_W = 936;

// お店の数に合わせた配置：少ないときは写真を大きく・地図も広く（下があきすぎないように）
export function layout(n) {
  const cols = n <= 1 ? 1 : 2;
  const rows = Math.max(1, Math.ceil(n / cols));
  const free = MATOME_SIZE.h - HEAD_H - FOOT_H - GAPS;
  const cellH = Math.min(n <= 1 ? 560 : 440, Math.floor((free - MAP_MIN) / rows));
  const mapH = MAP_MIN + Math.min(Math.max(free - rows * cellH - MAP_MIN, 0), 420);
  return { cols, rows, cellH, photoH: Math.max(150, cellH - 110), polW: cols === 1 ? 560 : 420, mapH, mapInnerH: mapH - 66 };
}

// 地図に使う範囲（お店の位置から、地図の枠の縦横比に広げたもの）。画面側は、この範囲で OpenStreetMap に問い合わせる
// count＝まとめ画像にのせるお店の数（位置のないお店も含む。配置が数で決まるため）
export function mapBbox(spots, count = (spots || []).length) {
  const b = bboxOf((spots || []).slice(0, MATOME_MAX).filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng)));
  return b ? fitBbox(b, MAP_W, layout(Math.min(count, MATOME_MAX)).mapInnerH) : null;
}

export function qrSvg(url = APP_URL) {
  const q = makeQr(url);
  const m = 2; // 余白（白）
  const s = q.size + m * 2;
  return `<svg class="mt-qrsvg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" width="170" height="170" style="width:170px;height:170px" shape-rendering="crispEdges" role="img" aria-label="Tabibiのダウンロード用QRコード"><rect width="${s}" height="${s}" fill="#fff"/><path transform="translate(${m} ${m})" d="${qrPath(q)}" fill="#3B2A45"/></svg>`;
}

// data = { title, sub, dateText, spots:[{name, category, photo, lat, lng}], osm }
export function matomeHtml(data, { appUrl = APP_URL } = {}) {
  const spots = (data.spots || []).slice(0, MATOME_MAX).map((s, i) => ({ ...s, n: i + 1 }));
  const L = layout(spots.length);
  const withPos = spots.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  const bbox = mapBbox(withPos, spots.length);
  const mapSvg = bbox ? cuteMapSvg({ osm: data.osm || null, bbox, spots: withPos, W: MAP_W, H: L.mapInnerH }) : '';
  const lastWide = L.cols === 2 && spots.length % 2 === 1; // 奇数のとき、最後の1枚は真ん中に
  const cells = spots.map((s, i) => `<div class="mt-cell${lastWide && i === spots.length - 1 ? ' wide' : ''}">${polaroid({ n: s.n, name: s.name, kind: iconKind(s.category), label: s.category, photo: s.photo, tilt: TILTS[i % TILTS.length], tapeColor: TAPES[i % TAPES.length], style: `--ph-h:${L.photoH}px;--pol-w:${L.polW}px`, iconPx: Math.min(104, Math.round(L.photoH * 0.42)) })}</div>`).join('');
  return `<div class="mt" style="width:${MATOME_SIZE.w}px;height:${MATOME_SIZE.h}px">
<header class="mt-head" style="height:${HEAD_H}px">${sticker('star', 'left:52px;top:34px;width:84px;transform:rotate(-14deg)')}${sticker('heart', 'right:60px;top:26px;width:76px;transform:rotate(12deg)')}${sticker('spark', 'right:176px;top:140px;width:46px')}
<p class="mt-sub"><span>${esc(data.sub || '行ったお店まとめ')}</span></p>
<h1 class="mt-title">${esc(data.title || '')}</h1>${data.dateText ? `<p class="mt-date">${esc(data.dateText)}</p>` : ''}</header>
<main class="mt-grid" style="grid-template-columns:repeat(${L.cols},1fr);grid-template-rows:repeat(${L.rows},${L.cellH}px)">${cells}</main>
${mapSvg ? `<section class="mt-map" style="height:${L.mapH}px">${sticker('cloud', 'left:-26px;top:-34px;width:96px')}<p class="mt-maph">おでかけマップ</p><div class="mt-mapbox" style="height:${L.mapInnerH}px">${mapSvg}</div>${data.osm ? `<p class="mt-credit">地図：${esc(OSM_CREDIT)}</p>` : ''}</section>` : ''}
${brandFooter({ qrSvg: qrSvg(appUrl), height: FOOT_H })}
</div>`;
}
