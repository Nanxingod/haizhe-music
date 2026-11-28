// 乐手团 · 音频分析（V15.8）
//
// 两个班：
//   基础班：任意歌可看。人声用旋律模块的音符（有分离轨时），伴奏按 8 频段；
//          没有音符就退回频段。
//   进阶班：要 4 轨分离。人声/贝斯给真音符，鼓拆底鼓/军鼓/镲，其他拆 3 段频段。
//
// 关键区别：基础班的「声部」仍是频段推断；进阶班的声部是 Demucs 真实分轨，
// 且人声/贝斯是逐音符（pitch/起始/时长），不是能量块。

import { api } from './api';

export interface BandLane {
  key: string;
  label: string;
  range: string;
  color: string;
  plant: 'bell' | 'mushroom' | 'cactus' | 'sprout' | 'sunflower' | 'nut' | 'tomb' | 'onion';
  /** band=能量块；notes=逐音符；hits=打击点 */
  kind: 'band' | 'notes' | 'hits';
  /** 行高权重（音符轨要给音高留空间，权重更大） */
  weight: number;
}

export interface NoteEvent {
  t: number;
  d: number;
  midi: number;
  /** 力度（0–1，峰值音高用） */
  v?: number;
}

export interface BandBlock {
  start: number;
  dur: number;
  level: number;
}

export interface Section {
  start: number;
  dur: number;
  label: string;
}

export interface BandAnalysis {
  songId: string;
  mode: 'basic' | 'advanced';
  lanes: BandLane[];
  source: 'instrumental' | 'original' | 'stems';
  duration: number;
  fps: number;
  envelopes: Float32Array[];
  blocks: BandBlock[][];
  /** 逐音符轨（vocals/bass） */
  notes: Record<string, NoteEvent[]>;
  /** 频段内的峰值音高（频谱峰值估计，不是真实分轨） */
  pitch: Record<string, NoteEvent[]>;
  /** 歌词句（顶部断句进度用） */
  lyrics: { t: number; end: number; text: string }[];
  /** 基础班人声来源：人声轨 / 原曲混音估计 */
  vocalSource?: 'vocals' | 'mix';
  /** 进阶班：四轨分离结果指纹（基础班为空） */
  sig?: string | null;
  rms: Float32Array;
  activeRatio: number[];
  sections: Section[];
}

/** 基础班的人声轨（音符） */
export const VOCAL_LANE: BandLane = {
  key: 'vocals', label: '主唱', range: '旋律轨 · 逐音符',
  color: '#34d399', plant: 'sunflower', kind: 'notes', weight: 2.6,
};

/** 基础班的 8 个频段（从高到低，鼓组在最下） */
export const BAND_LANES: BandLane[] = [
  { key: 'b8', label: '亮片精灵', range: '4–11k · 镲片 / 气声 / 齿音', color: '#f07fa8', plant: 'bell', kind: 'band', weight: 1 },
  { key: 'b7', label: '玻璃琴手', range: '2–4k · 泛音 / 明亮拨弦', color: '#a78bfa', plant: 'mushroom', kind: 'band', weight: 1 },
  { key: 'b6', label: '木箱歌者', range: '1–2k · 人声齿音 / 吉他琴体', color: '#60a5fa', plant: 'cactus', kind: 'band', weight: 1 },
  { key: 'b5', label: '中庭合唱', range: '500–1k · 主旋律 / 和声堆叠', color: '#34d399', plant: 'sprout', kind: 'band', weight: 1 },
  { key: 'b4', label: '暖垫师', range: '250–500 · 钢琴 / 吉他箱体', color: '#fbbf24', plant: 'sunflower', kind: 'band', weight: 1 },
  { key: 'b3', label: '低语者', range: '120–250 · 大提琴 / 男声低音', color: '#fb923c', plant: 'nut', kind: 'band', weight: 1 },
  { key: 'b2', label: '地基匠', range: '60–120 · 贝斯 / 底鼓', color: '#f87171', plant: 'tomb', kind: 'band', weight: 1 },
  { key: 'b1', label: '地心鼓手', range: '20–60 · 超低 / 房间轰鸣', color: '#e11d48', plant: 'onion', kind: 'band', weight: 1 },
];

