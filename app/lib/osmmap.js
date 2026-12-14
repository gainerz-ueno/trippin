// OpenStreetMap のデータを元に、かわいい地図（SVG）に描き直す
// ・データは OpenStreetMap の Overpass API から（道・水辺・公園の線だけ）。出典「© OpenStreetMap contributors」は画像に必ず入れる
// ・取れなかったとき（通信できない・混んでいる）は、道なしのパステル地図＋ピンだけで描く（画像づくりは止めない）
export const OSM_CREDIT = '© OpenStreetMap contributors';
export const PALETTE = { land: '#FFF7E8', road: '#FFFFFF', roadEdge: '#FFD9E6', water: '#BFE3F5', park: '#CDEFD0', pin: '#FF7FA8', route: '#FFB347' };

export function bboxOf(points, pad = 0.18, minSpan = 0.006) {
  const pts = points.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!pts.length) return null;
  let s = Math.min(...pts.map((p) => p.lat)), n = Math.max(...pts.map((p) => p.lat));
  let w = Math.min(...pts.map((p) => p.lng)), e = Math.max(...pts.map((p) => p.lng));
  const cy = (s + n) / 2, cx = (w + e) / 2;
  const hh = Math.max(minSpan / 2, ((n - s) / 2) * (1 + pad * 2));
  const hw = Math.max(minSpan / 2, ((e - w) / 2) * (1 + pad * 2));
  return { s: cy - hh, n: cy + hh, w: cx - hw, e: cx + hw };
}

// 地図の枠（W×H）にぴったりの縦横比まで広げる。上は番号ピンの高さ（top px）の分だけ余分に空ける
// （枠いっぱいに道や水辺を描けるように、問い合わせも、この広げた範囲で行う）
export function fitBbox(b, W, H, top = 70) {
  const k = Math.cos((((b.s + b.n) / 2) * Math.PI) / 180);
  let spanX = (b.e - b.w) * k, spanY = b.n - b.s;
  const A = W / (H - top);
  if (spanX / spanY < A) spanX = spanY * A; else spanY = spanX / A;
  const cx = (b.w + b.e) / 2, cy = (b.s + b.n) / 2;
  const sc = W / spanX; // 1度あたりのpx
  return { w: cx - spanX / k / 2, e: cx + spanX / k / 2, s: cy - spanY / 2, n: cy + spanY / 2 + top / sc };
}

// 緯度経度 → 画面の座標（横の縮みを cos(緯度) で直し、枠にぴったり収める。余りは中央にそろえる）
export function makeProjector(bbox, W, H) {
  const k = Math.cos((((bbox.s + bbox.n) / 2) * Math.PI) / 180);
  const spanX = (bbox.e - bbox.w) * k, spanY = bbox.n - bbox.s;
  const sc = Math.min(W / spanX, H / spanY);
  const ox = (W - spanX * sc) / 2, oy = (H - spanY * sc) / 2;
  return (lat, lng) => [ox + (lng - bbox.w) * k * sc, oy + (bbox.n - lat) * sc];
}

export function overpassQuery(b) {
  const box = `${b.s.toFixed(5)},${b.w.toFixed(5)},${b.n.toFixed(5)},${b.e.toFixed(5)}`;
  const wide = b.n - b.s > 0.06 || b.e - b.w > 0.06; // 広いときは大きい道だけ（データを小さく）
  const hw = wide ? 'motorway|trunk|primary|secondary' : 'motorway|trunk|primary|secondary|tertiary|residential|unclassified|living_street|pedestrian';
  return `[out:json][timeout:18][maxsize:4000000];(way["highway"~"^(${hw})$"](${box});way["natural"="water"](${box});way["waterway"="river"](${box});way["leisure"~"^(park|garden)$"](${box}););out geom qt 600;`;
}

