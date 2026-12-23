// 音乐播放器 - 播放栏 + 全屏播放页 + 桌面歌词
// V8 性能优化：高频读 ref 跳过 React 渲染链路

import { useState, useEffect, useRef, useCallback } from 'react';
import { usePlayer, timeRef } from '../store';
import type { Lyrics } from '../types';
import { api } from '../api';
import { CoverThumbnail } from './Sidebar';
import { FxPanel } from './FxPanel';
import { MelodyPanel } from './MelodyPanel';
import { isPipLocked, setPipLocked } from '../pipLock';
import { useIdle } from '../power';
import { useLibrary } from '../libraryStore';
import { SongMenu } from './SongMenu';
import { RelinkPanel } from './RelinkPanel';

function fmt(s: number): string {
  if (!s || !isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

/* ── 播放模式图标（统一 SVG 风格，替代大小不一的 emoji） ── */
function ModeIcon({ mode, size = 18 }: { mode: string; size?: number }) {
  const props = {
    width: size, height: size, viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor', strokeWidth: 2,
    strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const,
  };
  if (mode === 'shuffle') return (
    <svg {...props}><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.8-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/></svg>
  );
  if (mode === 'repeat') return (
    <svg {...props}><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>
  );
  if (mode === 'repeat-one') return (
    <svg {...props}><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/></svg>
  );
  // sequential：顺序列表
  return (
    <svg {...props}><line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/></svg>
  );
}

/* ── 桌面歌词悬浮窗（Document PiP） ── */
let pipWin: Window | null = null;

/** 桌面歌词窗口是独立 html，拿不到 CSS 变量，这里把皮肤色算好传过去 */
function readPipSkin() {
  try {
    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue('--accent').trim();
    const border = cs.getPropertyValue('--skin-border').trim();
    const surface = cs.getPropertyValue('--skin-surface').trim();
    const skin = document.documentElement.dataset.skin || 'classic';
    if (skin === 'classic' || !surface) return { accent, name: skin };
    const m = surface.match(/rgba?\(([^)]+)\)/);
    const rgb = m ? m[1].split(',').slice(0, 3).map(x => x.trim()).join(',') : '10,10,18';
    const a = Number(localStorage.getItem('haizhe-pip-bg') || 0.75);
    return { accent, border, surface: `rgba(${rgb},${a})`, name: skin };
  } catch {
    return {};
  }
}

function readPipCfg() {
  return {
    skin: readPipSkin(),
    layout: localStorage.getItem('haizhe-pip-layout') || 'classic',
    bgDark: Number(localStorage.getItem('haizhe-pip-bg') || 0.75),
    color: localStorage.getItem('haizhe-pip-color') || '#ff9eaf',
    fontSize: Number(localStorage.getItem('haizhe-pip-size') || 20),
    fontFamily: (() => {
      const map: Record<string,string> = {
        'noto-serif': "'Noto Serif SC',serif", 'noto-sans': "'Noto Sans SC',sans-serif",
        'kuaile': "'ZCOOL KuaiLe',sans-serif", 'xiaowei': "'ZCOOL XiaoWei',serif",
        'mashan': "'Ma Shan Zheng',cursive", 'zhimang': "'Zhi Mang Xing',cursive",
        'liujian': "'Liu Jian Mao Cao',cursive", 'longcang': "'Long Cang',cursive",
      };
      return map[localStorage.getItem('haizhe-font-lyrics') || 'noto-serif'] || "'Noto Serif SC',serif";
    })(),
  };
}

function pipStyles(cfg: ReturnType<typeof readPipCfg>) {
  return [
    'margin:0;padding:12px 20px;',
    `background:rgba(0,0,0,${cfg.bgDark});color:${cfg.color};`,
    `font-size:${cfg.fontSize}px;text-align:center;`,
    'display:flex;align-items:center;justify-content:center;',
    'height:100vh;box-sizing:border-box;',
    `font-family:${cfg.fontFamily};`,
    'letter-spacing:0.03em;user-select:none;',
    '-webkit-app-region:drag;',
  ].join('');
}

async function pipOpen(): Promise<Window | null> {
  if (pipWin && !pipWin.closed) return pipWin;
  try {
    // @ts-expect-error Document Picture-in-Picture API
    pipWin = await documentPictureInPicture.requestWindow({ width: 420, height: 100 });
    const doc = pipWin!.document;
    doc.documentElement.style.background = 'transparent';
    const cfg = readPipCfg();
    doc.body.style.cssText = pipStyles(cfg);
    doc.body.textContent = '♫ 等待歌词...';
    pipWin!.addEventListener('pagehide', () => { pipWin = null; });
    return pipWin;
  } catch { return null; }
}

function pipUpdate(text: string, next: string | undefined) {
  if (!pipWin || pipWin.closed) return;
  const cfg = readPipCfg(); // 每次读取最新设置
  const d = pipWin.document;
  d.body.innerHTML = [
    '<div style="display:flex;flex-direction:column;align-items:center;gap:3px">',
    `<span style="font-weight:600;font-size:${cfg.fontSize}px;color:${cfg.color};text-shadow:0 0 10px ${cfg.color}44">${text || '♪'}</span>`,
    next ? `<span style="font-size:${Math.round(cfg.fontSize*0.8)}px;opacity:0.40;color:${cfg.color}">${next}</span>` : '',
    '</div>'
  ].join('');
  d.body.style.cssText = pipStyles(cfg);
}

function pipClose() { if (pipWin) { pipWin.close(); pipWin = null; } }

/* ── PlayerBar ── */
export function PlayerBar() {
  const { state, dispatch } = usePlayer();
  const { currentSong, isPlaying, currentTime, duration, volume, isMuted, playMode } = state;
  const [fs, setFs] = useState(false);
  const [lyrics, setLyrics] = useState<Lyrics | null>(null);
  const [lyricLoading, setLyricLoading] = useState(false);
  const [wordRev, setWordRev] = useState(0);   // 后台补到逐字歌词后 +1，触发歌词重载
  const [pipOn, setPipOn] = useState(false);
  const [pipLocked, setPipLockedState] = useState(isPipLocked);
  const [fxOn, setFxOn] = useState(false);
  // 'song' | 'artist' | null —— 两个面板互斥，同时只看一个
  const [linkOn, setLinkOn] = useState<'song' | 'artist' | null>(null);
  const [melodyOn, setMelodyOn] = useState(false);
  const [songMenuAt, setSongMenuAt] = useState<DOMRect | null>(null);
  const smoothFillRef = useRef<HTMLDivElement | null>(null);
  const songMenuBtnRef = useRef<HTMLButtonElement>(null);
  const { favorites, toggleFav } = useLibrary();
  const melodyBtnRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const artistRef = useRef<HTMLParagraphElement>(null);
  const fxBtnRef = useRef<HTMLButtonElement>(null); // 音效面板锚点（面板中心对此按钮居中）

  const idle = useIdle();

  // 播放器进度条：store 的 currentTime 被节流到 500ms（2Hz），直接用会跳格。
  // 这里用 RAF 读 audio.currentTime，只更新视觉填充，不触发 React 重渲染。
  // ⚡ V15.40: 暂停、失焦/最小化（省电）时不跑 RAF，只在状态变化时画一帧。
  const paintFill = () => {
    const a = document.querySelector('audio');
    const el = smoothFillRef.current;
    if (a && el && a.duration > 0) {
      el.style.width = `${Math.min(100, Math.max(0, (a.currentTime / a.duration) * 100))}%`;
    }
  };
  useEffect(() => { paintFill(); }, [currentTime, currentSong?.id, duration]);
  useEffect(() => {
    paintFill();
    if (idle || !isPlaying) return;
    let raf = 0;
    const tick = () => {
      paintFill();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [idle, isPlaying, currentSong?.id]);

  // 切歌重置
  useEffect(() => { setLyrics(null); setLinkOn(null); setMelodyOn(false); }, [currentSong?.id]);

  // V15.39: 后台确保当前歌曲有逐字歌词缓存（已缓存则秒回，不阻塞界面）
  useEffect(() => {
    const song = currentSong;
    if (!song?.id) return;
    let cancelled = false;
    api.fetchWordLyrics(song.id).then(r => {
      if (!cancelled && r.ok && !r.cached) setWordRev(v => v + 1);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [currentSong?.id]);

  // 全屏加载歌词
  useEffect(() => {
    if (!fs || !currentSong) return;
    let cancelled = false;
    setLyricLoading(true);
    api.getLyrics(currentSong.id)
      .then(l => { if (!cancelled) setLyrics(l); })
      .catch(() => { if (!cancelled) setLyrics(null); })
      .finally(() => { if (!cancelled) setLyricLoading(false); });
    return () => { cancelled = true; };
  }, [fs, currentSong?.id, wordRev]);

  // PiP/桌面歌词更新循环 — 改用全局 timeRef（零渲染开销）
  const songRef = useRef(currentSong);
  songRef.current = currentSong;
  const playingRef = useRef(isPlaying);
  playingRef.current = isPlaying;

  useEffect(() => {
    if (!pipOn) { pipClose(); return; }

    let cancelled = false;
    let lyricsCache: Lyrics | null = null;
    let lastTry = 0;
    const isElectron = !!(window as any).electronAPI;

    let cachedCfg = '';
    const tick = async () => {
      if (cancelled) return;
      if (!isElectron && (!pipWin || pipWin.closed)) return;
      const song = songRef.current;
      if (!song?.id) return;
      try {
        if (!lyricsCache) {
          const now = Date.now();
          if (now - lastTry < 4000) return;   // 没歌词时别每 400ms 打一次接口
          lastTry = now;
          lyricsCache = await api.getLyrics(song.id);
        }
        const idx = lyricsCache.lines.findLastIndex(l => l.time <= timeRef.current);
        const cur = lyricsCache?.lines[idx] || null;
        const nxt = lyricsCache && idx >= 0 && idx < lyricsCache.lines.length - 1 ? lyricsCache.lines[idx + 1] : null;
        // 再往后一句：滚动动画需要它在下方已经渲染好，才能"滑上来"而不是"跳出来"
        const nxt2 = lyricsCache && idx >= 0 && idx < lyricsCache.lines.length - 2 ? lyricsCache.lines[idx + 2] : null;
        // 多行桌面歌词需要上下文：前 3 句 + 后 4 句（离当前越远越靠外）
        const lines = lyricsCache ? lyricsCache.lines : [];
        const before = idx >= 0
          ? [1, 2, 3].map(k => lines[idx - k]?.text || '')
          : [];
        const after = idx >= 0
          ? [1, 2, 3, 4].map(k => lines[idx + k]?.text || '')
          : [];
        if (isElectron) {
          (window as any).electronAPI.lyricUpdate({
            idx, text: cur?.text || '♪', next: nxt?.text || '', next2: nxt2?.text || '', before, after,
            words: cur?.words || null,
            time: timeRef.current,
            playing: playingRef.current,
          });
          // ⚡ 只在配置真正变化时才发送 IPC（避免每 400ms 触发歌词窗口样式重算）
          const cfgStr = JSON.stringify(readPipCfg());
          if (cfgStr !== cachedCfg) {
            cachedCfg = cfgStr;
            (window as any).electronAPI.lyricConfig(readPipCfg());
          }
        } else {
          pipUpdate(cur?.text || '♪', nxt?.text);
        }
      } catch {}
    };

    tick();
    const timer = setInterval(tick, 400);

    return () => { cancelled = true; clearInterval(timer); };
  }, [pipOn, currentSong?.id, wordRev]); // 移除了 currentTime 依赖



  useEffect(() => {
    const onLock = (e: Event) => setPipLockedState(!!(e as CustomEvent).detail);
    window.addEventListener('haizhe-pip-lock', onLock);
    return () => window.removeEventListener('haizhe-pip-lock', onLock);
  }, []);

  const togglePip = async () => {
    if (pipOn) {
      setPipOn(false);
      // Electron 模式
      const ea = (window as any).electronAPI;
      if (ea) ea.lyricHide();
      else pipClose();
    } else {
      const ea = (window as any).electronAPI;
      if (ea) {
        ea.lyricShow();
        ea.lyricConfig(readPipCfg());
        // 窗口是复用的，重新打开时再同步一次锁定状态（必须在下发 config 之后）
        ea.lyricLock?.(localStorage.getItem('haizhe-pip-lock') === '1');
        setPipOn(true);
      } else {
        const w = await pipOpen();
        if (w) setPipOn(true);
      }
    }
  };

  const onProgress = (e: React.ChangeEvent<HTMLInputElement>) => {
    const t = (Number(e.target.value) / 100) * duration;
    dispatch({ type: 'SET_TIME', time: t });
    document.querySelector('audio')!.currentTime = t;
  };

  const cycleMode = () => {
    const modes: typeof playMode[] = ['sequential', 'shuffle', 'repeat'];
    dispatch({ type: 'SET_MODE', mode: modes[(modes.indexOf(playMode) + 1) % modes.length] });
  };

  // 底栏圆形图标按钮通用样式
  const iconBtn = 'w-9 h-9 rounded-full flex items-center justify-center transition-colors';
  const iconBtnIdle = 'text-white/45 hover:text-white hover:bg-[var(--skin-glow-soft)]';

  if (!currentSong) {

    return (
      <div className="h-16 glass shrink-0 flex items-center justify-center text-white/15 text-sm max-md:h-14">
        {'\u9009\u62E9\u4E00\u9996\u6B4C\u5F00\u59CB\u64AD\u653E \u{1F3B5}'}
      </div>
    );
  }

  const pct = duration > 0 ? (currentTime / duration) * 100 : 0;

  return (
    <>
      {fs && currentSong && (
        <FSPlayer
          key={currentSong.id}
          song={currentSong} lyrics={lyrics} loading={lyricLoading}
          cur={currentTime} dur={duration} pct={pct} playing={isPlaying}
          vol={volume} mode={playMode}
          onClose={() => setFs(false)} onProgress={onProgress}
          onTogglePlay={() => dispatch({ type: 'TOGGLE_PLAY' })}
          onPrev={() => dispatch({ type: 'PREV' })}
          onNext={() => dispatch({ type: 'NEXT' })}
          onVolume={(e) => dispatch({ type: 'SET_VOLUME', volume: Number(e.target.value) / 100 })}
          onToggleMute={() => dispatch({ type: 'TOGGLE_MUTE' })}
          onCycleMode={cycleMode}
        />
      )}

      {/* Bottom bar */}
      <div className="h-18 glass shrink-0 px-4 flex items-center gap-4 relative max-md:h-14 max-md:gap-2 max-md:px-2">
        {songMenuAt && <SongMenu song={currentSong} anchor={songMenuAt} onClose={() => setSongMenuAt(null)} />}
        {fxOn && <FxPanel onClose={() => setFxOn(false)} anchorRef={fxBtnRef} />}
        {melodyOn && (
          <MelodyPanel
            songId={currentSong.id}
            songTitle={`${currentSong.title} · ${currentSong.artist}`}
            onClose={() => setMelodyOn(false)}
            anchorRef={melodyBtnRef}
          />
        )}
        {linkOn && (
          <RelinkPanel
            scope={linkOn}
            ident={linkOn === 'artist' ? currentSong.artist : currentSong.id}
            title={linkOn === 'artist'
              ? currentSong.artist
              : `${currentSong.title} · ${currentSong.artist}`}
            artistName={currentSong.artist}
            onClose={() => setLinkOn(null)}
            anchorRef={linkOn === 'artist' ? artistRef : titleRef}
          />
        )}
        <div className="absolute top-0 left-0 right-0 -translate-y-1/2 px-0 z-10">
          <div className="relative">
            <div className="absolute left-0 top-[9px] h-[4px] w-full rounded-full bg-white/8" />
            <div ref={smoothFillRef} data-player-fill="1"
              className="absolute left-0 top-[9px] h-[4px] w-0 rounded-full bg-[var(--accent)] pointer-events-none" />
            <input type="range" min={0} max={100} value={pct} onChange={onProgress}
              className="progress-bar relative w-full bg-transparent"
              style={{ backgroundColor: 'transparent', backgroundImage: 'none' }} />
          </div>
        </div>

        <div className="flex items-center gap-3 min-w-[180px] max-w-[260px] max-md:min-w-[100px] max-md:max-w-[140px]">
          <CoverThumbnail songId={currentSong.id} size={42} eager />
          <div className="min-w-0 max-md:hidden">
            <p ref={titleRef}
              onDoubleClick={() => setLinkOn(v => (v === 'song' ? null : 'song'))}
              title="双击搜索这首歌的现场版 / 翻唱 / MV"
              className="text-sm font-medium truncate cursor-pointer select-none hover:text-[var(--accent)] transition-colors">
              {currentSong.title}
            </p>
            <p ref={artistRef}
              onDoubleClick={e => {
                e.stopPropagation();
                if (!currentSong.artist) return;
                setLinkOn(v => (v === 'artist' ? null : 'artist'));
              }}
              title="双击查看这位歌手的现场 / 翻唱 / MV"
              className="text-xs text-white/30 truncate cursor-pointer select-none hover:text-white/60 transition-colors">
              {currentSong.artist}
            </p>
          </div>

          {/* 正在播放这首歌：收藏 / 加入歌单 */}
          <div className="flex items-center gap-0.5 shrink-0 max-md:hidden">
            <button
              onClick={() => toggleFav(currentSong.id)}
              title={favorites.has(currentSong.id) ? '取消收藏' : '收藏到「我喜欢」'}
              className={`w-7 h-7 rounded-lg flex items-center justify-center text-[15px] transition-colors ${
                favorites.has(currentSong.id) ? 'text-[var(--accent)]' : 'text-white/25 hover:text-white/70'
              }`}>
              {favorites.has(currentSong.id) ? '★' : '☆'}
            </button>
            <button
              ref={songMenuBtnRef}
              onClick={() => setSongMenuAt(songMenuBtnRef.current?.getBoundingClientRect() ?? null)}
              title="加入歌单"
              className="w-7 h-7 rounded-lg flex items-center justify-center text-white/25 hover:text-white/70 hover:bg-white/10 transition-colors">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>
              </svg>
            </button>
          </div>
        </div>

        <div className="flex-1 flex flex-col items-center gap-0.5 max-md:gap-0">
          <div className="flex items-center gap-2 max-md:gap-1">
            <button onClick={cycleMode} title="播放模式" className={`${iconBtn} ${iconBtnIdle} max-md:w-8 max-md:h-8`}>
              <ModeIcon mode={playMode} size={18} />
            </button>
            <button onClick={() => dispatch({ type: 'PREV' })} title="上一首" className={`${iconBtn} ${iconBtnIdle} max-md:w-8 max-md:h-8`}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>
            </button>
            <button onClick={() => dispatch({ type: 'TOGGLE_PLAY' })} title="播放/暂停"
              className="main-play w-11 h-11 rounded-full bg-white flex items-center justify-center hover:scale-105 transition-transform shadow-lg max-md:w-9 max-md:h-9">
              {isPlaying
                ? <svg width="18" height="18" viewBox="0 0 24 24" fill="black"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
                : <svg width="18" height="18" viewBox="0 0 24 24" fill="black" style={{ marginLeft: 1 }}><path d="M8 5v14l11-7z"/></svg>
              }
            </button>
            <button onClick={() => dispatch({ type: 'NEXT' })} title="下一首" className={`${iconBtn} ${iconBtnIdle} max-md:w-8 max-md:h-8`}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
            </button>
            <button onClick={() => setFs(true)} title="全屏歌词页"
              className={`${iconBtn} text-sm ${fs ? 'bg-[var(--accent)]/20 text-[var(--accent)]' : iconBtnIdle} max-md:w-8 max-md:h-8`}>
              词
            </button>
            <button onClick={togglePip}
              title={pipLocked ? '桌面歌词（点击关闭）· 点右上角 🔒 解锁' : '桌面歌词'}
              className={`${iconBtn} text-[13px] relative ${pipOn ? 'bg-[var(--accent)]/20 text-[var(--accent)]' : iconBtnIdle} max-md:w-8 max-md:h-8 max-md:text-xs`}>
              桌词
              {/* 角标本身就是解锁键：点掉它 → 锁定解除；再点同一位置就落在按钮上 = 关闭 */}
              {pipLocked && (
                <span role="button" tabIndex={0}
                  onClick={e => { e.stopPropagation(); setPipLocked(false); }}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); setPipLocked(false); } }}
                  title="解锁桌面歌词"
                  className="absolute -top-1 -right-1 w-[15px] h-[15px] rounded-full flex items-center justify-center
                             text-[8px] leading-none cursor-pointer select-none
                             bg-[var(--skin-surface,rgba(15,15,26,0.95))]
                             border border-[var(--skin-border,rgba(255,255,255,0.25))]
                             hover:scale-110 hover:border-[var(--accent)] transition-transform">
                  🔒
                </span>
              )}
            </button>
            <button ref={fxBtnRef} onClick={() => setFxOn(v => !v)} title="音效（倍速/升降KEY/音轨）"
              className={`${iconBtn} text-[13px] relative ${
                fxOn || state.playbackRate !== 1 || state.pitchSemitones !== 0 || state.chipmunk || state.stem !== 'original'
                  ? 'bg-[var(--accent)]/20 text-[var(--accent)]' : iconBtnIdle} max-md:w-8 max-md:h-8 max-md:text-xs`}>
              效果
              {state.stem !== 'original' && (
                <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[var(--accent)]" />
              )}
            </button>
            <button ref={melodyBtnRef} onClick={() => setMelodyOn(v => !v)} title="旋律（音高走向）"
              className={`${iconBtn} text-[13px] max-md:w-8 max-md:h-8 max-md:text-xs ${
                melodyOn ? 'bg-[var(--accent)]/20 text-[var(--accent)]' : iconBtnIdle}`}>
              旋律
            </button>
          </div>
          <div className="flex items-center gap-2 text-xs text-white/20 max-md:hidden">
            <span>{fmt(currentTime)}</span><span>/</span><span>{fmt(duration)}</span>
          </div>
        </div>

        <div className="flex items-center gap-2 min-w-[120px] justify-end max-md:min-w-[48px]">
          <button onClick={() => dispatch({ type: 'TOGGLE_MUTE' })} title="静音"
            className={`${iconBtn} ${iconBtnIdle} max-md:w-8 max-md:h-8`}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {isMuted || volume === 0
                ? <><path d="M11 5 6 9H2v6h4l5 4V5z"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></>
                : <><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></>
              }
            </svg>
          </button>
          <input type="range" min={0} max={100} value={volume * 100}
            onChange={e => dispatch({ type: 'SET_VOLUME', volume: Number(e.target.value) / 100 })}
            className="w-24 progress-bar max-md:hidden"
            style={{ backgroundImage: `linear-gradient(to right, var(--text-secondary) ${volume * 100}%, rgba(255,255,255,0.06) ${volume * 100}%)` }} />
        </div>
      </div>
    </>
  );
}

/** 逐字歌词：直接读 audio.currentTime 做逐字染色（不依赖 React 500ms 节流） */
function KaraokeLine({ line }: { line: import('../types').LyricsLine }) {
  const ref = useRef<HTMLSpanElement>(null);
  const words = line.words || [];
  const idle = useIdle();
  useEffect(() => {
    let raf = 0;
    const segs = ref.current
      ? Array.from(ref.current.querySelectorAll<HTMLSpanElement>('.kw'))
      : [];
    const paint = () => {
      const a = document.querySelector('audio');
      const t = a ? a.currentTime : 0;
      for (const el of segs) {
        const st = Number(el.dataset.t || 0);
        const du = Number(el.dataset.d || 0);
        let cls = 'kw';
        if (t >= st + du) cls = 'kw sung';
        else if (t >= st) cls = 'kw cur';
        if (el.className !== cls) el.className = cls;
        if (cls === 'kw cur') {
          const p = du > 0 ? Math.max(0, Math.min(1, (t - st) / du)) : 0;
          el.style.setProperty('--p', p.toFixed(3));
        }
      }
    };
    const audio = document.querySelector('audio');
    const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };
    const tick = () => {
      paint();
      // 暂停或省电时不再每帧空转；播放/切回前台由事件或 idle 变化重新启动
      if (!idle && audio && !audio.paused) raf = requestAnimationFrame(tick);
      else raf = 0;
    };
    const start = () => { stop(); tick(); };
    const onSeek = () => paint();
    audio?.addEventListener('play', start);
    audio?.addEventListener('pause', stop);
    audio?.addEventListener('seeked', onSeek);
    start();
    return () => {
      stop();
      audio?.removeEventListener('play', start);
      audio?.removeEventListener('pause', stop);
      audio?.removeEventListener('seeked', onSeek);
    };
  }, [line, idle]);
  return (
    <span ref={ref} className="line-text">
      {words.map((w, i) => (
        <span key={i} className="kw" data-t={w.t} data-d={w.d}>{w.text}</span>
      ))}
    </span>
  );
}

/* ═══════════════ 全屏播放（自动滚动歌词居中） ═══════════════ */
function FSPlayer({ song, lyrics, loading, cur, dur, pct, playing, vol, mode,
  onClose, onProgress, onTogglePlay, onPrev, onNext, onVolume, onToggleMute, onCycleMode,
}: {
  song: import('../types').Song; lyrics: Lyrics | null; loading: boolean;
  cur: number; dur: number; pct: number; playing: boolean;
  vol: number; mode: string;
  onClose: () => void; onProgress: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onTogglePlay: () => void; onPrev: () => void; onNext: () => void;
  onVolume: (e: React.ChangeEvent<HTMLInputElement>) => void; onToggleMute: () => void;
  onCycleMode: () => void;
}) {
  const lyrRef = useRef<HTMLDivElement>(null);
  const coverRef = useRef<HTMLImageElement>(null);
  const userScroll = useRef(false);
  const scrollTO = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeIdx = lyrics ? lyrics.lines.findLastIndex(l => l.time <= cur) : -1;

  // Auto-scroll active line to center
  useEffect(() => {
    if (userScroll.current || !lyrRef.current) return;
    const el = lyrRef.current.querySelector('.lyrics-line.active');
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeIdx]);

  // Detect user scroll
  const onLyricScroll = () => {
    userScroll.current = true;
    if (scrollTO.current) clearTimeout(scrollTO.current);
    scrollTO.current = setTimeout(() => { userScroll.current = false; }, 3000);

    };

    // V10.2: cleanup scroll timeout + stable lyrics click
    useEffect(() => { return () => { if (scrollTO.current) clearTimeout(scrollTO.current); }; }, []);

    // V10.2: 卸载时清空封面 src → 释放 Chromium 图片缓存中的解码位图
    useEffect(() => { return () => { if (coverRef.current) coverRef.current.src = ''; }; }, []);

    const handleLyricClick = useCallback((e: React.MouseEvent<HTMLParagraphElement>) => {
      const t = parseFloat(e.currentTarget.dataset.time || '0');
      const a = document.querySelector('audio');
      if (a) a.currentTime = t;
    }, []);

  return (
    <div className="fixed inset-0 z-50 player-bg animate-[fi_0.3s] flex flex-col">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-sm" />
      <style>{'@keyframes fi{from{opacity:0}to{opacity:1}}'}</style>

      <div className="relative z-10 flex justify-end p-4 shrink-0">
        <button onClick={onClose} className="text-white/30 hover:text-white">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>

      <div className="relative z-10 flex-1 flex gap-12 w-full max-w-5xl mx-auto px-8 overflow-hidden max-md:flex-col max-md:gap-4 max-md:px-4">
        <div className="flex-1 flex flex-col items-center justify-center max-md:flex-none max-md:pt-2">
          <div className="relative w-[260px] h-[260px] max-md:w-[160px] max-md:h-[160px] rounded-2xl overflow-hidden shadow-2xl shadow-purple-900/20">
            {/* V10.2: ref + cleanup 确保切歌时清空 src 释放解码位图 */}
            <img ref={coverRef} src={api.coverUrl(song.id, 800)} alt={song.title}
              loading="lazy"
              className={`w-full h-full object-cover transition-transform duration-700 ${playing ? 'scale-105' : 'scale-100'}`}
              onError={e => {
                const t = e.target as HTMLImageElement; t.style.display = 'none';
                const p = t.parentElement!; p.classList.add('flex','items-center','justify-center','bg-gradient-to-br','from-purple-900','to-pink-800');
                /* innerHTML+ removed */
              }} />
          </div>
          <div className="mt-4 text-center max-md:mt-2">
            <h2 className="text-xl font-bold max-md:text-base">{song.title}</h2>
            <p className="text-white/30 text-sm mt-0.5">{song.artist}</p>
          </div>
        </div>

        <div className="flex-1 flex flex-col min-w-0 pb-2 max-md:pb-0 max-md:max-h-[30vh]">
          <div className="text-white/15 text-xs tracking-wider mb-2 shrink-0">歌词</div>
          <div ref={lyrRef} onScroll={onLyricScroll} className="flex-1 overflow-y-auto pr-2 max-md:max-h-[25vh]">
            {loading && <p className="text-white/15 text-sm text-center py-12">加载中...</p>}
            {!loading && !lyrics && <div className="flex flex-col items-center justify-center h-full text-white/10"><p className="text-sm">暂无歌词</p></div>}
            {lyrics && lyrics.lines.map((line, i) => (
              <p key={i}
                className={`lyrics-line py-2 px-3 rounded-lg transition-all duration-300 cursor-pointer ${i === activeIdx ? 'active' : 'inactive'}`}
                data-time={line.time} onClick={handleLyricClick}>
                {i === activeIdx && line.words && line.words.length > 0
                  ? <KaraokeLine line={line} />
                  : (line.text || '\u266A')}
              </p>
            ))}
          </div>
        </div>
      </div>

      <div className="relative z-10 shrink-0 bg-black/50 backdrop-blur-xl border-t border-white/5 px-8 py-4 flex flex-col items-center gap-3 max-md:px-4 max-md:py-3">
        <div className="w-full max-w-xl flex items-center gap-3">
          <span className="text-xs text-white/20 w-10 text-right">{fmt(cur)}</span>
          <input type="range" min={0} max={100} value={pct} onChange={onProgress} className="progress-bar flex-1"
            style={{ backgroundImage: `linear-gradient(to right, var(--accent) ${pct}%, rgba(255,255,255,0.08) ${pct}%)` }} />
          <span className="text-xs text-white/20 w-10">{fmt(dur)}</span>
        </div>
        <div className="flex items-center gap-5">
          <button onClick={onCycleMode} title="播放模式" className="w-10 h-10 rounded-full flex items-center justify-center text-white/35 hover:text-white hover:bg-white/10 transition-colors">
            <ModeIcon mode={mode} size={20} />
          </button>
          <button onClick={onPrev} title="上一首" className="w-10 h-10 rounded-full flex items-center justify-center text-white/55 hover:text-white hover:bg-white/10 transition-colors">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>
          </button>
          <button onClick={onTogglePlay} title="播放/暂停" className="w-14 h-14 rounded-full bg-white flex items-center justify-center hover:scale-105 transition-transform shadow-lg">
            {playing
              ? <svg width="22" height="22" viewBox="0 0 24 24" fill="black"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
              : <svg width="22" height="22" viewBox="0 0 24 24" fill="black" style={{ marginLeft: 2 }}><path d="M8 5v14l11-7z"/></svg>
            }
          </button>
          <button onClick={onNext} title="下一首" className="w-10 h-10 rounded-full flex items-center justify-center text-white/55 hover:text-white hover:bg-white/10 transition-colors">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
          </button>
        </div>
        <div className="flex items-center gap-2 max-md:hidden">
          <button onClick={onToggleMute} className="w-9 h-9 rounded-full flex items-center justify-center text-white/30 hover:text-white hover:bg-white/10 transition-colors">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
          </button>
          <input type="range" min={0} max={100} value={vol * 100} onChange={onVolume} className="w-20 progress-bar"
            style={{ backgroundImage: `linear-gradient(to right, var(--text-secondary) ${vol * 100}%, rgba(255,255,255,0.06) ${vol * 100}%)` }} />
        </div>
      </div>
    </div>
  );
}
