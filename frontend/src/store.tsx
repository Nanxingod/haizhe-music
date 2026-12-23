// 音乐播放器 - 全局播放器状态管理
// V10.3：V10.2 + 切歌 play() 恢复 + waiting 超时 + ended 防御
// V12：音效引擎（倍速/移调/小黄人）+ 人声分离音轨切换

import { createContext, useContext, useReducer, useRef, useCallback, useEffect, useMemo, type ReactNode } from 'react';
import type { Song, PlayerState, Stem } from './types';
import { api } from './api';
import { FxEngine } from './fx';
import { isIdle, subscribeActive } from './power';

type Action =
  | { type: 'SET_SONG'; song: Song }
  | { type: 'PLAY' }
  | { type: 'PAUSE' }
  | { type: 'TOGGLE_PLAY' }
  | { type: 'SET_TIME'; time: number }
  | { type: 'SET_DURATION'; duration: number }
  | { type: 'SET_VOLUME'; volume: number }
  | { type: 'TOGGLE_MUTE' }
  | { type: 'SET_PLAYLIST'; playlist: Song[]; startIndex?: number }
  | { type: 'NEXT' }
  | { type: 'PREV' }
  | { type: 'SET_MODE'; mode: PlayerState['playMode'] }
  | { type: 'SET_RATE'; rate: number }
  | { type: 'SET_PITCH'; semitones: number }
  | { type: 'TOGGLE_CHIPMUNK' }
  | { type: 'SET_STEM'; stem: Stem }
  | { type: 'SET_ALL_SONGS'; songs: Song[] };

// ⚡ 高频值全局 ref — 供 PlayerBar 的 PiP tick / 歌词滚动读取，跳过 React 渲染链路
export const timeRef = { current: 0 };
export const durRef = { current: 0 };

// ⚡ 持久化读取：音量、播放模式、上次播放歌曲 ID
function loadPersistedState() {
  let playMode: PlayerState['playMode'] = 'sequential';
  let lastSongId: string | null = null;
  try {
    const saved = localStorage.getItem('haizhe-player');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed.playMode) playMode = parsed.playMode;
      if (parsed.lastSongId) lastSongId = parsed.lastSongId;
    }
  } catch {}
  return { playMode, lastSongId };
}

// ⚡ V12: 音效持久化（倍速/移调/小黄人；stem 不持久化，重启回原唱）
function loadFxState() {
  try {
    const saved = localStorage.getItem('haizhe-fx');
    if (saved) {
      const p = JSON.parse(saved);
      return {
        playbackRate: typeof p.rate === 'number' && p.rate >= 0.5 && p.rate <= 2 ? p.rate : 1,
        pitchSemitones: typeof p.semitones === 'number' && Math.abs(p.semitones) <= 12 ? p.semitones : 0,
        chipmunk: !!p.chipmunk,
      };
    }
  } catch {}
  return { playbackRate: 1, pitchSemitones: 0, chipmunk: false };
}

const persisted = loadPersistedState();
const persistedFx = loadFxState();

const initialState: PlayerState = {
  currentSong: null,
  playlist: [],
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: (() => { try { return Number(localStorage.getItem('haizhe-volume')) || 0.3; } catch { return 0.3; } })(),
  isMuted: false,
  playMode: persisted.playMode,
  lastSongId: persisted.lastSongId,
  playbackRate: persistedFx.playbackRate,
  pitchSemitones: persistedFx.pitchSemitones,
  chipmunk: persistedFx.chipmunk,
  stem: 'original',
  playToken: 0,
  allSongs: [],
  shufflePrevId: null,
  nextUpId: null,
};

/** 换歌通用重置：切换 currentSong 时统一处理进度 / 音效 / 音轨 / playToken / 回退记录。
 *  音轨·移调·小黄人是"针对这首歌"的临时设置——新歌通常没有分离缓存（伴奏会 404），恢复原曲最稳妥。 */
