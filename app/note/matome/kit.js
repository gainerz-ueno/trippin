// 「ポラロイド＋手書き文字＋シール＋パステル」の共通部品（HTML文字列を返す）
// タビセツ・ほかのまとめ画像でも、この部品を並べるだけで同じ可愛さになる。見た目の決まりは matome.css（.mt）
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 画像として入れてよい住所だけ（本人の写真＝blob:／data:image、サイトの中の画像）
export const safeSrc = (u) => (typeof u === 'string' && /^(blob:[^\s"'<>]+|data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+|\/[A-Za-z0-9._\-/]+)$/.test(u) ? u : null);

export const TILTS = [-3.6, 2.6, 2.2, -2.8, -2.2, 3.2, -3, 2.4];
export const TAPES = ['mint', 'lemon', 'pink', 'sky'];
export const FONT_STACK = "'Hachi Maru Pop','Yomogi','Zen Maru Gothic','Hiragino Maru Gothic ProN',cursive,sans-serif";

// お店の種類 → イラスト（写真がないときに使う。かんたんな線とパステルの面）
const ICON_BODY = {
  food: '<circle cx="50" cy="56" r="30" fill="#FFE2A8"/><circle cx="50" cy="56" r="20" fill="#fff"/><path d="M26 22v22M32 22v22M38 22v22M32 44v34" stroke="#FF8FB1" stroke-width="5" stroke-linecap="round" fill="none"/><path d="M72 22c-8 6-8 22 0 26v30" stroke="#FF8FB1" stroke-width="5" stroke-linecap="round" fill="none"/>',
  cafe: '<path d="M22 38h50v22a22 22 0 0 1-22 22h-6a22 22 0 0 1-22-22z" fill="#FFD0DE"/><path d="M72 44h6a9 9 0 0 1 0 18h-8" fill="none" stroke="#FFB0C8" stroke-width="6"/><path d="M36 28c-4-6 4-8 0-14M50 28c-4-6 4-8 0-14M62 28c-4-6 4-8 0-14" fill="none" stroke="#C9B8F0" stroke-width="4" stroke-linecap="round"/><ellipse cx="47" cy="38" rx="25" ry="5" fill="#B6845C"/>',
  shop: '<path d="M24 38h52l5 44H19z" fill="#C9F0DE"/><path d="M36 38c0-20 28-20 28 0" fill="none" stroke="#7FD1AE" stroke-width="6" stroke-linecap="round"/><circle cx="38" cy="52" r="4" fill="#fff"/><circle cx="62" cy="52" r="4" fill="#fff"/>',
  camera: '<rect x="14" y="32" width="72" height="48" rx="10" fill="#C7E3FF"/><path d="M34 32l6-10h20l6 10" fill="#A9D0F8"/><circle cx="50" cy="56" r="17" fill="#fff"/><circle cx="50" cy="56" r="10" fill="#8FC2F2"/><circle cx="76" cy="42" r="3" fill="#fff"/>',
  pin: '<path d="M50 88C22 58 20 44 20 36a30 30 0 0 1 60 0c0 8-2 22-30 52z" fill="#FFC2D6"/><circle cx="50" cy="36" r="12" fill="#fff"/>',
};
export function iconKind(cat) {
  if (['朝食', '昼食', '夕食', '夜食', '朝市', '夜市', '酒場', '屋台'].includes(cat)) return 'food';
  if (['カフェ', 'おやつ'].includes(cat)) return 'cafe';
  if (cat === '買物') return 'shop';
  if (cat === '観光') return 'camera';
  return 'pin';
}
// 写真がない札のイラスト。大きさは写真の高さ（--ph-h）から決める（CSS の min() に頼らず、px を明記する）
export const iconSvg = (kind, px = 104) => `<svg class="mt-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${px}" height="${px}" style="width:${px}px;height:${px}px" aria-hidden="true">${ICON_BODY[kind] || ICON_BODY.pin}</svg>`;

// シール（ふちが白くて、ちょっと浮いたもの）
const STICKER = {
  star: '<path d="M50 8l11 27 29 3-22 19 7 29-25-15-25 15 7-29L10 38l29-3z" fill="#FFE27A"/>',
  heart: '<path d="M50 88C14 60 8 38 22 24c10-9 24-4 28 6 4-10 18-15 28-6 14 14 8 36-28 64z" fill="#FF9DBA"/>',
  flower: '<g fill="#FFC6DB"><circle cx="50" cy="22" r="17"/><circle cx="78" cy="42" r="17"/><circle cx="67" cy="74" r="17"/><circle cx="33" cy="74" r="17"/><circle cx="22" cy="42" r="17"/></g><circle cx="50" cy="52" r="14" fill="#FFE27A"/>',
  spark: '<path d="M50 6c4 24 8 32 44 44-36 12-40 20-44 44-4-24-8-32-44-44C42 38 46 30 50 6z" fill="#C9B8F0"/>',
  cloud: '<path d="M26 74a18 18 0 0 1 2-36 24 24 0 0 1 46 6 16 16 0 0 1-2 30z" fill="#BFE3F5"/>',
};
// 画像にするとき（html-to-image）は CSS の「幅100%・高さ自動」が効かず、SVG が画像の横幅いっぱいに広がることがあった。
// そのため、シールの SVG には width・height を属性と style の両方で px 指定する（正方形の viewBox なので高さ＝幅）
export const stickerPx = (style = '') => { const m = /(?:^|;)\s*width:\s*(\d+(?:\.\d+)?)px/.exec(style); return m ? Number(m[1]) : 80; };
export const sticker = (kind, style = '') => { const w = stickerPx(style); return `<span class="mt-stk" style="${esc(style)};height:${w}px"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${w}" height="${w}" style="width:${w}px;height:${w}px" aria-hidden="true">${STICKER[kind] || STICKER.star}</svg></span>`; };
export const tape = (color, style = '') => `<i class="mt-tape ${esc(color)}" style="${esc(style)}"></i>`;
export const numSticker = (n) => `<b class="mt-no">${esc(n)}</b>`;

// ポラロイド：写真（なければ名前とイラスト）＋手書きの名前。少し傾ける
export function polaroid({ n, name, kind, label = '', photo, tilt = 0, tapeColor = 'mint', style = '', iconPx = 104 }) {
  const src = safeSrc(photo);
  const lab = label && !['なし', 'その他'].includes(label) ? `<span>${esc(label)}</span>` : '';
  const body = src
    ? `<img class="mt-ph" src="${esc(src)}" alt="">`
    : `<div class="mt-ph mt-noph">${iconSvg(kind, iconPx)}${lab}</div>`;
  return `<figure class="mt-pol" style="transform:rotate(${tilt}deg);${esc(style)}">${tape(tapeColor)}${body}${numSticker(n)}<figcaption>${esc(name)}</figcaption></figure>`;
}

// 一番下の帯（ロゴ・一言・QR）。毎回かならず入る
export function brandFooter({ logoSrc = '/logo.png', line = 'このしおりはTabibiで作りました', qrSvg = '', qrNote = 'アプリはこちら', height = 250 }) {
  return `<footer class="mt-foot" style="height:${Number(height) || 250}px"><div class="mt-brand"><img class="mt-logo" height="76" style="height:76px;width:auto" src="${esc(safeSrc(logoSrc) || '/logo.png')}" alt="Tabibi"><p class="mt-line">${esc(line)}</p></div><div class="mt-qr">${qrSvg}<span>${esc(qrNote)}</span></div></footer>`;
}
