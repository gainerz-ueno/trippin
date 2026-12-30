// 行ったお店まとめ画像の試験：かならず入るもの・可愛さの印・安全（文字・画像の住所）・地図
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { matomeHtml, layout, MATOME_SIZE } from '../app/note/matome/render.js';
import { safeSrc, esc, iconKind } from '../app/note/matome/kit.js';
import { fetchOsm, bboxOf, fitBbox, makeProjector, overpassQuery, parseOverpass, cuteMapSvg, OSM_CREDIT } from '../app/lib/osmmap.js';

// 見本（画面の確認用）。写真は public にある見本の絵で代用、道は見本の格子
const SPOTS = [
  { name: 'ワット・アルン', category: '観光', photo: '/note/taste-pop.jpg', lat: 13.7437, lng: 100.4888 },
  { name: 'ルンピニ公園そばのカフェ', category: 'カフェ', photo: '/note/taste-genki.jpg', lat: 13.7314, lng: 100.5414 },
  { name: 'カオマンガイの屋台', category: '昼食', photo: null, lat: 13.7468, lng: 100.5350 },
  { name: 'チャトゥチャック市場', category: '買物', photo: '/note/taste-yumekawa.jpg', lat: 13.7999, lng: 100.5500 },
  { name: 'ホテルのプール', category: 'その他', photo: null, lat: 13.7563, lng: 100.5018 },
  { name: '夜のマッサージ', category: '美容', photo: '/note/taste-otona.jpg', lat: 13.7600, lng: 100.5300 },
];
function sampleOsm(b) {
  const roads = [], water = [{ line: [[b.s, b.w + (b.e - b.w) * 0.1], [b.s + (b.n - b.s) * 0.5, b.w + (b.e - b.w) * 0.2], [b.n, b.w + (b.e - b.w) * 0.12]], area: false }];
  for (let i = 1; i < 9; i++) {
    roads.push({ line: [[b.s + ((b.n - b.s) * i) / 9, b.w], [b.s + ((b.n - b.s) * (i + 0.3)) / 9, b.e]], big: i % 4 === 0 });
    roads.push({ line: [[b.s, b.w + ((b.e - b.w) * i) / 9], [b.n, b.w + ((b.e - b.w) * (i - 0.4)) / 9]], big: i % 5 === 0 });
  }
  return { roads, water, parks: [{ line: [[b.s + (b.n - b.s) * 0.6, b.w + (b.e - b.w) * 0.55], [b.s + (b.n - b.s) * 0.6, b.w + (b.e - b.w) * 0.8], [b.s + (b.n - b.s) * 0.85, b.w + (b.e - b.w) * 0.8], [b.s + (b.n - b.s) * 0.85, b.w + (b.e - b.w) * 0.55]] }] };
}

test('まとめ画像：ロゴ・一言・QR・出典がかならず入る（スマホ縦長 1080×1920）', () => {
  assert.deepEqual(MATOME_SIZE, { w: 1080, h: 1920 });
  const html = matomeHtml({ title: 'バンコクの旅', spots: SPOTS, osm: sampleOsm(bboxOf(SPOTS)) });
  assert.match(html, /<footer class="mt-foot"/);
  assert.match(html, /<img class="mt-logo"[^>]* src="\/logo\.png" alt="Tabibi">/);
  assert.match(html, /このしおりはTabibiで作りました/);
  assert.match(html, /<svg class="mt-qrsvg"[^>]*aria-label="Tabibiのダウンロード用QRコード"/);
  assert.ok(html.includes(OSM_CREDIT));
  // 地図のデータが取れなくても（osm なし）、下の帯は消えない。データを使っていないので出典は出さない（嘘の出典を入れない）
  const noOsm = matomeHtml({ title: 'x', spots: SPOTS });
  assert.match(noOsm, /このしおりはTabibiで作りました/);
  assert.match(noOsm, /mt-qrsvg/);
  assert.ok(!noOsm.includes(OSM_CREDIT));
});

test('可愛さの印：傾いたポラロイド・マスキングテープ・番号シール・シール・パステル（最後まで残っているか）', () => {
  const html = matomeHtml({ title: 'バンコクの旅', spots: SPOTS });
  assert.equal((html.match(/class="mt-pol"/g) || []).length, 6);
  assert.ok((html.match(/rotate\(-?\d+(\.\d+)?deg\)/g) || []).length >= 6, '傾き');
  assert.equal((html.match(/class="mt-tape /g) || []).length, 6);
  assert.equal((html.match(/class="mt-no"/g) || []).length, 6);
  assert.ok((html.match(/class="mt-stk"/g) || []).length >= 3, 'シール');
  const css = fs.readFileSync(new URL('../app/note/matome/matome.css', import.meta.url), 'utf8');
  assert.match(css, /'Hachi Maru Pop'/); // 手書き風の文字
  for (const c of ['#FFE9F2', '#FFC8DC', '#BDE8D6', '#BFE0FF']) assert.ok(css.includes(c), c); // パステル
  assert.match(css, /box-shadow:0 10px 22px/); // ポラロイドの影
});

test('写真がない店は、店名とイラストの札になる', () => {
  const html = matomeHtml({ title: 't', spots: SPOTS });
  assert.equal((html.match(/mt-noph/g) || []).length, 2);
  assert.match(html, /<svg class="mt-icon"/);
  assert.equal(iconKind('カフェ'), 'cafe'); assert.equal(iconKind('昼食'), 'food'); assert.equal(iconKind('買物'), 'shop'); assert.equal(iconKind('観光'), 'camera'); assert.equal(iconKind('なし'), 'pin');
});

test('安全：文字は無害にし、写真の住所は本人の写真（blob:・data:）とサイト内だけ', () => {
  assert.equal(esc('<script>"a"&\'b\''), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;');
  assert.equal(safeSrc('https://maps.googleapis.com/maps/api/place/photo?x=1'), null); // Googleマップの写真は使わない
  assert.equal(safeSrc('https://evil.example/a.png'), null);
  assert.equal(safeSrc('javascript:alert(1)'), null);
  assert.equal(safeSrc('blob:https://tabibi.jp/1234-abcd'), 'blob:https://tabibi.jp/1234-abcd');
  assert.equal(safeSrc('/logo.png'), '/logo.png');
  const html = matomeHtml({ title: '<img src=x onerror=alert(1)>', spots: [{ name: '<b>店</b>', photo: 'https://maps.googleapis.com/x.jpg', lat: 1, lng: 1 }] });
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<b>店</b>'));
  assert.ok(!html.includes('maps.googleapis.com'));
});

test('7件以上は6件まで・1件でも作れる', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ name: 'n' + i, category: '観光' }));
  assert.equal((matomeHtml({ title: 't', spots: many }).match(/class="mt-pol"/g) || []).length, 6);
  assert.equal((matomeHtml({ title: 't', spots: many.slice(0, 1) }).match(/class="mt-pol"/g) || []).length, 1);
});