function switchTo(state: PlayerState, song: Song | null, extra: Partial<PlayerState> = {}): PlayerState {
  const next: PlayerState = {
    ...state,
    currentSong: song,
    currentTime: 0,
    stem: 'original', pitchSemitones: 0, chipmunk: false,
    playToken: state.playToken + 1,
    shufflePrevId: null,
    ...extra,
  };
  return { ...next, nextUpId: nextIdFor(next) };
}

/** 提前算下一首：shuffle 在切歌时就抽好，保证预取与 NEXT 一致 */
function nextIdFor(state: PlayerState): string | null {
  const cur = state.currentSong;
  if (!cur) return null;
  if (state.playMode === 'repeat-one') return cur.id;
  if (state.playMode === 'shuffle') {
    const pool = shufflePool(state);
    return pool.length ? randomFrom(pool, cur.id).id : null;
  }
  const pool = state.playlist;
  if (!pool.length) return null;
  const idx = pool.findIndex((s: Song) => s.id === cur.id);
  return pool[(idx + 1) % pool.length]?.id ?? null;
}

/** shuffle 随机池：优先整曲库（跨歌手/搜索子集随机），全库未加载完成时退化为当前列表 */
function shufflePool(state: PlayerState): Song[] {
  return state.allSongs.length > 0 ? state.allSongs : state.playlist;
}

/** 从池中随机取一首，排除当前歌；池内仅此一首时返回自身 */
function randomFrom(pool: Song[], excludeId: string): Song {
  const candidates = pool.filter((s: Song) => s.id !== excludeId);
  const src = candidates.length > 0 ? candidates : pool;
  return src[Math.floor(Math.random() * src.length)];
}

function reducer(state: PlayerState, action: Action): PlayerState {
  switch (action.type) {
    case 'SET_SONG':
      return switchTo(state, action.song, { isPlaying: false, duration: action.song.duration || 0 });
    case 'PLAY':
      return { ...state, isPlaying: true };
    case 'PAUSE':
      return { ...state, isPlaying: false };
    case 'TOGGLE_PLAY':
      return { ...state, isPlaying: !state.isPlaying };
    case 'SET_TIME':
      return { ...state, currentTime: action.time };
    case 'SET_DURATION':
      return { ...state, duration: action.duration };
    case 'SET_VOLUME':
      return { ...state, volume: action.volume, isMuted: false };
    case 'TOGGLE_MUTE':
      return { ...state, isMuted: !state.isMuted };
    case 'SET_PLAYLIST': {
      const song = action.playlist[action.startIndex ?? 0] || state.currentSong;
      return switchTo(state, song, { playlist: action.playlist, isPlaying: false });
    }
    case 'SET_RATE':
      return { ...state, playbackRate: Math.min(2, Math.max(0.5, action.rate)) };
    case 'SET_PITCH':
      return { ...state, pitchSemitones: Math.min(12, Math.max(-12, action.semitones)) };
    case 'TOGGLE_CHIPMUNK':
      return { ...state, chipmunk: !state.chipmunk };
    case 'SET_STEM':
      return { ...state, stem: action.stem };
    case 'SET_ALL_SONGS': {
      // 只为 shuffle 提供全库随机池，不改当前播放上下文
      const ns = { ...state, allSongs: action.songs };
      return { ...ns, nextUpId: nextIdFor(ns) };
    }
    case 'SET_MODE': {
      const ns = { ...state, playMode: action.mode, shufflePrevId: null };
      return { ...ns, nextUpId: nextIdFor(ns) };
    }
    case 'NEXT': {
      if (!state.currentSong) return state;
      // shuffle：从整曲库随机（而非当前歌手/搜索子集），并记住当前歌，给 PREV 留一首回退空间
      if (state.playMode === 'shuffle') {
        const pool = shufflePool(state);
        if (pool.length === 0) return state;
        const queued = state.nextUpId ? pool.find((s: Song) => s.id === state.nextUpId) : undefined;
        const target = queued && queued.id !== state.currentSong.id
          ? queued : randomFrom(pool, state.currentSong.id);
        return switchTo(state, target, { shufflePrevId: state.currentSong.id });
      }
      if (state.playlist.length === 0) return state;
      const idx = state.playlist.findIndex((s: Song) => s.id === state.currentSong!.id);
      return switchTo(state, state.playlist[(idx + 1) % state.playlist.length] || state.currentSong);
    }
    case 'PREV': {
      if (!state.currentSong) return state;
      // shuffle：优先回退到记住的上一首（只回退一首），记录消费后即清空；再按则继续随机
      if (state.playMode === 'shuffle') {
        const pool = shufflePool(state);
        if (pool.length === 0) return state;
        const back = state.shufflePrevId ? pool.find((s: Song) => s.id === state.shufflePrevId) : undefined;
        if (back && back.id !== state.currentSong.id) return switchTo(state, back);
        return switchTo(state, randomFrom(pool, state.currentSong.id));
      }
      if (state.playlist.length === 0) return state;
      const idx = state.playlist.findIndex((s: Song) => s.id === state.currentSong!.id);
      return switchTo(state, state.playlist[(idx - 1 + state.playlist.length) % state.playlist.length] || state.currentSong);
    }
    default:
      return state;
  }
}

