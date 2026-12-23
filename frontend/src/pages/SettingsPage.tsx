// 设置页 - 背景DIY + 字体DIY + 人声分离缓存管理

import { useState, useEffect, useCallback, useRef, memo } from 'react';
import { api, API_BASE } from '../api';
import { usePlayer } from '../store';
import type { StemItem, RelinkConfig, DepsInfo } from '../types';
import { applyBgStyle, isBgColor, bgColorValue, makeBgColor, type BgAdjust } from '../App';
import { BgCropModal } from '../components/BgCropModal';
import { isPowerSaveEnabled, setPowerSaveEnabled, useIdle } from '../power';
import { SKINS, applySkin, currentSkin, type SkinId } from '../skin';
import { isPipLocked, setPipLocked } from '../pipLock';

type BgArea = 'main' | 'sidebar' | 'player';

interface CacheItem { id?: string; name: string; size_mb: number; meta?: string }
interface CacheCategory { key: string; name: string; path: string; size_mb: number; count: number; items: CacheItem[] }
interface CacheOverview { root: string; total_mb: number; categories: CacheCategory[] }

interface BgItem { name: string; file?: string; path: string; custom?: boolean; }
interface BgConfig { main: string; sidebar: string; player: string; }
/** V12.5: 每区域三参调节（遮罩浓度/对比度/模糊），兼容旧纯数字格式 */
type DimConfig = Record<BgArea, BgAdjust>;

/** 侧边栏特殊值：跟随主背景（整 APP 一张图，交界无缝） */
const FOLLOW = 'follow';

const DEFAULT_ADJ: BgAdjust = { dim: 0.3, contrast: 1, blur: 0 };
const DEFAULT_ADJ_SIDE: BgAdjust = { dim: 0.55, contrast: 1, blur: 0 };

const DEFAULTS: BgConfig = {
  main: '/bg/main/bg-main.png',
  sidebar: 'follow',
  player: '/bg/player/bg-player.png',
};

/** 读取并迁移旧格式（number → BgAdjust） */
function loadDimConfig(): DimConfig {
  const fb: DimConfig = { main: DEFAULT_ADJ, sidebar: DEFAULT_ADJ_SIDE, player: DEFAULT_ADJ_SIDE };
  try {
    const s = localStorage.getItem('haizhe-dim');
    if (!s) return fb;
    const raw = JSON.parse(s);
    const out = {} as DimConfig;
    (['main', 'sidebar', 'player'] as BgArea[]).forEach(a => {
      const r = raw[a];
      if (typeof r === 'number') out[a] = { ...fb[a], dim: r };
      else if (r && typeof r === 'object') out[a] = { dim: r.dim ?? fb[a].dim, contrast: r.contrast ?? 1, blur: r.blur ?? 0 };
      else out[a] = fb[a];
    });
    return out;
  } catch { return fb; }
}

const LABELS: Record<BgArea, string> = {
  main: '主页面', sidebar: '侧边栏', player: '播放页',
};

// ── 字体选项 ──
const FONT_OPTIONS: { id: string; name: string; css: string; preview: string }[] = [
  { id: 'noto-sans', name: '思源黑体', css: "'Noto Sans SC', 'PingFang SC', sans-serif", preview: '现代简洁' },
  { id: 'noto-serif', name: '思源宋体', css: "'Noto Serif SC', 'Songti SC', serif", preview: '优雅衬线' },
  { id: 'kuaile', name: '快乐圆体', css: "'ZCOOL KuaiLe', sans-serif", preview: '活泼圆润' },
  { id: 'xiaowei', name: '小薇体', css: "'ZCOOL XiaoWei', serif", preview: '文艺清新' },
  { id: 'mashan', name: '马山手写', css: "'Ma Shan Zheng', cursive", preview: '书法手写' },
  { id: 'zhimang', name: '志莽行楷', css: "'Zhi Mang Xing', cursive", preview: '飘逸行书' },
  { id: 'liujian', name: '柳笺草书', css: "'Liu Jian Mao Cao', cursive", preview: '写意草书' },
  { id: 'longcang', name: '龙藏体', css: "'Long Cang', cursive", preview: '古朴手写' },
];