/** 进阶班：4 条真实分轨，人声/贝斯逐音符，鼓拆三件，其他拆三段 */
export const ADV_LANES: BandLane[] = [
  { key: 'vocals', label: '主唱', range: '人声轨 · 逐音符', color: '#34d399', plant: 'sunflower', kind: 'notes', weight: 2.4 },
  { key: 'bass', label: '低音匠', range: '贝斯轨 · YIN 逐音符', color: '#f87171', plant: 'tomb', kind: 'notes', weight: 2.2 },
  { key: 'kick', label: '心跳', range: '底鼓 · 30–120', color: '#e11d48', plant: 'onion', kind: 'hits', weight: 0.8 },
  { key: 'snare', label: '骨架', range: '军鼓 · 150–2500', color: '#fb923c', plant: 'nut', kind: 'hits', weight: 0.8 },
  { key: 'hihat', label: '碎钻', range: '镲片 · 5–11k', color: '#f07fa8', plant: 'bell', kind: 'hits', weight: 0.8 },
  { key: 'other-low', label: '织体·低', range: '其他轨 60–250', color: '#fbbf24', plant: 'cactus', kind: 'band', weight: 1 },
  { key: 'other-mid', label: '织体·中', range: '其他轨 250–1k', color: '#60a5fa', plant: 'mushroom', kind: 'band', weight: 1 },
  { key: 'other-high', label: '织体·高', range: '其他轨 1–5k', color: '#a78bfa', plant: 'sprout', kind: 'band', weight: 1 },
];

const BAND_EDGES = [20, 60, 120, 250, 500, 1000, 2000, 4000, 11000];

const FPS = 25;
const WIN = 2048;
const TARGET_SR = 22050;
const ON = 0.30;          // 起块
const OFF = 0.12;         // 续命（滞回）
const GAP_FRAMES = 3;
const MIN_BLOCK = 0.12;

const cache = new Map<string, BandAnalysis>();
const pending = new Map<string, Promise<BandAnalysis>>();

// 缓存上限：一首 5 分钟歌的分析约 300KB（包络是 Float32Array），
// 不设上限的话，来回切歌会一直涨。4 首足够覆盖「当前 + 最近听过」。
const MAX_CACHE = 4;
function putCache(key: string, value: BandAnalysis): void {
  cache.set(key, value);
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

// ── 解码 ─────────────────────────────────────────────────────────

let audioCtx: AudioContext | null = null;
function ctx(): AudioContext {
  if (!audioCtx) {
    const C = window.AudioContext
      || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new C();
  }
  return audioCtx;
}

async function decode(url: string): Promise<AudioBuffer> {
  // 超过 60 秒还没拉完就放弃，避免 pending 里挂一个永不结束的任务
  const ctl = new AbortController();
  const timer = window.setTimeout(() => ctl.abort(), 60000);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`拉取音频失败 (${res.status})`);
    const buf = await res.arrayBuffer();
    return await ctx().decodeAudioData(buf);
  } finally {
    window.clearTimeout(timer);
  }
}

function toMono(buf: AudioBuffer): { data: Float32Array; sr: number } {
  const ch = buf.numberOfChannels;
  const n = buf.length;
  const src = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) src[i] += d[i] / ch;
  }
  const sr = buf.sampleRate;
  const factor = Math.max(1, Math.floor(sr / TARGET_SR));
  if (factor === 1) return { data: src, sr };
  const out = new Float32Array(Math.floor(n / factor));
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    for (let k = 0; k < factor; k++) s += src[i * factor + k] || 0;
    out[i] = s / factor;
  }
  return { data: out, sr: sr / factor };
}

// ── FFT ──────────────────────────────────────────────────────────

function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

function percentile(sorted: Float32Array, p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
  return sorted[i];
}