export function parseOverpass(json) {
  const out = { roads: [], water: [], parks: [] };
  for (const el of json?.elements || []) {
    if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const line = el.geometry.map((g) => [g.lat, g.lon]);
    const t = el.tags || {};
    if (t.highway) out.roads.push({ line, big: /^(motorway|trunk|primary|secondary)$/.test(t.highway) });
    else if (t.natural === 'water' || t.waterway) out.water.push({ line, area: t.natural === 'water' });
    else if (t.leisure) out.parks.push({ line });
  }
  return out;
}

// 公開の Overpass サーバーは混んでいると 429／504 を返したり、200 のまま「remark: runtime error」と空の結果を返したりする。
// 1か所だけに頼ると本番で取れなくなるので、複数のサーバーに同時に問い合わせ、最初に道が取れたものを使う。
export const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

async function fetchOne(url, bbox, fetchFn, timeoutMs) {
  const r = await fetchFn(url, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'data=' + encodeURIComponent(overpassQuery(bbox)), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error('overpass ' + r.status);
  const json = await r.json();
  if (json?.remark && /error|timed out|out of memory/i.test(json.remark)) throw new Error('overpass remark');
  const d = parseOverpass(json);
  if (!d.roads.length && !d.water.length && !d.parks.length) throw new Error('overpass empty'); // 空は失敗扱い（別のサーバーに任せる）
  return d;
}

export async function fetchOsm(bbox, fetchFn = fetch, timeoutMs = 20000, urls = OVERPASS_URLS) {
  try { return await Promise.any(urls.map((u) => fetchOne(u, bbox, fetchFn, timeoutMs))); } catch { return null; }
}

const f1 = (x) => Math.round(x * 10) / 10;
const pts = (proj, line) => line.map(([la, lo]) => proj(la, lo).map(f1).join(',')).join(' ');

// かわいい地図のSVG（文字列）。spots は [{lat, lng, n}]。番号ピンは写真の番号と同じ
export function cuteMapSvg({ osm, bbox, spots, W, H }) {
  const P = PALETTE;
  const proj = makeProjector(bbox, W, H);
  let g = `<rect width="${W}" height="${H}" fill="${P.land}"/>`;
  // 水玉のもよう（地図のデータが取れなくても、かわいさは残る）
  g += `<g fill="#FFE9F1">${[...Array(18)].map((_, i) => `<circle cx="${(i * 97) % W}" cy="${(i * 53 + 30) % H}" r="7"/>`).join('')}</g>`;
  if (osm) {
    for (const a of osm.parks) g += `<polygon points="${pts(proj, a.line)}" fill="${P.park}" stroke="${P.park}" stroke-width="2" stroke-linejoin="round"/>`;
    for (const a of osm.water) g += a.area
      ? `<polygon points="${pts(proj, a.line)}" fill="${P.water}" stroke="${P.water}" stroke-width="2" stroke-linejoin="round"/>`
      : `<polyline points="${pts(proj, a.line)}" fill="none" stroke="${P.water}" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"/>`;
    const lines = (cls, w, col) => osm.roads.filter((r) => (cls ? r.big : !r.big)).map((r) => `<polyline points="${pts(proj, r.line)}" fill="none" stroke="${col}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`).join('');
    g += lines(false, 12, P.roadEdge) + lines(true, 20, P.roadEdge) + lines(false, 7, P.road) + lines(true, 13, P.road);
  }
  const xy = spots.map((s) => proj(s.lat, s.lng));
  if (xy.length > 1) g += `<polyline points="${xy.map((p) => p.map(f1).join(',')).join(' ')}" fill="none" stroke="${P.route}" stroke-width="6" stroke-dasharray="3 14" stroke-linecap="round"/>`;
  spots.forEach((s, i) => {
    const [x, y] = xy[i];
    g += `<g transform="translate(${f1(x)} ${f1(y)})"><path d="M0 0 C-30 -34 -34 -62 0 -62 C34 -62 30 -34 0 0Z" fill="${P.pin}" stroke="#fff" stroke-width="5" stroke-linejoin="round"/><circle cy="-40" r="15" fill="#fff"/><text y="-33" text-anchor="middle" font-size="22" font-weight="700" fill="#E0507F" class="mt-pinno">${s.n}</text></g>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="行ったお店の地図">${g}</svg>`;
}
