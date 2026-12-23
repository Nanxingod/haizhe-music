// 省电/后台降载（V15.40）
//
// 打游戏时海蜇音乐主窗口在游戏后面，虽然看不到，但之前仍在：
//  - 持续跑 60fps 的 CSS 动画（星空 opacity）+ 进度条 rAF + 歌词逐字 rAF
//  - 毛玻璃 backdrop-filter 每帧重算（背景上一有动画就要重模糊整块）
//  - 每 500ms dispatch SET_TIME 让整棵 React 树重渲染
// 导致 Electron GPU/渲染进程白吃 ~2 个核。
//
// 窗口失焦 / 最小化 / 不可见 → data-idle="1"：
//  CSS 暂停动画、关掉 backdrop-filter；JS 循环停止；时间状态不再 dispatch。
// 音频播放完全不受影响，桌面歌词窗口独立工作。

import { useSyncExternalStore } from 'react';

const KEY = 'haizhe-low-power';

function readEnabled(): boolean {
  try { return localStorage.getItem(KEY) !== '0'; } catch { return true; }
}

let enabled = readEnabled();
let idle = !enabled ? false : true;
const subs = new Set<() => void>();
let timer: number | null = null;

function computeIdle(): boolean {
  if (!enabled) return false;
  if (typeof document === 'undefined') return false;
  return document.visibilityState === 'hidden' || !document.hasFocus();
}

function apply(force = false) {
  const next = computeIdle();
  if (!force && next === idle) return;
  idle = next;
  try {
    if (idle) document.documentElement.dataset.idle = '1';
    else delete document.documentElement.dataset.idle;
  } catch { /* ignore */ }
  subs.forEach(fn => { try { fn(); } catch { /* ignore */ } });
}

/** 失焦后稍等再进入省电，避免 Alt+Tab 瞬间抖动；聚焦立即恢复 */
function scheduleCheck() {
  if (timer !== null) { window.clearTimeout(timer); timer = null; }
  timer = window.setTimeout(() => { timer = null; apply(); }, 80);
}

let inited = false;
export function initPowerSaver() {
  if (inited || typeof window === 'undefined') return;
  inited = true;
  window.addEventListener('blur', scheduleCheck);
  window.addEventListener('focus', () => { apply(); scheduleCheck(); });
  document.addEventListener('visibilitychange', () => apply());
  window.addEventListener('haizhe-power-change', () => apply());
  apply(true);
}

export function isIdle(): boolean {
  return idle;
}

export function isPowerSaveEnabled(): boolean {
  return enabled;
}

export function setPowerSaveEnabled(v: boolean) {
  enabled = !!v;
  try { localStorage.setItem(KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
  apply();
}

export function subscribeIdle(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}

/** 回到前台时触发（store 补发一次被省电跳过的播放时间） */
export function subscribeActive(fn: () => void): () => void {
  let was = idle;
  return subscribeIdle(() => {
    if (was && !idle) fn();
    was = idle;
  });
}

export function currentIdleSnapshot(): boolean {
  return idle;
}

/** React 组件订阅（只在 idle 变化时重渲染） */
export function useIdle(): boolean {
  return useSyncExternalStore(subscribeIdle, currentIdleSnapshot, () => false);
}