function quantize(e: Float32Array, frames: number): BandBlock[] {
  // 双阈值滞回：>ON 起块，>OFF 续命，低于 OFF 超过 GAP 才收尾。
  // 单阈值会让颤音/延音在阈值上下跳，画面上就成了「停一会动一会」。
  const out: BandBlock[] = [];
  let start = -1;
  let lastAlive = -1;
  let sum = 0;
  let count = 0;
  for (let f = 0; f <= frames; f++) {
    const v = f < frames ? e[f] : 0;
    const alive = v > OFF;
    const on = v > ON;
    if (alive) lastAlive = f;
    if (on) {
      if (start < 0) { start = f; sum = 0; count = 0; }
      sum += v;
      count++;
    }
    if (start >= 0 && f - lastAlive > GAP_FRAMES) {
      const dur = (lastAlive - start + 1) / FPS;
      if (dur >= MIN_BLOCK) {
        out.push({ start: start / FPS, dur, level: sum / Math.max(1, count) });
      }
      start = -1;
      sum = 0;
      count = 0;
    }
  }
  return out;
}

function normalize(env: Float32Array): { env: Float32Array; blocks: BandBlock[]; ratio: number } {
  // 3 帧滑动平均：抑制单帧毛刺，保留起音
  const sm = new Float32Array(env.length);
  for (let i = 0; i < env.length; i++) {
    const a = env[Math.max(0, i - 1)];
    const b = env[i];
    const c = env[Math.min(env.length - 1, i + 1)];
    sm[i] = (a + b + c) / 3;
  }
  const sorted = Float32Array.from(sm).sort();
  const p40 = percentile(sorted, 0.4);
  const p95 = percentile(sorted, 0.95);
  const span = Math.max(1e-6, p95 - p40);
  let active = 0;
  for (let f = 0; f < sm.length; f++) {
    const v = Math.max(0, Math.min(1, (sm[f] - p40) / span));
    sm[f] = v;
    if (v > OFF) active++;
  }
  return { env: sm, blocks: quantize(sm, sm.length), ratio: sm.length ? active / sm.length : 0 };
}

/** 全频段 RMS 包络（单条 stem / 人声/贝斯兜底） */
function rmsEnvelope(data: Float32Array, sr: number): Float32Array {
  const hop = Math.max(128, Math.round(sr / FPS));
  const frames = Math.max(1, Math.floor((data.length - WIN) / hop) + 1);
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const off = f * hop;
    let s = 0;
    for (let i = 0; i < WIN; i++) {
      const v = data[off + i] || 0;
      s += v * v;
    }
    env[f] = Math.sqrt(s / WIN);
  }
  return env;
}


interface PeakTrack {
  midi: number;
  start: number;
  last: number;
  sum: number;
  n: number;
}

/**
 * 一次 FFT 同时算：多频段能量包络 + 频段内的峰值音高。
 *
 * 音高不是「频段 = 音高」：一个频段里同时有很多频率，只有找局部峰、
 * 做抛物线插值、再跨帧跟踪，才能得到音高线与音符。
 * 这是峰值估计，不是真实分轨；和弦/噪声段会有多个峰与倍频错误，页面上如实标注。
 */