interface PlayerContextType {
  state: PlayerState;
  dispatch: React.Dispatch<Action>;
  audioRef: React.RefObject<HTMLAudioElement | null>;
  play: (song: Song, playlist?: Song[]) => void;
  playArtist: (songs: Song[], startIndex?: number) => void;
}

const PlayerContext = createContext<PlayerContextType | null>(null);

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fxEngineRef = useRef<FxEngine | null>(null);
  if (!fxEngineRef.current) fxEngineRef.current = new FxEngine();

  // ⚡ V12.2: 用户手势做绑定 + 唤醒 + 激活待建的移调管线。
  // 管线（MediaElementSource+SignalsmithStretch）只在真正移调(≠0)时建立——
  // 建立是不可逆的音频改道，顺手建立会让原曲也流经处理器产生失真。
  // 非手势上下文（如重启后恢复持久化移调）不建图防静音，等首次手势补建。
  useEffect(() => {
    const onGesture = () => {
      const fx = fxEngineRef.current!;
      fx.bind(audioRef.current);
      fx.resume();
      fx.gestureApply();
    };
    window.addEventListener('pointerdown', onGesture, { capture: true });
    window.addEventListener('keydown', onGesture, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', onGesture, { capture: true });
      window.removeEventListener('keydown', onGesture, { capture: true });
    };
  }, []);

  // ⚡ V12: 音效参数变化 → 应用到引擎 + 持久化
  // bind 无需手势，倍速/小黄人在任何交互路径下都立即生效（不依赖 WebAudio 管线）
  useEffect(() => {
    const fx = fxEngineRef.current!;
    fx.bind(audioRef.current);
    fx.apply({
      rate: state.playbackRate,
      semitones: state.pitchSemitones,
      chipmunk: state.chipmunk,
    });
    try {
      localStorage.setItem('haizhe-fx', JSON.stringify({
        rate: state.playbackRate, semitones: state.pitchSemitones, chipmunk: state.chipmunk,
      }));
    } catch {}
  }, [state.playbackRate, state.pitchSemitones, state.chipmunk]);

  // ⚡ V12: 开发期自检钩子（自动化测试用，生产构建不注入）
  useEffect(() => {
    if (import.meta.env.DEV) {
      (window as any).__fxEngine = fxEngineRef.current;
    }
  }, []);

  // ⚡ V12: 最新音效参数 ref — 切音轨/换歌 effect 的依赖里没有音效参数，
  // 但 src 重载会重置 playbackRate，需要拿到最新值在切源后补应用
  const fxParamsRef = useRef({ rate: state.playbackRate, semitones: state.pitchSemitones, chipmunk: state.chipmunk });
  fxParamsRef.current = { rate: state.playbackRate, semitones: state.pitchSemitones, chipmunk: state.chipmunk };

  // ⚡ 节流：timeupdate 原生 ~4x/s，仅每 500ms 触发一次 React dispatch
  const lastTimeDispatch = useRef(0);
  const TIME_THROTTLE_MS = 500;

  const handleTimeUpdate = useCallback((e: React.SyntheticEvent<HTMLAudioElement>) => {
    const t = e.currentTarget.currentTime;
    timeRef.current = t;
    const now = performance.now();
    if (now - lastTimeDispatch.current >= TIME_THROTTLE_MS) {
      lastTimeDispatch.current = now;
      // 省电模式（窗口失焦/最小化）：只更新 timeRef，不 dispatch → 整棵 React 树不再每 500ms 重渲染
      if (!isIdle()) dispatch({ type: 'SET_TIME', time: t });
    }
  }, []);

  // 回到前台立即把跳过的时间同步回 React state（进度条/时间文字不滞后）
  useEffect(() => {
    const sync = () => {
      const a = audioRef.current;
      if (!a) return;
      timeRef.current = a.currentTime;
      dispatch({ type: 'SET_TIME', time: a.currentTime });
    };
    const un = subscribeActive(sync);
    return () => { un(); };
  }, []);

  const handleDurationChange = useCallback((e: React.SyntheticEvent<HTMLAudioElement>) => {
    const d = e.currentTarget.duration;
    durRef.current = d;
    if (isFinite(d)) dispatch({ type: 'SET_DURATION', duration: d });
  }, []);

  // 🔥 冷启动预热：应用加载时建立后端连接 + 初始化音频管线 + 缓存全曲库（shuffle 随机池）
  useEffect(() => {
    const warmup = async () => {
      try {
        // 缓存整曲库，作为 shuffle 模式的随机池（NEXT 始终从全库随机）
        const { songs } = await api.getSongs('', 1000);
        if (songs.length) dispatch({ type: 'SET_ALL_SONGS', songs });
        if (!songs.length) return;
        // 音频管线预热（沿用原逻辑）
        const audio = new Audio();
        audio.preload = 'auto';
        audio.volume = 0;
        audio.muted = true;
        audio.src = api.streamUrl(songs[0].id);
        audio.load();
        await new Promise<void>((resolve) => {
          audio.addEventListener('canplay', () => resolve(), { once: true });
          setTimeout(resolve, 3000);
        });
        audio.remove();
        audio.src = ''; // 彻底释放
        console.log('[Warmup] 音频管线预热完成');
      } catch { /* 预热失败不影响使用 */ }
    };
    warmup();
  }, []);

  // Update audio element when song or stem (原唱/人声/伴奏) changes
  // V12: 同一首歌内切换音轨时保留播放进度；换歌则从头开始
  const prevSongIdRef = useRef<string | null>(null);
  const metaHandlerRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !state.currentSong) return;

    const songId = state.currentSong.id;
    const songChanged = prevSongIdRef.current !== songId;
    prevSongIdRef.current = songId;
    // 同歌切音轨保留进度；但自然播完（ended）绕回同首歌时从头播，否则永远卡在结尾
    const keepTime = !songChanged && !audio.ended && audio.currentTime > 0.3;
    const resumeAt = keepTime ? audio.currentTime : 0;
    const wasPlaying = state.isPlaying;

    // V10.1: 标准 src 切换（设 '' 自动 abort + 释放旧解码缓冲）
    audio.pause();
    audio.src = '';
    audio.src = api.streamUrl(songId, state.stem);
    fxEngineRef.current!.clear(); // 清 SoundTouch 缓冲，防旧音频残留

    const onMeta = () => {
      audio.removeEventListener('loadedmetadata', onMeta);
      metaHandlerRef.current = null;
      // src 重载会把 playbackRate 重置回 defaultPlaybackRate，元数据就绪后补应用音效参数
      fxEngineRef.current!.apply(fxParamsRef.current);
      if (keepTime && resumeAt > 0 && isFinite(audio.duration) && audio.duration > 1) {
        audio.currentTime = Math.min(resumeAt, audio.duration - 0.5);
      }
      if (wasPlaying) {
        // V10.3: play() 失败时等待 canplay 再重试（防静默卡死）
        audio.play().catch(() => {
          const onReady = () => audio.play().catch(() => {});
          audio.addEventListener('canplay', onReady, { once: true });
        });
      }
    };
    if (metaHandlerRef.current) audio.removeEventListener('loadedmetadata', metaHandlerRef.current);
    metaHandlerRef.current = onMeta;
    audio.addEventListener('loadedmetadata', onMeta);
    // playToken：单曲列表播完绕回同首歌时 id/stem 不变，靠 token 触发重新加载
  }, [state.currentSong?.id, state.stem, state.playToken]);

  // Sync play/pause（等音频就绪再播，避免首播延迟）
  // V9: 修复 canplay 监听器泄漏 — 暂停时清理未触发的监听器
  const canplayHandlerRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    // ⚡ 先清理上一次可能残留的 canplay 监听器
    if (canplayHandlerRef.current) {
      audio.removeEventListener('canplay', canplayHandlerRef.current);
      canplayHandlerRef.current = null;
    }

    if (state.isPlaying) {
      if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
        audio.play().catch(() => {});
      } else {
        const onReady = () => {
          audio.play().catch(() => {});
          audio.removeEventListener('canplay', onReady);
          canplayHandlerRef.current = null;
        };
        canplayHandlerRef.current = onReady;
        audio.addEventListener('canplay', onReady);
      }
    } else {
      audio.pause();
      // ⚡ 暂停时回收音频资源，释放解码缓冲
      if (audio.src && audio.src !== '') {
        // 不立即清空 src（避免切歌闪烁），但暂停解码
        // Chromium 暂停后会自动减少内存占用
      }
    }

    return () => {
      // 组件卸载或 isPlaying 变化时清理监听器
      if (canplayHandlerRef.current) {
        audio.removeEventListener('canplay', canplayHandlerRef.current);
        canplayHandlerRef.current = null;
      }
    };
  }, [state.isPlaying]);

  // Sync volume（同时记忆到 localStorage）
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = state.isMuted ? 0 : state.volume;
    localStorage.setItem('haizhe-volume', String(state.volume));
  }, [state.volume, state.isMuted]);


  // ⚡ V10: 持久化辅助函数 — 必须在所有依赖它的 effect 之前定义
  const persistPlayerState = useCallback((mode: string, songId: string | undefined) => {
    try {
      localStorage.setItem("haizhe-player", JSON.stringify({
        playMode: mode,
        lastSongId: songId || null,
      }));
    } catch {}
  }, []);

  // ⚡ V10: 播放模式变化时持久化
  useEffect(() => {
    persistPlayerState(state.playMode, state.currentSong?.id);
  }, [state.playMode, state.currentSong?.id, persistPlayerState]);

  // ⚡ V10: 启动时恢复上次播放的歌曲（不自动播放）
  useEffect(() => {
    const lastId = persisted.lastSongId;
    if (!lastId) return;
    let cancelled = false;
    // 等后端就绪后取歌曲信息
    const restore = async () => {
      try {
        // 同时取歌曲详情 + 全部列表，确保 playlist 不为空、上下曲可用
        const [song, songList] = await Promise.all([
          api.getSong(lastId),
          api.getSongs('', 1000),
        ]);
        if (!cancelled && song && songList.songs.length > 0) {
          const idx = songList.songs.findIndex((s: { id: string }) => s.id === song.id);
          dispatch({ type: 'SET_PLAYLIST', playlist: songList.songs, startIndex: idx >= 0 ? idx : 0 });
        }
      } catch {
        // 歌曲已被删除或不存在，清除记忆
        localStorage.removeItem('haizhe-player');
      }
    };
    // 给后端 2 秒启动时间
    const timer = setTimeout(restore, 2000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);

  // Handle track ended
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const handleEnded = () => {
      if (state.playMode === 'repeat-one') {
        audio.currentTime = 0;
        // V10.3: 防御性 canplay 重试，防止极罕见情况下 seek 后数据未就绪
        audio.play().catch(() => {
          const onReady = () => {
            audio.play().catch(() => {});
          };
          audio.addEventListener('canplay', onReady, { once: true });
        });
      } else {
        dispatch({ type: 'NEXT' });
      }
    };
    audio.addEventListener('ended', handleEnded);
    return () => audio.removeEventListener('ended', handleEnded);
  }, [state.playMode]);

  // ⚡ V10.2: 错误跳歌防御 — 防止后端重启等场景触发无限切歌死循环
  const errorSkipCount = useRef(0);
  const errorCooldownRef = useRef(false);
  const MAX_CONSECUTIVE_SKIPS = 3;
  const ERROR_COOLDOWN_MS = 2000;  // 两次自动跳歌之间至少 2 秒

  // 成功开始播放时重置错误计数（说明后端已恢复）
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onCanPlay = () => {
      errorSkipCount.current = 0;
      errorCooldownRef.current = false;
    };
    audio.addEventListener('canplay', onCanPlay);
    return () => audio.removeEventListener('canplay', onCanPlay);
  }, []);

  // ⚡ V10.2: 音频卡死检测（stalled 事件 + 10 秒超时）
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !state.isPlaying) return;

    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const handleStalled = () => {
      // 浏览器解码/缓冲卡住时触发 stalled，给 10 秒恢复时间
      stallTimer = setTimeout(() => {
        const a = audioRef.current;
        // 如果 10 秒后 still paused/ended/error，说明彻底卡死了
        if (a && a.paused && !a.ended && !a.error && state.isPlaying) {
          console.warn('[Player] 音频卡死超过 10 秒，尝试跳下一首');
          errorSkipCount.current++;
          if (errorSkipCount.current <= MAX_CONSECUTIVE_SKIPS) {
            dispatch({ type: 'NEXT' });
          } else {
            console.warn('[Player] 连续卡死过多，停止自动跳歌');
          }
        }
      }, 10000);
    };

    const clearStall = () => {
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
    };

    audio.addEventListener('stalled', handleStalled);
    audio.addEventListener('playing', clearStall);
    audio.addEventListener('canplay', clearStall);

    return () => {
      clearStall();
      audio.removeEventListener('stalled', handleStalled);
      audio.removeEventListener('playing', clearStall);
      audio.removeEventListener('canplay', clearStall);
    };
  }, [state.isPlaying, state.currentSong?.id]);

  // ⚡ V10.3: 等待数据超时检测 — 补充 stalled 未覆盖的场景
  // waiting 在缓冲不足时频繁触发，stalled 只在完全卡死时触发
  // 两者都需要超时保护，防止播放器停在无声状态
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !state.isPlaying) return;

    let waitTimer: ReturnType<typeof setTimeout> | null = null;

    const handleWaiting = () => {
      // 缓冲不足暂停播放，给 15 秒加载时间
      waitTimer = setTimeout(() => {
        const a = audioRef.current;
        if (a && a.paused && !a.ended && !a.error && state.isPlaying) {
          console.warn('[Player] 缓冲等待超时 15 秒，尝试跳下一首');
          errorSkipCount.current++;
          if (errorSkipCount.current <= MAX_CONSECUTIVE_SKIPS) {
            dispatch({ type: 'NEXT' });
          } else {
            console.warn('[Player] 连续等待超时过多，停止自动跳歌');
          }
        }
      }, 15000);
    };

    const clearWait = () => {
      if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
    };

    audio.addEventListener('waiting', handleWaiting);
    audio.addEventListener('playing', clearWait);
    audio.addEventListener('canplay', clearWait);
    audio.addEventListener('pause', clearWait);

    return () => {
      clearWait();
      audio.removeEventListener('waiting', handleWaiting);
      audio.removeEventListener('playing', clearWait);
      audio.removeEventListener('canplay', clearWait);
      audio.removeEventListener('pause', clearWait);
    };
  }, [state.isPlaying, state.currentSong?.id]);

  // ⚡ V10.2: 歌曲错误容错 — 带防御的自动跳下一首
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const handleError = () => {
      const err = audio.error;
      if (!err) return;

      const errorNames: Record<number, string> = {
        [MediaError.MEDIA_ERR_ABORTED]: 'ABORTED',
        [MediaError.MEDIA_ERR_NETWORK]: 'NETWORK',
        [MediaError.MEDIA_ERR_DECODE]: 'DECODE',
        [MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED]: 'SRC_NOT_SUPPORTED',
      };
      console.warn(`[Player] 播放错误 [${errorNames[err.code] || err.code}]: ${state.currentSong?.title}`);

      // 冷却检查：防止短时间内反复跳歌
      if (errorCooldownRef.current) {
        console.warn('[Player] 冷却中，忽略本次错误');
        return;
      }

      errorSkipCount.current++;
      if (errorSkipCount.current > MAX_CONSECUTIVE_SKIPS) {
        console.warn(`[Player] 连续 ${MAX_CONSECUTIVE_SKIPS}+ 次错误，停止自动跳歌。可能后端异常，请检查。`);
        dispatch({ type: 'PAUSE' });
        return;
      }

      // MEDIA_ERR_NETWORK (2): 网络/后端问题 → 跳下一首
      // MEDIA_ERR_SRC_NOT_SUPPORTED (4): 文件损坏/格式不支持 → 跳下一首
      // MEDIA_ERR_DECODE (3): 解码错误（文件损坏）→ 也跳过
      if (err.code === MediaError.MEDIA_ERR_NETWORK
          || err.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
          || err.code === MediaError.MEDIA_ERR_DECODE) {
        console.warn(`[Player] 自动跳过 (第 ${errorSkipCount.current}/${MAX_CONSECUTIVE_SKIPS} 次)`);
        errorCooldownRef.current = true;
        setTimeout(() => { errorCooldownRef.current = false; }, ERROR_COOLDOWN_MS);
        dispatch({ type: 'NEXT' });
      }
    };
    audio.addEventListener('error', handleError);
    return () => audio.removeEventListener('error', handleError);
  }, [state.currentSong?.id, state.playlist]);


  const play = useCallback((song: Song, playlist?: Song[]) => {
    // 用户显式点歌 = 新意图：重置错误跳歌计数/冷却，避免历史失败把播放锁死
    errorSkipCount.current = 0;
    errorCooldownRef.current = false;
    if (playlist) dispatch({ type: 'SET_PLAYLIST', playlist, startIndex: playlist.findIndex(s => s.id === song.id) });
    else dispatch({ type: 'SET_SONG', song });
    dispatch({ type: 'PLAY' });
    // V10: 记住最后播放的歌
    persistPlayerState(state.playMode, song.id);
  }, [state.playMode, persistPlayerState]);

  const playArtist = useCallback((songs: Song[], startIndex = 0) => {
    // 同上：手动播放重置错误防御
    errorSkipCount.current = 0;
    errorCooldownRef.current = false;
    dispatch({ type: 'SET_PLAYLIST', playlist: songs, startIndex });
    dispatch({ type: 'PLAY' });
    // V10: 记住最后播放的歌
    if (songs[startIndex]) persistPlayerState(state.playMode, songs[startIndex].id);
  }, [state.playMode, persistPlayerState]);

  // V14.8: 播放历史上报。只在"换歌"时触发一次（依赖 currentSong.id），
  // 不随进度变化；后端对同一首歌 3 分钟内重复播放会去重。
  useEffect(() => {
    const id = state.currentSong?.id;
    if (!id || !state.isPlaying) return;
    api.recordPlay(id).catch(() => { /* 上报失败不影响播放 */ });
  }, [state.currentSong?.id]);

  // ⚡ useMemo 稳定 context value，防止每次渲染生成新对象导致消费者全量重渲染
  const ctxValue = useMemo(() => ({ state, dispatch, audioRef, play, playArtist }), [state, dispatch, play, playArtist]);

  return (
    <PlayerContext.Provider value={ctxValue}>
      <audio
        ref={audioRef}
        onTimeUpdate={handleTimeUpdate}
        onDurationChange={handleDurationChange}
        onLoadedMetadata={handleDurationChange}
        preload="auto"
        style={{ display: 'none' }}
      />
      {children}
    </PlayerContext.Provider>
  );
}

export function usePlayer() {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer must be used within PlayerProvider');
  return ctx;
}