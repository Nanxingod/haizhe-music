// 音效面板 - 倍速 / 移调(升降KEY) / 小黄人 / 人声分离音轨
// V12.1：面板宽度加大至 400px，水平中心与"效果"按钮对齐（而非右下角展开）

import { useState, useEffect, useRef, useCallback, useLayoutEffect } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { usePlayer } from '../store';
import { api } from '../api';
import { DepsMissing } from './DepsMissing';
import type { Stem, StemStatus, StemQuality, StemMode } from '../types';

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function FxPanel({ onClose, anchorRef }: {
  onClose: () => void;
  anchorRef: RefObject<HTMLButtonElement | null>;
}) {
  const { state, dispatch } = usePlayer();
  const { playbackRate, pitchSemitones, chipmunk, stem, currentSong } = state;
  const [stemStatus, setStemStatus] = useState<StemStatus | null>(null);
  const [busy, setBusy] = useState(false);   // 分离请求进行中
  const [fxStatus, setFxStatus] = useState<{ loading?: boolean; error?: string } | null>(null);
  const [hqJob, setHqJob] = useState<{ running: boolean; done: boolean; ok: boolean; error: string; log: string[] } | null>(null);
  const [quality, setQuality] = useState<StemQuality>('standard');
  const qualityTouchedRef = useRef(false); // 用户手动选过质量后不再自动切换
  const [mode, setMode] = useState<StemMode>('2');   // 2=人声/伴奏，4=鼓/贝斯/其他/人声
  const modeTouchedRef = useRef(false);              // 用户手动选过轨数后不再跟随缓存
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties | null>(null);

  const semis = pitchSemitones;
  const semisLabel = semis === 0 ? '原调' : `${semis > 0 ? '+' : ''}${semis} 半音`;

  // 面板水平中心对齐锚点按钮中心（clamp 在视口内）
  useLayoutEffect(() => {
    const update = () => {
      const btn = anchorRef.current;
      const panel = panelRef.current;
      if (!btn || !panel) return;
      const w = panel.offsetWidth;
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const left = Math.max(8, Math.min(cx - w / 2, window.innerWidth - w - 8));
      // portal 到 body 后是相对视口的 fixed：底边贴锚点上方 10px
      setPos({ left: Math.round(left), bottom: Math.round(window.innerHeight - r.top + 10) });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 点击面板外关闭
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) onClose();
    };
    // 延迟绑定，避免打开面板的那次点击立即把它关掉
    const t = setTimeout(() => document.addEventListener('pointerdown', onDown), 0);
    return () => { clearTimeout(t); document.removeEventListener('pointerdown', onDown); };
  }, [onClose]);

  // 轮询当前歌的分离状态（面板打开期间，2s 一次）
  useEffect(() => {
    if (!currentSong) return;
    modeTouchedRef.current = false;
    let cancelled = false;
    const tick = async () => {
      try {
        const s = await api.getStems(currentSong.id);
        if (cancelled) return;
        setStemStatus(s);
        if (!modeTouchedRef.current && s.status === 'ready' && (s.mode === '2' || s.mode === '4')) {
          setMode(s.mode);
        }
        // 首次拿到 GPU 状态时设定默认质量：有 GPU 直接选高质量（效果好且快）
        if (!qualityTouchedRef.current) {
          setQuality(prev => (prev === 'standard' && s.gpu && s.status === 'none') ? 'hq' : prev);
        }
      } catch {}
    };
    tick();
    const timer = setInterval(tick, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [currentSong?.id]);

  // 移调引擎加载状态（首次移调才加载 WASM；失败时也要说一句）
  useEffect(() => {
    const onStatus = (e: Event) => setFxStatus((e as CustomEvent).detail || null);
    window.addEventListener('haizhe-fx-status', onStatus);
    return () => window.removeEventListener('haizhe-fx-status', onStatus);
  }, []);

  // 用户手动选择质量
  const chooseQuality = (q: StemQuality) => {
    qualityTouchedRef.current = true;
    setQuality(q);
  };

  const setRate = useCallback((rate: number) => dispatch({ type: 'SET_RATE', rate }), [dispatch]);
  const setPitch = useCallback((n: number) => dispatch({ type: 'SET_PITCH', semitones: n }), [dispatch]);

  const startSeparation = async (q: StemQuality = quality, force = false) => {
    if (!currentSong || busy) return;
    setBusy(true);
    try {
      await api.separateStems(currentSong.id, q, mode, force);
      setStemStatus(prev => (prev
        ? { ...prev, status: 'processing', progress: prev.progress || 2, quality: q, mode }
        : prev));
    } catch (e) {
      setStemStatus(prev => prev ? { ...prev, status: 'error', error: String((e as Error).message || e) } : prev);
    } finally {
      setBusy(false);
    }
  };

  // 高质量模型（PolarFormer 102MB）不在 audio-separator 注册表里，需要单独准备。
  // 以前只能让用户去命令行跑脚本，现在点一下就行。
  const prepareHq = async () => {
    setHqJob({ running: true, done: false, ok: false, error: '', log: [] });
    try {
      await api.prepareHqModel();
      const timer = window.setInterval(async () => {
        const j = await api.getHqJob().catch(() => null);
        if (!j) return;
        setHqJob(j);
        if (!j.running) {
          window.clearInterval(timer);
          if (j.ok && currentSong) {
            const st = await api.getStems(currentSong.id).catch(() => null);
            if (st) setStemStatus(st);
          }
        }
      }, 1500);
    } catch (e) {
      setHqJob({ running: false, done: true, ok: false, error: String((e as Error).message || e), log: [] });
    }
  };

  const chooseStem = (s: Stem) => {
    if (s !== 'original' && stemStatus?.status !== 'ready') return;
    dispatch({ type: 'SET_STEM', stem: s });
  };

  const compactStems = async () => {
    if (!currentSong) return;
    setBusy(true);
    try {
      const r = await api.compactStems(currentSong.id);
      if (!r.ok) throw new Error(r.reason || '压缩失败');
      const st = await api.getStems(currentSong.id);
      setStemStatus(st);
    } catch (e) {
      window.alert(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };

  const removeStems = async () => {
    if (!currentSong) return;
    if (!window.confirm('清除这首歌的分离缓存？音轨会切回原唱，需要时可重新分离。')) return;
    dispatch({ type: 'SET_STEM', stem: 'original' });
    setBusy(true);
    try {
      await api.deleteStems(currentSong.id);
      const st = await api.getStems(currentSong.id);
      setStemStatus(st);
    } finally {
      setBusy(false);
    }
  };

  const stemBtn = (s: Stem, label: string) => {
    const active = stem === s;
    const disabled = s !== 'original' && stemStatus?.status !== 'ready';
    return (
      <button
        disabled={disabled}
        onClick={() => chooseStem(s)}
        className={`h-9 rounded-lg text-[12px] border transition-all ${
          active
            ? 'bg-[var(--accent)] border-[var(--accent)] text-[#06120d] font-semibold shadow-[0_6px_18px_-10px_var(--accent)]'
            : disabled
              ? 'bg-white/[0.02] border-white/[0.04] text-white/15 cursor-not-allowed'
              : 'bg-white/[0.04] border-white/[0.07] text-white/55 hover:text-white hover:bg-white/[0.08]'}`}>
        {label}
      </button>
    );
  };

  const rateLabel = playbackRate === 1 ? '1× · 原速' : `${playbackRate}×`;
  const statusText = !stemStatus ? '查询中'
    : !stemStatus.available ? '未安装'
    : stemStatus.status === 'processing' ? `${stemStatus.progress ?? 0}%`
    : stemStatus.status === 'ready' ? '已缓存'
    : stemStatus.status === 'error' ? '失败'
    : '未分离';
  const statusTone = !stemStatus || stemStatus.status === 'none'
    ? 'bg-white/[0.05] text-white/35'
    : stemStatus.status === 'ready'
      ? 'bg-emerald-400/10 text-emerald-300/80'
      : stemStatus.status === 'processing'
        ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
        : 'bg-red-400/10 text-red-300/80';

  const card = 'rounded-xl border border-white/[0.06] bg-white/[0.035] px-3.5 py-3';
  const label = 'flex items-center gap-2 text-[12px] text-white/65';
  const dot = <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]/80 shrink-0" />;

  // ⚠️ 必须是 const panel = (...)：末尾要用 createPortal(panel) 挂到 body。
  // 直接 return JSX 会让 portal 变成永远执行不到的死代码，而且面板被渲染在
  // PlayerBar 内部，会被容器裁剪/层叠影响。
  const panel = (
    <div ref={panelRef} style={{ ...(pos ?? {}), backgroundColor: 'rgba(8,15,13,0.96)' }}
      className="fixed right-4 z-[9999] w-[420px] max-md:w-[calc(100vw-1rem)] max-md:right-2 rounded-[22px] glass-panel p-4 text-white animate-[fi_0.15s] max-h-[calc(100vh-112px)] overflow-y-auto">
      <style>{'@keyframes fi{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}'}</style>

      {/* 标题 */}
      <div className="flex items-center justify-between gap-3 mb-3.5 px-0.5">
        <div className="min-w-0 flex items-center gap-2">
          <span className="h-6 w-6 rounded-lg bg-[var(--accent)]/15 text-[var(--accent)] flex items-center justify-center text-[13px]">♪</span>
          <span className="text-[14px] font-semibold tracking-wide">音效</span>
          <span className="text-[11px] text-white/25 truncate max-w-[190px]">{currentSong?.title || ''}</span>
        </div>
        <button onClick={onClose} title="关闭"
          className="w-7 h-7 rounded-lg text-white/35 hover:text-white hover:bg-white/8 transition-colors shrink-0">×</button>
      </div>

      <div className="space-y-3">

        {/* 播放速度 */}
        <div className={card}>
          <div className="flex items-center justify-between mb-2.5">
            <span className={label}>{dot}播放速度</span>
            <span className="text-[11px] text-white/35 tabular-nums">{rateLabel}</span>
          </div>
          <div className="grid grid-cols-6 gap-1 rounded-lg bg-black/25 p-1 border border-white/[0.04]">
            {RATES.map(r => (
              <button key={r} onClick={() => setRate(r)}
                className={`h-8 rounded-md text-[12px] tabular-nums transition-all ${
                  playbackRate === r
                    ? 'bg-[var(--accent)] text-[#06120d] font-semibold shadow-[0_4px_14px_-8px_var(--accent)]'
                    : 'text-white/50 hover:text-white hover:bg-white/8'}`}>
                {r}×
              </button>
            ))}
          </div>
        </div>

        {/* 移调 */}
        <div className={card}>
          <div className="flex items-center justify-between mb-2.5">
            <span className={label}>{dot}升降 KEY</span>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] tabular-nums px-2 py-1 rounded-md bg-white/[0.06] text-white/80 min-w-[66px] text-center">
                {semisLabel}
              </span>
              <button onClick={() => setPitch(0)} disabled={semis === 0} title="复位原调"
                className="w-7 h-7 rounded-md text-[14px] text-white/40 hover:text-white hover:bg-white/8 disabled:opacity-20 disabled:hover:bg-transparent transition-colors">↺</button>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={() => setPitch(semis - 1)} disabled={semis <= -12} title="降半音"
              className="w-9 h-9 rounded-lg bg-white/[0.06] border border-white/[0.07] hover:bg-white/10 disabled:opacity-20 text-lg leading-none shrink-0 transition-colors">−</button>
            <div className="flex-1 min-w-0">
              <input type="range" min={-12} max={12} step={1} value={semis}
                onChange={e => setPitch(Number(e.target.value))}
                className="progress-bar w-full"
                style={{ backgroundImage: `linear-gradient(to right, var(--accent) ${((semis + 12) / 24) * 100}%, rgba(255,255,255,0.06) ${((semis + 12) / 24) * 100}%)` }} />
              <div className="flex justify-between text-[9px] text-white/20 tabular-nums px-0.5 -mt-0.5">
                <span>-12</span><span>0</span><span>+12</span>
              </div>
            </div>
            <button onClick={() => setPitch(semis + 1)} disabled={semis >= 12} title="升半音"
              className="w-9 h-9 rounded-lg bg-white/[0.06] border border-white/[0.07] hover:bg-white/10 disabled:opacity-20 text-lg leading-none shrink-0 transition-colors">＋</button>
          </div>
          {fxStatus?.loading && (
            <p className="text-[10.5px] text-white/30 mt-2">移调引擎加载中…（首次使用需要载入音频组件）</p>
          )}
          {fxStatus?.error && (
            <p className="text-[10.5px] text-amber-300/70 mt-2">移调不可用：{fxStatus.error}。倍速与小黄人不受影响。</p>
          )}
        </div>

        {/* 趣味变声 */}
        <div className={`${card} flex items-center justify-between gap-3 py-3`}>
          <div className="min-w-0">
            <p className="text-[12px] text-white/65">小黄人变声</p>
            <p className="text-[10.5px] text-white/25 mt-0.5 truncate">加速时音调同步升高（花栗鼠音效）</p>
          </div>
          <button role="switch" aria-checked={chipmunk} onClick={() => dispatch({ type: 'TOGGLE_CHIPMUNK' })}
            className={`relative w-10 h-6 rounded-full shrink-0 transition-colors ${chipmunk ? 'bg-[var(--accent)]' : 'bg-white/12'}`}>
            <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${chipmunk ? 'left-[18px]' : 'left-0.5'}`} />
          </button>
        </div>

        {/* 人声 / 伴奏 */}
        <div className={card}>
          <div className="flex items-center justify-between mb-2.5">
            <span className={label}>{dot}人声 / 伴奏</span>
            <span className={`text-[10.5px] px-2 py-0.5 rounded-full tabular-nums ${statusTone}`}>{statusText}</span>
          </div>

          {!stemStatus && <p className="text-[11px] text-white/25">查询分离状态中…</p>}

          {stemStatus && !stemStatus.available && (
            <DepsMissing
              feature="stems"
              missing={stemStatus.missing && stemStatus.missing.length ? stemStatus.missing : ['torch', 'audio-separator']}
              compact
              onDone={() => { if (currentSong) api.getStems(currentSong.id).then(setStemStatus).catch(() => {}); }}
            />
          )}

          {stemStatus && stemStatus.available && stemStatus.status === 'none' && (
            <div className="space-y-2.5">
              {/* 轨数：两行排版，避免截断 */}
              <div className="grid grid-cols-2 gap-1.5">
                {([['2', '2 轨', '人声 / 伴奏'], ['4', '4 轨', '鼓 / 贝斯 / 其他 / 人声']] as const).map(([m, title, sub]) => (
                  <button key={m} onClick={() => { modeTouchedRef.current = true; setMode(m); }}
                    className={`text-left px-2.5 py-2 rounded-lg border transition-colors ${
                      mode === m
                        ? 'border-[var(--accent)]/50 bg-[var(--accent)]/[0.08] text-white'
                        : 'border-white/[0.06] bg-white/[0.02] text-white/40 hover:text-white/70 hover:bg-white/[0.04]'}`}>
                    <span className="block text-[12px] font-medium">{title}</span>
                    <span className="block text-[9.5px] text-white/35 mt-0.5 truncate">{sub}</span>
                  </button>
                ))}
              </div>

              {/* 质量（仅两轨） */}
              {mode === '2' && (
                <div className="grid grid-cols-2 gap-1.5">
                  {([['standard', '标准', 'MDX23C · CPU 5–15 分钟'], ['hq', '高质量', 'PolarFormer · GPU 约 30 秒']] as const).map(([q, title, sub]) => (
                    <button key={q} onClick={() => chooseQuality(q)}
                      className={`text-left px-2.5 py-2 rounded-lg border transition-colors ${
                        quality === q
                          ? 'border-[var(--accent)]/50 bg-[var(--accent)]/[0.08] text-white'
                          : 'border-white/[0.06] bg-white/[0.02] text-white/40 hover:text-white/70 hover:bg-white/[0.04]'}`}>
                      <span className="flex items-center justify-between text-[12px] font-medium">
                        {title}<span className={`text-[10px] ${quality === q ? 'text-[var(--accent)]' : 'text-white/15'}`}>{quality === q ? '●' : '○'}</span>
                      </span>
                      <span className="block text-[9.5px] text-white/35 mt-0.5 truncate">{sub}</span>
                    </button>
                  ))}
                </div>
              )}

              <p className="text-[10.5px] text-white/30 leading-relaxed">
                {mode === '4'
                  ? `Demucs v4 ft · 鼓/贝斯/其他/人声 · ${stemStatus.four_ready ? '模型已就绪' : '首次下载约 320MB'} · ${stemStatus.gpu ? 'GPU 1–2 分钟' : 'CPU 10–20 分钟'}`
                  : quality === 'hq'
                    ? (stemStatus.hq_ready
                        ? `BS PolarFormer · ${stemStatus.gpu ? 'GPU 约 30 秒' : 'CPU 约 20–40 分钟'}`
                        : 'BS PolarFormer 不在内置列表，首次需下载 102MB 模型')
                    : 'MDX23C 模型 · CPU 约 5–15 分钟 · 质量较旧版明显提升'}
              </p>

              {mode === '2' && quality === 'hq' && !stemStatus.hq_ready ? (
                <button onClick={prepareHq} disabled={!!hqJob?.running}
                  className="w-full h-10 rounded-lg text-[13px] font-semibold bg-[var(--accent)] text-[#06120d] hover:brightness-110 disabled:opacity-45 transition-all">
                  {hqJob?.running ? '下载中…' : '下载高质量模型（102MB）'}
                </button>
              ) : (
                <button onClick={() => startSeparation()} disabled={busy}
                  className="w-full h-10 rounded-lg text-[13px] font-semibold bg-[var(--accent)] text-[#06120d] hover:brightness-110 disabled:opacity-45 transition-all">
                  {busy ? '启动中…' : mode === '4' ? '分离四轨（可单独听鼓/贝斯）' : '人声 / 伴奏分离'}
                </button>
              )}

              {mode === '4' && <p className="text-[10px] text-white/25">四轨会替换现有缓存，避免两份同时占空间。</p>}
              {hqJob?.running && hqJob.log.length > 0 && (
                <div className="rounded-lg bg-black/25 p-2 max-h-20 overflow-y-auto font-mono text-[10px] text-white/35 space-y-0.5">
                  {hqJob.log.slice(-4).map((l, i) => <p key={i} className="truncate">{l}</p>)}
                </div>
              )}
              {hqJob?.done && !hqJob.ok && (
                <p className="text-[11px] text-red-300/70 break-all">下载失败：{hqJob.error || '见日志'}</p>
              )}
            </div>
          )}

          {stemStatus && stemStatus.status === 'processing' && (
            <div>
              <div className="flex items-center justify-between text-[11px] mb-1.5">
                <span className="text-white/45">{stemStatus.stage || '分离中'}</span>
                <span className="text-[var(--accent)] tabular-nums">{stemStatus.progress ?? 0}%</span>
              </div>
              <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                <div className="h-full rounded-full bg-[var(--accent)] transition-all duration-500"
                  style={{ width: `${stemStatus.progress ?? 0}%` }} />
              </div>
              <p className="text-[10.5px] text-white/30 mt-2 leading-relaxed">
                {stemStatus.stage
                  ? `${stemStatus.stage}…`
                  : (stemStatus.progress ?? 0) <= 12
                    ? '首次使用需要下载分离模型（约 66MB），进度会停在这一步一两分钟，属于正常现象'
                    : `正在分离${stemStatus.quality === 'hq' ? '（高质量模型，耗时较长）' : ''}；可继续播放，切换歌曲也不影响后台任务`}
              </p>
            </div>
          )}

          {stemStatus && stemStatus.status === 'error' && (
            <div className="space-y-2">
              <p className="text-[11px] text-red-300/75 break-all">分离失败：{stemStatus.error}</p>
              <button onClick={() => startSeparation(quality, true)} disabled={busy}
                className="h-8 px-3 rounded-lg text-[11px] bg-white/[0.06] border border-white/[0.08] text-white/60 hover:bg-white/10 disabled:opacity-40">
                重新分离
              </button>
            </div>
          )}

          {stemStatus && stemStatus.status === 'ready' && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] text-white/45 leading-relaxed">
                  已缓存{stemStatus.mode === '4' ? '四轨' : stemStatus.quality === 'hq' ? '高质量' : '标准'}分离结果，切音轨保留进度
                  {stemStatus.mode === '2' && stemStatus.format === 'flac' && stemStatus.has_preview
                    && <span className="text-[var(--accent)]/70"> · FLAC + 320k 副本</span>}
                  {stemStatus.mode === '2' && stemStatus.format === 'mp3'
                    && <span className="text-amber-300/70"> · 当前为 320k MP3</span>}
                </p>
                <span className="text-[10px] text-white/30 tabular-nums shrink-0">
                  {stemStatus.size_mb ? `${stemStatus.size_mb}MB` : ''}
                  {stemStatus.format ? ` · ${stemStatus.format.toUpperCase()}` : ''}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {stemStatus.mode === '2' && stemStatus.format === 'mp3' && (
                  <button onClick={() => startSeparation(quality, true)} disabled={busy}
                    className="h-8 px-2.5 rounded-lg text-[10.5px] bg-white/[0.05] border border-white/[0.07] text-amber-200/70 hover:text-amber-200 hover:bg-white/10 disabled:opacity-40">
                    重分离 FLAC
                  </button>
                )}
                {stemStatus.mode !== mode && (
                  <button onClick={() => startSeparation()} disabled={busy}
                    className="h-8 px-2.5 rounded-lg text-[10.5px] bg-white/[0.05] border border-white/[0.07] text-[var(--accent)] hover:bg-white/10 disabled:opacity-40">
                    换成{mode === '4' ? '四轨' : '两轨'}
                  </button>
                )}
                {stemStatus.mode !== '4' && stemStatus.quality !== 'hq' && (
                  <button onClick={() => startSeparation('hq')} disabled={busy}
                    className="h-8 px-2.5 rounded-lg text-[10.5px] bg-white/[0.05] border border-white/[0.07] text-[var(--accent)] hover:bg-white/10 disabled:opacity-40">
                    升级高质量
                  </button>
                )}
                {stemStatus.mode === '4' && stemStatus.format !== 'mp3' && (
                  <button onClick={compactStems} disabled={busy}
                    className="h-8 px-2.5 rounded-lg text-[10.5px] bg-white/[0.05] border border-white/[0.07] text-[var(--accent)] hover:bg-white/10 disabled:opacity-40">
                    压缩到 MP3
                  </button>
                )}
                <button onClick={removeStems} disabled={busy}
                  className="h-8 px-2.5 rounded-lg text-[10.5px] bg-white/[0.03] border border-white/[0.05] text-red-300/55 hover:text-red-300 hover:bg-white/8 disabled:opacity-40">
                  清除
                </button>
              </div>
              {/* 已缓存时也保留轨数切换，否则“换成四轨/两轨”永远出不来 */}
              <div className="flex items-center gap-1.5 pt-0.5">
                <span className="text-[10px] text-white/25 mr-1">轨数</span>
                {(['2', '4'] as const).map(m => (
                  <button key={m} onClick={() => { modeTouchedRef.current = true; setMode(m); }}
                    className={`h-7 px-2.5 rounded-md text-[10.5px] border transition-colors ${
                      mode === m
                        ? 'border-[var(--accent)]/50 bg-[var(--accent)]/[0.08] text-white'
                        : 'border-white/[0.06] bg-white/[0.02] text-white/35 hover:text-white/65'}`}>
                    {m} 轨
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 播放音轨：只有 ready 才出现，独立于分离设置 */}
        {stemStatus?.status === 'ready' && (
          <div className={card}>
            <div className="flex items-center justify-between mb-2.5">
              <span className={label}>{dot}播放音轨</span>
              <span className="text-[10px] text-white/25">切换保留进度</span>
            </div>
            <div className={`grid ${stemStatus.mode === '4' ? 'grid-cols-3' : 'grid-cols-3'} gap-1.5`}>
              {stemBtn('original', '原唱')}
              {stemStatus.mode === '4' ? (
                <>
                  {stemBtn('vocals', '人声')}
                  {stemBtn('drums', '鼓组')}
                  {stemBtn('bass', '贝斯')}
                  {stemBtn('other', '其他')}
                  {stemBtn('instrumental', '伴奏')}
                </>
              ) : (
                <>
                  {stemBtn('vocals', '人声')}
                  {stemBtn('instrumental', '伴奏')}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(panel, document.body);
}