function spectralFeatures(
  data: Float32Array, sr: number,
  ranges: [number, number][], pitchMask: boolean[],
): { envs: Float32Array[]; pitch: NoteEvent[][] } {
  const hop = Math.max(128, Math.round(sr / FPS));
  const frames = Math.max(1, Math.floor((data.length - WIN) / hop) + 1);
  const envs = ranges.map(() => new Float32Array(frames));
  const pitch: NoteEvent[][] = ranges.map(() => []);
  const tracks: PeakTrack[][] = ranges.map(() => []);
  const hann = new Float32Array(WIN);
  for (let i = 0; i < WIN; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  const re = new Float32Array(WIN);
  const im = new Float32Array(WIN);
  const bins = ranges.map(([lo, hi]) => [
    Math.max(1, Math.min(WIN / 2 - 2, Math.round((lo / sr) * WIN))),
    Math.max(3, Math.min(WIN / 2 - 1, Math.round((hi / sr) * WIN))),
  ]);
  const binHz = sr / WIN;

  const emit = (b: number, tr: PeakTrack) => {
    const dur = (tr.last - tr.start + 1) / FPS;
    if (dur < MIN_BLOCK) return;
    pitch[b].push({
      t: tr.start / FPS, d: dur,
      midi: Math.round(tr.midi), v: tr.sum / Math.max(1, tr.n),
    });
  };

  for (let f = 0; f < frames; f++) {
    const off = f * hop;
    for (let i = 0; i < WIN; i++) {
      re[i] = (data[off + i] || 0) * hann[i];
      im[i] = 0;
    }
    fft(re, im);

    for (let b = 0; b < ranges.length; b++) {
      const [lo, hi] = bins[b];
      let sum = 0;
      for (let k = lo; k < hi; k++) sum += Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      envs[b][f] = sum / Math.max(1, hi - lo);

      if (!pitchMask[b]) continue;

      // 频段内找局部峰（相对本帧最大值）
      let maxM = 0;
      for (let k = lo; k < hi; k++) {
        const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        if (m > maxM) maxM = m;
      }
      const peaks: { midi: number; mag: number }[] = [];
      if (maxM > 1e-9) {
        for (let k = lo + 1; k < hi - 1; k++) {
          const a = Math.sqrt(re[k - 1] * re[k - 1] + im[k - 1] * im[k - 1]);
          const c = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
          const d = Math.sqrt(re[k + 1] * re[k + 1] + im[k + 1] * im[k + 1]);
          if (c > a && c >= d && c > 0.22 * maxM) {
            const denom = a - 2 * c + d;
            const delta = Math.abs(denom) > 1e-9 ? 0.5 * (a - d) / denom : 0;
            const freq = (k + Math.max(-0.5, Math.min(0.5, delta))) * binHz;
            if (freq >= ranges[b][0] && freq <= ranges[b][1]) {
              peaks.push({ midi: 69 + 12 * Math.log2(freq / 440), mag: c });
            }
          }
        }
      }
      // 谐波求和（HPS）：把 2/3/4 次谐波一起算分，减少「把泛音当基频」的八度错误
      const magBin = (k: number) => {
        if (k < 1 || k >= WIN / 2) return 0;
        return Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      };
      const scored = peaks.map(pk => {
        const hz = 440 * Math.pow(2, (pk.midi - 69) / 12);
        let score = pk.mag;
        for (let h = 2; h <= 4; h++) score += magBin(Math.round((hz * h) / binHz)) / h;
        return { ...pk, score };
      }).sort((x, y) => y.score - x.score);

      // 抑制「更强音的整数倍泛音」与同音重复
      const picked: { midi: number; mag: number; score: number }[] = [];
      for (const pk of scored) {
        if (picked.some(q => Math.abs(pk.midi - q.midi) < 2.5)) continue;
        if (picked.some(q => {
          const d = pk.midi - q.midi;
          return d > 6 && d < 40 && Math.abs(d - 12) < 0.8;
        })) continue;
        picked.push(pk);
        if (picked.length >= 2) break;
      }

      const active = tracks[b];
      const used = new Set<number>();
      for (const pk of picked) {
        let best = -1;
        let bestDist = 0.6;
        for (let ti = 0; ti < active.length; ti++) {
          const tr = active[ti];
          if (used.has(ti) || f - tr.last > 2) continue;
          const dist = Math.abs(tr.midi - pk.midi);
          if (dist < bestDist) { bestDist = dist; best = ti; }
        }
        if (best >= 0) {
          const tr = active[best];
          tr.midi = (tr.midi * tr.n + pk.midi) / (tr.n + 1);
          tr.last = f;
          tr.sum += pk.mag;
          tr.n += 1;
          used.add(best);
        } else {
          active.push({ midi: pk.midi, start: f, last: f, sum: pk.mag, n: 1 });
          used.add(active.length - 1);
        }
      }

      for (let ti = active.length - 1; ti >= 0; ti--) {
        if (f - active[ti].last > 4) {
          emit(b, active[ti]);
          active.splice(ti, 1);
        }
      }
    }
  }

  for (let b = 0; b < ranges.length; b++) {
    for (const tr of tracks[b]) emit(b, tr);
    // 力度归一化：同一频段内按 p90 拉平，避免低频峰把颜色压死
    const mags = pitch[b].map(n => n.v || 1).sort((x, y) => x - y);
    const p90 = mags.length ? mags[Math.min(mags.length - 1, Math.round(mags.length * 0.9))] : 1;
    for (const n of pitch[b]) n.v = Math.max(0.25, Math.min(1, (n.v || 1) / Math.max(1e-9, p90)));
  }

  return { envs, pitch };
}

// ── 段落 ─────────────────────────────────────────────────────────

/** 用整体响度的突变点切段：够用、不依赖模型，标签保持中性 */
function detectSections(rms: Float32Array, fps: number, duration: number): Section[] {
  if (rms.length < fps * 8) return [{ start: 0, dur: duration, label: '全曲' }];
  const step = Math.max(1, Math.round(fps));
  const n = Math.floor(rms.length / step);
  const e = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < step; k++) s += rms[i * step + k] || 0;
    e[i] = s / step;
  }
  const nov = new Float32Array(n);
  for (let i = 1; i < n - 1; i++) {
    const a = (e[i - 1] + e[i] + e[i + 1]) / 3;
    const b = (e[i] + e[i + 1] + e[Math.min(n - 1, i + 2)]) / 3;
    nov[i] = Math.abs(b - a);
  }
  const sorted = Float32Array.from(nov).sort();
  const th = Math.max(percentile(sorted, 0.85), 0.02);

  const cuts: number[] = [0];
  for (let i = 2; i < n - 2; i++) {
    if (nov[i] < th) continue;
    if (nov[i] < nov[i - 1] || nov[i] < nov[i + 1]) continue;
    if (i - cuts[cuts.length - 1] < 10) continue;
    if (n - i < 6) continue;
    cuts.push(i);
    if (cuts.length >= 11) break;
  }
  cuts.push(n);
  const out: Section[] = [];
  for (let k = 0; k < cuts.length - 1; k++) {
    const start = cuts[k] * step / fps;
    const end = cuts[k + 1] * step / fps;
    out.push({ start, dur: Math.max(1, end - start), label: `段 ${k + 1}` });
  }
  return out;
}

