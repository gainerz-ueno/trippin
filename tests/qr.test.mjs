// QRコードの作り方の試験（誤り訂正の計算・形式情報・並べ方）
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeQr, codewords, rsRemainder, formatBits, utf8, qrPath, QR_MAX_BYTES } from '../app/lib/qr.js';

test('形式情報は規格の表と同じ（誤り訂正M）', () => {
  assert.equal(formatBits(0), 0b101010000010010);
  assert.equal(formatBits(1), 0b101000100100101);
  assert.equal(formatBits(2), 0b101111001111100);
  assert.equal(formatBits(7), 0b100101010100000); // 手で BCH を計算して確かめた値（データ 00111 → 余り 1010110010 → 0x5412 と XOR）
});

test('誤り訂正：データ＋訂正語を、もう一度割ると余りが0（バージョン1〜4）', () => {
  for (const len of [5, 14, 26, 42, 62]) {
    const bytes = utf8('a'.repeat(len));
    const ver = [1, 2, 3, 4].find((v) => len + 2 <= [0, 16, 28, 44, 64][v]);
    const { datas, ecs } = codewords(bytes, ver);
    datas.forEach((d, i) => assert.deepEqual(rsRemainder([...d, ...ecs[i]], ecs[i].length), new Array(ecs[i].length).fill(0), `len=${len}`));
  }
});

test('Tabibi のURLは25×25（バージョン2）で、3つの角に位置検出の印が出る', () => {
  const q = makeQr('https://tabibi.jp/');
  assert.equal(q.size, 25);
  for (const [r0, c0] of [[0, 0], [0, 18], [18, 0]]) {
    for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
      const edge = r === 0 || r === 6 || c === 0 || c === 6, core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      assert.equal(q.dark(r0 + r, c0 + c), edge || core, `finder ${r0},${c0} @${r},${c}`);
    }
  }
  assert.equal(q.dark(17, 8), true); // 固定の黒マス
  assert.equal(q.dark(6, 8), true); assert.equal(q.dark(6, 9), false); // 横のタイミング線
});

test('並べたデータを読み戻すと、元のURLになる（マスクを外して、規格の順にたどる）', () => {
  const url = 'https://tabibi.jp/';
  const q = makeQr(url);
  const MASKS = [(i, j) => (i + j) % 2 === 0, (i) => i % 2 === 0, (i, j) => j % 3 === 0, (i, j) => (i + j) % 3 === 0,
    (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0, (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
    (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0, (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0];
  const n = q.size;
  // 機能部分（読まない場所）
  const fn = (r, c) => (r < 9 && c < 9) || (r < 9 && c >= n - 8) || (r >= n - 8 && c < 9) || r === 6 || c === 6 || (r >= n - 9 && r <= n - 5 && c >= n - 9 && c <= n - 5);
  const bits = [];
  let up = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let k = 0; k < n; k++) {
      const r = up ? n - 1 - k : k;
      for (const c of [col, col - 1]) if (!fn(r, c)) bits.push((q.dark(r, c) ? 1 : 0) ^ (MASKS[q.mask](r, c) ? 1 : 0));
    }
    up = !up;
  }
  const byteAt = (i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2);
  const cw = Array.from({ length: 44 }, (_, i) => byteAt(i));
  assert.equal(cw[0] >> 4, 0b0100); // バイトモード
  const len = ((cw[0] & 15) << 4) | (cw[1] >> 4);
  assert.equal(len, url.length);
  const out = [];
  for (let i = 0; i < len; i++) out.push(((cw[1 + i] & 15) << 4) | (cw[2 + i] >> 4));
  assert.equal(String.fromCharCode(...out), url);
});

test('長すぎる文字は断る・path が出る', () => {
  assert.throws(() => makeQr('x'.repeat(QR_MAX_BYTES + 1)));
  assert.ok(qrPath(makeQr('https://tabibi.jp/')).startsWith('M'));
});
