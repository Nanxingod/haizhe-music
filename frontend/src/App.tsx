// 音乐播放器 - 主应用

import { useEffect, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { PlayerProvider } from './store';
import { Sidebar } from './components/Sidebar';
import { TitleBar } from './components/TitleBar';
import { PlayerBar } from './components/PlayerBar';
import { MediaSessionBridge } from './components/MediaSessionBridge';
import { LibraryProvider } from './libraryStore';
import { Onboarding } from './components/Onboarding';
import { bindPipLockSync } from './pipLock';

// 按路由拆分：原来单包 618KB（超 Vite 500KB 警告线），
// 首次进首页要把设置/画像/歌单这些用不到的都下载一遍。
// 注意：这些页面都是具名导出，lazy 需要转成 default。
const AllSongsPage = lazy(() => import('./pages/AllSongsPage').then(m => ({ default: m.AllSongsPage })));
const ArtistsPage = lazy(() => import('./pages/ArtistsPage').then(m => ({ default: m.ArtistsPage })));
const ArtistSongsPage = lazy(() => import('./pages/ArtistSongsPage').then(m => ({ default: m.ArtistSongsPage })));
const SearchPage = lazy(() => import('./pages/SearchPage').then(m => ({ default: m.SearchPage })));
const LibraryPage = lazy(() => import('./pages/LibraryPage').then(m => ({ default: m.LibraryPage })));
const InsightsPage = lazy(() => import('./pages/InsightsPage').then(m => ({ default: m.InsightsPage })));
const BandPage = lazy(() => import('./pages/BandPage').then(m => ({ default: m.BandPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then(m => ({ default: m.SettingsPage })));

// ⚡ V12.5: 启动时立即应用背景样式（含 follow 模式 / 对比度 / 模糊）
export interface BgAdjust { dim: number; contrast?: number; blur?: number; }

// 旧格式（纯数字 dim）迁移为对象
function migrateDim(raw: unknown, fallback: number): BgAdjust {
  if (typeof raw === 'number') return { dim: raw, contrast: 1, blur: 0 };
  if (raw && typeof raw === 'object') {
    const r = raw as Partial<BgAdjust>;
    return { dim: r.dim ?? fallback, contrast: r.contrast ?? 1, blur: r.blur ?? 0 };
  }
  return { dim: fallback, contrast: 1, blur: 0 };
}

export function applyBgStyle(
  area: string,
  url: string,
  adj: BgAdjust,
  opts?: { followMain?: boolean; mainAdj?: BgAdjust },
) {
  const id = `bg-${area}-style`;
  let el = document.getElementById(id);
  if (!el) { el = document.createElement('style'); el.id = id; document.head.appendChild(el); }

  const follow = area === 'sidebar' && opts?.followMain;
  const filter = `brightness(${1 - adj.dim * 0.8}) contrast(${adj.contrast ?? 1})`
    + (adj.blur ? ` blur(${adj.blur}px)` : '');
  // V15.40: 支持纯色背景（值形如 color:#rrggbb）；与图片共用一套 bg 配置与 follow 逻辑
  const color = isBgColor(url) ? bgColorValue(url) : '';

  let css: string;
  if (area === 'main') {
    css = color
      ? `body::before { background-image: none !important; background: ${color} !important; filter: none !important; }`
      : `body::before { background-image: url('${url}') !important; filter: ${filter} !important; }`;
  } else if (area === 'sidebar') {
    if (follow) {
      // 跟随模式：禁用侧边栏自己的图片层，body::before 主背景直接透出。
      // 同一张图的同一个渲染结果（连 filter/blurl/cover 几何都完全一致）= 绝对无缝。
      // 不用 background-attachment:fixed 复刻——主背景盒子带 -30px 扩边（blur 防露边），
      // 两边 cover 缩放基准不同会产生约 5% 的"放大"错位。
      css = `.sidebar-bg::before { background-image: none !important; background: transparent !important; }`;
    } else if (color) {
      css = `.sidebar-bg::before { background-image: none !important; background: ${color} !important; filter: none !important; }`;
    } else {
      css = `.sidebar-bg::before { background-image: url('${url}') !important; filter: ${filter} !important; }`;
    }
    const d = adj.dim;
    const left = Math.min(0.92, d + 0.3);
    const mid = d + 0.08;
    // 跟随：遮罩右端归零（浓度与主区域连续）；独立图：右端保持基础遮罩
    const right = follow ? 0 : Math.max(0.15, d - 0.12);
    css += `.sidebar-bg::after { background: linear-gradient(to right, rgba(8,8,22,${left}) 0%, rgba(8,8,22,${mid}) 55%, rgba(8,8,22,${right}) 100%) !important; }`;
  } else {
    css = color
      ? `.player-bg::before { background-image: none !important; background: ${color} !important; filter: none !important; }`
      : `.player-bg::before { background-image: url('${url}') !important; filter: ${filter} !important; }`;
  }
  el.textContent = css;
}

/** 背景配置值是否为纯色（color:#rrggbb） */
export function isBgColor(v: string | null | undefined): boolean {
  return !!v && /^color:#[0-9a-fA-F]{6}$/.test(v);
}
export function bgColorValue(v: string | null | undefined): string {
  return isBgColor(v) ? String(v).slice(6) : '#0c1220';
}
export function makeBgColor(hex: string): string {
  return `color:${/^#[0-9a-fA-F]{6}$/.test(hex) ? hex.toLowerCase() : '#0c1220'}`;
}

/** 默认配置：新装机侧边栏即跟随主背景（整 APP 一张图） */
export const BG_DEFAULTS: Record<string, string> = {
  main: '/bg/main/bg-main.png',
  sidebar: 'follow',
  player: '/bg/player/bg-player.png',
};

function BackgroundInit() {
  useEffect(() => {
    try {
      // 总是应用：无 localStorage 时用默认（sidebar=follow），保证新装机开箱即整图
      const bgStr = localStorage.getItem('haizhe-bg');
      const dimStr = localStorage.getItem('haizhe-dim');
      const bg = bgStr ? JSON.parse(bgStr) : {};
      const dimRaw = dimStr ? JSON.parse(dimStr) : {};
      const areas = ['main', 'sidebar', 'player'] as const;
      const adjs: Record<string, BgAdjust> = {};
      areas.forEach(area => {
        adjs[area] = migrateDim(dimRaw[area], area === 'main' ? 0.3 : 0.55);
      });
      const mainUrl = bg.main || BG_DEFAULTS.main;
      areas.forEach(area => {
        const follow = area === 'sidebar' && (bg.sidebar ?? BG_DEFAULTS.sidebar) === 'follow';
        const url = follow ? mainUrl : (bg[area] || BG_DEFAULTS[area]);
        applyBgStyle(area, url, adjs[area], { followMain: follow, mainAdj: adjs.main });
      });
    } catch {}
  }, []);
  return null;
}

export default function App() {
  // 桌词窗口里点的锁要能回传到主界面（角标/设置开关）。这一段必须常驻，
  // 不能挂在某个只在锁定时才渲染的组件上，否则"刚锁上"的那一刻没人订阅。
  useEffect(() => bindPipLockSync(), []);

  return (
    <BrowserRouter>
      <PlayerProvider>
        <LibraryProvider>
        <BackgroundInit />
        <MediaSessionBridge />
        <Onboarding />
        <div className="h-full flex flex-col overflow-hidden">
          <TitleBar />
          <div className="flex flex-1 overflow-hidden relative">
            <Sidebar />
            <main className="flex-1 overflow-hidden flex flex-col relative">
              <Suspense fallback={<div className="px-8 py-10 text-[13px] text-white/25">加载中…</div>}>
              <Routes>
                <Route path="/" element={<AllSongsPage />} />
                <Route path="/artists" element={<ArtistsPage />} />
                <Route path="/artist/:name" element={<ArtistSongsPage />} />
                <Route path="/search" element={<SearchPage />} />
                <Route path="/favorites" element={<LibraryPage kind="favorites" />} />
                <Route path="/recent" element={<LibraryPage kind="recent" />} />
                <Route path="/playlist/:id" element={<LibraryPage kind="playlist" />} />
                <Route path="/insights" element={<InsightsPage />} />
                <Route path="/band" element={<BandPage />} />
                <Route path="/settings" element={<SettingsPage />} />
              </Routes>
              </Suspense>
            </main>
          </div>
          <div className="relative shrink-0">
            <PlayerBar />
          </div>
        </div>
        </LibraryProvider>
      </PlayerProvider>
    </BrowserRouter>
  );
}