/** 统一歌词来源：LRC 接口优先，旋律里的 lines 兜底 */
type RawLyric = { time?: number; t?: number; end?: number; text: string };

function buildLyrics(raw: RawLyric[], duration: number): { t: number; end: number; text: string }[] {
  const items = raw
    .filter(l => l.text && l.text.trim())
    .map((l, i, arr) => ({
      t: l.time ?? l.t ?? 0,
      end: l.end ?? (arr[i + 1] ? (arr[i + 1].time ?? arr[i + 1].t ?? duration) : duration),
      text: l.text.trim(),
    }));
  return items.sort((a, b) => a.t - b.t);
}

// ── 基础班 ───────────────────────────────────────────────────────

async function analyzeBasic(
  songId: string, buf: AudioBuffer, source: 'instrumental' | 'original',
  onProgress?: (p: number, stage: string) => void,
): Promise<BandAnalysis> {
  const { data, sr } = toMono(buf);

  onProgress?.(0.2, '读取人声旋律');
  let mel = await api.getMelody(songId).catch(() => null);
  const lyr = await api.getLyrics(songId).catch(() => null);
  if (!mel || mel.status === 'no_vocals') {
    // 没分离人声：在原曲上跑 f0，给一条「混音估计」，不假装是干净人声
    onProgress?.(0.24, '混音估计人声');
    mel = await api.getMelody(songId, false, true).catch(() => null);
  }
  const vocalNotes: NoteEvent[] = (mel && mel.status === 'ok' ? mel.notes : [])
    .map(n => ({ t: n.t, d: n.d, midi: n.midi }));

  onProgress?.(0.3, '分析频段');
  const ranges = BAND_EDGES.slice(0, -1)
    .map((lo, i) => [lo, BAND_EDGES[i + 1]] as [number, number]);
  // 20–60 是底鼓/轰鸣，2k 以上是噪声/气声：不硬标音高
  const pitchMask = [false, true, true, true, true, true, false, false];
  const feats = spectralFeatures(data, sr, ranges, pitchMask);

  const envs: Float32Array[] = [];
  const blocks: BandBlock[][] = [];
  const ratio: number[] = [];
  const pitch: Record<string, NoteEvent[]> = {};
  for (let i = 0; i < BAND_LANES.length; i++) {
    const rawIdx = BAND_LANES.length - 1 - i;            // 频段低→高，轨道高→低
    const r = normalize(feats.envs[rawIdx]);
    envs.push(r.env);
    blocks.push(r.blocks);
    ratio.push(r.ratio);
    if (feats.pitch[rawIdx]?.length) pitch[BAND_LANES[i].key] = feats.pitch[rawIdx];
  }

  const rmsRaw = rmsEnvelope(data, sr);
  const rs = Float32Array.from(rmsRaw).sort();
  const r50 = percentile(rs, 0.5);
  const r95 = percentile(rs, 0.95);
  const rspan = Math.max(1e-6, r95 - r50);
  const rms = new Float32Array(rmsRaw.length);
  for (let i = 0; i < rmsRaw.length; i++) rms[i] = Math.max(0, Math.min(1, (rmsRaw[i] - r50) / rspan));

  // 歌词优先用独立的 LRC 接口：旋律可能缺依赖/没分离，但 LRC 仍是好的
  const lyrics = buildLyrics(
    (lyr?.lines?.length ? lyr.lines : (mel?.lines || [])) as RawLyric[],
    buf.duration,
  );

  const hasVocal = vocalNotes.length > 0;
  const lanes = hasVocal ? [VOCAL_LANE, ...BAND_LANES] : BAND_LANES;
  const envelopes = hasVocal ? [new Float32Array(0), ...envs] : envs;
  const bl = hasVocal ? [[] as BandBlock[], ...blocks] : blocks;
  const active = hasVocal ? [0, ...ratio] : ratio;

  onProgress?.(0.95, '切分段落');
  return {
    songId, mode: 'basic', lanes, source, duration: buf.duration, fps: FPS,
    envelopes, blocks: bl,
    notes: hasVocal ? { vocals: vocalNotes } : {},
    pitch, lyrics,
    vocalSource: hasVocal && mel?.source === 'mix' ? 'mix' : 'vocals',
    rms, activeRatio: active,
    sections: detectSections(rms, FPS, buf.duration),
  };
}

