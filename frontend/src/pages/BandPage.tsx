// 乐手团（V15.8）
//
// 两个班：
//   基础班：任意歌可看。人声是逐音符（旋律模块），伴奏 8 频段 + 段落切分。
//   进阶班：需 4 轨分离。人声/贝斯逐音符，鼓拆底鼓/军鼓/镲，其他拆三段。
//
// 视觉参考 PvZ 音乐拆解视频的「DAW 卷帘 + 乐手」，角色与场景为原创手绘。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePlayer } from '../store';
import { api } from '../api';
import { useIdle } from '../power';
import {
  BAND_LANES, cachedAnalysis, levelAt, loadAnalysis,
  rmsAt, sectionAt, type BandAnalysis, type NoteEvent,
} from '../bandStage';

const WINDOW_SEC = 14;
const PLAYHEAD = 0.3;

function fmt(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface PitchGeom {
  lo: number;
  hi: number;
  tracks: NoteEvent[][];
}

/** 频段音高轨迹：只在分析结果变化时算一次（不要每帧按窗口重算，
 *  否则主轨迹会切来切去、整行音域会随窗口上下缩放 → 抽搐）。 */
function buildPitchGeom(data: BandAnalysis | null): Map<string, PitchGeom> {
  const out = new Map<string, PitchGeom>();
  if (!data) return out;
  for (const [key, pn] of Object.entries(data.pitch)) {
    if (!pn || pn.length < 3) continue;
    const groups: NoteEvent[][] = [];
    for (const n of [...pn].sort((a, b) => a.t - b.t)) {
      let bi = -1;
      let bd = 7.0;
      groups.forEach((tr, ti) => {
        const last = tr[tr.length - 1];
        const gap = n.t - (last.t + last.d);
        const dist = Math.abs(n.midi - last.midi);
        if (gap <= 2.0 && gap >= -1.0 && dist < bd) { bd = dist; bi = ti; }
      });
      if (bi >= 0) groups[bi].push(n);
      else groups.push([n]);
    }
    const tracks = groups.filter(g => g.length >= 2).sort((a, b) => b.length - a.length).slice(0, 2);
    if (!tracks.length) continue;
    // 用稳健分位（5%–95%）把主体音域铺满轨道；离群音不参与定范围，
    // 但绘制时会 y-clamp 在轨内，所以不会串到相邻乐手。
    const midis: number[] = [];
    for (const tr of tracks) for (const n of tr) midis.push(n.midi);
    midis.sort((a, b) => a - b);
    const pick = (p: number) => midis[Math.min(midis.length - 1, Math.max(0, Math.round((midis.length - 1) * p)))];
    let lo = pick(0.05);
    let hi = pick(0.95);
    if (hi - lo < 7) {
      const mid = (lo + hi) / 2;
      lo = Math.round(mid - 3.5);
      hi = lo + 7;
    }
    lo = Math.max(0, lo - 1);
    hi = Math.min(127, hi + 1);
    out.set(key, { lo, hi, tracks });
  }
  return out;
}

interface PitchRange { start: number; end: number; lo: number; hi: number }

/** 每个段落一份音域。绘制时按音符自己的时间取，而不是按播放头取。
 *  这样未来音符已经用最终音域画好，播放头过去后不会重算，历史/未来一致。 */
function buildPitchRanges(data: BandAnalysis | null, geom: Map<string, PitchGeom>): Map<string, PitchRange[]> {
  const out = new Map<string, PitchRange[]>();
  if (!data) return out;
  const sections = data.sections.length
    ? data.sections
    : [{ start: 0, dur: Math.max(1, data.duration), label: '' }];
  for (const [key, g] of geom) {
    const tr = g.tracks[0] || [];
    const list: PitchRange[] = [];
    for (const sec of sections) {
      const vals: number[] = [];
      for (const n of tr) {
        if (n.t >= sec.start && n.t < sec.start + sec.dur) vals.push(n.midi);
      }
      let lo = g.lo;
      let hi = g.hi;
      if (vals.length >= 3) {
        vals.sort((a, b) => a - b);
        const q = (p: number) => vals[Math.min(vals.length - 1, Math.max(0, Math.round((vals.length - 1) * p)))];
        lo = q(0.10) - 1;
        hi = q(0.90) + 1;
        if (hi - lo < 7) {
          const mid = (lo + hi) / 2;
          lo = Math.round(mid - 3.5);
          hi = lo + 7;
        }
      }
      list.push({ start: sec.start, end: sec.start + sec.dur, lo, hi });
    }
    out.set(key, list);
  }
  return out;
}

function rangeAtTime(list: PitchRange[] | undefined, t: number, fallback: PitchGeom): PitchRange {
  if (!list || !list.length) return { start: 0, end: 0, lo: fallback.lo, hi: fallback.hi };
  let idx = 0;
  for (let i = 0; i < list.length; i++) {
    if (t >= list[i].start) idx = i;
    else break;
  }
  const r = list[idx];
  const prev = idx > 0 ? list[idx - 1] : null;
  // 段边界在「音符时间」上平滑 1.2 秒：新段从右端逐渐进来，
  // 不会在边界处出现一刀切的台阶；因为只看音符时间，播放头不会改写它。
  const BLEND = 1.2;
  if (prev && t < r.start + BLEND) {
    const a = Math.max(0, Math.min(1, (t - r.start) / BLEND));
    const k = a * a * (3 - 2 * a);
    return {
      start: r.start, end: r.end,
      lo: prev.lo + (r.lo - prev.lo) * k,
      hi: prev.hi + (r.hi - prev.hi) * k,
    };
  }
  return r;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number,
                   w: number, h: number, r: number): void {
  const rr = Math.min(r, h / 2, w / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// ── 原创植物乐手 ─────────────────────────────────────────────────

function drawLeaf(ctx: CanvasRenderingContext2D, x: number, y: number,
                  len: number, rot: number, fill: string, vein: string): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(len * 0.35, -len * 0.48, len * 0.85, -len * 0.38, len, 0);
  ctx.bezierCurveTo(len * 0.72, len * 0.36, len * 0.3, len * 0.28, 0, 0);
  ctx.fill();
  ctx.strokeStyle = vein;
  ctx.lineWidth = Math.max(0.8, len * 0.045);
  ctx.beginPath();
  ctx.moveTo(len * 0.12, 0);
  ctx.quadraticCurveTo(len * 0.45, -len * 0.07, len * 0.82, 0);
  ctx.stroke();
  ctx.restore();
}

function drawSparkle(ctx: CanvasRenderingContext2D, x: number, y: number,
                     s: number, color: string, alpha: number): void {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const rr = i % 2 === 0 ? s : s * 0.28;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawFace(ctx: CanvasRenderingContext2D, r: number, y: number,
                  blink: number, scale = 1): void {
  const ex = r * 0.19 * scale;
  const erx = r * 0.105 * scale;
  const ery = r * 0.14 * scale * blink;
  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,0.96)';
  for (const s of [-1, 1]) {
    ctx.beginPath();
    ctx.ellipse(s * ex, y, erx, Math.max(1, ery), 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#16231d';
  for (const s of [-1, 1]) {
    ctx.beginPath();
    ctx.ellipse(s * ex + r * 0.018, y + r * 0.015, erx * 0.52, Math.max(1, ery * 0.62), 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  for (const s of [-1, 1]) {
    ctx.beginPath();
    ctx.arc(s * ex - r * 0.03, y - r * 0.035, Math.max(0.8, r * 0.028), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = 'rgba(251,113,133,0.28)';
  for (const s of [-1, 1]) {
    ctx.beginPath();
    ctx.ellipse(s * r * 0.34 * scale, y + r * 0.14, r * 0.11 * scale, r * 0.07 * scale, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = 'rgba(40,30,24,0.55)';
  ctx.lineWidth = Math.max(1, r * 0.045);
  ctx.beginPath();
  ctx.arc(0, y + r * 0.13, r * 0.12 * scale, 0.18 * Math.PI, 0.82 * Math.PI);
  ctx.stroke();
  ctx.restore();
}

function drawPlant(ctx: CanvasRenderingContext2D, kind: string,
                   x: number, y: number, r: number, t: number, lv: number,
                   variant = ''): void {
  const sway = Math.sin(t * 1.35 + r * 0.7);
  const bob = Math.sin(t * 2.4 + r * 0.35);
  ctx.save();
  ctx.translate(x, y + bob * r * 0.045 * (0.3 + lv));
  ctx.rotate(sway * 0.045 * (0.35 + lv));
  ctx.scale(1 + lv * 0.07, 1 + lv * 0.07);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 氛围光：音量越大越亮
  if (lv > 0.03) {
    const g = ctx.createRadialGradient(0, 0, r * 0.2, 0, 0, r * 1.65);
    g.addColorStop(0, `rgba(190,255,220,${0.10 + lv * 0.10})`);
    g.addColorStop(1, 'rgba(190,255,220,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.65, 0, Math.PI * 2);
    ctx.fill();
  }
  // 脚底阴影
  ctx.fillStyle = 'rgba(0,0,0,0.26)';
  ctx.beginPath();
  ctx.ellipse(0, r * 0.96, r * 0.72, r * 0.15, 0, 0, Math.PI * 2);
  ctx.fill();

  const blink = Math.sin(t * 1.7 + r * 0.6) > 0.965 ? 0.12 : 1;

  if (kind === 'sunflower') {
    const isVocal = variant === 'vocals';
    // 花茎
    ctx.strokeStyle = '#2f8a52';
    ctx.lineWidth = Math.max(2, r * 0.15);
    ctx.beginPath();
    ctx.moveTo(0, r * 0.9);
    ctx.quadraticCurveTo(r * 0.08, r * 0.45, 0, r * 0.18);
    ctx.stroke();
    drawLeaf(ctx, -r * 0.02, r * 0.58, r * 0.55, Math.PI + 0.35, '#3fa763', '#86efac');
    drawLeaf(ctx, r * 0.02, r * 0.5, r * 0.5, -0.25, '#4bb873', '#a7f3d0');
    // 两层花瓣
    const spin = Math.sin(t * 0.7 + r) * 0.06;
    for (let layer = 0; layer < 2; layer++) {
      const n = layer === 0 ? 12 : 10;
      const rad = layer === 0 ? r * 0.66 : r * 0.5;
      const pw = layer === 0 ? r * 0.25 : r * 0.2;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + spin + layer * 0.2;
        ctx.save();
        ctx.rotate(a);
        ctx.fillStyle = layer === 0
          ? (isVocal ? '#f59e0b' : '#fb923c')
          : (isVocal ? '#fde047' : '#fed7aa');
        ctx.strokeStyle = layer === 0
          ? (isVocal ? 'rgba(180,83,9,0.55)' : 'rgba(154,52,18,0.5)')
          : (isVocal ? 'rgba(202,138,4,0.45)' : 'rgba(234,88,12,0.4)');
        ctx.lineWidth = Math.max(0.6, r * 0.025);
        ctx.beginPath();
        ctx.ellipse(rad, 0, pw, r * 0.16, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }
    // 花盘
    const cg = ctx.createRadialGradient(-r * 0.12, -r * 0.12, r * 0.05, 0, 0, r * 0.48);
    cg.addColorStop(0, '#b45309');
    cg.addColorStop(0.65, '#78350f');
    cg.addColorStop(1, '#431407');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.46, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(253,224,71,0.45)';
    ctx.lineWidth = Math.max(1, r * 0.045);
    ctx.stroke();
    // 花盘纹路
    ctx.fillStyle = 'rgba(253,230,138,0.38)';
    for (let i = 0; i < 10; i++) {
      const a = i * 2.4;
      const rr = r * (0.16 + (i % 3) * 0.09);
      ctx.beginPath();
      ctx.arc(Math.cos(a) * rr, Math.sin(a) * rr, Math.max(0.8, r * 0.025), 0, Math.PI * 2);
      ctx.fill();
    }
    drawFace(ctx, r, 0, blink, 0.88);
    if (isVocal) {
      // 主唱：歌手光环 + 小音符
      ctx.strokeStyle = `rgba(254,249,195,${0.45 + lv * 0.35})`;
      ctx.lineWidth = Math.max(1, r * 0.055);
      ctx.beginPath();
      ctx.ellipse(0, -r * 1.06, r * 0.42, r * 0.12, 0, 0, Math.PI * 2);
      ctx.stroke();
      const ny = -r * 1.2 + Math.sin(t * 2.4 + r) * r * 0.05;
      ctx.fillStyle = 'rgba(254,240,138,0.92)';
      ctx.beginPath();
      ctx.ellipse(r * 0.72, ny, r * 0.13, r * 0.09, -0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillRect(r * 0.82, ny - r * 0.34, r * 0.055, r * 0.34);
      ctx.beginPath();
      ctx.moveTo(r * 0.875, ny - r * 0.34);
      ctx.quadraticCurveTo(r * 1.12, ny - r * 0.28, r * 1.02, ny - r * 0.02);
      ctx.quadraticCurveTo(r * 0.96, ny - r * 0.16, r * 0.875, ny - r * 0.2);
      ctx.closePath();
      ctx.fill();
    } else {
      // 暖垫师：柔光垫圈
      ctx.strokeStyle = `rgba(253,186,116,${0.25 + lv * 0.28})`;
      ctx.lineWidth = Math.max(1, r * 0.05);
      for (let k = 0; k < 2; k++) {
        ctx.beginPath();
        ctx.ellipse(0, r * 0.92, r * (0.7 + k * 0.2), r * (0.16 + k * 0.04), 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    if (lv > 0.35) drawSparkle(ctx, r * 0.8, -r * 0.8, r * 0.16, '#fef9c3', 0.3 + lv * 0.5);
  } else if (kind === 'bell') {
    // 花茎
    ctx.strokeStyle = '#2e8b57';
    ctx.lineWidth = Math.max(2, r * 0.13);
    ctx.beginPath();
    ctx.moveTo(0, r * 0.87);
    ctx.quadraticCurveTo(r * 0.16, r * 0.35, 0, -r * 0.18);
    ctx.stroke();
    drawLeaf(ctx, 0, r * 0.56, r * 0.52, -0.3, '#47a86b', '#a7f3d0');
    drawLeaf(ctx, 0, r * 0.46, r * 0.44, Math.PI + 0.25, '#3b9a60', '#86efac');
    // 铃铛本体（钟摆）
    ctx.save();
    ctx.translate(0, -r * 0.18);
    ctx.rotate(Math.sin(t * 2.6 + r) * 0.18 * (0.35 + lv));
    const bg = ctx.createLinearGradient(-r * 0.5, -r * 0.7, r * 0.5, r * 0.2);
    bg.addColorStop(0, '#fbcfe8');
    bg.addColorStop(0.55, '#f472b6');
    bg.addColorStop(1, '#be185d');
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.moveTo(-r * 0.15, -r * 0.85);
    ctx.quadraticCurveTo(-r * 0.72, -r * 0.72, -r * 0.62, -r * 0.05);
    ctx.quadraticCurveTo(-r * 0.58, r * 0.28, -r * 0.3, r * 0.34);
    ctx.lineTo(r * 0.3, r * 0.34);
    ctx.quadraticCurveTo(r * 0.58, r * 0.28, r * 0.62, -r * 0.05);
    ctx.quadraticCurveTo(r * 0.72, -r * 0.72, r * 0.15, -r * 0.85);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(131,24,67,0.55)';
    ctx.lineWidth = Math.max(1, r * 0.035);
    ctx.stroke();
    // 高光
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.beginPath();
    ctx.ellipse(-r * 0.25, -r * 0.43, r * 0.12, r * 0.3, -0.35, 0, Math.PI * 2);
    ctx.fill();
    // 铃口
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = Math.max(1, r * 0.04);
    ctx.beginPath();
    ctx.ellipse(0, r * 0.34, r * 0.32, r * 0.09, 0, 0, Math.PI * 2);
    ctx.stroke();
    // 铃舌
    ctx.fillStyle = '#fdf2f8';
    ctx.beginPath();
    ctx.arc(0, r * 0.47, r * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f9a8d4';
    ctx.beginPath();
    ctx.arc(-r * 0.04, r * 0.43, r * 0.05, 0, Math.PI * 2);
    ctx.fill();
    drawFace(ctx, r, -r * 0.08, blink, 0.8);
    ctx.restore();
    const sp = 0.45 + 0.55 * Math.abs(Math.sin(t * 2.2 + r));
    drawSparkle(ctx, r * 0.82, -r * 0.72, r * 0.16, '#fef08a', sp * (0.35 + lv * 0.5));
    drawSparkle(ctx, -r * 0.78, r * 0.18, r * 0.11, '#fdf2f8', (1 - sp) * (0.25 + lv * 0.4));
  } else if (kind === 'mushroom') {
    const capLift = -Math.abs(Math.sin(t * 1.7 + r)) * r * 0.06 * (0.4 + lv);
    // 菌柄 + 表情
    const sg = ctx.createLinearGradient(-r * 0.28, 0, r * 0.28, 0);
    sg.addColorStop(0, '#f5e6d3');
    sg.addColorStop(0.55, '#fff7ed');
    sg.addColorStop(1, '#e7d3bd');
    ctx.fillStyle = sg;
    ctx.beginPath();
    ctx.roundRect(-r * 0.26, -r * 0.12, r * 0.52, r * 0.92, r * 0.22);
    ctx.fill();
    ctx.strokeStyle = 'rgba(120,84,60,0.35)';
    ctx.lineWidth = Math.max(1, r * 0.03);
    ctx.stroke();
    drawFace(ctx, r, r * 0.34, blink, 0.78);
    // 菌盖
    ctx.save();
    ctx.translate(0, capLift);
    const cg = ctx.createLinearGradient(0, -r * 0.85, 0, r * 0.05);
    cg.addColorStop(0, '#d8b4fe');
    cg.addColorStop(0.55, '#a855f7');
    cg.addColorStop(1, '#6b21a8');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.moveTo(-r * 0.88, -r * 0.08);
    ctx.quadraticCurveTo(-r * 0.82, -r * 0.8, 0, -r * 0.86);
    ctx.quadraticCurveTo(r * 0.82, -r * 0.8, r * 0.88, -r * 0.08);
    ctx.quadraticCurveTo(0, r * 0.16, -r * 0.88, -r * 0.08);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(76,29,149,0.55)';
    ctx.lineWidth = Math.max(1, r * 0.035);
    ctx.stroke();
    // 菌褶
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.lineWidth = Math.max(0.7, r * 0.025);
    for (let i = -2; i <= 2; i++) {
      ctx.beginPath();
      ctx.moveTo(i * r * 0.14, -r * 0.2);
      ctx.quadraticCurveTo(i * r * 0.2, -r * 0.02, i * r * 0.16, r * 0.03);
      ctx.stroke();
    }
    // 斑点
    ctx.fillStyle = 'rgba(255,255,255,0.78)';
    for (const [dx, dy, rr] of [[-0.42, -0.48, 0.12], [0.2, -0.58, 0.09], [0.48, -0.3, 0.075], [-0.08, -0.34, 0.055]]) {
      ctx.beginPath();
      ctx.ellipse(dx * r, dy * r, rr * r, rr * r * 0.8, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    ctx.beginPath();
    ctx.ellipse(-r * 0.36, -r * 0.55, r * 0.16, r * 0.1, -0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  } else if (kind === 'nut') {
    // 橡果
    ctx.save();
    ctx.translate(0, r * 0.08);
    ctx.rotate(Math.sin(t * 2.1 + r) * 0.09 * (0.35 + lv));
    const bg = ctx.createLinearGradient(-r * 0.55, 0, r * 0.55, 0);
    bg.addColorStop(0, '#d6a06a');
    bg.addColorStop(0.45, '#b5773f');
    bg.addColorStop(1, '#7c4a24');
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.moveTo(-r * 0.55, -r * 0.28);
    ctx.bezierCurveTo(-r * 0.62, r * 0.35, -r * 0.3, r * 0.86, 0, r * 0.92);
    ctx.bezierCurveTo(r * 0.3, r * 0.86, r * 0.62, r * 0.35, r * 0.55, -r * 0.28);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(69,26,3,0.55)';
    ctx.lineWidth = Math.max(1, r * 0.035);
    ctx.stroke();
    // 果帽
    ctx.fillStyle = '#6b3f1d';
    ctx.beginPath();
    ctx.ellipse(0, -r * 0.3, r * 0.66, r * 0.3, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,214,160,0.28)';
    ctx.lineWidth = Math.max(0.7, r * 0.025);
    for (let i = -2; i <= 2; i++) {
      ctx.beginPath();
      ctx.moveTo(i * r * 0.18, -r * 0.55);
      ctx.quadraticCurveTo(i * r * 0.24, -r * 0.32, i * r * 0.18, -r * 0.1);
      ctx.stroke();
    }
    ctx.strokeStyle = '#4b2e16';
    ctx.lineWidth = Math.max(1.5, r * 0.08);
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.56);
    ctx.quadraticCurveTo(r * 0.05, -r * 0.76, r * 0.01, -r * 0.9);
    ctx.stroke();
    drawLeaf(ctx, r * 0.04, -r * 0.78, r * 0.42, -0.55, '#4d9a63', '#a7f3d0');
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.beginPath();
    ctx.ellipse(-r * 0.24, r * 0.15, r * 0.13, r * 0.32, 0.35, 0, Math.PI * 2);
    ctx.fill();
    drawFace(ctx, r, r * 0.28, blink, 0.78);
    ctx.restore();
  } else if (kind === 'cactus') {
    // 花盆
    ctx.fillStyle = '#b45309';
    ctx.beginPath();
    ctx.moveTo(-r * 0.46, r * 0.52);
    ctx.lineTo(r * 0.46, r * 0.52);
    ctx.lineTo(r * 0.35, r * 0.94);
    ctx.quadraticCurveTo(0, r * 1.02, -r * 0.35, r * 0.94);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#d97706';
    ctx.fillRect(-r * 0.53, r * 0.46, r * 1.06, r * 0.16);
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(-r * 0.38, r * 0.62, r * 0.12, r * 0.32);
    // 仙人掌身体
    const cg = ctx.createLinearGradient(-r * 0.4, 0, r * 0.4, 0);
    cg.addColorStop(0, '#4fae6b');
    cg.addColorStop(0.55, '#2f8a52');
    cg.addColorStop(1, '#1f5e38');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.roundRect(-r * 0.34, -r * 0.78, r * 0.68, r * 1.3, r * 0.3);
    ctx.fill();
    ctx.strokeStyle = 'rgba(13,64,37,0.55)';
    ctx.lineWidth = Math.max(1, r * 0.035);
    ctx.stroke();
    // 手臂（随音量摆动）
    const arm = Math.sin(t * 2.3 + r) * r * 0.06 * (0.35 + lv);
    for (const s of [-1, 1]) {
      ctx.save();
      ctx.translate(s * r * 0.28, -r * 0.05);
      ctx.rotate(s * arm * 0.04);
      ctx.fillStyle = '#3b9c5e';
      ctx.beginPath();
      ctx.roundRect(s > 0 ? 0 : -r * 0.48, -r * 0.12, r * 0.48, r * 0.26, r * 0.13);
      ctx.fill();
      ctx.beginPath();
      ctx.roundRect(s > 0 ? r * 0.3 : -r * 0.48, -r * 0.55, r * 0.26, r * 0.55, r * 0.13);
      ctx.fill();
      ctx.restore();
    }
    // 棱线 + 刺
    ctx.strokeStyle = 'rgba(167,243,208,0.3)';
    ctx.lineWidth = Math.max(0.7, r * 0.025);
    for (const dx of [-0.16, 0, 0.16]) {
      ctx.beginPath();
      ctx.moveTo(dx * r, -r * 0.66);
      ctx.lineTo(dx * r, r * 0.46);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(220,252,231,0.55)';
    ctx.lineWidth = Math.max(0.7, r * 0.022);
    for (let i = 0; i < 5; i++) {
      const yy = -r * 0.55 + i * r * 0.22;
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(s * r * 0.34, yy);
        ctx.lineTo(s * r * 0.47, yy - r * 0.05);
        ctx.stroke();
      }
    }
    // 小花
    ctx.fillStyle = '#f472b6';
    const bloom = 0.85 + 0.15 * Math.sin(t * 2 + r);
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2;
      ctx.beginPath();
      ctx.ellipse(Math.cos(a) * r * 0.14, -r * 0.86 + Math.sin(a) * r * 0.1, r * 0.11 * bloom, r * 0.07, a, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#fde047';
    ctx.beginPath();
    ctx.arc(0, -r * 0.86, r * 0.075, 0, Math.PI * 2);
    ctx.fill();
    drawFace(ctx, r, r * 0.02, blink, 0.8);
  } else if (kind === 'sprout') {
    // 茎 + 双叶
    ctx.strokeStyle = '#2f8a52';
    ctx.lineWidth = Math.max(2, r * 0.14);
    ctx.beginPath();
    ctx.moveTo(0, r * 0.84);
    ctx.quadraticCurveTo(r * 0.05, r * 0.42, 0, r * 0.05);
    ctx.stroke();
    const flutter = Math.sin(t * 2.1 + r) * 0.1 * (0.35 + lv);
    drawLeaf(ctx, -r * 0.02, r * 0.2, r * 0.72, Math.PI + 0.45 + flutter, '#3fa763', '#86efac');
    drawLeaf(ctx, r * 0.02, r * 0.2, r * 0.68, -0.4 - flutter, '#4bb873', '#a7f3d0');
    // 小芽头
    const hg = ctx.createRadialGradient(-r * 0.12, -r * 0.2, r * 0.05, 0, 0, r * 0.48);
    hg.addColorStop(0, '#d9f99d');
    hg.addColorStop(0.55, '#86efac');
    hg.addColorStop(1, '#22c55e');
    ctx.fillStyle = hg;
    ctx.beginPath();
    ctx.ellipse(0, -r * 0.1, r * 0.42, r * 0.46, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(22,101,52,0.5)';
    ctx.lineWidth = Math.max(1, r * 0.03);
    ctx.stroke();
    // 顶部小卷芽
    ctx.strokeStyle = '#86efac';
    ctx.lineWidth = Math.max(1.5, r * 0.07);
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.5);
    ctx.quadraticCurveTo(r * 0.18, -r * 0.76, r * 0.02, -r * 0.82);
    ctx.stroke();
    drawFace(ctx, r, -r * 0.1, blink, 0.78);
    if (lv > 0.4) drawSparkle(ctx, r * 0.62, -r * 0.7, r * 0.12, '#ecfccb', 0.3 + lv * 0.4);
  } else if (kind === 'tomb') {
    // 轻微震动
    ctx.translate(Math.sin(t * 23 + r) * r * 0.018 * lv, 0);
    const tg = ctx.createLinearGradient(-r * 0.55, 0, r * 0.55, 0);
    tg.addColorStop(0, '#b8c1cc');
    tg.addColorStop(0.45, '#8b94a3');
    tg.addColorStop(1, '#5b6472');
    ctx.fillStyle = tg;
    ctx.beginPath();
    ctx.moveTo(-r * 0.6, r * 0.88);
    ctx.lineTo(-r * 0.6, -r * 0.12);
    ctx.quadraticCurveTo(-r * 0.52, -r * 0.82, 0, -r * 0.9);
    ctx.quadraticCurveTo(r * 0.52, -r * 0.82, r * 0.6, -r * 0.12);
    ctx.lineTo(r * 0.6, r * 0.88);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(35,44,58,0.6)';
    ctx.lineWidth = Math.max(1, r * 0.04);
    ctx.stroke();
    // 高光边
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = Math.max(1, r * 0.035);
    ctx.beginPath();
    ctx.moveTo(-r * 0.45, r * 0.72);
    ctx.lineTo(-r * 0.45, -r * 0.08);
    ctx.quadraticCurveTo(-r * 0.38, -r * 0.65, 0, -r * 0.74);
    ctx.stroke();
    // 青苔
    ctx.fillStyle = 'rgba(74,222,128,0.35)';
    for (const [dx, dy, rr] of [[-0.28, 0.68, 0.2], [0.2, 0.76, 0.16], [0.42, 0.58, 0.1]]) {
      ctx.beginPath();
      ctx.ellipse(dx * r, dy * r, rr * r, rr * r * 0.45, -0.3, 0, Math.PI * 2);
      ctx.fill();
    }
    // 裂纹
    ctx.strokeStyle = 'rgba(30,41,59,0.55)';
    ctx.lineWidth = Math.max(0.8, r * 0.025);
    ctx.beginPath();
    ctx.moveTo(r * 0.2, -r * 0.5);
    ctx.lineTo(r * 0.12, -r * 0.24);
    ctx.lineTo(r * 0.24, -r * 0.08);
    ctx.stroke();
    // 符文（随音量发光）
    const runeA = 0.35 + lv * 0.55;
    ctx.save();
    ctx.shadowColor = '#7dd3fc';
    ctx.shadowBlur = 6 + lv * 10;
    ctx.strokeStyle = `rgba(186,230,253,${runeA})`;
    ctx.lineWidth = Math.max(1.4, r * 0.07);
    ctx.beginPath();
    ctx.arc(0, -r * 0.06, r * 0.2, Math.PI * 0.15, Math.PI * 0.85);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-r * 0.2, r * 0.18);
    ctx.lineTo(r * 0.2, r * 0.18);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, -r * 0.36, r * 0.07, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    // 小苔花
    ctx.fillStyle = 'rgba(251,191,36,0.75)';
    ctx.beginPath();
    ctx.arc(-r * 0.36, r * 0.62, r * 0.055, 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === 'onion') {
    const beat = 1 + Math.sin(t * 6 + r) * 0.06 * (0.3 + lv);
    ctx.save();
    ctx.scale(beat, 1 / beat);
    // 根须
    ctx.strokeStyle = '#a16207';
    ctx.lineWidth = Math.max(1, r * 0.045);
    for (const dx of [-0.2, 0, 0.2]) {
      ctx.beginPath();
      ctx.moveTo(dx * r, r * 0.82);
      ctx.quadraticCurveTo(dx * r * 1.3, r * 1.02, dx * r * 1.5, r * 1.16);
      ctx.stroke();
    }
    // 球茎
    const og = ctx.createRadialGradient(-r * 0.22, -r * 0.25, r * 0.05, 0, 0, r * 0.75);
    og.addColorStop(0, '#fda4af');
    og.addColorStop(0.45, '#e11d48');
    og.addColorStop(1, '#7f1d1d');
    ctx.fillStyle = og;
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.62);
    ctx.bezierCurveTo(r * 0.65, -r * 0.3, r * 0.78, r * 0.45, 0, r * 0.86);
    ctx.bezierCurveTo(-r * 0.78, r * 0.45, -r * 0.65, -r * 0.3, 0, -r * 0.62);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(76,5,25,0.55)';
    ctx.lineWidth = Math.max(1, r * 0.035);
    ctx.stroke();
    // 层纹
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = Math.max(0.7, r * 0.025);
    for (const k of [-1, 1]) {
      ctx.beginPath();
      ctx.quadraticCurveTo(k * r * 0.3, r * 0.12, k * r * 0.16, r * 0.72);
      ctx.stroke();
    }
    // 绿芽
    ctx.fillStyle = '#4ade80';
    ctx.beginPath();
    ctx.ellipse(-r * 0.12, -r * 0.72, r * 0.1, r * 0.26, -0.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(r * 0.14, -r * 0.7, r * 0.09, r * 0.24, 0.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.26)';
    ctx.beginPath();
    ctx.ellipse(-r * 0.26, -r * 0.16, r * 0.13, r * 0.3, 0.4, 0, Math.PI * 2);
    ctx.fill();
    drawFace(ctx, r, r * 0.16, blink, 0.78);
    ctx.restore();
    // 心跳波
    if (lv > 0.2) {
      const rr = r * (0.9 + 0.5 * ((t * 1.7) % 1));
      ctx.strokeStyle = `rgba(251,113,133,${0.35 * (1 - ((t * 1.7) % 1))})`;
      ctx.lineWidth = Math.max(1, r * 0.04);
      ctx.beginPath();
      ctx.arc(0, r * 0.12, rr, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else {
    // 兜底：通用小精灵
    const g = ctx.createRadialGradient(-r * 0.2, -r * 0.2, r * 0.05, 0, 0, r * 0.7);
    g.addColorStop(0, '#fef3c7');
    g.addColorStop(1, '#f59e0b');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(0, 0, r * 0.68, r * 0.78, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(120,53,15,0.5)';
    ctx.lineWidth = Math.max(1, r * 0.035);
    ctx.stroke();
    ctx.fillStyle = '#4d7c0f';
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.72);
    ctx.quadraticCurveTo(r * 0.22, -r * 1.06, 0, -r * 1.12);
    ctx.quadraticCurveTo(-r * 0.22, -r * 1.06, 0, -r * 0.72);
    ctx.fill();
    drawFace(ctx, r, 0, blink, 0.85);
  }

  // 高频闪烁星点：所有乐手共享的“在演奏”反馈
  if (lv > 0.55) {
    const tw = 0.5 + 0.5 * Math.sin(t * 3.4 + r);
    drawSparkle(ctx, -r * 0.78, -r * 0.76, r * 0.13, '#ffffff', (lv - 0.5) * 0.9 * tw);
  }
  ctx.restore();
}

// ── 页面 ─────────────────────────────────────────────────────────

const TABS = [
  { key: 'basic' as const, label: '基础班', hint: '无需分离 · 频段 + 人声' },
  { key: 'advanced' as const, label: '进阶班', hint: '4 轨分离 · 逐音符 + 鼓件' },
];

export function BandPage() {
  const { state, audioRef } = usePlayer();
  const idle = useIdle();
  const song = state.currentSong;
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [mode, setMode] = useState<'basic' | 'advanced'>('basic');
  // 记录「哪首歌」的四轨状态：换歌瞬间不能沿用上一首的 mode
  const [stemInfo, setStemInfo] = useState<{ id: string; mode: '2' | '4' } | null>(null);
  const [data, setData] = useState<BandAnalysis | null>(null);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState('');
  const [err, setErr] = useState('');
  const [retryKey, setRetryKey] = useState(0);
  const [loadingSec, setLoadingSec] = useState(0);
  const [now, setNow] = useState(0);
  const lineBarRef = useRef<HTMLDivElement | null>(null);
  const [ambient, setAmbient] = useState(() => localStorage.getItem('haizhe-band-ambient') !== '0');
  const [stemUsage, setStemUsage] = useState<{ n: number; mb: number } | null>(null);
  const nextSong = useMemo(() => {
    const id = state.nextUpId;
    if (!id) return null;
    return state.allSongs.find(s => s.id === id) || state.playlist.find(s => s.id === id) || null;
  }, [state.nextUpId, state.allSongs, state.playlist]);

  // 每首歌一个色相：优先取封面主色（同源可采样），没有封面再按 id 哈希
  const hashHue = useMemo(() => {
    if (!song) return 196;
    let h = 0;
    for (let i = 0; i < song.id.length; i++) h = (h * 31 + song.id.charCodeAt(i)) % 360;
    return h;
  }, [song?.id]);
  const [coverHue, setCoverHue] = useState<number | null>(null);

  useEffect(() => {
    setCoverHue(null);
    if (!song?.has_cover) return;
    let alive = true;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (!alive) return;
      try {
        const c = document.createElement('canvas');
        c.width = 8;
        c.height = 8;
        const x = c.getContext('2d');
        if (!x) return;
        x.drawImage(img, 0, 0, 8, 8);
        const d = x.getImageData(0, 0, 8, 8).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 128) continue;
          r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
        }
        if (!n) return;
        r /= n * 255; g /= n * 255; b /= n * 255;
        const mx = Math.max(r, g, b);
        const mn = Math.min(r, g, b);
        const l = (mx + mn) / 2;
        const delta = mx - mn;
        if (delta < 0.08) return;              // 灰度封面不拿来染色
        const sat = delta / (1 - Math.abs(2 * l - 1));
        if (sat < 0.12) return;
        let h = 0;
        if (mx === r) h = ((g - b) / delta) % 6;
        else if (mx === g) h = (b - r) / delta + 2;
        else h = (r - g) / delta + 4;
        setCoverHue(Math.round(((h * 60) + 360) % 360));
      } catch { /* 跨域/解码失败就用哈希色 */ }
    };
    img.src = api.coverUrl(song.id, 200);
    return () => { alive = false; };
  }, [song?.id, song?.has_cover]);

  const hue = coverHue ?? hashHue;
  const pitchGeom = useMemo(() => buildPitchGeom(data), [data]);
  const pitchRanges = useMemo(() => buildPitchRanges(data, pitchGeom), [data, pitchGeom]);
  const amb1 = `hsl(${hue} 72% 58%)`;
  const amb2 = `hsl(${(hue + 88) % 360} 66% 52%)`;

  // 预取下一首：分析结果很小（约 200KB），两种班都提前算。
  // 但进阶班只在「四轨已经分离好」时预分析；绝不自动分离四轨——
  // 需要确认的只有分离这一步，不是分析。
  useEffect(() => {
    const playing = !!audioRef.current && !audioRef.current.paused;
    if (!data || !nextSong || !playing) return;
    if (!song || nextSong.id === song.id) return;
    const timer = window.setTimeout(() => {
      if (mode === 'basic') {
        void loadAnalysis(nextSong.id, 'basic').catch(() => {});
        return;
      }
      void api.getStems(nextSong.id)
        .then(st => {
          if (st.status === 'ready' && st.mode === '4') {
            return loadAnalysis(nextSong.id, 'advanced');
          }
          return null;
        })
        .catch(() => {});
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [mode, data, nextSong?.id, song?.id]);

  // 当前歌是否有 4 轨缓存（决定进阶班能不能进）
  useEffect(() => {
    if (!song) { setStemInfo(null); return; }
    setStemInfo(null);                      // 换歌先清空，避免拿上一首的 4 轨去拉新歌
    let alive = true;
    api.getStems(song.id)
      .then(s => {
        if (alive && s.status === 'ready') setStemInfo({ id: song.id, mode: (s.mode || '2') as '2' | '4' });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [song?.id]);

  const fourReady = !!song && stemInfo?.id === song.id && stemInfo.mode === '4';

  const refreshStemInfo = useCallback(() => {
    const s = song;
    if (!s) return;
    api.getStems(s.id).then(st => {
      if (st.status === 'ready') {
        const nextMode = (st.mode || '2') as '2' | '4';
        setStemInfo(prev => (prev && prev.id === s.id && prev.mode === nextMode
          ? prev : { id: s.id, mode: nextMode }));
      }
    }).catch(() => {});
  }, [song?.id]);

  // 进阶班等待四轨时自动重检：分离完成后不用切歌/重启
  useEffect(() => {
    if (mode !== 'advanced' || fourReady || !song) return;
    let n = 0;
    const timer = window.setInterval(() => {
      n += 1;
      refreshStemInfo();
      if (n >= 15) window.clearInterval(timer);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [mode, fourReady, song?.id, refreshStemInfo]);

  // 进阶班占用：四轨 MP3 约 20MB/首，让用户有数
  useEffect(() => {
    if (!song) return;
    let alive = true;
    api.listStems()
      .then(d => {
        if (!alive) return;
        setStemUsage({
          n: d.items.length,
          mb: Math.round(d.items.reduce((a, b) => a + (b.size_mb || 0), 0)),
        });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [song?.id, stemInfo]);

  // 载入当前班的数据
  useEffect(() => {
    if (!song) { setData(null); setErr(''); return; }
    if (mode === 'advanced' && !fourReady) { setData(null); return; }
    // 进阶班不能用快捷命中：四轨可能重分离，交给 loadAnalysis 校验指纹
    const hit = cachedAnalysis(song.id, mode);
    if (hit && mode !== 'advanced') { setData(hit); setErr(''); return; }
    let alive = true;
    setData(null); setErr(''); setProgress(0); setStage('准备中');
    const run = async (attempt = 0): Promise<void> => {
      try {
        const d = await loadAnalysis(song.id, mode, (p, st) => {
          if (alive) { setProgress(p); setStage(st); }
        });
        if (alive) setData(d);
      } catch (e) {
        if (!alive) return;
        // 预取失败时，当前请求可能挂到同一个 rejected promise 上；
        // 等 pending 清掉后重试一次，避免一次网络抖动就显示“分析失败”。
        if (attempt < 1) {
          await new Promise(r => window.setTimeout(r, 350));
          if (alive) return run(attempt + 1);
          return;
        }
        setErr(String((e as Error).message || e));
      }
    };
    void run();
    return () => { alive = false; };
  }, [song?.id, mode, fourReady, retryKey]);

  // 加载计时：给“首次分析”一个明确的等待反馈
  useEffect(() => {
    if (!song || data || err) { setLoadingSec(0); return; }
    setLoadingSec(0);
    const timer = window.setInterval(() => setLoadingSec(s => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [song?.id, mode, fourReady, data, err, retryKey]);

  // 画布
  useEffect(() => {
    const cv = canvasRef.current;
    const wrap = wrapRef.current;
    if (!cv || !wrap) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    let W = 0;
    let H = 0;
    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      W = wrap.clientWidth;
      H = wrap.clientHeight;
      cv.width = Math.max(1, Math.round(W * dpr));
      cv.height = Math.max(1, Math.round(H * dpr));
      cv.style.width = `${W}px`;
      cv.style.height = `${H}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const lanes = data?.lanes ?? BAND_LANES;
    const levels = new Float32Array(lanes.length);
    let raf = 0;
    let lastDom = 0;
    const stars = Array.from({ length: 72 }, (_, i) => ({
      x: ((i * 97) % 100) / 100,
      y: ((i * 53) % 100) / 100,
      r: 0.6 + ((i * 7) % 10) / 14,
    }));

    const draw = () => {
      raf = idle ? 0 : requestAnimationFrame(draw);
      if (W < 40 || H < 40) return;

      const audio = audioRef.current;
      const t = audio?.currentTime ?? 0;
      const playing = !!audio && !audio.paused;

      const pad = 16;
      const labelW = Math.min(252, W * 0.26);
      const x0 = pad + labelW;
      const x1 = W - pad;
      const axisStrip = 30;                       // 顶部：段落条 + 时间刻度
      const availH = H - pad * 2 - axisStrip;
      const totalW = lanes.reduce((n, l) => n + (l.weight || 1), 0);
      const tops: number[] = [];
      let acc = pad + axisStrip;
      for (const l of lanes) {
        tops.push(acc);
        acc += availH * (l.weight || 1) / totalW;
      }
      const laneH = (i: number) => availH * (lanes[i].weight || 1) / totalW;
      const axisTop = pad + axisStrip;
      const axisBot = H - pad;
      const scale = (x1 - x0) / WINDOW_SEC;
      const t0 = t - WINDOW_SEC * PLAYHEAD;
      const pulse = data ? rmsAt(data, t) : 0;

      // 全曲连续进度：每帧直接改 DOM，不经过 200ms 的 state。
      // 之前按「单句」算，每句结束都从 100% 跳回 0，看起来像抽搐；
      // 现在只往后走，当前句的区间用淡色段标出来。
      if (lineBarRef.current) {
        const dur = data?.duration || audio?.duration || 0;
        const pct = dur > 0 ? Math.max(0, Math.min(1, t / dur)) : 0;
        lineBarRef.current.style.width = `${pct * 100}%`;
      }

      // ── 背景 ──
      const sky = ctx.createLinearGradient(0, 0, 0, H * 0.5);
      if (ambient) {
        sky.addColorStop(0, `hsl(${hue} 38% 8%)`);
        sky.addColorStop(1, `hsl(${(hue + 55) % 360} 30% 9%)`);
      } else {
        sky.addColorStop(0, '#050d1a');
        sky.addColorStop(1, '#0b2018');
      }
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, W, H);

      ctx.save();
      for (const s of stars) {
        const tw = 0.25 + 0.55 * Math.abs(Math.sin(t * 0.9 + s.x * 12));
        ctx.fillStyle = `rgba(220,235,255,${tw * 0.7})`;
        ctx.beginPath();
        ctx.arc(s.x * W, s.y * H * 0.3, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      // 漂浮尘点：轻量氛围，不抢数据
      if (ambient) {
        for (let i = 0; i < 16; i++) {
          const dotX = ((i * 131 + t * 6) % (W + 60)) - 30;
          const dotY = H - ((i * 97 + t * 10) % (H + 80));
          ctx.fillStyle = `rgba(220,245,235,${0.035 + pulse * 0.09})`;
          ctx.beginPath();
          ctx.arc(dotX, dotY, 1 + (i % 3) * 0.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      const mx = W - 78;
      const my = axisTop + 34;
      const glow = ctx.createRadialGradient(mx, my, 4, mx, my, 52);
      glow.addColorStop(0, `rgba(255,244,200,${0.16 + pulse * 0.08})`);
      glow.addColorStop(1, 'rgba(255,244,200,0)');
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(mx, my, 52, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fdf6cf';
      ctx.beginPath(); ctx.arc(mx, my, 14, 0, Math.PI * 2); ctx.fill();
      ctx.restore();

      // 草坪：至少从第一条轨的顶部开始。
      // 之前固定 H*0.16，主唱轨跨在草坪上沿，上半段露出天空色，看起来像背景缺失。
      const lawnTop = tops.length ? Math.min(H * 0.16, tops[0]) : H * 0.16;
      const lawn = ctx.createLinearGradient(0, lawnTop, 0, H);
      lawn.addColorStop(0, '#0d2a1e');
      lawn.addColorStop(1, '#07170f');
      ctx.fillStyle = lawn;
      ctx.fillRect(0, lawnTop, W, H - lawnTop);
      ctx.fillStyle = 'rgba(255,255,255,0.028)';
      for (let i = 0; i < 26; i++) {
        if (i % 2 === 0) ctx.fillRect(0, lawnTop + i * ((H - lawnTop) / 26), W, (H - lawnTop) / 26);
      }
      ctx.fillStyle = 'rgba(120,132,150,0.2)';
      for (const [gx, gy, gr] of [[W - 54, H - 42, 17], [W - 96, H - 32, 11]]) {
        ctx.beginPath();
        ctx.moveTo(gx - gr, gy + gr * 1.4);
        ctx.lineTo(gx - gr, gy - gr * 0.2);
        ctx.quadraticCurveTo(gx, gy - gr * 1.5, gx + gr, gy - gr * 0.2);
        ctx.lineTo(gx + gr, gy + gr * 1.4);
        ctx.closePath();
        ctx.fill();
      }

      // ── 段落条（全曲概览 + 当前位置）──
      if (data) {
        const total = Math.max(1, data.duration);
        const barY = pad + 1;
        const barH = 9;
        for (const s of data.sections) {
          const sx = x0 + (s.start / total) * (x1 - x0);
          const sw = Math.max(2, (s.dur / total) * (x1 - x0) - 1);
          const cur = t >= s.start && t < s.start + s.dur;
          ctx.fillStyle = cur ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.16)';
          roundRect(ctx, sx, barY, sw, barH, 2);
          ctx.fill();
          if (sw > 22) {
            ctx.fillStyle = cur ? 'rgba(6,20,14,0.85)' : 'rgba(230,240,235,0.5)';
            ctx.font = '8px ui-sans-serif, system-ui';
            ctx.fillText(s.label.replace('段 ', ''), sx + 3, barY + 7);
          }
        }
        const px = x0 + (Math.min(t, total) / total) * (x1 - x0);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(px - 1, barY - 1, 2, barH + 2);
      }

      // ── 时间网格 ──
      const gridStart = Math.ceil(t0);
      for (let s = gridStart; s <= t0 + WINDOW_SEC; s++) {
        const x = x0 + (s - t0) * scale;
        ctx.strokeStyle = s % 5 === 0 ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.045)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, axisTop);
        ctx.lineTo(x, axisBot);
        ctx.stroke();
        if (s % 5 === 0) {
          ctx.fillStyle = 'rgba(210,230,220,0.4)';
          ctx.font = '9.5px ui-sans-serif, system-ui';
          ctx.fillText(fmt(s), x + 3, pad + 22);
        }
      }

      // 段落边界（画面内）
      if (data) {
        for (const s of data.sections) {
          const x = x0 + (s.start - t0) * scale;
          if (x < x0 - 1 || x > x1) continue;
          ctx.save();
          ctx.setLineDash([4, 5]);
          ctx.strokeStyle = 'rgba(255,255,255,0.22)';
          ctx.beginPath(); ctx.moveTo(x, axisTop); ctx.lineTo(x, axisBot); ctx.stroke();
          ctx.restore();
          ctx.fillStyle = 'rgba(255,255,255,0.4)';
          ctx.font = '9px ui-sans-serif, system-ui';
          ctx.fillText(s.label, x + 4, axisTop + 9);
        }
      }

      for (let l = 0; l <= lanes.length; l++) {
        const y = l < lanes.length ? tops[l] : axisBot;
        ctx.strokeStyle = 'rgba(255,255,255,0.055)';
        ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
      }

      // ── 轨道 ──
      lanes.forEach((lane, i) => {
        const top = tops[i];
        const h = laneH(i);
        const cy = top + h / 2;
        const target = data ? levelAt(data, i, t) : 0;
        levels[i] += (target - levels[i]) * 0.25;
        const lv = levels[i];
        const isNotes = lane.kind === 'notes' && (data?.notes[lane.key] || []).length > 0;
        const isHits = lane.kind === 'hits';
        const big = h > 100;

        if (i % 2 === 0) {
          ctx.fillStyle = 'rgba(255,255,255,0.012)';
          ctx.fillRect(x0, top, x1 - x0, h);
        }

        // 左侧底板 + 色条 + 头像
        ctx.fillStyle = `rgba(8,22,17,${0.55 + lv * 0.18})`;
        ctx.fillRect(pad, top + 1, labelW - 6, h - 2);
        ctx.fillStyle = `${lane.color}${Math.round(120 + lv * 120).toString(16).padStart(2, '0')}`;
        roundRect(ctx, pad + 3, cy - Math.min(h * 0.22, 30), 3, Math.min(h * 0.44, 60), 1.5);
        ctx.fill();

        const avatarR = Math.max(16, Math.min(26, h * 0.16));
        const avatarX = pad + 10 + avatarR + 8;
        ctx.fillStyle = `${lane.color}1a`;
        ctx.beginPath(); ctx.arc(avatarX, cy, avatarR + 5, 0, Math.PI * 2); ctx.fill();
        drawPlant(ctx, lane.plant, avatarX, cy, avatarR, t, lv, lane.key);

        const textX = avatarX + avatarR + 10;
        ctx.save();
        ctx.beginPath();
        ctx.rect(pad, top, labelW - 8, h);
        ctx.clip();
        ctx.textBaseline = 'middle';
        ctx.fillStyle = `rgba(233,244,238,${0.74 + lv * 0.26})`;
        ctx.font = `600 ${big ? 14 : 12.5}px ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei"`;
        ctx.fillText(lane.label, textX, cy - 7);
        ctx.fillStyle = 'rgba(200,220,212,0.42)';
        ctx.font = `${big ? 10.5 : 9.5}px ui-sans-serif, system-ui`;
        ctx.fillText(lane.range, textX, cy + 8);
        ctx.restore();

        // 每轨独立裁剪：块、辉光、打击点都不允许画到相邻乐手的区域
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, top, x1 - x0, h);
        ctx.clip();

        if (isNotes) {
          const ns = data!.notes[lane.key] || [];
          let lo = 127;
          let hi = 0;
          for (const n of ns) { if (n.midi < lo) lo = n.midi; if (n.midi > hi) hi = n.midi; }
          lo -= 1; hi += 1;
          // 音域至少 7 个半音，并整体在轨内居中。
          // 之前 min 3px 会让宽音域的累计高度超过轨道，高音块被裁到轨外，
          // 看起来就像「主唱整体偏上」。
          if (hi - lo < 7) {
            const mid = (lo + hi) / 2;
            lo = Math.floor(mid - 3.5);
            hi = Math.ceil(mid + 3.5);
          }
          const range = Math.max(7, hi - lo);
          const nh = Math.min(6, Math.max(1.5, (h - 16) / (range + 1)));
          const used = (range + 1) * nh;
          const innerTop = top + (h - used) / 2;
          const yOf = (m: number) => innerTop + (hi - m) * nh;
          // 八度参考线：让「音高」有刻度感，而不是一坨横条
          ctx.strokeStyle = 'rgba(255,255,255,0.07)';
          ctx.lineWidth = 1;
          for (let m = Math.ceil(lo / 12) * 12; m <= hi; m += 12) {
            const gy = yOf(m);
            ctx.beginPath(); ctx.moveTo(x0, gy); ctx.lineTo(x1, gy); ctx.stroke();
          }
          for (const n of ns) {
            if (n.t + n.d < t0 || n.t > t0 + WINDOW_SEC) continue;
            const nx = x0 + (n.t - t0) * scale;
            const nw = Math.max(3.5, n.d * scale - 0.6);
            const blockH = Math.max(2, nh - 0.8);
            const ny = Math.max(top + 2, Math.min(top + h - 2 - blockH, yOf(n.midi)));
            const hot = t >= n.t && t <= n.t + n.d;
            ctx.save();
            if (hot) { ctx.shadowColor = lane.color; ctx.shadowBlur = 10; }
            ctx.fillStyle = hot ? lane.color : `${lane.color}c8`;
            roundRect(ctx, nx, ny, nw, blockH, 1.5);
            ctx.fill();
            // 用户要求：方块外面有外边框线，人声用亮白区分
            ctx.lineWidth = lane.key === 'vocals' ? 2 : 1;
            ctx.strokeStyle = lane.key === 'vocals'
              ? 'rgba(255,255,255,0.85)'
              : `${lane.color}`;
            ctx.stroke();
            ctx.restore();
          }
        } else if (isHits) {
          const bl = data?.blocks[i] || [];
          const baseY = top + h - 8;
          const maxH = h * 0.55;
          ctx.strokeStyle = 'rgba(255,255,255,0.10)';
          ctx.beginPath(); ctx.moveTo(x0, baseY); ctx.lineTo(x1, baseY); ctx.stroke();
          for (const b of bl) {
            if (b.start + b.dur < t0 || b.start > t0 + WINDOW_SEC) continue;
            const hx = x0 + (b.start - t0) * scale;
            const hh = Math.max(4, maxH * (0.35 + b.level * 0.65));
            const hot = t >= b.start && t <= b.start + Math.max(0.12, b.dur);
            ctx.save();
            if (hot) { ctx.shadowColor = lane.color; ctx.shadowBlur = 8; }
            ctx.fillStyle = hot ? lane.color : `${lane.color}b0`;
            roundRect(ctx, hx, baseY - hh, 3.2, hh, 1.6);
            ctx.fill();
            ctx.restore();
          }
        } else {
          // 频段轨：只画等高的音符块（不再画横线/底线）
          // 为什么不用线：线暗示了连续的音高细节，而峰值估计撑不起这个精度。
          // b1/b2 是超低频：峰值容易锁到泛音，音高轨迹不可靠，
          // 固定用活动点阵，避免「窗口内有音高就画块、没有就退回点阵」的突变。
          const dotsOnly = lane.key === 'b1';      // 底鼓：瞬态点阵
          const barsOnly = lane.key === 'b2';      // 地基匠/bass：能量片段
          const geom = pitchGeom.get(lane.key);
          if (geom && !dotsOnly && !barsOnly) {
            const inner = h - 16;
            const ptop = top + 8;
            const inWin = (n: NoteEvent) => n.t + n.d >= t0 && n.t <= t0 + WINDOW_SEC;

            // 只画主轨迹：同一首歌内不切换音高轨迹。
            // 两条轨迹（基频/泛音）交替出现会让同一段未来内容在播放后变成另一种形状；
            // 自适应音域只做整体压扁/拉伸，不改变音高顺序。
            geom.tracks.slice(0, 1).forEach((tr, ti) => {
              const primary = ti === 0;
              for (let k = 0; k < tr.length; k++) {
                const n = tr[k];
                if (!inWin(n)) continue;
                const nx = x0 + (n.t - t0) * scale;
                const next = tr[k + 1];
                const maxW = next ? x0 + (next.t - t0) * scale - nx - 1 : Infinity;
                const nw = Math.max(3, Math.min(n.d * scale - 1.4, maxW));
                // 关键：按音符自己的时间取段落音域。播放头只决定 x，不决定 y。
                const rg = rangeAtTime(pitchRanges.get(lane.key), n.t, geom);
                const nh = Math.max(2, Math.min(6, inner / Math.max(8, rg.hi - rg.lo + 2)));
                const ny = Math.max(top + 2, Math.min(top + h - 2 - nh,
                  ptop + inner - (n.midi - rg.lo + 1) * nh));
                const hot = t >= n.t && t <= n.t + n.d;
                ctx.save();
                if (hot) { ctx.shadowColor = lane.color; ctx.shadowBlur = 6; }
                ctx.fillStyle = primary
                  ? (hot ? `${lane.color}ee`
                    : `${lane.color}${Math.round(110 + (n.v || 0.6) * 110).toString(16).padStart(2, '0')}`)
                  : (hot ? `${lane.color}dd` : `${lane.color}55`);
                roundRect(ctx, nx, ny, nw, nh, 1.5);
                ctx.fill();
                if (primary) {
                  ctx.lineWidth = 1;
                  ctx.strokeStyle = hot ? 'rgba(255,255,255,0.6)' : `${lane.color}cc`;
                  ctx.stroke();
                }
                ctx.restore();
              }
            });
          }
          if (barsOnly) {
            // bass 频段：用能量片段条表示持续/起止，而不是点阵。
            // 低频音高容易锁到泛音，但能量段的 start/dur 是可靠的。
            const segs = data?.blocks[i] || [];
            const bh = Math.max(5, Math.min(10, h * 0.16));
            for (const b of segs) {
              const end = b.start + b.dur;
              if (end < t0 || b.start > t0 + WINDOW_SEC) continue;
              const bx = x0 + (b.start - t0) * scale;
              const bw = Math.max(2, b.dur * scale - 1);
              const hot = t >= b.start && t <= end;
              ctx.save();
              if (hot) { ctx.shadowColor = lane.color; ctx.shadowBlur = 7; }
              ctx.fillStyle = hot ? `${lane.color}ee` : `${lane.color}88`;
              roundRect(ctx, bx, cy - bh / 2, bw, bh, 2);
              ctx.fill();
              ctx.restore();
            }
          }

          if (!geom || dotsOnly) {
            // 没有音高（或底鼓/窗口内音符太少）：画等高能量块，宽度=时长。
            // 高度固定 4px，避免再出现「又扁又宽的块」和音符块混在一起。
            // 没有音高：每 0.4 秒一个 4×4 活动点，形成点列而不是线
            const STEP = 0.4;
            for (const b of data?.blocks[i] || []) {
              const end = b.start + b.dur;
              if (end < t0 || b.start > t0 + WINDOW_SEC) continue;
              for (let st = b.start; st < end; st += STEP) {
                const bx = x0 + (st - t0) * scale;
                const hot = t >= st && t <= st + STEP;
                ctx.fillStyle = hot ? `${lane.color}dd` : `${lane.color}55`;
                ctx.fillRect(bx, cy - 2, 4, 4);
              }
            }
          }
        }
        ctx.restore();   // 结束本轨裁剪（必须在 isNotes / isHits / band 三个分支之外）

        // 轨底分隔线：明确相邻乐手的区域边界
        ctx.strokeStyle = 'rgba(255,255,255,0.07)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x0, top + h - 0.5);
        ctx.lineTo(x1, top + h - 0.5);
        ctx.stroke();
      });

      // ── 播放头 ──
      const px = x0 + (t - t0) * scale;
      if (px >= x0 - 2 && px <= x1 + 2) {
        const line = ctx.createLinearGradient(px, axisTop, px, axisBot);
        line.addColorStop(0, 'rgba(255,255,255,0.05)');
        line.addColorStop(0.5, 'rgba(255,255,255,0.55)');
        line.addColorStop(1, 'rgba(255,255,255,0.05)');
        ctx.strokeStyle = line;
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(px, axisTop); ctx.lineTo(px, axisBot); ctx.stroke();
        ctx.fillStyle = playing ? '#ffffff' : 'rgba(255,255,255,0.55)';
        ctx.beginPath();
        ctx.moveTo(px - 5, axisTop);
        ctx.lineTo(px + 5, axisTop);
        ctx.lineTo(px, axisTop + 7);
        ctx.closePath();
        ctx.fill();
      }

      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = 'rgba(210,230,220,0.28)';
      ctx.font = '10px ui-sans-serif, system-ui';
      ctx.fillText(playing ? '播放中' : '已暂停', pad, H - 6);

      if (performance.now() - lastDom > 200) {
        lastDom = performance.now();
        setNow(t);
      }
    };

    draw();
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [data, audioRef, ambient, hue, idle]);

  const lanes = data?.lanes ?? BAND_LANES;
  const dominant = (() => {
    if (!data) return null;
    let best = 0;
    let bi = -1;
    lanes.forEach((lane, i) => {
      if (lane.kind === 'notes') {
        const ns = data.notes[lane.key] || [];
        const on = ns.some(n => now >= n.t && now <= n.t + n.d);
        if (on) { best = 1; bi = i; }
        return;
      }
      let v = 0;
      for (const dt of [-0.4, -0.2, -0.1, 0, 0.1, 0.2, 0.4]) {
        v = Math.max(v, levelAt(data, i, Math.max(0, now + dt)));
      }
      if (v > best) { best = v; bi = i; }
    });
    return bi >= 0 && best > 0.2 ? { lane: lanes[bi] } : null;
  })();
  const curSection = data ? sectionAt(data, now) : null;
  const lineIdx = (() => {
    const ls = data?.lyrics || [];
    let idx = -1;
    for (let i = 0; i < ls.length; i++) {
      if (now >= ls[i].t - 0.3) idx = i;      // 提前 0.3 秒切到下一句
    }
    return idx;
  })();
  const curLine = data && lineIdx >= 0 ? data.lyrics[lineIdx] : null;
  const nextLine = data && lineIdx >= 0 ? data.lyrics[lineIdx + 1] || null : null;
  const upcoming = data?.lyrics.find(l => l.t > now + 0.2) || null;

  const seekLine = (dir: number) => {
    const a = audioRef.current;
    const ls = data?.lyrics;
    if (!a || !ls || !ls.length) return;
    let target = (lineIdx >= 0 ? lineIdx : 0) + dir;
    // 回到本句：如果已经播过 2 秒，先回开头
    if (dir < 0 && curLine && now - curLine.t > 2) target = lineIdx;
    target = Math.max(0, Math.min(ls.length - 1, target));
    a.currentTime = Math.max(0, ls[target].t);
  };

  return (
    <div className="relative h-full flex flex-col gap-3 px-6 pt-4 pb-4 overflow-hidden
      bg-gradient-to-b from-[#050e1b] via-[#06150f] to-[#030a07]">

      {/* 氛围层：随歌曲变化的两团光 + 封面模糊底色 */}
      <div className="pointer-events-none absolute inset-0 z-0 transition-opacity duration-700"
        style={{
          opacity: ambient ? 1 : 0,
          background: `radial-gradient(58% 46% at 16% 16%, ${amb1}22, transparent 72%),
                       radial-gradient(52% 42% at 84% 80%, ${amb2}1c, transparent 74%)`,
        }} />

      <header className="relative z-10 flex items-end justify-between gap-4 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="text-[22px] font-semibold text-white/90">乐手团</h1>
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-[var(--accent)]/15 text-[var(--accent)]/70">新</span>
            <button
              onClick={() => {
                const v = !ambient;
                setAmbient(v);
                localStorage.setItem('haizhe-band-ambient', v ? '1' : '0');
              }}
              className={`flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full border transition-colors ${
                ambient ? 'border-white/20 text-white/65' : 'border-white/8 text-white/30'}`}>
              <span className="w-1.5 h-1.5 rounded-full transition-colors"
                style={{ background: ambient ? amb1 : 'rgba(255,255,255,0.2)' }} />
              氛围
            </button>
            {data && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/6 text-white/35">
                {data.mode === 'advanced'
                  ? '4 轨 · 逐音符'
                  : (data.notes.vocals?.length
                    ? (data.vocalSource === 'mix' ? '频段 + 人声（混音估计）' : '频段 + 人声音符')
                    : '频段（人声未分离）')}
              </span>
            )}
          </div>
          <p className="text-[12px] text-white/50 mt-0.5 truncate">
            {song ? `${song.title} · ${song.artist}` : '先在下方选一首歌'}
          </p>
        </div>
        <div className="text-right shrink-0">
          <p className="text-[11px] text-white/45 tabular-nums">
            {fmt(now)} / {fmt(data?.duration || song?.duration || 0)}
            {curSection ? ` · ${curSection.label}` : ''}
          </p>
          <p className="text-[11px] text-white/35 mt-0.5">
            {dominant ? `此刻：${dominant.lane.label}` : '此刻：静默'}
          </p>
        </div>
      </header>

      {/* 两个班 + 右侧实时歌词 */}
      <div className="relative z-10 flex items-stretch gap-2 shrink-0">
        {TABS.map(tab => {
          const active = mode === tab.key;
          const locked = tab.key === 'advanced' && !fourReady;
          return (
            <button key={tab.key} onClick={() => setMode(tab.key)}
              className={`text-left px-3.5 py-2 rounded-xl border transition-colors ${
                active
                  ? 'bg-white/12 border-white/20 text-white'
                  : 'bg-white/4 border-white/8 text-white/45 hover:bg-white/8'}`}>
              <span className="text-[13px] font-medium">
                {tab.label}
                {locked && <span className="ml-1.5 text-[9px] text-amber-300/70">需 4 轨</span>}
              </span>
              <span className="block text-[10px] text-white/30 mt-0.5">{tab.hint}</span>
            </button>
          );
        })}

        <div className="flex-1 min-w-0 rounded-xl bg-white/4 border border-white/8 px-3 py-1.5 flex flex-col justify-center">
          {curLine ? (
            <>
              <div className="flex items-center gap-2 text-[10px] text-white/35 tabular-nums">
                <button onClick={() => seekLine(-1)} title="上一句"
                  className="w-5 h-5 rounded hover:bg-white/10 shrink-0 leading-none">‹</button>
                <span className="shrink-0">{fmt(curLine.t)}–{fmt(curLine.end)}</span>
                <span className="shrink-0">{lineIdx + 1}/{data?.lyrics.length}</span>
                <div className="relative flex-1 h-1 rounded-full bg-white/10 overflow-hidden">
                  <div ref={lineBarRef} data-lyric-bar="1"
                    className="absolute inset-y-0 left-0 w-0 bg-[var(--accent)]/70" />
                </div>
                <button onClick={() => seekLine(1)} title="下一句"
                  className="w-5 h-5 rounded hover:bg-white/10 shrink-0 leading-none">›</button>
              </div>
              <p className="mt-1 text-[13.5px] truncate">
                <span className="text-white/88">{curLine.text}</span>
                {nextLine && (
                  <>
                    <span className="mx-2 text-white/20">·</span>
                    <span className="text-[10.5px] text-white/25">下一句 {nextLine.text}</span>
                  </>
                )}
              </p>
            </>
          ) : data && data.lyrics.length === 0 ? (
            <p className="text-[11px] text-white/25">这首歌没有歌词文件</p>
          ) : upcoming ? (
            <p className="text-[11px] text-white/30 truncate">
              下一句 · {fmt(upcoming.t)} {upcoming.text}
            </p>
          ) : (
            <p className="text-[11px] text-white/25">{data ? '等待下一句…' : '歌词加载中…'}</p>
          )}
        </div>
      </div>

      <div ref={wrapRef} className="relative z-10 flex-1 min-h-0 rounded-2xl overflow-hidden
        border border-white/8 transition-shadow duration-500"
        style={{
          boxShadow: ambient
            ? `0 0 ${44 + (data ? rmsAt(data, now) : 0) * 24}px -32px hsl(${hue} 72% 58% / 0.22), 0 0 110px -64px hsl(${(hue + 88) % 360} 66% 52% / 0.16)`
            : '0 20px 60px -30px rgba(0,0,0,0.9)',
        }}>
        <canvas ref={canvasRef} className="block w-full h-full" />

        {!song && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center px-8 bg-[#06120d]/70">
            <div className="w-12 h-12 rounded-2xl bg-white/5 flex items-center justify-center text-white/25 text-xl">♪</div>
            <p className="text-[14px] text-white/65">还没有在播放的歌</p>
            <p className="text-[12px] text-white/30">从左边挑一首开始播放</p>
          </div>
        )}

        {song && mode === 'advanced' && !fourReady && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center px-10 bg-[#06120d]/88">
            <p className="text-[14px] text-white/70">进阶班要先做四轨分离</p>
            <p className="text-[12px] text-white/35 leading-relaxed max-w-[460px]">
              效果 → 音轨 → 选「4 轨」，分离完成后回来，就能看到人声/贝斯逐音符、
              鼓拆底鼓/军鼓/镲，以及更细的伴奏切分。
            </p>
            <button onClick={refreshStemInfo}
              className="mt-1 text-xs px-3 py-1.5 rounded-lg bg-white/8 text-white/55 hover:bg-white/12 transition-colors">
              重新检测四轨
            </button>
            <p className="text-[11px] text-white/25">
              四轨分离需要你确认；分析结果会自动缓存（约 200KB/首）
              · 四轨已压成 MP3 192k，约 20MB/首
              {stemUsage ? ` · 当前已缓存 ${stemUsage.n} 首 / ${stemUsage.mb}MB` : ''}
              ，建议只保留真正想拆的歌
            </p>
          </div>
        )}

        {song && (mode === 'basic' || fourReady) && !data && !err && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#06120d]/80">
            <p className="text-[13px] text-white/70">
              正在分析《{song.title}》· {stage || '准备中'} · {loadingSec}s
            </p>
            <div className="w-[240px] h-1.5 rounded-full bg-white/10 overflow-hidden">
              <div className="h-full bg-[var(--accent)] transition-all duration-300"
                style={{ width: `${Math.round(progress * 100)}%` }} />
            </div>
            <p className="text-[11px] text-white/30 text-center max-w-[440px] leading-relaxed">
              首次分析需要解码整首音频；缓存命中和下一首预取会快很多。
              {loadingSec >= 12 && ' 如果长时间没有进展，可以重新开始。'}
            </p>
            {loadingSec >= 12 && (
              <button onClick={() => setRetryKey(k => k + 1)}
                className="text-xs px-3 py-1.5 rounded-lg bg-white/8 text-white/55 hover:bg-white/12">
                重新分析
              </button>
            )}
          </div>
        )}

        {err && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center px-10 bg-[#06120d]/85">
            <p className="text-[13px] text-red-300/75">分析失败</p>
            <p className="text-[11px] text-white/35 max-w-[420px] leading-relaxed">{err}</p>
            <button onClick={() => setRetryKey(k => k + 1)}
              className="mt-1 text-xs px-3 py-1.5 rounded-lg bg-white/8 text-white/55 hover:bg-white/12">
              重试
            </button>
          </div>
        )}
      </div>

      <footer className="relative z-10 shrink-0 flex items-center justify-between gap-4 text-[10.5px] text-white/38">
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-3 h-2 rounded-[2px] bg-white/35" /> 音符块（峰值）
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-3 h-2 rounded-[2px] border border-white/70 bg-[var(--accent)]/70" /> 音符（外框）
          </span>
          <span className="flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-[1px] bg-white/45" /> 活动点（无音高）</span>
          <span className="flex items-center gap-1.5"><span className="inline-block w-4 h-2 rounded-[1px] bg-white/30" /> 低频片段（bass）</span>
        </div>
        <p className="text-white/28 text-right leading-relaxed">
          {data?.mode === 'advanced'
            ? '人声/贝斯逐音符；鼓件与其他为频段推断；块为峰值音高估计（每轨独立音域）· 角色与场景为原创手绘'
            : (data?.vocalSource === 'mix'
              ? '人声为原曲混音上的 f0 估计（会被乐器干扰）；伴奏块为峰值音高（每轨独立音域）· 角色与场景为原创手绘'
              : '人声逐音符（需分离轨）；伴奏块为频段峰值音高 · 角色与场景为原创手绘')}
        </p>
      </footer>
    </div>
  );
}
