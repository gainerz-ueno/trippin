'use client';
// 「行ったお店を1枚の画像にまとめる」画面。本人が撮った写真（「行った」の写真）だけを使う。AIは使わない（ポイントも使わない）
// 画像の型は matome/render.js（共通部品 kit.js）。タビセツなど別の画像でも、同じ部品で作れる
import { useEffect, useMemo, useRef, useState } from 'react';
import '../note.css';
import './matome.css';
import { jaError } from '../../lib/api';
import { fetchOsm } from '../../lib/osmmap';
import { FONTS, loadFont } from '../fonts';
import { Scaled, renderNode, downloadBlob, shareBlob } from '../util';
import { listPhotos } from '../../photos';
import { ensurePhotos, logEvent } from '../../cloud';
import { matomeHtml, mapBbox, MATOME_SIZE, MATOME_MAX } from './render';

export default function MatomeMaker({ items, folders, trip: trip0, unsorted, onClose }) {
  const tripsWithDone = folders.filter((f) => items.some((i) => i.done && i.trip === f));
  const [trip, setTrip] = useState(tripsWithDone.includes(trip0) ? trip0 : tripsWithDone[0] || trip0);
  const done = useMemo(() => items.filter((i) => i.done && i.trip === trip).sort((a, b) => (b.rec ? 1 : 0) - (a.rec ? 1 : 0)), [items, trip]);
  const [picked, setPicked] = useState(null); // 選んだお店の id（null＝はじめの6件）
  const [title, setTitle] = useState('');
  const [photoMap, setPhotoMap] = useState({}); // itemId -> blob URL（その店の「行った」写真の1枚目）
  const [osm, setOsm] = useState(null);
  const [osmState, setOsmState] = useState('idle'); // idle | loading | ok | none
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [out, setOut] = useState(null); // { url, blob }
  const [boxW, setBoxW] = useState(320);
  const boxRef = useRef(null);
  const canvasRef = useRef(null);
  const urls = useRef([]);

  const ids = (picked || done.map((i) => i.id)).filter((id) => done.some((i) => i.id === id)).slice(0, MATOME_MAX);
  const spotsSrc = ids.map((id) => done.find((i) => i.id === id));
  const idKey = ids.join(',');
  const defTitle = trip === unsorted ? 'わたしの行ったお店' : `${trip}の旅`;
  const place = title.trim() || defTitle;

  useEffect(() => { setPicked(null); setOut(null); }, [trip]);
  useEffect(() => { FONTS.forEach((f) => { if (f.id === 'hachimaru' || f.id === 'maru') loadFont(f.id); }); }, []);
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setBoxW(el.clientWidth - 32));
    ro.observe(el); setBoxW(el.clientWidth - 32);
    return () => ro.disconnect();
  }, []);

  // 本人が撮った「行った」写真だけを読む（Googleマップの写真は使わない）
  useEffect(() => {
    let dead = false;
    (async () => {
      const next = {}; const made = [];
      for (const id of ids) {
        try { await ensurePhotos(id); } catch {}
        const first = (await listPhotos(id)).find((p) => p.kind === 'visit');
        if (first) { const u = URL.createObjectURL(first.blob); made.push(u); next[id] = u; }
      }
      if (dead) { made.forEach((u) => URL.revokeObjectURL(u)); return; }
      urls.current.forEach((u) => URL.revokeObjectURL(u));
      urls.current = made; setPhotoMap(next); setOut(null);
    })();
    return () => { dead = true; };
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [idKey]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  // 地図：OpenStreetMap のデータを取る（取れなければ、道なしのパステル地図）
  const posKey = spotsSrc.map((i) => `${i.lat},${i.lng}`).join('|');
  useEffect(() => {
    const bb = mapBbox(spotsSrc);
    if (!bb) { setOsm(null); setOsmState('none'); return undefined; }
    let dead = false;
    setOsmState('loading');
    const t = setTimeout(async () => {
      const d = await fetchOsm(bb);
      if (dead) return;
      setOsm(d); setOsmState(d ? 'ok' : 'none'); setOut(null);
    }, 400);
    return () => { dead = true; clearTimeout(t); };
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [posKey]);

  const html = useMemo(() => matomeHtml({
    title: place, sub: '行ったお店まとめ', osm,
    spots: spotsSrc.map((i) => ({ name: i.altName || i.name, category: i.category, photo: photoMap[i.id] || null, lat: i.lat, lng: i.lng })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [place, osm, photoMap, idKey]);

  function toggle(id) {
    const cur = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id].slice(0, MATOME_MAX);
    setPicked(cur); setOut(null);
  }

  async function make() {
    setBusy(true); setErr('');
    try {
      const node = canvasRef.current?.firstElementChild;
      if (!node) throw new Error('画像を作れませんでした');
      const blob = await renderNode(node, MATOME_SIZE, ['hachimaru', 'maru']);
      if (out?.url) URL.revokeObjectURL(out.url);
      setOut({ url: URL.createObjectURL(blob), blob });
      logEvent('matome_make');
    } catch (e) { setErr(jaError(e, '画像を作れませんでした。もう一度試してください')); }
    setBusy(false);
  }

  const canShare = typeof navigator !== 'undefined' && !!navigator.share;
  const fname = `tabibi-matome-${new Date().toISOString().slice(0, 10)}.png`;
  return (
    <div className="nm panel" ref={boxRef}>
      <div className="nm-head"><h2>行ったお店を1枚の画像にまとめる</h2><button type="button" className="nm-close" onClick={onClose}>閉じる</button></div>
      <p className="nm-hint">Threads・インスタ向けの縦長画像です。写真はあなたが撮った写真だけを使います（写真がないお店は、お店の名前とイラストになります）。</p>
      {tripsWithDone.length > 1 && (
        <label className="nm-row">旅：<select value={trip} onChange={(e) => setTrip(e.target.value)}>{tripsWithDone.map((f) => <option key={f} value={f}>{f === unsorted ? '（フォルダなし）' : f}</option>)}</select></label>
      )}
      <label className="nm-row">タイトル：<input type="text" value={title} placeholder={defTitle} maxLength={24} onChange={(e) => { setTitle(e.target.value); setOut(null); }} /></label>
      <p className="nm-hint">のせるお店（{ids.length}/{MATOME_MAX}件）</p>
      <div className="chips">
        {done.map((i) => <button key={i.id} type="button" aria-pressed={ids.includes(i.id)} onClick={() => toggle(i.id)}>{i.altName || i.name}</button>)}
      </div>
      {!done.length && <p className="nm-hint">「行った」のお店がまだありません。</p>}
      <div className="nm-preview mm-preview" style={{ width: boxW - 8 }}>
        <Scaled width={boxW - 8} size={MATOME_SIZE}><div ref={canvasRef} dangerouslySetInnerHTML={{ __html: html }} /></Scaled>
      </div>
      <p className="nm-hint">{osmState === 'loading' ? '地図を読み込み中です…' : osmState === 'ok' ? '地図は OpenStreetMap のデータから描きました。' : '地図のデータが取れなかったので、道なしの地図にしています。'}</p>
      {err && <p className="nm-err">{err}</p>}
      <div className="nm-acts">
        <button type="button" onClick={make} disabled={busy || !ids.length} style={{ gridColumn: '1 / -1' }}>{busy ? '画像を作っています…' : '画像にする'}</button>
      </div>
      {out && (
        <div className="nm-out nm">
          <img src={out.url} alt="できあがった行ったお店まとめ画像" />
          <p className="nm-hint">画像を長押しして保存することもできます。</p>
          <div className="nm-acts">
            {canShare && <button type="button" onClick={() => shareBlob(out.blob, fname)}>SNSにシェア</button>}
            <button type="button" className={canShare ? 'sub' : ''} onClick={() => downloadBlob(out.blob, fname)} style={canShare ? undefined : { gridColumn: '1 / -1' }}>画像を保存</button>
          </div>
        </div>
      )}
    </div>
  );
}