// ── 进阶班 ───────────────────────────────────────────────────────

async function analyzeAdvanced(
  songId: string,
  onProgress?: (p: number, stage: string) => void,
): Promise<BandAnalysis> {
  const lanes = ADV_LANES;
  const order = ['vocals', 'bass', 'drums', 'other'];
  const mono: Record<string, { data: Float32Array; sr: number }> = {};
  let duration = 0;

  for (let i = 0; i < order.length; i++) {
    onProgress?.(0.05 + i * 0.12, `读取${order[i]}轨`);
    const buf = await decode(api.streamUrl(songId, order[i]));
    duration = buf.duration;
    mono[order[i]] = toMono(buf);
  }

  onProgress?.(0.55, '读取音符');
  const mel = await api.getMelody(songId).catch(() => null);
  const lyr = await api.getLyrics(songId).catch(() => null);
  const vocalNotes: NoteEvent[] = (mel && mel.status === 'ok' ? mel.notes : [])
    .map(n => ({ t: n.t, d: n.d, midi: n.midi }));
  const bassRes = await api.getStemNotes(songId, 'bass').catch(() => null);
  const bassNotes: NoteEvent[] = (bassRes && bassRes.status === 'ok' ? bassRes.notes : [])
    .map(n => ({ t: n.t, d: n.d, midi: n.midi }));

  onProgress?.(0.7, '拆鼓与伴奏');
  const drumFeats = spectralFeatures(mono.drums.data, mono.drums.sr,
    [[30, 120], [150, 2500], [5000, 11000]], [false, false, false]);
  const otherFeats = spectralFeatures(mono.other.data, mono.other.sr,
    [[60, 250], [250, 1000], [1000, 5000]], [true, true, false]);

  const envs: Float32Array[] = [];
  const blocks: BandBlock[][] = [];
  const ratio: number[] = [];
  const push = (src: Float32Array) => {
    const r = normalize(src);
    envs.push(r.env);
    blocks.push(r.blocks);
    ratio.push(r.ratio);
  };

  // 人声/贝斯：有音符就留空包络（渲染走 notes）；没有就退回能量块
  if (vocalNotes.length) { envs.push(new Float32Array(0)); blocks.push([]); ratio.push(0); }
  else push(rmsEnvelope(mono.vocals.data, mono.vocals.sr));
  if (bassNotes.length) { envs.push(new Float32Array(0)); blocks.push([]); ratio.push(0); }
  else push(rmsEnvelope(mono.bass.data, mono.bass.sr));
  drumFeats.envs.forEach(push);
  otherFeats.envs.forEach(push);

  const pitch: Record<string, NoteEvent[]> = {};
  if (otherFeats.pitch[0]?.length) pitch['other-low'] = otherFeats.pitch[0];
  if (otherFeats.pitch[1]?.length) pitch['other-mid'] = otherFeats.pitch[1];

  const lyrics = buildLyrics(
    (lyr?.lines?.length ? lyr.lines : (mel?.lines || [])) as RawLyric[],
    duration,
  );

  const rmsRaw = rmsEnvelope(mono.other.data, mono.other.sr);
  const rs = Float32Array.from(rmsRaw).sort();
  const r50 = percentile(rs, 0.5);
  const r95 = percentile(rs, 0.95);
  const rspan = Math.max(1e-6, r95 - r50);
  const rms = new Float32Array(rmsRaw.length);
  for (let i = 0; i < rmsRaw.length; i++) rms[i] = Math.max(0, Math.min(1, (rmsRaw[i] - r50) / rspan));

  onProgress?.(0.95, '切分段落');
  return {
    songId, mode: 'advanced', lanes, source: 'stems', duration, fps: FPS,
    envelopes: envs, blocks, notes: { vocals: vocalNotes, bass: bassNotes },
    pitch, lyrics,
    rms, activeRatio: ratio,
    sections: detectSections(rms, FPS, duration),
  };
}