export const SettingsPage = memo(function SettingsPage() {
  const { state, dispatch } = usePlayer();
  // 状态
  const [bg, setBg] = useState<BgConfig>(() => {
    try { const s = localStorage.getItem('haizhe-bg'); return s ? { ...DEFAULTS, ...JSON.parse(s) } : DEFAULTS; }
    catch { return DEFAULTS; }
  });
  const [dim, setDim] = useState<DimConfig>(loadDimConfig);
  const [skin, setSkin] = useState<SkinId>(() => currentSkin());
  const [pipLocked, setPipLockedState] = useState(isPipLocked);
  // 桌词窗口里点的锁也要反映到这个开关上
  useEffect(() => {
    const onLock = (e: Event) => setPipLockedState(!!(e as CustomEvent).detail);
    window.addEventListener('haizhe-pip-lock', onLock);
    return () => window.removeEventListener('haizhe-pip-lock', onLock);
  }, []);
  const [imageLists, setImageLists] = useState<Record<BgArea, BgItem[]>>({ main: [], sidebar: [], player: [] });
  const [uploading, setUploading] = useState<Record<BgArea, boolean>>({ main: false, sidebar: false, player: false });
  // 背景裁剪任务（上传新图 / 重新裁剪已有自定义图）
  const [cropTask, setCropTask] = useState<{ area: BgArea; src: string; name: string; aspect: number; replace?: BgItem } | null>(null);
  // 性能与省电（V15.40）
  const [powerSave, setPowerSaveState] = useState(() => isPowerSaveEnabled());
  const idleNow = useIdle();
  const [uiFont, setUiFont] = useState(() => localStorage.getItem('haizhe-font-ui') || 'noto-sans');
  const [lyricsFont, setLyricsFont] = useState(() => localStorage.getItem('haizhe-font-lyrics') || 'noto-serif');
  const [headingFont, setHeadingFont] = useState(() => localStorage.getItem('haizhe-font-heading') || 'noto-sans');
  const [fontMissing, setFontMissing] = useState<string[]>([]);
  // PiP 桌面歌词样式
  const [pipBg, setPipBg] = useState(() => Number(localStorage.getItem('haizhe-pip-bg') || 0.75));
  const [pipColor, setPipColor] = useState(() => localStorage.getItem('haizhe-pip-color') || '#ff9eaf');
  const [pipSize, setPipSize] = useState(() => Number(localStorage.getItem('haizhe-pip-size') || 20));
  const [pipLayout, setPipLayout] = useState(() => localStorage.getItem('haizhe-pip-layout') || 'classic');
  // 逐字歌词（V15.39）
  const [wordStats, setWordStats] = useState<{ total: number; cached: number; missing: number; lx_available: boolean } | null>(null);
  const [wordBusy, setWordBusy] = useState(false);
  const [wordMsg, setWordMsg] = useState('');
  const wordStopRef = useRef(false);
  // 人声分离缓存
  const [stemsAvail, setStemsAvail] = useState(true);
  const [stemsItems, setStemsItems] = useState<StemItem[]>([]);
  const [auditionFor, setAuditionFor] = useState<string | null>(null);
  const [transBusy, setTransBusy] = useState<string | null>(null);
  const [songNames, setSongNames] = useState<Record<string, { title: string; artist: string }>>({});
  const [cacheOv, setCacheOv] = useState<CacheOverview | null>(null);
  const [cacheOpen, setCacheOpen] = useState<string | null>(null);
  // 音乐目录
  const [musicDir, setMusicDir] = useState('');
  const [dirInput, setDirInput] = useState('');
  const [dirBusy, setDirBusy] = useState(false); // 保存中（含重扫）
  const [dirMsg, setDirMsg] = useState('');
  const [rescanBusy, setRescanBusy] = useState(false);
  const [rescanMsg, setRescanMsg] = useState('');
  const [lyricMissing, setLyricMissing] = useState<number | null>(null);
  const [lyricBusy, setLyricBusy] = useState(false);
  const [lyricMsg, setLyricMsg] = useState('');
  const [lyricFails, setLyricFails] = useState<string[]>([]);
  const [depsInfo, setDepsInfo] = useState<DepsInfo | null>(null);
  const [cleanMsg, setCleanMsg] = useState('');
  const [depJob, setDepJob] = useState<any>(null);
  // AI 接口密钥（相关视频检索用）
  const [relinkCfg, setRelinkCfg] = useState<RelinkConfig | null>(null);
  const [dsKey, setDsKey] = useState('');
  const [tvKey, setTvKey] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyMsg, setKeyMsg] = useState('');

  useEffect(() => {
    fetch(`${API_BASE}/api/config`).then(r => r.json())
      .then((c: { music_dir: string; relink?: RelinkConfig }) => {
        setMusicDir(c.music_dir);
        setDirInput(c.music_dir);
        setRelinkCfg(c.relink ?? { deepseek: false, tavily: false, search: false });
      })
      .catch(() => {});
  }, []);

  // 打开设置页就探测一次组件状态：否则「功能组件」是一张空白卡，
  // 用户得先点「检查组件状态」才知道缺什么。
  useEffect(() => {
    api.getDeps().then(setDepsInfo).catch(() => {});
  }, []);

  /** 保存 AI 接口密钥（只提交填了的那一项，留空表示不动） */
  const saveKeys = async () => {
    if (keyBusy) return;
    if (!dsKey.trim() && !tvKey.trim()) { setKeyMsg('先填一个 key 再保存'); return; }
    setKeyBusy(true); setKeyMsg('');
    try {
      const r = await api.saveRelinkKeys({
        ...(dsKey.trim() ? { deepseek_api_key: dsKey.trim() } : {}),
        ...(tvKey.trim() ? { tavily_api_key: tvKey.trim() } : {}),
      });
      setRelinkCfg(r.relink ?? null);
      setDsKey(''); setTvKey('');
      setKeyMsg('已保存。下次双击歌名时生效（旧的规则版缓存会自动重搜）');
    } catch (e) {
      setKeyMsg(`失败：${(e as Error).message}`);
    } finally {
      setKeyBusy(false);
    }
  };

  /** 清除已保存的 key */
  const clearKey = async (which: 'deepseek_api_key' | 'tavily_api_key') => {
    if (keyBusy) return;
    setKeyBusy(true); setKeyMsg('');
    try {
      const r = await api.saveRelinkKeys({ [which]: '' });
      setRelinkCfg(r.relink ?? null);
      setKeyMsg('已清除');
    } catch (e) {
      setKeyMsg(`失败：${(e as Error).message}`);
    } finally {
      setKeyBusy(false);
    }
  };

  const saveMusicDir = async (dir: string) => {
    const d = dir.trim();
    if (!d || d === musicDir || dirBusy) return;
    setDirBusy(true); setDirMsg('');
    try {
      const res = await fetch(`${API_BASE}/api/config`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ music_dir: d }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `切换失败 (${res.status})`);
      setMusicDir(data.music_dir);
      setDirMsg(`已切换，扫描到 ${data.songs} 首歌`);
      loadStems(); // 新曲库的分离缓存列表
      dispatch({ type: 'PAUSE' }); // 旧曲库的歌停止播放（避免播完 404 跳歌）
    } catch (e) {
      setDirMsg(`失败：${(e as Error).message}`);
    } finally {
      setDirBusy(false);
    }
  };

  const pickDir = async () => {
    const ea = (window as any).electronAPI;
    if (!ea?.pickMusicDir) return;
    const dir = await ea.pickMusicDir();
    if (dir) saveMusicDir(dir);
  };

  const loadStems = useCallback(() => {
    api.listStems().then(d => { setStemsAvail(d.available); setStemsItems(d.items); }).catch(() => {});
    // 分离/删除后总览也要跟着变
    api.getCacheOverview().then(setCacheOv).catch(() => {});
  }, []);

  const loadCache = useCallback(() => {
    api.getCacheOverview().then(setCacheOv).catch(() => {});
  }, []);

  const loadWordStats = useCallback(() => {
    api.wordLyricsStats().then(setWordStats).catch(() => {});
  }, []);

  useEffect(() => { loadCache(); loadWordStats(); }, [loadCache, loadWordStats]);

  const toggleFillWords = async () => {
    if (wordBusy) { wordStopRef.current = true; return; }
    wordStopRef.current = false;
    setWordBusy(true);
    setWordMsg('正在匹配逐字歌词…');
    let filled = 0, failed = 0;
    try {
      for (;;) {
        if (wordStopRef.current) break;
        const r = await api.fillWordLyrics(10);
        filled += r.filled; failed += r.failed;
        if (r.stats) setWordStats(r.stats);
        setWordMsg(`本轮新增 ${filled} 首${failed ? ` · 未匹配 ${failed} 首` : ''}${r.remaining > 0 ? ` · 还剩 ${r.remaining} 首` : ''}`);
        if (!r.checked || r.filled === 0) {
          if (r.filled === 0 && r.failed > 0) {
            setWordMsg(`已全部尝试：剩下 ${failed} 首暂未找到匹配的逐字版本（多为 Live/翻唱或平台无逐字）`);
          }
          break;
        }
        if (r.remaining <= 0) break;
      }
      if (wordStopRef.current) setWordMsg(`已停止 · 本次新增 ${filled} 首`);
    } catch (e) {
      setWordMsg('补齐失败：' + String((e as Error).message || e));
    } finally {
      setWordBusy(false);
      loadWordStats();
      loadCache();
    }
  };

  const clearCache = async (key: string, name: string) => {
    if (!window.confirm(`清理「${name}」缓存？只删除可再生数据，不会动音乐文件。`)) return;
    try {
      await api.clearCache(key);
      setCacheOpen(null);
      loadCache();
      loadStems();
    } catch (e) {
      window.alert(String((e as Error).message || e));
    }
  };

  const deleteStemVariant = async (id: string, kind: 'flac' | 'mp3') => {
    const label = kind === 'flac' ? 'FLAC 母带' : 'MP3 副本';
    if (!window.confirm(`删除这首歌的${label}？另一种版本会保留。`)) return;
    try {
      await api.deleteStemVariant(id, kind);
      loadStems();
    } catch (e) {
      window.alert(String((e as Error).message || e));
    }
  };

  const transcodeStem = async (id: string, mode: 'copy' | 'replace') => {
    if (mode === 'replace' && !window.confirm(
      '用 320k MP3 覆盖 FLAC 母带并删除原文件？覆盖后无法无损还原（只能重新分离）。')) return;
    setTransBusy(id);
    try {
      const r = await api.transcodeStems(id, '320k', mode);
      if (!r.ok) throw new Error(r.reason || '转码失败');
      setAuditionFor(id);
      loadStems();
    } catch (e) {
      window.alert(String((e as Error).message || e));
    } finally {
      setTransBusy(null);
    }
  };

  useEffect(() => {
    loadStems();
    api.getSongs('', 1000).then(d => {
      const m: Record<string, { title: string; artist: string }> = {};
      d.songs.forEach((s: { id: string; title: string; artist: string }) => { m[s.id] = { title: s.title, artist: s.artist }; });
      setSongNames(m);
    }).catch(() => {});
  }, [loadStems]);

  const deleteStem = async (id: string) => {
    // 正在播放该歌的分离音轨时先切回原唱，避免 stream 404 触发跳歌
    if (state.currentSong?.id === id && state.stem !== 'original') {
      dispatch({ type: 'SET_STEM', stem: 'original' });
    }
    await api.deleteStems(id).catch(() => {});
    loadStems();
  };

  // 加载文件夹图片
  useEffect(() => {
    (['main', 'sidebar', 'player'] as BgArea[]).forEach(area => {
      fetch(`${API_BASE}/api/bg-images/${area}`).then(r => r.json())
        .then(list => setImageLists(prev => ({ ...prev, [area]: list }))).catch(() => {});
    });
  }, []);

  // 应用背景 + 调节参数（与启动时 App.tsx BackgroundInit 同一实现）
  useEffect(() => {
    const follow = bg.sidebar === FOLLOW;
    applyBgStyle('main', bg.main, dim.main);
    applyBgStyle('sidebar', follow ? bg.main : bg.sidebar, dim.sidebar,
      { followMain: follow, mainAdj: dim.main });
    applyBgStyle('player', bg.player, dim.player);
    localStorage.setItem('haizhe-bg', JSON.stringify(bg));
    localStorage.setItem('haizhe-dim', JSON.stringify(dim));
  }, [bg, dim]);

  // 应用字体
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--font-ui', FONT_OPTIONS.find(f => f.id === uiFont)?.css || '');
    root.style.setProperty('--font-lyrics', FONT_OPTIONS.find(f => f.id === lyricsFont)?.css || '');
    root.style.setProperty('--font-heading', FONT_OPTIONS.find(f => f.id === headingFont)?.css || '');
    localStorage.setItem('haizhe-font-ui', uiFont);
    localStorage.setItem('haizhe-font-lyrics', lyricsFont);
    localStorage.setItem('haizhe-font-heading', headingFont);
  }, [uiFont, lyricsFont, headingFont]);

  const selectImage = (area: BgArea, path: string) => setBg(prev => ({ ...prev, [area]: path }));

  const areaAspect = (area: BgArea): number => {
    try {
      if (area === 'sidebar') {
        const el = document.querySelector('aside');
        if (el && el.clientWidth > 0) return el.clientWidth / el.clientHeight;
      } else if (area === 'player') {
        return window.innerWidth / Math.max(1, window.innerHeight);
      } else {
        const el = document.querySelector('main');
        if (el && el.clientWidth > 0) return el.clientWidth / el.clientHeight;
      }
    } catch { /* ignore */ }
    return 16 / 9;
  };

  const closeCrop = () => {
    if (cropTask?.src.startsWith('blob:')) {
      try { URL.revokeObjectURL(cropTask.src); } catch { /* ignore */ }
    }
    setCropTask(null);
  };

  const uploadBgBlob = async (area: BgArea, blob: Blob, name: string): Promise<BgItem> => {
    setUploading(prev => ({ ...prev, [area]: true }));
    try {
      const res = await fetch(`${API_BASE}/api/bg-images/${area}?name=${encodeURIComponent(name)}`, {
        method: 'POST', body: blob,
      });
      if (!res.ok) throw new Error(await res.text().catch(() => `上传失败 (${res.status})`));
      const item: BgItem = await res.json();
      setImageLists(prev => ({ ...prev, [area]: [...prev[area], item] }));
      setBg(prev => ({ ...prev, [area]: item.path }));
      return item;
    } finally {
      setUploading(prev => ({ ...prev, [area]: false }));
    }
  };

  const confirmCrop = async (blob: Blob, name: string) => {
    const task = cropTask;
    if (!task) return;
    try {
      const item = await uploadBgBlob(task.area, blob, name);
      // 重新裁剪旧自定义图：新图生效后删掉旧文件，避免列表越堆越多
      if (task.replace?.custom && task.replace.file && task.replace.path !== item.path) {
        await fetch(`${API_BASE}/api/bg-images/${task.area}/${encodeURIComponent(task.replace.file)}`, { method: 'DELETE' }).catch(() => {});
        reloadImages(task.area);
      }
      closeCrop();
    } catch (err) {
      alert(`背景图保存失败：${(err as Error).message}`);
      throw err;
    }
  };

  const openCropExisting = async (area: BgArea, img: BgItem) => {
    try {
      const srcUrl = img.path.startsWith('/api/') ? `${API_BASE}${img.path}` : img.path;
      const res = await fetch(srcUrl);
      if (!res.ok) throw new Error(`读取原图失败 (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      setCropTask({
        area, src: url, name: `${img.name || 'background'}-crop`,
        aspect: areaAspect(area), replace: img,
      });
    } catch (err) {
      alert(`无法裁剪这张图：${(err as Error).message}`);
    }
  };

  const togglePowerSave = () => {
    const v = !powerSave;
    setPowerSaveState(v);
    setPowerSaveEnabled(v);
  };

  // 重新拉取某区域的图片列表
  const reloadImages = useCallback((area: BgArea) => {
    fetch(`${API_BASE}/api/bg-images/${area}`).then(r => r.json())
      .then((list: BgItem[]) => setImageLists(prev => ({ ...prev, [area]: list }))).catch(() => {});
  }, []);

  const handleUpload = (area: BgArea, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // 允许重复选择同一文件
    if (!file) return;
    if (!file.type.startsWith('image/')) { alert('请选择图片文件'); return; }
    // 先进入裁剪选区，确认后再上传（不直接传原图）
    setCropTask({
      area, src: URL.createObjectURL(file), name: file.name,
      aspect: areaAspect(area),
    });
  };

  const handleDeleteBg = async (area: BgArea, item: BgItem) => {
    if (!item.custom || !item.file) return;
    if (!confirm(`删除自定义背景"${item.name}"？`)) return;
    const ok = await fetch(`${API_BASE}/api/bg-images/${area}/${encodeURIComponent(item.file)}`, { method: 'DELETE' })
      .then(r => r.ok).catch(() => false);
    if (ok) {
      // 若删除的是当前使用的背景，回落到默认
      setBg(prev => prev[area] === item.path ? { ...prev, [area]: DEFAULTS[area] } : prev);
      reloadImages(area);
    }
  };
  // 侧边栏 跟随/独立 切换（关闭时回落到默认独立图路径，不能引用 DEFAULTS.sidebar——它就是 'follow'）
  const toggleFollow = () => {
    setBg(prev => ({ ...prev, sidebar: prev.sidebar === FOLLOW ? '/bg/sidebar/bg-sidebar.png' : FOLLOW }));
  };

  const resetAll = () => {
    setBg(DEFAULTS); setDim({ main: DEFAULT_ADJ, sidebar: DEFAULT_ADJ_SIDE, player: DEFAULT_ADJ_SIDE });
    setUiFont('noto-sans'); setLyricsFont('noto-serif'); setHeadingFont('noto-sans');
    localStorage.clear();
  };

  // 检测字体是否真的加载成功：Google Fonts 被墙时会静默回退到系统字体，
  // 用户会以为"切换无效"。这里给按钮标灰 + 一句提示。
  useEffect(() => {
    const check = () => {
      const missing: string[] = [];
      for (const f of FONT_OPTIONS) {
        const fam = (f.css.match(/'([^']+)'/) || [])[1];
        if (!fam) continue;
        let ok: boolean;
        try { ok = document.fonts.check(`16px "${fam}"`); } catch { ok = true; }
        if (!ok) missing.push(f.id);
      }
      setFontMissing(missing);
    };
    check();
    const t1 = window.setTimeout(check, 1500);
    const t2 = window.setTimeout(check, 4000);
    (document as any).fonts?.ready?.then(check).catch(() => {});
    return () => { window.clearTimeout(t1); window.clearTimeout(t2); };
  }, []);

  // 字体选择器组件
  const FontPicker = ({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) => (
    <div className="space-y-2">
      <p className="text-xs text-white/40">{label}</p>
      <div className="flex flex-wrap gap-1.5">
        {FONT_OPTIONS.map(f => {
          const missing = fontMissing.includes(f.id);
          return (
            <button key={f.id}
              onClick={() => onChange(f.id)}
              title={missing ? '该字体未能加载（需要访问 Google Fonts），会回退到系统字体' : f.name}
              className={`px-3 py-1.5 rounded-lg text-xs transition-all ${
                value === f.id
                  ? 'bg-[var(--accent)]/15 text-[var(--accent)] border border-[var(--accent)]/25'
                  : 'bg-white/5 text-white/35 hover:bg-white/10 hover:text-white/55'
              } ${missing ? 'opacity-45' : ''}`}
              style={{ fontFamily: f.css }}
            >
              {f.preview}{missing ? ' ·' : ''}
            </button>
          );
        })}
      </div>
      {fontMissing.length > 0 && (
        <p className="text-[11px] text-white/25 leading-relaxed">
          有 {fontMissing.length} 款字体未能加载（需要联网访问 Google Fonts），选中后会回退到系统字体。
          想彻底解决可以把字体文件放到本地，或改用可访问的 CDN。
        </p>
      )}
    </div>
  );

  return (
    <div className="settings-scroll flex-1 overflow-y-auto mr-2.5">
      <div className="sticky top-0 z-10 glass border-b border-white/5 px-8 py-5 max-md:px-4">
        <h1 className="text-2xl font-bold max-md:text-xl">设置</h1>
        <p className="text-white/30 text-sm mt-0.5">外观 DIY</p>
      </div>

      <div className="settings-grid px-6 py-5 max-w-[1180px] max-md:px-4">

        {/* ═══ 音乐目录 ═══ */}
        <section className="glass-light rounded-2xl p-5 space-y-3">
          <h2 className="text-lg font-semibold">🎵 音乐目录</h2>
          <div className="flex items-center gap-2">
            <input
              type="text" value={dirInput} onChange={e => setDirInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && saveMusicDir(dirInput)}
              placeholder="D:\Music\我的歌曲"
              className="flex-1 bg-black/30 backdrop-blur-md border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-white/20 outline-none focus:border-[var(--accent)] transition-colors"
            />
            {(window as any).electronAPI?.pickMusicDir && (
              <button onClick={pickDir} disabled={dirBusy}
                className="px-4 py-2.5 rounded-xl text-sm bg-white/5 text-white/60 hover:bg-white/10 hover:text-white transition-colors disabled:opacity-50 shrink-0">
                浏览…
              </button>
            )}
            <button onClick={() => saveMusicDir(dirInput)} disabled={dirBusy || dirInput.trim() === musicDir}
              className="px-4 py-2.5 rounded-xl text-sm bg-[var(--accent)]/20 text-[var(--accent)] hover:bg-[var(--accent)]/30 transition-colors disabled:opacity-40 shrink-0">
              {dirBusy ? '扫描中…' : '保存'}
            </button>
          </div>
          {dirMsg && <p className={`text-xs ${dirMsg.startsWith('失败') ? 'text-red-300/70' : 'text-[var(--accent)]/80'}`}>{dirMsg}</p>}

          {/* 重新扫描（加歌 / 加歌词后不用重启） */}
          <div className="flex items-center gap-3 pt-1 border-t border-white/8">
            <button
              onClick={async () => {
                setRescanBusy(true); setRescanMsg('');
                try {
                  const r = await api.refreshSongs();
                  setRescanMsg(`已重新扫描：共 ${r.songs} 首${r.delta ? `（${r.delta > 0 ? '+' : ''}${r.delta}）` : ''}，${r.artists} 位歌手`);
                } catch (e) {
                  setRescanMsg('失败：' + String((e as Error).message || e));
                } finally { setRescanBusy(false); }
              }}
              disabled={rescanBusy}
              className="px-4 py-2 rounded-xl text-sm bg-white/5 text-white/60 hover:bg-white/10 hover:text-white transition-colors disabled:opacity-40">
              {rescanBusy ? '扫描中…' : '重新扫描曲库'}
            </button>
            <p className="text-[11px] text-white/25 leading-relaxed">
              加歌、加歌词（同名 .lrc）后点这里即可生效，<b className="text-white/40">不用重启</b>。
            </p>
          </div>
          {rescanMsg && <p className={`text-xs ${rescanMsg.startsWith('失败') ? 'text-red-300/70' : 'text-[var(--accent)]/80'}`}>{rescanMsg}</p>}
          <p className="text-xs text-white/25 leading-relaxed">
            切换后立即重新扫描。人声分离结果保存在音乐目录下的「海蜇缓存 / 人声分离」文件夹，
            相关视频搜索结果保存在「海蜇缓存 / 相关视频」文件夹，歌手简介缓存在「海蜇缓存 / 歌手简介」文件夹，
            都会随曲库一起备份/迁移。
          </p>
        </section>

        {/* ═══ 功能组件（可选依赖）═══ */}
        <section className="settings-wide glass-light rounded-2xl p-5 space-y-3">
          <h2 className="text-lg font-semibold">🧩 功能组件<span className="text-white/25 text-sm font-normal ml-2">按需安装</span></h2>
          <p className="text-xs text-white/25 leading-relaxed">
            Python 依赖（人声分离 / 旋律）默认<b className="text-white/40">不随程序下载</b>，装在
            <code className="text-white/40"> {depsInfo?.deps_dir || '%LOCALAPPDATA%\\Haizhe\\deps'}</code>
            {depsInfo?.deps_dir_source === 'config' && '（config.json 指定）'}
            {depsInfo?.deps_dir_source === 'env' && '（环境变量指定）'}；
            桌面模式（Electron）装回项目的 <code className="text-white/40">node_modules</code>。
          </p>

          {/* 实际生效的硬件 / torch —— 装完一定要能回读，否则"装了但没用上"没人发现 */}
          {depsInfo && (
            <div className="rounded-xl bg-white/4 border border-white/6 px-3.5 py-2.5 space-y-1">
              <p className="text-[11px] text-white/45">
                {depsInfo.gpu?.available
                  ? `显卡：${depsInfo.gpu?.name}${depsInfo.gpu?.memory_mb ? ` · ${(depsInfo.gpu?.memory_mb / 1024).toFixed(0)}GB` : ''}`
                  : '未检测到 NVIDIA 显卡（分离/旋律只能走 CPU）'}
              </p>
              <p className="text-[11px] text-white/45">
                {depsInfo.torch?.installed
                  ? `torch ${depsInfo.torch?.version} · ${depsInfo.torch?.cuda ? `CUDA ${depsInfo.torch?.cuda_version || '可用'}` : 'CPU 版'}`
                  : 'torch 未安装（用到分离 / 旋律时才装）'}
              </p>
              {depsInfo.torch?.installed && (depsInfo.torch?.where || depsInfo.torch?.file) && (
                <p className="text-[10px] text-white/20 break-all">
                  位置：{depsInfo.torch?.where || depsInfo.torch?.file}
                </p>
              )}
              {depsInfo.torch?.installed && depsInfo.gpu?.available && !depsInfo.torch?.cuda && (
                <p className="text-[11px] text-amber-300/70 leading-relaxed">
                  有 NVIDIA 显卡，但当前是 CPU 版 torch —— GPU 加速用不上。重装时请选「CUDA 版」。
                </p>
              )}
              {depsInfo.torch_ok === false && (
                <p className="text-[11px] text-red-300/70">torch 版本低于 2.0，人声分离会直接失败</p>
              )}
            </div>
          )}

          {!depsInfo ? (
            <div className="flex items-center gap-3">
              <button onClick={async () => { try { setDepsInfo(await api.getDeps()); } catch {} }}
                className="px-4 py-2 rounded-xl text-sm bg-white/5 text-white/60 hover:bg-white/10 transition-colors">
                检查组件状态
              </button>
              <span className="text-[11px] text-white/20">首次检测约 3–5 秒（要读显卡与 torch 版本）</span>
            </div>
          ) : (
            <div className="space-y-1.5">
              {(depsInfo.features ?? []).map((f) => {
                // 有 N 卡且还没装：让用户自己选变体，别替他决定 2.5GB 的下载
                const pickVariant = f.needs_torch && depsInfo.gpu?.available && !f.installed;
                const start = async (variant: 'auto' | 'cpu' | 'cuda') => {
                  try {
                    await api.installDep(f.key, variant);
                    const t = setInterval(async () => {
                      const j = await api.getDepJob().catch(() => null);
                      if (j) setDepJob(j);
                      if (j && !j.running) {
                        clearInterval(t);
                        setDepsInfo(await api.getDeps().catch(() => null));
                      }
                    }, 1200);
                  } catch (e) { setDepJob({ error: String((e as Error).message || e) }); }
                };
                return (
                  <div key={f.key} className="flex items-center gap-3 py-1.5 border-t border-white/6 first:border-0">
                    <span className={`w-4 text-center ${f.installed ? 'text-[var(--accent)]' : 'text-white/20'}`}>
                      {f.installed ? '✓' : '·'}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] text-white/70">
                        {f.name}
                        {f.size_hint && <span className="ml-2 text-[10px] text-white/20">{f.size_hint}</span>}
                      </p>
                      <p className="text-[11px] text-white/25 truncate">{f.desc}</p>
                      {f.kind === 'npm' && (
                        <p className="text-[10px] text-white/20 mt-0.5">
                          装到 {f.where} · 需要 Node.js 18+
                        </p>
                      )}
                      {f.kind === 'pip' && f.installed && f.where && (
                        <p className="text-[10px] text-white/20 mt-0.5 truncate">生效位置：{f.where}</p>
                      )}
                      {f.version_warn && (
                        <p className="text-[10px] text-amber-300/70 mt-0.5">{f.version_warn}</p>
                      )}
                    </div>
                    {f.installed ? (
                      <span className="text-[11px] text-[var(--accent)]/60 shrink-0">已安装</span>
                    ) : pickVariant ? (
                      <div className="flex gap-1.5 shrink-0">
                        <button onClick={() => start('cuda')} disabled={!!depJob?.running}
                          className="px-2.5 py-1.5 rounded-lg text-[11px] bg-[var(--accent)]/20 text-[var(--accent)] hover:bg-[var(--accent)]/30 disabled:opacity-40">
                          CUDA 版
                        </button>
                        <button onClick={() => start('cpu')} disabled={!!depJob?.running}
                          className="px-2.5 py-1.5 rounded-lg text-[11px] bg-white/6 text-white/45 hover:bg-white/10 disabled:opacity-40">
                          CPU 版
                        </button>
                      </div>
                    ) : (
                      <button onClick={() => start('auto')} disabled={!!depJob?.running}
                        className="shrink-0 px-3 py-1.5 rounded-lg text-[12px] bg-[var(--accent)]/20 text-[var(--accent)] hover:bg-[var(--accent)]/30 disabled:opacity-40">
                        安装
                      </button>
                    )}
                  </div>
                );
              })}
              {depsInfo.gpu?.available && (depsInfo.features ?? []).some(f => f.needs_torch && !f.installed) && (
                <p className="text-[10px] text-white/20 leading-relaxed pt-1">
                  CUDA 版约 2.5GB（来自 download.pytorch.org，含 CUDA 运行库）；CPU 版约 200MB，
                  但分离一首歌要 20–40 分钟而不是 30 秒。
                </p>
              )}
            </div>
          )}

          {/* 磁盘账本：只列真实占用，避免一堆 0.0 MB 干扰 */}
          {(depsInfo?.usage?.length ?? 0) > 0 && (
            <div className="pt-2 space-y-1 border-t border-white/6">
              <p className="text-[11px] text-white/35">磁盘占用</p>
              {(depsInfo?.usage ?? []).filter(u => u.size_mb > 0).map(u => (
                <div key={u.key} className="flex items-center gap-2 text-[11px]">
                  <span className="text-white/40 w-[104px] shrink-0">{u.label}</span>
                  <span className="text-white/30 tabular-nums w-[68px] shrink-0 text-right">{u.size_mb.toFixed(1)} MB</span>
                  <span className="text-white/15 truncate flex-1">{u.path}</span>
                  {u.cleanable && (
                    <button
                      onClick={async () => {
                        const cost = u.key === 'insights'
                          ? '\n注意：重新分析会再次调用 DeepSeek（约几分钱）。'
                          : '';
                        if (!window.confirm(`确定清理「${u.label}」？\n\n会删除 ${u.path}\n释放约 ${u.size_mb.toFixed(1)} MB，之后可重新生成。${cost}`)) return;
                        try {
                          const r = await api.cleanDep(u.key);
                          setDepsInfo(await api.getDeps().catch(() => null));
                          setDepJob(null);
                          setCleanMsg(`已清理 ${u.label}，释放 ${r.freed_mb} MB`);
                        } catch (e) { setCleanMsg('清理失败：' + String((e as Error).message || e)); }
                      }}
                      className="shrink-0 text-[10px] text-white/25 hover:text-red-300/70 transition-colors">清理</button>
                  )}
                </div>
              ))}
              <p className="text-[10px] text-white/20">
                合计 {(depsInfo?.usage ?? []).reduce((n, u) => n + u.size_mb, 0).toFixed(1)} MB。
                只有「清理」按钮的项是可再生缓存，删了不影响歌曲文件。
              </p>
              {cleanMsg && <p className="text-[10px] text-[var(--accent)]/70">{cleanMsg}</p>}
            </div>
          )}

          {depJob?.running && (
            <div className="rounded-lg bg-black/30 p-2 max-h-28 overflow-y-auto font-mono text-[10px] text-white/40 space-y-0.5">
              {(depJob.log || []).slice(-8).map((l: string, i: number) => <p key={i} className="truncate">{l}</p>)}
            </div>
          )}

          {depJob && !depJob.running && depJob.done && (
            <p className={`text-xs ${depJob.ok ? 'text-[var(--accent)]/80' : 'text-red-300/70'}`}>
              {depJob.ok
                ? `安装完成${depJob.variant === 'cuda' ? '（CUDA 版已生效）' : depJob.variant === 'cpu' ? '（CPU 版）' : ''}`
                : '安装失败：' + (depJob.error || '见日志')}
            </p>
          )}
        </section>

        {/* ═══ 歌词补齐（备用）═══ */}
        <section className="glass-light rounded-2xl p-5 space-y-3">
          <h2 className="text-lg font-semibold">📝 歌词<span className="text-white/25 text-sm font-normal ml-2">备用</span></h2>
          <p className="text-xs text-white/25 leading-relaxed">
            从网易云按「歌名 + 歌手」匹配歌词，并用<b className="text-white/40">时长比对</b>排除 Live/翻唱版本（差 3 秒以上直接跳过）。
            只会补<b className="text-white/40">没有歌词</b>的歌，已有歌词绝不覆盖。
          </p>
          <div className="flex items-center gap-3">
            <button
              onClick={async () => {
                setLyricBusy(true); setLyricMsg(''); setLyricFails([]);
                try {
                  const r = await api.fetchMissingLyrics(20);
                  setLyricMsg(`检查 ${r.checked} 首，补齐 ${r.filled} 首${r.remaining > 0 ? `，还剩 ${r.remaining} 首` : ''}`);
                  const fails = (r.results || []).filter((x: any) => !x.ok)
                    .map((x: any) => `${x.song}：${x.message}`);
                  setLyricFails(fails);
                  const m = await api.lyricsMissing();
                  setLyricMissing(m.count);
                } catch (e) {
                  setLyricMsg('失败：' + String((e as Error).message || e));
                } finally { setLyricBusy(false); }
              }}
              disabled={lyricBusy}
              className="px-4 py-2 rounded-xl text-sm bg-white/5 text-white/60 hover:bg-white/10 hover:text-white transition-colors disabled:opacity-40">
              {lyricBusy ? '匹配中…' : '自动补全缺失歌词'}
            </button>
            <button
              onClick={async () => {
                try { const m = await api.lyricsMissing(); setLyricMissing(m.count); }
                catch { setLyricMissing(null); }
              }}
              className="px-3 py-2 rounded-xl text-xs bg-white/5 text-white/35 hover:bg-white/10 hover:text-white/60 transition-colors">
              {lyricMissing === null ? '检查缺失数量' : `缺 ${lyricMissing} 首`}
            </button>
          </div>
          {lyricMsg && <p className="text-xs text-[var(--accent)]/80">{lyricMsg}</p>}
          {lyricFails.length > 0 && (
            <ul className="text-[11px] text-amber-300/60 space-y-0.5 max-h-24 overflow-y-auto">
              {lyricFails.map((f, i) => <li key={i}>· {f}</li>)}
            </ul>
          )}
        </section>

        {/* ═══ AI 接口密钥 ═══ */}
        <section className="settings-wide glass-light rounded-2xl p-5 space-y-3">
          <h2 className="text-lg font-semibold">🔑 AI 接口密钥<span className="text-white/25 text-sm font-normal ml-2">可选</span></h2>
          <p className="text-xs text-white/25 leading-relaxed">
            双击底栏歌名搜「现场版 / 翻唱 / MV」时用。<b className="text-white/40">填 DeepSeek 一个就够</b>：
            它同时负责 AI 归类短评和抖音搜索（DeepSeek Search）。Tavily 是可选的抖音备用通道。
            都不填也能用，只是降级成「只搜 B站 + 规则排序」。
          </p>

          {/* DeepSeek */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${relinkCfg?.deepseek ? 'bg-[var(--accent)]' : 'bg-white/20'}`} />
              <span className="text-sm text-white/60 w-24 shrink-0">DeepSeek</span>
              <input
                type="password" value={dsKey} onChange={e => setDsKey(e.target.value)}
                placeholder={relinkCfg?.deepseek ? '已配置（重新填写可覆盖）' : 'sk-...'}
                className="flex-1 bg-black/30 backdrop-blur-md border border-white/10 rounded-xl px-3 py-2 text-sm text-white placeholder-white/20 outline-none focus:border-[var(--accent)] transition-colors"
              />
              {relinkCfg?.deepseek && (
                <button onClick={() => clearKey('deepseek_api_key')} disabled={keyBusy}
                  className="px-3 py-2 rounded-xl text-xs text-white/35 hover:bg-white/10 hover:text-white/70 transition-colors disabled:opacity-40 shrink-0">
                  清除
                </button>
              )}
            </div>
            <p className="text-[11px] text-white/20 pl-5">规划搜索词 + 归类打分写短评 + 抖音搜索（DeepSeek Search，约 ¥5/千次）</p>
          </div>

          {/* Tavily */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${relinkCfg?.tavily ? 'bg-[var(--accent)]' : 'bg-white/20'}`} />
              <span className="text-sm text-white/60 w-24 shrink-0">Tavily</span>
              <input
                type="password" value={tvKey} onChange={e => setTvKey(e.target.value)}
                placeholder={relinkCfg?.tavily ? '已配置（重新填写可覆盖）' : 'tvly-...'}
                className="flex-1 bg-black/30 backdrop-blur-md border border-white/10 rounded-xl px-3 py-2 text-sm text-white placeholder-white/20 outline-none focus:border-[var(--accent)] transition-colors"
              />
              {relinkCfg?.tavily && (
                <button onClick={() => clearKey('tavily_api_key')} disabled={keyBusy}
                  className="px-3 py-2 rounded-xl text-xs text-white/35 hover:bg-white/10 hover:text-white/70 transition-colors disabled:opacity-40 shrink-0">
                  清除
                </button>
              )}
            </div>
            <p className="text-[11px] text-white/20 pl-5">可选。抖音的备用通道（主通道是 DeepSeek Search，国内直连更快）</p>
          </div>

          <div className="flex items-center gap-3">
            <button onClick={saveKeys} disabled={keyBusy || (!dsKey.trim() && !tvKey.trim())}
              className="px-4 py-2 rounded-xl text-sm bg-[var(--accent)]/20 text-[var(--accent)] hover:bg-[var(--accent)]/30 transition-colors disabled:opacity-40">
              {keyBusy ? '保存中…' : '保存密钥'}
            </button>
            {keyMsg && (
              <span className={`text-xs ${keyMsg.startsWith('失败') ? 'text-red-300/70' : 'text-[var(--accent)]/80'}`}>{keyMsg}</span>
            )}
          </div>

          <p className="text-[11px] text-white/20 leading-relaxed">
            密钥只写在本机 <code className="text-white/35">backend/config.json</code>（已被 .gitignore 排除，不会进版本库）。
            接口只回「有没有配」，不会把 key 回传给前端。
          </p>
        </section>

        {/* ═══ 皮肤 ═══ */}
        <section className="settings-wide space-y-3">
          <h2 className="text-lg font-semibold">🎨 皮肤</h2>
          <p className="text-xs text-white/25 leading-relaxed">
            皮肤会同时改变主题色、弹层底色、按钮与选中态，不只是背景图。
            桌面歌词的颜色也会跟着变（改完重开一次悬浮窗即可）。
          </p>
          <div className="grid grid-cols-3 gap-3 max-md:grid-cols-1">
            {SKINS.map(sk => {
              const on = skin === sk.id;
              return (
                <button key={sk.id}
                  onClick={() => { applySkin(sk.id); setSkin(sk.id); }}
                  className={`text-left rounded-xl p-3 border transition-all ${
                    on ? 'border-[var(--accent)]/60 bg-white/8 ring-1 ring-[var(--accent)]/25'
                       : 'border-white/10 hover:bg-white/5'}`}>
                  <div className="flex h-11 rounded-lg overflow-hidden mb-2.5">
                    {sk.swatch.map((c, i) => (
                      <span key={i} className="flex-1" style={{ background: c }} />
                    ))}
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-sm">{sk.name}</span>
                    {on && <span className="text-[10px] text-[var(--accent)]">使用中</span>}
                  </div>
                  <p className="text-[11px] text-white/30 mt-0.5">{sk.desc}</p>
                </button>
              );
            })}
          </div>
        </section>

        {/* ═══ 背景图 ═══ */}
        <section className="settings-wide space-y-4">
          <h2 className="text-lg font-semibold">🖼️ 背景图</h2>

          {/* 横向三列预览 */}
          <div className="grid grid-cols-3 gap-4 max-md:grid-cols-1">
            {(['main', 'sidebar', 'player'] as BgArea[]).map(area => {
              const follow = area === 'sidebar' && bg.sidebar === FOLLOW;
              const eff = follow ? bg.main : bg[area];
              const isColor = isBgColor(eff);
              const previewColor = bgColorValue(eff);
              const colorVal = isBgColor(bg[area]) ? bgColorValue(bg[area]) : '#0f1424';
              // follow 时图片参数预览复用主图的（真实渲染行为一致）
              const a = follow ? dim.main : dim[area];
              const upd = (patch: Partial<BgAdjust>) => setDim(prev => ({ ...prev, [area]: { ...prev[area], ...patch } }));
              const PRESETS = ['#070b18', '#0f1424', '#14201b', '#1d1322', '#221712', '#000000'];
              return (
              <div key={area} className="glass-light rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-sm text-white/50">{LABELS[area]}</p>
                  {area === 'sidebar' && (
                    <button onClick={toggleFollow}
                      className={`px-2 py-1 rounded text-[11px] transition-colors ${
                        follow ? 'bg-[var(--accent)]/15 text-[var(--accent)]' : 'bg-white/5 text-white/30 hover:bg-white/10 hover:text-white/50'}`}
                      title="侧边栏直接使用主背景图/主背景色，交界处无缝融合">
                      {follow ? '🔗 跟随主背景' : '跟随主背景'}
                    </button>
                  )}
                </div>
                <div className="w-full aspect-video rounded-lg border border-white/10 overflow-hidden"
                  style={isColor ? { background: previewColor } : {
                    backgroundImage: `url('${eff}')`,
                    backgroundSize: 'cover', backgroundPosition: 'center',
                    filter: `brightness(${1 - a.dim * 0.8}) contrast(${a.contrast ?? 1})${a.blur ? ` blur(${a.blur}px)` : ''}`,
                  }}
                />
                {isColor ? (
                  <p className="text-[11px] text-white/30 leading-relaxed">纯色背景模式 · 不参与明暗/对比/模糊调节</p>
                ) : (
                  <>
                    {/* 遮罩浓度 */}
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-white/30 w-11 shrink-0">{follow ? '遮罩' : '明暗'}</span>
                      <input type="range" min={0.1} max={0.9} step={0.05} value={dim[area].dim}
                        onChange={e => upd({ dim: Number(e.target.value) })}
                        className="progress-bar flex-1"
                        style={{ backgroundImage: `linear-gradient(to right, var(--accent) ${((dim[area].dim-0.1)/0.8)*100}%, rgba(255,255,255,0.06) ${((dim[area].dim-0.1)/0.8)*100}%)` }}
                      />
                    </div>
                    {/* 对比度 */}
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-white/30 w-11 shrink-0">对比</span>
                      <input type="range" min={0.6} max={1.6} step={0.05} value={dim[area].contrast ?? 1}
                        onChange={e => upd({ contrast: Number(e.target.value) })}
                        className="progress-bar flex-1"
                        style={{ backgroundImage: `linear-gradient(to right, var(--accent) ${(((dim[area].contrast ?? 1)-0.6)/1)*100}%, rgba(255,255,255,0.06) ${(((dim[area].contrast ?? 1)-0.6)/1)*100}%)` }}
                      />
                    </div>
                    {/* 模糊 */}
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-white/30 w-11 shrink-0">模糊</span>
                      <input type="range" min={0} max={16} step={0.5} value={dim[area].blur ?? 0}
                        onChange={e => upd({ blur: Number(e.target.value) })}
                        className="progress-bar flex-1"
                        style={{ backgroundImage: `linear-gradient(to right, var(--accent) ${((dim[area].blur ?? 0)/16)*100}%, rgba(255,255,255,0.06) ${((dim[area].blur ?? 0)/16)*100}%)` }}
                      />
                    </div>
                  </>
                )}
                {/* 纯色背景（作为默认/兜底背景，可调任意颜色） */}
                {!follow && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] text-white/30 w-11 shrink-0">纯色</span>
                    <input type="color" value={colorVal} title="选择背景颜色"
                      onChange={e => setBg(prev => ({ ...prev, [area]: makeBgColor(e.target.value) }))}
                      className={`w-7 h-7 rounded cursor-pointer border-0 bg-transparent ${isColor ? 'ring-2 ring-[var(--accent)]/60' : ''}`}
                    />
                    {PRESETS.map(c => (
                      <button key={c} title={c} onClick={() => setBg(prev => ({ ...prev, [area]: makeBgColor(c) }))}
                        className={`w-5 h-5 rounded border transition-transform hover:scale-110 ${
                          isColor && colorVal.toLowerCase() === c ? 'border-white ring-1 ring-[var(--accent)]/60' : 'border-white/15'}`}
                        style={{ background: c }} />
                    ))}
                    {isColor && (
                      <span className="text-[10px] text-[var(--accent)]/80 ml-auto">纯色使用中</span>
                    )}
                  </div>
                )}
                {/* 图片选择 + 上传（follow 模式下隐藏，图片跟随主页面） */}
                {follow ? (
                  <p className="text-[11px] text-white/25 leading-relaxed">
                    正在跟随主背景（图片或纯色都会同步），交界处无缝融合。再点一次"跟随主背景"可切回独立设置。
                  </p>
                ) : (
                <div className="flex flex-wrap gap-1">
                  {imageLists[area].map(img => (
                    <span key={img.path}
                      className={`group inline-flex items-center rounded text-[11px] transition-all overflow-hidden ${
                        bg[area] === img.path
                          ? 'bg-[var(--accent)]/15 text-[var(--accent)] border border-[var(--accent)]/20'
                          : 'bg-white/5 text-white/30 hover:bg-white/10 hover:text-white/50'
                      }`}>
                      <button onClick={() => selectImage(area, img.path)} className="px-2 py-1 max-w-[110px] truncate">
                        {img.custom ? '📌 ' : ''}{img.name.length > 10 ? img.name.slice(0, 9) + '…' : img.name}
                      </button>
                      {img.custom && img.file && (
                        <>
                          <button onClick={() => openCropExisting(area, img)} title="裁剪此背景图（重新选择区域）"
                            className="px-1 py-1 text-white/25 hover:text-white transition-colors">✂</button>
                          <button onClick={() => handleDeleteBg(area, img)} title="删除此自定义背景"
                            className="px-1.5 py-1 text-white/20 hover:text-red-300 transition-colors">✕</button>
                        </>
                      )}
                    </span>
                  ))}
                  <label className="px-3 py-1 rounded text-[11px] cursor-pointer bg-white/5 text-white/35 hover:bg-white/10 hover:text-white/60 border border-dashed border-white/15 transition-colors"
                    title="添加自定义背景图（上传前可裁剪选区）">
                    {uploading[area] ? '上传中…' : '+ 添加图片'}
                    <input type="file" accept="image/*" className="hidden"
                      onChange={e => handleUpload(area, e)} disabled={uploading[area]} />
                  </label>
                </div>
                )}
              </div>
              );
            })}
          </div>

          <p className="text-xs text-white/20 leading-relaxed">
            明暗 = 整体压暗程度 · 对比 = 拉开图片明暗反差 · 模糊 = 背景糊化（文字与图同色时最有效） · 纯色可当可调色的默认背景；添加/✂ 可裁剪选区（拖选区移动、拖四角缩放、空白处拖拽重框）
          </p>
        </section>

        {/* ═══ 字体 ═══ */}
        <section className="glass-light rounded-2xl p-5 space-y-5">
          <h2 className="text-lg font-semibold">✍️ 字体</h2>
          <FontPicker label="界面字体（按钮、列表、导航）" value={uiFont} onChange={setUiFont} />
          <FontPicker label="标题字体（页面标题）" value={headingFont} onChange={setHeadingFont} />
          <FontPicker label="歌词字体（播放页 + 悬浮窗）" value={lyricsFont} onChange={setLyricsFont} />
          <p className="text-xs text-white/20">所有字体来自 Google Fonts，需要联网加载。切换即时生效。</p>
        </section>

        {/* ═══ 桌面歌词悬浮窗样式 ═══ */}
        <section className="glass-light rounded-2xl p-5 space-y-4">
          <h2 className="text-lg font-semibold">🪟 桌面歌词悬浮窗</h2>

          {/* 外观版本 */}
          <div>
            <span className="text-xs text-white/40">外观版本</span>
            <div className="grid grid-cols-3 gap-2 mt-1.5">
              {([
                ['classic', '经典双行', '磨砂胶囊 · 当前 + 下一句'],
                ['minimal', '极简单行', '透明无底 · 只显示当前句'],
                ['multi', '多行滚动', '居中五行 · 上下文滚动'],
              ] as const).map(([id, name, desc]) => (
                <button key={id}
                  onClick={() => { setPipLayout(id); localStorage.setItem('haizhe-pip-layout', id); }}
                  className={`text-left px-2.5 py-2 rounded-lg border transition-colors ${
                    pipLayout === id
                      ? 'border-[var(--accent)]/50 bg-[var(--accent)]/[0.08] text-white'
                      : 'border-white/[0.06] bg-white/[0.02] text-white/40 hover:text-white/70 hover:bg-white/[0.04]'}`}>
                  <span className="flex items-center justify-between text-xs font-medium">
                    {name}<span className={`text-[10px] ${pipLayout === id ? 'text-[var(--accent)]' : 'text-white/15'}`}>{pipLayout === id ? '●' : '○'}</span>
                  </span>
                  <span className="block text-[10px] text-white/30 mt-0.5">{desc}</span>
                </button>
              ))}
            </div>
          </div>

          {/* 背景深浅 */}
          <div className="flex items-center gap-3">
            <span className="text-xs text-white/40 w-16 shrink-0">背景深浅</span>
            <input type="range" min={0} max={0.95} step={0.05} value={pipBg}
              onChange={e => { const v = Number(e.target.value); setPipBg(v); localStorage.setItem('haizhe-pip-bg', String(v)); }}
              className="progress-bar flex-1"
              style={{ backgroundImage: `linear-gradient(to right, transparent ${(pipBg/0.95)*100}%, rgba(0,0,0,1) ${(pipBg/0.95)*100}%)` }}
            />
            <div className="w-6 h-6 rounded border border-white/10 shrink-0" style={{ background: `rgba(0,0,0,${pipBg})` }} />
          </div>

          {/* 字体颜色 */}
          <div className="flex items-center gap-3">
            <span className="text-xs text-white/40 w-16 shrink-0">字体颜色</span>
            <input type="color" value={pipColor}
              onChange={e => { setPipColor(e.target.value); localStorage.setItem('haizhe-pip-color', e.target.value); }}
              className="w-8 h-8 rounded cursor-pointer border-0 bg-transparent"
            />
            <span className="text-xs text-white/25">{pipColor}</span>
          </div>

          {/* 字体大小 */}
          <div className="flex items-center gap-3">
            <span className="text-xs text-white/40 w-16 shrink-0">字体大小</span>
            <input type="range" min={14} max={36} step={1} value={pipSize}
              onChange={e => { const v = Number(e.target.value); setPipSize(v); localStorage.setItem('haizhe-pip-size', String(v)); }}
              className="progress-bar flex-1"
              style={{ backgroundImage: `linear-gradient(to right, var(--accent) ${((pipSize-14)/22)*100}%, rgba(255,255,255,0.06) ${((pipSize-14)/22)*100}%)` }}
            />
            <span className="text-xs text-white/40 w-6 text-right">{pipSize}px</span>
          </div>

          {/* 预览 */}
          <div className={`rounded-xl overflow-hidden ${pipLayout === 'minimal' ? 'py-2' : 'border border-white/10'}`}
            style={pipLayout === 'minimal' ? undefined : { background: `rgba(0,0,0,${pipBg})` }}>
            {pipLayout === 'multi' ? (
              <div className="py-3 flex flex-col items-center gap-0.5"
                style={{ fontFamily: FONT_OPTIONS.find(f => f.id === lyricsFont)?.css }}>
                <p className="text-[11px] opacity-20" style={{ color: pipColor }}>上一句歌词 Previous line</p>
                <p className="text-[13px] opacity-40" style={{ color: pipColor }}>上一句歌词 Previous line</p>
                <p className="font-semibold" style={{ color: pipColor, fontSize: pipSize + 'px', textShadow: `0 0 10px ${pipColor}44` }}>
                  当前句歌词 Preview
                </p>
                <p className="text-[13px] opacity-40" style={{ color: pipColor }}>下一句歌词 Next line</p>
                <p className="text-[11px] opacity-20" style={{ color: pipColor }}>下一句歌词 Next line</p>
              </div>
            ) : (
              <p className="text-center py-4 font-semibold transition-all"
                style={{ color: pipColor, fontSize: pipSize + 'px', fontFamily: FONT_OPTIONS.find(f => f.id === lyricsFont)?.css,
                  textShadow: pipLayout === 'minimal' ? `0 2px 10px rgba(0,0,0,.75), 0 0 12px ${pipColor}44` : `0 0 10px ${pipColor}44` }}>
                {pipLayout === 'minimal' ? '极简单行 Preview' : '预览效果 Preview'}
              </p>
            )}
          </div>

          {/* 逐字歌词（V15.39）：只写缓存，不改音频与 .lrc */}
          <div className="rounded-lg border border-white/8 bg-white/[0.02] p-3 space-y-2">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs text-white/70">🎤 逐字歌词（卡拉 OK 染色）</p>
                <p className="text-[11px] text-white/35 mt-0.5">
                  {wordStats
                    ? (wordStats.missing > 0
                      ? `已缓存 ${wordStats.cached} / ${wordStats.total} 首 · 还缺 ${wordStats.missing} 首`
                      : `已缓存 ${wordStats.cached} / ${wordStats.total} 首 · 全部就绪`)
                    : '读取中…'}
                </p>
              </div>
              <button
                onClick={toggleFillWords}
                className={`px-2.5 py-1.5 rounded-lg text-[11px] font-medium border transition-colors shrink-0 ${
                  wordBusy
                    ? 'border-white/15 bg-white/5 text-white/60 hover:bg-white/10'
                    : 'border-[var(--accent)]/40 bg-[var(--accent)]/10 text-[var(--accent)] hover:bg-[var(--accent)]/20'}`}>
                {wordBusy ? '停止' : (wordStats && wordStats.missing === 0 ? '重新检查' : '补齐逐字歌词')}
              </button>
            </div>
            {wordStats && wordStats.total > 0 && (
              <div className="h-1 rounded-full bg-white/[0.06] overflow-hidden">
                <div className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
                  style={{ width: `${Math.min(100, (wordStats.cached / wordStats.total) * 100)}%` }} />
              </div>
            )}
            <p className="text-[11px] text-white/25 leading-relaxed">
              优先读取 LX Music 本地歌词缓存（只读，版本与下载时完全对应），缺失时再联网匹配 QQ / 酷狗 / 网易云。
              只写入 <span className="text-white/40">海蜇缓存/逐字歌词/</span>，不改动音频文件和 .lrc；删掉这个缓存目录即可完全还原。
            </p>
            {wordMsg && <p className="text-[11px] text-white/45">{wordMsg}</p>}
          </div>

          {/* 锁定 */}
          <div className="flex items-center justify-between gap-3 pt-1 border-t border-white/8">
            <div className="min-w-0">
              <p className="text-xs text-white/55">锁定悬浮窗（鼠标穿透）</p>
              <p className="text-[11px] text-white/25 leading-relaxed mt-0.5">
                锁定后窗口不再响应鼠标，也不会被拖动——防止误触。
                锁定状态下只能回到这里解锁。
              </p>
            </div>
            <button
              onClick={() => { const v = !pipLocked; setPipLockedState(v); setPipLocked(v); }}
              className={`shrink-0 w-11 h-6 rounded-full relative transition-colors ${pipLocked ? 'bg-[var(--accent)]/70' : 'bg-white/12'}`}>
              <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${pipLocked ? 'left-[22px]' : 'left-0.5'}`} />
            </button>
          </div>

          <p className="text-xs text-white/20">修改后需重新开启悬浮窗生效。歌词字体跟随上方「歌词字体」设置。</p>
        </section>

        {/* ═══ 性能与省电（V15.40）═══ */}
        <section className="settings-wide glass-light rounded-2xl p-5 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">⚡ 性能与省电</h2>
              <p className="text-xs text-white/30 leading-relaxed mt-1">
                主窗口失焦 / 最小化（例如全屏打游戏）时自动进入省电：暂停星空与界面动画、停止进度条/画布/逐字染色的刷新循环、关闭毛玻璃重算，并停止每 500ms 的界面时间重渲染。
                <span className="text-white/45"> 音乐播放、音频解码和桌面歌词不受影响</span>，切回窗口立即恢复。
              </p>
            </div>
            <button onClick={togglePowerSave} title="关闭后后台仍全速渲染，会更吃 CPU"
              className={`shrink-0 w-11 h-6 rounded-full relative transition-colors ${powerSave ? 'bg-[var(--accent)]/70' : 'bg-white/12'}`}>
              <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${powerSave ? 'left-[22px]' : 'left-0.5'}`} />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className={`px-2 py-1 rounded-md border ${
              !powerSave ? 'border-white/10 bg-white/[0.03] text-white/35'
                : idleNow ? 'border-[var(--accent)]/30 bg-[var(--accent)]/10 text-[var(--accent)]'
                  : 'border-emerald-400/25 bg-emerald-400/[0.06] text-emerald-300/80'}`}>
              {!powerSave ? '省电已关闭' : idleNow ? '● 当前：后台省电中' : '● 当前：前台活跃'}
            </span>
            <span className="px-2 py-1 rounded-md bg-white/[0.03] text-white/30">省电时 CPU 占用接近 0</span>
            <span className="px-2 py-1 rounded-md bg-white/[0.03] text-white/30">已移除常驻星空动画</span>
            <span className="px-2 py-1 rounded-md bg-white/[0.03] text-white/30">列表行屏幕外不渲染</span>
          </div>
        </section>

        {/* ═══ 缓存总览 ═══ */}
        <section className="settings-wide glass-light rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">🗂 缓存总览</h2>
            <div className="flex items-center gap-2">
              <button onClick={() => { loadStems(); loadCache(); }}
                className="text-[11px] px-2 py-1 rounded-md text-white/40 hover:bg-white/10 transition-colors">
                刷新
              </button>
              <span className="text-xs text-white/40 tabular-nums">
                {cacheOv ? `${cacheOv.total_mb} MB` : '统计中…'}
              </span>
            </div>
          </div>
          {cacheOv && <p className="text-[10px] text-white/20 truncate">{cacheOv.root}</p>}
          <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
            {(cacheOv?.categories || []).map(c => (
              <div key={c.key} title={c.path} className="rounded-lg bg-white/5 px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm truncate">{c.name}</p>
                    <p className="text-[10px] text-white/25 tabular-nums">{c.count} 个 · {c.size_mb} MB</p>
                  </div>
                  <button onClick={() => setCacheOpen(cacheOpen === c.key ? null : c.key)}
                    className="text-[11px] px-2 py-1 rounded-md text-white/45 hover:bg-white/10 transition-colors">
                    {cacheOpen === c.key ? '收起' : '查看'}
                  </button>
                  <button onClick={() => clearCache(c.key, c.name)}
                    className="text-[11px] px-2 py-1 rounded-md text-white/25 hover:text-red-300 transition-colors">
                    清理
                  </button>
                </div>
                {cacheOpen === c.key && (
                  <div className="mt-2 max-h-40 overflow-y-auto space-y-0.5 border-t border-white/8 pt-2">
                    {c.items.length === 0 ? (
                      <p className="text-[10px] text-white/20">暂无文件</p>
                    ) : c.items.map((it, i) => (
                      <div key={`${it.id || it.name}-${i}`} className="flex items-center gap-2 text-[10px]">
                        <span className="flex-1 truncate text-white/40">{it.name}</span>
                        {it.meta && <span className="text-white/20 shrink-0">{it.meta}</span>}
                        <span className="text-white/25 tabular-nums shrink-0">{it.size_mb} MB</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
          <p className="text-[10px] text-white/20">
            只列可再生缓存；清理不会删除音乐文件。分离结果/分析结果下次使用会自动重建。
          </p>
        </section>

        {/* ═══ 人声分离缓存 ═══ */}
        <section className="settings-wide glass-light rounded-2xl p-5 space-y-4">
          <h2 className="text-lg font-semibold">🎤 人声分离缓存</h2>
          {!stemsAvail ? (
            <p className="text-xs text-white/30 leading-relaxed">
              后端未安装 audio-separator，人声/伴奏分离不可用。<br />
              安装：在 backend 目录运行 <code className="text-white/50 bg-white/10 px-1.5 py-0.5 rounded">pip install audio-separator</code> 后重启播放器。
            </p>
          ) : stemsItems.length === 0 ? (
            <p className="text-xs text-white/30">暂无分离缓存。在播放栏"效果"面板中可以对当前歌曲做人声/伴奏分离。</p>
          ) : (
            <div className="space-y-1.5">
              {stemsItems.map(it => {
                const hasMaster = it.format === 'flac';
                const auditioning = auditionFor === it.song_id;
                return (
                  <div key={it.song_id} className="rounded-lg bg-white/5 px-3 py-2">
                    <div className="flex items-center gap-3">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm truncate">{songNames[it.song_id]?.title || it.song_id}</p>
                        <p className="text-[11px] text-white/25 truncate">
                          {songNames[it.song_id]?.artist || '未知歌手'} · {it.size_mb} MB
                          {it.mode === '4' && ' · 四轨'}
                          {it.format && ` · ${it.format.toUpperCase()}`}
                          {it.bitrate && ` ${it.bitrate}`}
                          {it.quality === 'hq' && <span className="text-[var(--accent)]/70"> · 高质量</span>}
                        </p>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        {hasMaster && (
                          <>
                            <button onClick={() => transcodeStem(it.song_id, 'copy')}
                              disabled={transBusy === it.song_id}
                              className="text-[11px] px-2 py-1 rounded-md text-[var(--accent)]/70 hover:bg-white/10 disabled:opacity-40 transition-colors">
                              320k 另存
                            </button>
                            <button onClick={() => transcodeStem(it.song_id, 'replace')}
                              disabled={transBusy === it.song_id}
                              className="text-[11px] px-2 py-1 rounded-md text-white/45 hover:bg-white/10 disabled:opacity-40 transition-colors">
                              320k 覆盖
                            </button>
                            <button onClick={() => setAuditionFor(auditioning ? null : it.song_id)}
                              className="text-[11px] px-2 py-1 rounded-md text-white/45 hover:bg-white/10 transition-colors">
                              试听
                            </button>
                          </>
                        )}
                        {!hasMaster && it.mode === '4' && (
                          <span className="text-[10px] text-white/20">192k MP3 · 320k 需重分离</span>
                        )}
                        {hasMaster && it.has_preview && (
                          <>
                            <button onClick={() => deleteStemVariant(it.song_id, 'flac')}
                              className="text-[11px] px-2 py-1 rounded-md text-white/30 hover:text-red-300 transition-colors">删 FLAC</button>
                            <button onClick={() => deleteStemVariant(it.song_id, 'mp3')}
                              className="text-[11px] px-2 py-1 rounded-md text-white/30 hover:text-red-300 transition-colors">删 320k</button>
                          </>
                        )}
                        <button onClick={() => deleteStem(it.song_id)}
                          className="text-[11px] px-2 py-1 rounded-md text-white/30 hover:text-red-300 transition-colors">
                          {hasMaster && it.has_preview ? '全删' : '删除'}
                        </button>
                      </div>
                    </div>
                    {auditioning && hasMaster && (
                      <div className="mt-2 pt-2 border-t border-white/8 space-y-1.5">
                        <p className="text-[10px] text-white/25">
                          {it.has_preview
                            ? `左：FLAC 母带 · 右：${it.bitrate || '320k'} 副本（同位置对齐，点开对比）`
                            : '当前只有母带；先点「320k 另存」再点「试听」即可 A/B 对比'}
                        </p>
                        {(['vocals', 'instrumental'] as const).map(stem => (
                          <div key={stem} className="flex items-center gap-2">
                            <span className="w-8 shrink-0 text-[11px] text-white/40">
                              {stem === 'vocals' ? '人声' : '伴奏'}
                            </span>
                            <audio controls preload="none" className="flex-1 h-8 min-w-0"
                              src={api.streamUrl(it.song_id, stem)} />
                            {it.has_preview && (
                              <audio controls preload="none" className="flex-1 h-8 min-w-0"
                                src={api.stemPreviewUrl(it.song_id, stem)} />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              <p className="text-xs text-white/20 pt-1">
                共 {stemsItems.length} 首 · {stemsItems.reduce((a, b) => a + b.size_mb, 0).toFixed(1)} MB
              </p>
            </div>
          )}
        </section>

        <button onClick={resetAll} className="text-xs text-white/20 hover:text-white/50 underline transition-colors">
          恢复全部默认
        </button>
      </div>

      {cropTask && (
        <BgCropModal
          key={`${cropTask.area}-${cropTask.src}`}
          src={cropTask.src}
          fileName={cropTask.name}
          areaName={LABELS[cropTask.area]}
          areaAspect={cropTask.aspect}
          onCancel={closeCrop}
          onConfirm={confirmCrop}
        />
      )}
    </div>
  );
});