test('配置：1〜6件のどれでも、1920pxの中に収まり、少ないときは写真と地図が大きくなる', () => {
  for (let n = 1; n <= 6; n++) {
    const L = layout(n);
    assert.ok(220 + L.rows * L.cellH + L.mapH + 250 + 70 <= 1920, `n=${n}`);
    assert.ok(L.photoH >= 150 && L.mapInnerH >= 244, `n=${n}`);
  }
  assert.ok(layout(1).photoH > layout(6).photoH);
  assert.ok(layout(3).mapH > layout(6).mapH);
});

test('地図：緯度経度が枠の中に収まり、番号ピンと出典の前提が入る', () => {
  const b = bboxOf(SPOTS);
  const proj = makeProjector(b, 936, 254);
  for (const s of SPOTS) { const [x, y] = proj(s.lat, s.lng); assert.ok(x >= 0 && x <= 936 && y >= 0 && y <= 254, s.name); }
  // 枠の縦横比に広げた範囲：全部の店が、上のピン用の余白（70px）より下に入る
  const fb = fitBbox(b, 936, 244);
  const pj = makeProjector(fb, 936, 244);
  for (const s of SPOTS) { const [x, y] = pj(s.lat, s.lng); assert.ok(x >= 0 && x <= 936 && y >= 70 && y <= 244, `${s.name} ${x},${y}`); }
  const one = bboxOf([SPOTS[0]]); // 1店でも、ちょうどいい広さになる
  assert.ok(one.n - one.s >= 0.006);
  const svg = cuteMapSvg({ osm: sampleOsm(b), bbox: b, spots: SPOTS.map((s, i) => ({ ...s, n: i + 1 })), W: 936, H: 254 });
  assert.equal((svg.match(/class="mt-pinno"/g) || []).length, 6);
  assert.match(svg, /<polyline[^>]*stroke-dasharray/);
});

test('OpenStreetMap の問い合わせと読み取り', () => {
  const q = overpassQuery(bboxOf(SPOTS.slice(0, 2)));
  assert.match(q, /\[out:json\]/); assert.match(q, /highway/);
  const wide = overpassQuery({ s: 13, n: 14, w: 100, e: 101 });
  assert.ok(!/residential/.test(wide)); // 広いときは大きい道だけ
  const r = parseOverpass({ elements: [
    { type: 'way', tags: { highway: 'primary' }, geometry: [{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }] },
    { type: 'way', tags: { natural: 'water' }, geometry: [{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }, { lat: 1, lon: 2 }] },
    { type: 'way', tags: { leisure: 'park' }, geometry: [{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }] },
    { type: 'node', lat: 1, lon: 1 }, { type: 'way', tags: { highway: 'x' } },
  ] });
  assert.equal(r.roads.length, 1); assert.equal(r.roads[0].big, true); assert.equal(r.water.length, 1); assert.equal(r.parks.length, 1);
});

test('画像にしても飾りが広がらない：シール・イラスト・QR の svg に width・height が px で入っている', () => {
  const html = matomeHtml({ title: 't', spots: SPOTS });
  const svgs = html.match(/<svg [^>]*>/g) || [];
  assert.ok(svgs.length >= 5);
  for (const s of svgs) { assert.match(s, /\swidth="\d+(\.\d+)?"/, s); assert.match(s, /\sheight="\d+(\.\d+)?"/, s); }
  assert.match(html, /class="mt-stk" style="left:52px;top:34px;width:84px;transform:rotate\(-14deg\);height:84px"><svg [^>]*width="84" height="84"/);
});

test('地図：1か所が失敗しても別のサーバーで取れれば使う・全部だめなら null', async () => {
  const b = bboxOf(SPOTS.slice(0, 2));
  const ok = { elements: [{ type: 'way', tags: { highway: 'primary' }, geometry: [{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }] }] };
  const f = async (url) => (url.includes('overpass-api.de') ? { ok: false, status: 429 } : { ok: true, json: async () => ok });
  const d = await fetchOsm(b, f);
  assert.equal(d.roads.length, 1);
  const bad = async () => ({ ok: true, json: async () => ({ remark: 'runtime error: timed out', elements: [] }) });
  assert.equal(await fetchOsm(b, bad), null);
});