// ── 对外 ─────────────────────────────────────────────────────────

export function cachedAnalysis(songId: string, mode: 'basic' | 'advanced'): BandAnalysis | null {
  return cache.get(`${mode}:${songId}`) || null;
}

export const BAND_CACHE_VERSION = 2;

function f32ToB64(a: Float32Array): string {
  const u = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    u[i] = Math.max(0, Math.min(255, Math.round(a[i] * 255)));
  }
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < u.length; i += CH) {
    bin += String.fromCharCode(...u.subarray(i, i + CH));
  }
  return btoa(bin);
}

function b64ToF32(b64: string): Float32Array {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const f = new Float32Array(u.length);
  for (let i = 0; i < u.length; i++) f[i] = u[i] / 255;
  return f;
}

/** 分析结果是确定性的；量化包络后写盘，下次秒开 */
export function serializeBand(a: BandAnalysis): Record<string, unknown> {
  return {
    v: BAND_CACHE_VERSION,
    songId: a.songId,
    mode: a.mode,
    lanes: a.lanes,
    source: a.source,
    duration: a.duration,
    fps: a.fps,
    env: a.envelopes.map(f32ToB64),
    blocks: a.blocks,
    notes: a.notes,
    pitch: a.pitch,
    lyrics: a.lyrics,
    vocalSource: a.vocalSource,
    sig: a.sig ?? null,
    rms: f32ToB64(a.rms),
    activeRatio: a.activeRatio,
    sections: a.sections,
  };
}

