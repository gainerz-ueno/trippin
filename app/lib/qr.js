// QRコードを作る（外のライブラリなし。バイト列・誤り訂正M・バージョン1〜4＝62バイトまで）
// 戻り値：{ size, dark(row, col) } ／ svgPath() で SVG の path も作れる
const GF_EXP = new Array(512);
const GF_LOG = new Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) { GF_EXP[i] = x; GF_LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();
const gmul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

// バージョンごとの（データ語数, 誤り訂正語数/ブロック, ブロック数, 位置合わせの中心）。誤り訂正M
const VERS = [
  null,
  { data: 16, ec: 10, blocks: 1, align: null },
  { data: 28, ec: 16, blocks: 1, align: 18 },
  { data: 44, ec: 26, blocks: 1, align: 22 },
  { data: 64, ec: 18, blocks: 2, align: 26 },
];
export const QR_MAX_BYTES = 62;

export function rsGenerator(n) {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= gmul(g[j], GF_EXP[i]); }
    g = next;
  }
  return g; // 先頭が最高次
}
export function rsRemainder(data, n) {
  const g = rsGenerator(n);
  const r = [...data, ...new Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const c = r[i];
    if (c !== 0) for (let j = 0; j < g.length; j++) r[i + j] ^= gmul(g[j], c);
  }
  return r.slice(data.length);
}

export function utf8(text) { return [...new TextEncoder().encode(String(text))]; }

export function codewords(bytes, ver) {
  const v = VERS[ver];
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  put(0b0100, 4); put(bytes.length, 8);
  bytes.forEach((b) => put(b, 8));
  const cap = v.data * 8;
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const cw = [];
  for (let i = 0; i < bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let p = 0; cw.length < v.data; p++) cw.push(p % 2 ? 0x11 : 0xec);
  const per = v.data / v.blocks;
  const datas = [], ecs = [];
  for (let b = 0; b < v.blocks; b++) { const d = cw.slice(b * per, (b + 1) * per); datas.push(d); ecs.push(rsRemainder(d, v.ec)); }
  const out = [];
  for (let i = 0; i < per; i++) datas.forEach((d) => out.push(d[i]));
  for (let i = 0; i < v.ec; i++) ecs.forEach((e) => out.push(e[i]));
  return { out, datas, ecs };
}

const MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
];

export function formatBits(mask) { // 誤り訂正M（00）＋マスク番号。BCH(15,5)
  const data = mask; // (00 << 3) | mask
  let d = data << 10;
  const dig = (x) => 32 - Math.clz32(x);
  while (dig(d) - dig(0x537) >= 0) d ^= 0x537 << (dig(d) - dig(0x537));
  return ((data << 10) | d) ^ 0x5412;
}

function build(cws, ver, mask) {
  const size = 17 + 4 * ver;
  const m = Array.from({ length: size }, () => new Array(size).fill(null));
  const set = (r, c, v) => { if (r >= 0 && c >= 0 && r < size && c < size) m[r][c] = v; };
  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      set(r0 + r, c0 + c, inside && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)));
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) { m[6][i] = i % 2 === 0; m[i][6] = i % 2 === 0; }
  const a = VERS[ver].align;
  if (a) for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) m[a + r][a + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1;
  // 形式情報（先に場所を取っておく）
  const fmt = formatBits(mask);
  for (let i = 0; i < 15; i++) {
    const bit = ((fmt >> i) & 1) === 1;
    if (i < 6) m[i][8] = bit; else if (i < 8) m[i + 1][8] = bit; else m[size - 15 + i][8] = bit;
    if (i < 8) m[8][size - i - 1] = bit; else if (i < 9) m[8][15 - i] = bit; else m[8][15 - i - 1] = bit;
  }
  m[size - 8][8] = true;
  // データ
  let inc = -1, row = size - 1, bitIndex = 7, byteIndex = 0;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (;;) {
      for (let c = 0; c < 2; c++) {
        if (m[row][col - c] === null) {
          let dark = false;
          if (byteIndex < cws.length) dark = ((cws[byteIndex] >>> bitIndex) & 1) === 1;
          if (MASKS[mask](row, col - c)) dark = !dark;
          m[row][col - c] = dark;
          bitIndex--;
          if (bitIndex === -1) { byteIndex++; bitIndex = 7; }
        }
      }
      row += inc;
      if (row < 0 || size <= row) { row -= inc; inc = -inc; break; }
    }
  }
  return m;
}

export function penalty(m) {
  const n = m.length;
  let p = 0;
  const line = (get) => {
    for (let i = 0; i < n; i++) {
      let run = 1;
      for (let j = 1; j < n; j++) {
        if (get(i, j) === get(i, j - 1)) { run++; if (j === n - 1 && run >= 5) p += run - 2; }
        else { if (run >= 5) p += run - 2; run = 1; }
      }
      // 1011101 の前後に明るい4つ
      for (let j = 0; j + 10 < n; j++) {
        const s = []; for (let k = 0; k < 11; k++) s.push(get(i, j + k) ? 1 : 0);
        const t = s.join('');
        if (t === '10111010000' || t === '00001011101') p += 40;
      }
    }
  };
  line((i, j) => m[i][j]); line((i, j) => m[j][i]);
  for (let i = 0; i < n - 1; i++) for (let j = 0; j < n - 1; j++) if (m[i][j] === m[i][j + 1] && m[i][j] === m[i + 1][j] && m[i][j] === m[i + 1][j + 1]) p += 3;
  let dark = 0; m.forEach((r) => r.forEach((v) => { if (v) dark++; }));
  p += Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
  return p;
}

export function makeQr(text) {
  const bytes = utf8(text);
  if (bytes.length > QR_MAX_BYTES) throw new Error('QRにする文字が長すぎます');
  // 先頭の2語（モード4bit＋長さ8bit＋終端）の分を引いた残りに入る最小のバージョン
  const ver = [1, 2, 3, 4].find((v) => bytes.length + 2 <= VERS[v].data) || 4;
  const { out } = codewords(bytes, ver);
  let best = null, bestP = Infinity, bestMask = 0;
  for (let mask = 0; mask < 8; mask++) {
    const mm = build(out, ver, mask);
    const p = penalty(mm);
    if (p < bestP) { bestP = p; best = mm; bestMask = mask; }
  }
  const size = best.length;
  return { size, version: ver, mask: bestMask, dark: (r, c) => best[r][c] === true };
}

// SVG の path（1モジュール＝1マス。外側の余白は呼ぶ側で）
export function qrPath(qr) {
  let d = '';
  for (let r = 0; r < qr.size; r++) {
    let c = 0;
    while (c < qr.size) {
      if (qr.dark(r, c)) { let e = c; while (e < qr.size && qr.dark(r, e)) e++; d += `M${c} ${r}h${e - c}v1h${-(e - c)}z`; c = e; } else c++;
    }
  }
  return d;
}
