// 背景图裁剪选区（V15.40）
// 交互：拖选区移动、拖四角缩放、在图片空白处按住拖拽重新框选；比例可锁（区域比例/16:9/1:1/自由）。
// 确认后导出 WebP（≤2560px，避免原图几 MB 拖慢毛玻璃与内存）。

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

type Sel = { x: number; y: number; w: number; h: number };
type Handle = 'nw' | 'ne' | 'sw' | 'se';

interface Props {
  src: string;
  fileName: string;
  areaName: string;
  /** 区域宽高比（宽/高），点「区域比例」时用 */
  areaAspect: number;
  onCancel: () => void;
  onConfirm: (blob: Blob, name: string) => Promise<void> | void;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

function fitRect(sel: Sel, ratio: number | null, W: number, H: number): Sel {
  if (!ratio) return sel;
  let w = sel.w;
  let h = w / ratio;
  if (h > sel.h) { h = sel.h; w = h * ratio; }
  let x = sel.x + (sel.w - w) / 2;
  let y = sel.y + (sel.h - h) / 2;
  x = clamp(x, 0, W - w);
  y = clamp(y, 0, H - h);
  return { x, y, w, h };
}

function initialSel(W: number, H: number, ratio: number | null): Sel {
  if (ratio) {
    let w = W * 0.8;
    let h = w / ratio;
    if (h > H * 0.86) { h = H * 0.86; w = h * ratio; }
    if (w > W * 0.92) { w = W * 0.92; h = w / ratio; }
    return { x: (W - w) / 2, y: (H - h) / 2, w, h };
  }
  const w = W * 0.78;
  const h = H * 0.78;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}

export function BgCropModal({ src, fileName, areaName, areaAspect, onCancel, onConfirm }: Props) {
  const [nat, setNat] = useState({ w: 0, h: 0 });
  const [disp, setDisp] = useState({ w: 0, h: 0 });
  const [sel, setSel] = useState<Sel>({ x: 0, y: 0, w: 0, h: 0 });
  const [ratioMode, setRatioMode] = useState<'area' | 'free' | '16:9' | '1:1'>('area');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const imgRef = useRef<HTMLImageElement>(null);
  const loadedImgRef = useRef<HTMLImageElement | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const selRef = useRef<Sel>(sel);
  selRef.current = sel;
  const ratioRef = useRef<number | null>(null);

  const ratio: number | null =
    ratioMode === 'free' ? null
      : ratioMode === '1:1' ? 1
        : ratioMode === '16:9' ? 16 / 9
          : areaAspect;
  ratioRef.current = ratio;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  // 先离屏加载原图，拿到 naturalWidth/Height 后再渲染裁剪舞台（否则没有 <img> 可触发 onLoad）
  useEffect(() => {
    let cancelled = false;
    setDisp({ w: 0, h: 0 });
    setNat({ w: 0, h: 0 });
    setErr('');
    const im = new Image();
    im.onload = () => {
      if (cancelled) return;
      const nw = im.naturalWidth || 1;
      const nh = im.naturalHeight || 1;
      const maxW = Math.max(260, Math.min(880, window.innerWidth - 120));
      const maxH = Math.max(220, Math.min(540, window.innerHeight - 260));
      const s = Math.min(maxW / nw, maxH / nh, 1);
      const dw = Math.round(nw * s);
      const dh = Math.round(nh * s);
      loadedImgRef.current = im;
      setNat({ w: nw, h: nh });
      setDisp({ w: dw, h: dh });
      setSel(initialSel(dw, dh, ratioRef.current));
    };
    im.onerror = () => { if (!cancelled) setErr('图片加载失败，请换一张图片试试'); };
    im.src = src;
    return () => { cancelled = true; };
  }, [src]);

  const changeRatio = (mode: typeof ratioMode) => {
    setRatioMode(mode);
    if (!disp.w) return;
    const r = mode === 'free' ? null : mode === '1:1' ? 1 : mode === '16:9' ? 16 / 9 : areaAspect;
    setSel(prev => {
      if (!r) return prev;
      return fitRect(prev, r, disp.w, disp.h);
    });
  };

  const startDrag = (e: React.PointerEvent, handle: 'move' | Handle | 'new') => {
    e.preventDefault();
    e.stopPropagation();
    if (busy || !disp.w) return;
    const box = boxRef.current?.getBoundingClientRect();
    if (!box) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const startSel = { ...selRef.current };
    const localX = clamp(e.clientX - box.left, 0, disp.w);
    const localY = clamp(e.clientY - box.top, 0, disp.h);
    const MIN = 36;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (handle === 'move') {
        setSel({
          ...startSel,
          x: clamp(startSel.x + dx, 0, disp.w - startSel.w),
          y: clamp(startSel.y + dy, 0, disp.h - startSel.h),
        });
        return;
      }
      if (handle === 'new') {
        const cx = clamp(ev.clientX - box.left, 0, disp.w);
        const cy = clamp(ev.clientY - box.top, 0, disp.h);
        let x = Math.min(localX, cx);
        let y = Math.min(localY, cy);
        let w = Math.abs(cx - localX);
        let h = Math.abs(cy - localY);
        if (w < MIN && h < MIN) return;
        if (ratio) {
          // 以较长边为准保持比例，并限制在画布内
          if (w / ratio > h) h = w / ratio; else w = h * ratio;
          if (x + w > disp.w) { w = disp.w - x; h = w / ratio; }
          if (y + h > disp.h) { h = disp.h - y; w = h * ratio; }
        }
        setSel({ x, y, w: Math.max(MIN * 0.5, w), h: Math.max(MIN * 0.5, h) });
        return;
      }
      // 四角缩放：固定对角点
      const west = handle === 'nw' || handle === 'sw';
      const north = handle === 'nw' || handle === 'ne';
      const anchorX = west ? startSel.x + startSel.w : startSel.x;
      const anchorY = north ? startSel.y + startSel.h : startSel.y;
      const maxW = west ? anchorX : disp.w - anchorX;
      const maxH = north ? anchorY : disp.h - anchorY;
      let w = west ? startSel.w - dx : startSel.w + dx;
      let h = north ? startSel.h - dy : startSel.h + dy;
      w = clamp(w, Math.min(MIN, maxW), maxW);
      h = clamp(h, Math.min(MIN, maxH), maxH);
      if (ratio) {
        // 取能同时满足宽高限制的最大合法尺寸（跟手方向优先）
        if (w / ratio > h) h = w / ratio; else w = h * ratio;
        if (w > maxW) { w = maxW; h = w / ratio; }
        if (h > maxH) { h = maxH; w = h * ratio; }
      }
      const x = west ? anchorX - w : anchorX;
      const y = north ? anchorY - h : anchorY;
      setSel({ x, y, w, h });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (handle === 'new') {
        setSel(prev => (prev.w < MIN || prev.h < MIN ? startSel : prev));
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const doConfirm = async () => {
    const img = imgRef.current || loadedImgRef.current;
    if (!img || !nat.w || !disp.w || busy) return;
    setBusy(true);
    setErr('');
    try {
      const sx = nat.w / disp.w;
      const sy = nat.h / disp.h;
      const cx = Math.round(clamp(sel.x, 0, disp.w) * sx);
      const cy = Math.round(clamp(sel.y, 0, disp.h) * sy);
      const cw = Math.max(1, Math.round(Math.min(sel.w, disp.w - sel.x) * sx));
      const ch = Math.max(1, Math.round(Math.min(sel.h, disp.h - sel.y) * sy));
      const MAX_OUT = 2560;
      const outScale = Math.min(1, MAX_OUT / Math.max(cw, ch));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(cw * outScale));
      canvas.height = Math.max(1, Math.round(ch * outScale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建画布');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, cx, cy, cw, ch, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(res => canvas.toBlob(res, 'image/webp', 0.92));
      if (!blob) throw new Error('导出裁剪图片失败');
      const base = (fileName || 'background').replace(/\.[^.]+$/, '') || 'background';
      await onConfirm(blob, `${base}.webp`);
    } catch (e) {
      setErr(String((e as Error).message || e));
      setBusy(false);
    }
  };

  const box = disp.w > 0 ? (
    <div className="relative select-none" style={{ width: disp.w, height: disp.h }} ref={boxRef}
      onPointerDown={e => { if (e.target === boxRef.current || (e.target as HTMLElement).tagName === 'IMG') startDrag(e, 'new'); }}>
      <img ref={imgRef} src={src} alt="" draggable={false}
        className="w-full h-full block pointer-events-none rounded-md" />
      {sel.w > 0 && (
        <div
          className="absolute cursor-move"
          style={{ left: sel.x, top: sel.y, width: sel.w, height: sel.h, boxShadow: '0 0 0 1px rgba(255,255,255,.9), 0 0 0 9999px rgba(0,0,0,.55)' }}
          onPointerDown={e => startDrag(e, 'move')}
        >
          {/* 三分辅助线 */}
          <div className="absolute inset-y-0 left-1/3 w-px bg-white/25 pointer-events-none" />
          <div className="absolute inset-y-0 left-2/3 w-px bg-white/25 pointer-events-none" />
          <div className="absolute inset-x-0 top-1/3 h-px bg-white/25 pointer-events-none" />
          <div className="absolute inset-x-0 top-2/3 h-px bg-white/25 pointer-events-none" />
          {/* 四角手柄 */}
          {(['nw', 'ne', 'sw', 'se'] as Handle[]).map(h => (
            <div key={h}
              onPointerDown={e => startDrag(e, h)}
              className={`absolute w-4 h-4 rounded-sm bg-white border border-black/30 shadow ${
                h === 'nw' ? '-left-2 -top-2 cursor-nwse-resize'
                  : h === 'ne' ? '-right-2 -top-2 cursor-nesw-resize'
                    : h === 'sw' ? '-left-2 -bottom-2 cursor-nesw-resize'
                      : '-right-2 -bottom-2 cursor-nwse-resize'}`}
            />
          ))}
        </div>
      )}
    </div>
  ) : null;

  return createPortal(
    <div className="fixed inset-0 z-[400] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
      onPointerDown={e => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
      <div className="w-full max-w-[960px] rounded-2xl bg-[#14141f] border border-white/10 shadow-2xl p-4 space-y-3 max-h-[94vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-semibold">裁剪背景图 · {areaName}</h3>
            <p className="text-[11px] text-white/35 mt-0.5 truncate">
              {fileName} {nat.w > 0 ? `· ${nat.w}×${nat.h}` : ''} · 拖动选区移动，拖四角缩放，空白处拖拽可重新框选
            </p>
          </div>
          <button onClick={() => !busy && onCancel()} className="text-white/40 hover:text-white px-2 py-1 text-sm">✕</button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {([
            ['area', '区域比例'],
            ['free', '自由'],
            ['16:9', '16:9'],
            ['1:1', '1:1'],
          ] as const).map(([id, label]) => (
            <button key={id} onClick={() => changeRatio(id)} disabled={busy}
              className={`px-2.5 py-1 rounded-lg text-[11px] border transition-colors ${
                ratioMode === id
                  ? 'border-[var(--accent)]/60 bg-[var(--accent)]/15 text-white'
                  : 'border-white/10 bg-white/[0.03] text-white/45 hover:text-white/75'}`}>
              {label}
            </button>
          ))}
          <span className="ml-auto text-[11px] text-white/35 tabular-nums">
            {disp.w > 0 ? `选区 ${Math.round(sel.w * nat.w / disp.w)}×${Math.round(sel.h * nat.h / disp.h)}` : ''}
          </span>
        </div>

        <div className="flex items-center justify-center rounded-xl bg-black/40 p-3 overflow-auto">
          {box}
        </div>

        {err && <p className="text-xs text-red-300/80">{err}</p>}
        <div className="flex items-center justify-end gap-2 pt-1">
          <button onClick={onCancel} disabled={busy}
            className="px-4 py-2 rounded-lg text-xs bg-white/5 text-white/60 hover:bg-white/10 disabled:opacity-40">取消</button>
          <button onClick={doConfirm} disabled={busy || !disp.w}
            className="px-4 py-2 rounded-lg text-xs font-medium bg-[var(--accent)]/85 text-black hover:bg-[var(--accent)] disabled:opacity-40">
            {busy ? '处理中…' : '应用裁剪'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