export function deserializeBand(obj: Record<string, unknown> | null | undefined): BandAnalysis | null {
  if (!obj || obj.v !== BAND_CACHE_VERSION || typeof obj.songId !== "string"
      || (obj.mode !== "basic" && obj.mode !== "advanced") || !Array.isArray(obj.env)) {
    return null;
  }
  try {
    return {
      songId: obj.songId,
      mode: obj.mode,
      lanes: obj.lanes as BandAnalysis["lanes"],
      source: obj.source as BandAnalysis["source"],
      duration: Number(obj.duration) || 0,
      fps: Number(obj.fps) || 25,
      envelopes: (obj.env as string[]).map(b64ToF32),
      blocks: obj.blocks as BandAnalysis["blocks"],
      notes: obj.notes as BandAnalysis["notes"],
      pitch: obj.pitch as BandAnalysis["pitch"],
      lyrics: (obj.lyrics as BandAnalysis["lyrics"]) || [],
      vocalSource: obj.vocalSource as BandAnalysis["vocalSource"],
      sig: (obj.sig as string | null) ?? null,
      rms: b64ToF32(String(obj.rms || "")),
      activeRatio: (obj.activeRatio as number[]) || [],
      sections: (obj.sections as BandAnalysis["sections"]) || [],
    };
  } catch {
    return null;
  }
}

export async function loadAnalysis(
  songId: string,
  mode: 'basic' | 'advanced',
  onProgress?: (p: number, stage: string) => void,
): Promise<BandAnalysis> {
  const key = `${mode}:${songId}`;
  const inflight = pending.get(key);
  if (inflight) return inflight;

  const job = (async () => {
    onProgress?.(0.01, '读取缓存');
    // 进阶班吃四轨：四轨重分离后指纹会变，旧分析缓存必须作废
    let sig: string | null = null;
    if (mode === 'advanced') {
      const st = await api.getStems(songId).catch(() => null);
      sig = st?.sig ?? null;
    }
    // 内存缓存也要过指纹（进阶班四轨重分离后不能命中旧结果）
    const mem = cache.get(key);
    if (mem && (mode !== 'advanced' || (mem.sig ?? null) === sig)) return mem;

    const disk = await api.getBandCache(songId, mode).catch(() => null);
    const cached = deserializeBand(disk as Record<string, unknown> | null);
    if (cached && (mode !== 'advanced' || (cached.sig ?? null) === sig)) {
      putCache(key, cached);
      onProgress?.(1, '缓存命中');
      return cached;
    }

    let out: BandAnalysis;
    if (mode === 'advanced') {
      out = await analyzeAdvanced(songId, onProgress);
      out.sig = sig;
    } else {
      // 基础班固定用原曲：不依赖分离结果，任何歌的分析口径都一致
      onProgress?.(0.08, '读取原曲');
      const buf = await decode(api.streamUrl(songId));
      out = await analyzeBasic(songId, buf, 'original', onProgress);
    }
    putCache(key, out);
    // 写盘不阻塞画面；失败也无所谓，下次重算
    void api.putBandCache(songId, mode, serializeBand(out)).catch(() => {});
    return out;
  })();

  pending.set(key, job);
  try {
    return await job;
  } finally {
    pending.delete(key);
  }
}

/** 取 t 时刻某声部的能量（线性插值），越界返回 0 */
export function levelAt(a: BandAnalysis, lane: number, t: number): number {
  const e = a.envelopes[lane];
  if (!e || e.length === 0) return 0;
  const x = t * a.fps;
  const i = Math.floor(x);
  if (i < 0 || i >= e.length) return 0;
  const f = x - i;
  const next = i + 1 < e.length ? e[i + 1] : e[i];
  return e[i] * (1 - f) + next * f;
}

export function rmsAt(a: BandAnalysis, t: number): number {
  const i = Math.floor(t * a.fps);
  return i >= 0 && i < a.rms.length ? a.rms[i] : 0;
}

/** 当前所在段落 */
export function sectionAt(a: BandAnalysis, t: number): Section | null {
  for (const s of a.sections) {
    if (t >= s.start && t < s.start + s.dur) return s;
  }
  return a.sections[a.sections.length - 1] || null;
}
