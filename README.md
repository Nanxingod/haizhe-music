# 🎵 海蜇音乐播放器 (HaiZhe Music Player)

> 本地音乐播放器 · Electron 桌面端 + Web 网页端 · Apple Music 风格 · 桌面歌词悬浮窗

一个基于 **Python FastAPI + React + Electron** 的本地音乐播放器：扫描本地 MP3，自动读取 ID3 封面与同名 LRC 歌词；支持收藏与歌单、拼音搜索、AI 相关视频检索、人声分离与旋律、系统媒体键，以及用 DeepSeek 给曲库做「音乐画像」。

> 📖 **想改代码？** 看 [DEV_GUIDE.md](DEV_GUIDE.md) —— 逐文件讲解实现细节、数据流、设计决策与踩坑记录。本文档只讲"是什么、怎么跑"。

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.9+-blue?logo=python" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react" />
  <img src="https://img.shields.io/badge/Electron-42-47848F?logo=electron" />
  <img src="https://img.shields.io/badge/FastAPI-0.115-teal?logo=fastapi" />
</p>

---

## ✨ 功能一览

| 模块 | 功能 |
|------|------|
| 🎵 播放引擎 | MP3 流式播放（HTTP Range 请求 + 128KB 缓冲）、进度拖拽、音量调节/静音、音量记忆 |
| 🔀 播放模式 | 顺序播放 / 列表循环 / 单曲循环 / 随机播放 · 模式记忆持久化 |
| 🎛️ 音效引擎 | 倍速 0.5–2x · 升降 KEY ±12 半音 · 小黄人变声 · 参数持久化 |
| 📚 收藏与歌单 | 「我喜欢」收藏 · 自建歌单（一首可进多个组）· 最近播放 500 条 · 底栏一键收藏 |
| 📚 收藏与歌单 | 「我喜欢」收藏 · 自建歌单（一首可进多个组）· 最近播放 500 条 · 底栏一键收藏 |
| 🎤 音轨切换 | 原唱 / 人声 / 伴奏三轨自由切换（AI 人声分离） · 切轨保留播放进度 |
| 🔎 相关视频 | **双击歌名**搜这首歌（现场/翻唱/MV），**双击歌手名**搜这位歌手；两个面板互斥，B站+抖音直达链接 |
| 👤 歌手简介 | 歌手页顶部显示中文简介 / 别名 / 粉丝数 / 作品数（网易云公开接口，免费无需 key） |
| 🧩 功能组件 | 人声分离/旋律依赖的模型**不随程序下载**：旋律约 150MB、分离约 2.5GB，用到时点一下就装 |
| 🎚 高质量分离 | 选「高质量」且模型未下载时，按钮直接变成「下载高质量模型（102MB）」，下完即用 |
| 🔎 拼音搜索 | 歌名/歌手支持全拼与首字母（`zjl` → 周杰伦、`qt` → 晴天） |
| 🧠 音乐画像 | 曲库风格饼图 / 偏好标签 / 常听歌手 / 「可能想听」推荐（DeepSeek 分批打标，增量缓存） |
| 🎼 乐手团 | **基础班**：任意歌可看、**不需要分离**（人声用混音估计），人声逐音符 + 8 频段音符块 + 段落条 + 右侧歌词断句 + 随封面取色的氛围光；**进阶班**：4 轨分离后，人声/贝斯逐音符、鼓拆三件、其他拆三段（四轨压成 MP3 192k，约 20MB/首） |
| 🎧 系统媒体控制 | 耳机线控 / 键盘媒体键控制播放；Win 音量条显示「正在播放」（封面+进度） |
| 🎼 旋律 | 底栏「旋律」按钮 → 音高走向图（piano-roll + A4 音名），跟随播放滚动并高亮当前歌词 |
| 🎨 皮肤 | 默认 / 海洋 / 森林三套，换的是主题色·弹层底色·按键·选中态，不只是背景图 |
| 📝 歌词系统 | LRC 文件解析 · 全屏歌词滚动高亮 · 点击歌词行跳转 · 自动居中滚动 |
| 🖼️ 封面系统 | MP3 ID3 内嵌封面提取 · 150px 磁盘缓存秒加载 · 全屏原图按需读取 |
| 🎤 歌手分类 | 按首字母分组 · 多歌手智能拆分（`徐良、阿悄` → 两个独立歌手） |
| 🔍 搜索 | 实时搜索歌名/歌手 |
| 🎨 背景 DIY | 三区域独立背景（主页/侧边栏/全屏播放） · 本地上传替换 · 亮度调节 |
| ✍️ 字体系统 | 8 款中文字体可选 · 界面/标题/歌词三类独立配置 · 即时生效 |
| 🪟 桌面歌词 | Electron 原生透明置顶窗口 · 自定义颜色/字号/背景深度 · **可锁定（鼠标穿透）防误触** · 打游戏也能看歌词 |
| 📱 响应式 | PC + 手机浏览器均可访问（同 WiFi） |
| 📦 播放记忆 | 关闭应用 → 下次启动自动恢复到上次播放的歌和模式 |

---

## 📸 界面展示

<table>
<tr>
<td align="center"><b>🎵 主页</b><br/>全部歌曲 A-Z · 收藏 / 最近 / 歌单 / 音乐画像</td>
<td align="center"><b>📝 全屏歌词 & 桌面悬浮窗</b><br/>左封面 · 右歌词 · 左下角独立歌词窗</td>
<td align="center"><b>⚙️ 设置</b><br/>皮肤 · 三区域背景 · 字体 · 悬浮窗调色</td>
</tr>
<tr>
<td><img src="images/主页.png" alt="主页" width="100%" /></td>
<td><img src="images/词和桌面歌词.png" alt="词和桌面歌词" width="100%" /></td>
<td><img src="images/设置.png" alt="设置" width="100%" /></td>
</tr>
</table>

---

## 🏗️ 技术架构

```
┌──────────────────────────────────────────────────┐
│                  Electron Shell                    │
│  ┌─────────────┐  ┌──────────┐  ┌─────────────┐  │
│  │  main.js    │  │ preload  │  │ lyrics.html │  │
│  │ 窗口管理     │  │ IPC 桥接  │  │ 桌面歌词窗   │  │
│  └──────┬──────┘  └──────────┘  └─────────────┘  │
│         │ spawn                                    │
├─────────┼─────────────────────────────────────────┤
│    ┌────▼───────────────────────────────────┐     │
│    │       React 19 + TypeScript             │     │
│    │  Vite · Tailwind CSS · Framer Motion    │     │
│    │  ┌──────┐ ┌──────┐ ┌───────────────┐   │     │
│    │  │Player│ │Search│ │Settings(字体/背景)│  │     │
│    │  │ Bar  │ │ Page │ │               │   │     │
│    │  └──────┘ └──────┘ └───────────────┘   │     │
│    └────────────────┬───────────────────────┘     │
└─────────────────────┼─────────────────────────────┘
                      │ HTTP (localhost:18765)
┌─────────────────────┼─────────────────────────────┐
│           ┌─────────▼──────────────────────┐      │
│           │   FastAPI (Python)              │      │
│           │  · 流媒体 (Range 请求)          │      │
│           │  · ID3 元数据 / APIC 封面提取   │      │
│           │  · LRC 歌词解析                 │      │
│           │  · 封面磁盘缓存 (150px JPEG)    │      │
│           │  · GZip 压缩 · 定时 GC          │      │
│           └────────────────────────────────┘      │
│                      后端                          │
└───────────────────────────────────────────────────┘
```

### 技术选型

| 层 | 技术 | 理由 |
|----|------|------|
| **后端** | FastAPI + uvicorn | 高性能异步 HTTP，原生 Range 请求支持 |
| **元数据** | mutagen (Pillow) | Python 最成熟的 MP3/ID3 库 |
| **前端** | React 19 + TypeScript | 组件化开发，类型安全 |
| **样式** | Tailwind CSS | 原子化 CSS，Apple Music 暗色风格 |
| **动画** | Framer Motion | 列表入场动画、歌词过渡 |
| **桌面壳** | Electron 42 | 跨平台桌面打包 + 原生透明歌词窗口 |
| **IPC** | Electron contextBridge | 安全进程间通信 |

---

## ⚡ 核心实现原理

### 1. 流媒体播放（HTTP Range 请求）

```
前端 <audio> 标签请求 /api/stream/{id}
  → 浏览器自动发 Range: bytes=0-xxx
  → FastAPI 解析 → f.seek(start) → 128KB 块读取 → StreamingResponse 206
```

支持拖拽进度条时浏览器发起多次 Range 请求，后端直接从文件偏移量读取，无需预加载整个 MP3。10MB 歌曲从 ~1280 次 `read()` 降到 ~80 次。

### 2. 封面提取与缓存

```
启动扫描：
  遍历 MP3 → mutagen.ID3 读取 APIC 帧 → Pillow 缩放到 150×150
  → JPEG 存入 <音乐目录>/海蜇缓存/封面/{song_id}.jpg

运行时：
  列表请求 /api/cover/{id}?size=150 → FileResponse 直接读磁盘 → <5ms
  全屏请求 /api/cover/{id}?size=500 → 从 MP3 按需提取原图 → 用完即释放
```

**之前的问题**：676 张 1000×1000 原图被 Chromium 全量解码到 GPU → 2.7GB 内存。现在列表图 150px 仅 ~90KB/张，全屏大图用 `key` 强制 React 卸载时释放，切歌后 `src=''` 主动释放 Chromium 解码位图。

### 3. 音频缓冲释放

```js
// ✅ 标准做法（修复了缓冲泄漏）
audio.src = '';        // 触发 Chromium media resource abort + 释放解码缓冲
audio.src = newUrl;    // 加载新源

// ❌ 之前的方式（有泄漏）
audio.removeAttribute('src');  // 只删 HTML 属性，JS 属性仍指向旧 URL
audio.load();                  // 行为未定义，旧缓冲可能不被释放
```

这是导致"听 50 首歌涨 500MB"的根因。`src=''` 是 Chromium 规范中明确触发媒体资源释放的标准方式，和之前修复的封面释放形成同一套内存管理策略。

### 4. 渲染性能优化

| 优化 | 效果 |
|------|------|
| `onTimeUpdate` 500ms 节流 + `timeRef` | 渲染频率减半，歌词同步零延迟（读 ref 跳过 React 链路） |
| `React.memo` 6 个核心组件 | 列表项不因 timeupdate 重渲染 |
| 稳定 `useMemo` context | 避免每次渲染生成新引用触发消费者全量重渲染 |
| 拆分 `SongListContent` memo | 676 行列表在 timeupdate 时完全跳过 VDOM diff |

### 5. 桌面歌词透明窗口

```
Electron IPC 架构：
  React (渲染进程) → ipcRenderer.send('lyric-update', { text, next })
  → main.js (主进程) → lyricWin.webContents.send('lyric-data', data)
  → lyrics.html (独立窗口) → 更新 DOM

窗口属性：
  transparent: true         → 背景完全透明
  alwaysOnTop: true         → 始终置顶（screen-saver 级别）
  frame: false              → 无边框
  skipTaskbar: true         → 不显示在任务栏
```

配置实时同步：用户改设置 → localStorage → tick 循环 500ms 比对缓存 → 仅变化时才发 IPC `lyric-config`。

### 6. 音效引擎（两层架构）

浏览器改音频有两条路，代价完全不同，所以分成两层：

```
第 1 层  原生属性层（零音质代价、无需用户手势）
   倍速 0.5–2x        → audio.playbackRate
   小黄人变声         → audio.preservesPitch = false

第 2 层  WebAudio 层（仅升降 KEY ≠ 0 时启用）
   MediaElementSource → SignalsmithStretch(WASM + AudioWorklet) → destination
```

⚠️ **音质保护原则**：`createMediaElementSource` 是**不可逆**的——一旦建立，该元素的输出就永久改道进 AudioContext。因此：

- 移调 ≠ 0 **才**建管线；移调归零立刻切回直通（`src → destination`，位透明无损）
- 从未移调过则完全不建管线，原曲走浏览器原生路径，零处理零损失
- 非手势上下文不建图（suspended 的 AudioContext 会吞掉音频导致静音），持久化恢复的移调等首次手势后再激活

变调算法从早期的 SoundTouch（ScriptProcessor / 主线程）升级为 **Signalsmith Stretch**（WASM + AudioWorklet / 音频线程），主线程卡顿不再导致爆音。

### 7. 人声/伴奏分离

```
点击分离 → POST /api/stems/{id}/separate?quality=standard|hq
        → 后端起后台线程（全局串行，防 GPU OOM）
        → 前端 2s 轮询进度
        → 产出 <音乐目录>/海蜇缓存/人声分离/<歌曲文件名>_C|_G/{vocals,instrumental}.flac
        → 播放时 /api/stream/{id}?stem=vocals|instrumental 直出 FLAC 音轨
```

分离结果用「原文件名 + 处理方式」命名（C=标准/CPU，G=高质量/GPU），便于在文件管理器里辨认；`song_id` 的映射靠每个目录里的 `meta.json` 建索引。

### 8. 相关视频检索（双击歌名 / 双击歌手名）

两个入口，**同一套管线、两个维度**，面板互斥（同时只会显示一个）：

| 触发 | 维度 | 接口 | 缓存位置 |
|---|---|---|---|
| 双击底栏**歌名** | 这首歌 | `GET /api/relinks/{song_id}` | `<音乐目录>/海蜇缓存/相关视频/<原文件名>.json` |
| 双击底栏**歌手名** | 这位歌手 | `GET /api/artist-relinks?name=` | `<音乐目录>/海蜇缓存/相关视频/歌手/<歌手名>.json` |

```
双击（歌名 / 歌手名）
  → 对应接口
      磁盘缓存（有就直接用，不花钱）
      首屏结果**立刻落盘**（标记 partial）：关窗、退出应用都不会白搜
      首屏（~1s）：规则查询词 → B站三路（现场/翻唱/MV）→ 规则打分  → 立即上屏，pending=true
      后台（~15s）：DeepSeek 规划更准的搜索词 → B站补一轮 + 抖音双查询 → DeepSeek 归类写短评 → 落盘
  → 前端每 2s 轮询，pending=false 后替换为完整结果
```

歌手维度只是把查询词从「歌名+歌手」换成「歌手」，分类/排序/缓存机制完全一致。
缓存 key 带 `scope` 前缀（`song:` / `artist:`），所以歌名和歌手名同名也不会串。

- **B站**：官方搜索接口 `search/all/v2`，免登录、免费、信息全，所以主搜 B站
  （请求会绕开系统代理直连——实测走代理 7.7s、直连 0.5s）
- **抖音**：官方接口强制登录（`status_code 2483`）、网页版是纯前端壳、搜索引擎 302 拦截。
  现在走 **DeepSeek Search**（`/v1/tools/search` + `site:douyin.com`），国内直连、约 0.5s、¥5/千次；
  **Tavily 降为可选备用通道**（国外站，7s 起且偶发 SSL 超时）
- **DeepSeek**：规划搜索词 + 归类（现场版 / 翻唱 / MV / 其他）+ 0-100 打分 + 一句短评
  （用 `effort: low`，同一批 17 条从 11.6s 降到 4.8s，质量无差别）

**检索有总预算**：首屏 8 秒、后台补齐 12 秒。超预算就用已返回的结果先渲染，
不会因为某一路慢请求把整个面板拖住。抖音没搜到就在底部标一行「暂无抖音内容」，
不报错——它本来只是点缀来源。

**关掉小窗不会中断搜索**：后台补齐跑在独立线程里，跟面板是否打开无关。
首屏（B站）结果会先写一份 `partial` 到磁盘；后台补齐完再用完整结果覆盖。
如果只跑到一半就退出（或任务表满、线程异常），下次打开会**先返回这份半成品、同时自动续跑**。

结果按 **现场版 → 优秀翻唱 → MV（只留 1 条）→ 其他相关** 分组，组内 **B站优先、抖音其次**，
每条带来源徽标、UP主、播放量、AI 短评。点击任一条用系统默认浏览器打开。

**B站结果有播放量门槛**：低于 **2000** 播放的直接丢弃（随手拍/低质搬运太多）。
想放宽或收紧，改 `backend/config.json` 的 `min_bili_play` 即可，不用动代码。

> 为什么分两段：抖音通道 5-10 秒、AI 排序 5-10 秒，串在首屏会让人以为卡死。

**缓存是持久化的**（因为搜索真实花钱，而这些结果时效性很弱）：

```
<音乐目录>/海蜇缓存/相关视频/<歌曲文件名>.json
```

面板标题下会显示「搜索于 10-30 14:10 · 本地缓存」，点右上角刷新图标才会重搜（会重新消耗额度）。
内存里只保留最近 6 份（LRU + 30 分钟 TTL），不会长期占内存；磁盘不过期，随曲库一起备份。

**需要 key**（在「设置 → AI 接口密钥」里填，写进 `backend/config.json`，该文件已被 `.gitignore` 排除）：

```json
{
  "music_dir": "D:\\你的音乐文件夹",
  "deepseek_api_key": "sk-...",
  "tavily_api_key": "tvly-..."
}
```

**填 DeepSeek 一个就够**：它同时负责 AI 归类短评和抖音搜索（DeepSeek Search）。
`tavily_api_key` 可选，只在 DeepSeek 搜索失败时兜底。

未配置也能用，只是降级：没有 DeepSeek → 只能搜 B站 + 规则排序（无短评、无抖音）。
另外，如果某首歌当时是规则版结果、之后才配了 key，读盘时会自动判定「能力已升级」并重搜。

### 12. 桌面歌词锁定

防误触用两种入口：

- **设置页 → 🪟 桌面歌词悬浮窗 → 锁定悬浮窗**（主入口，也是唯一解锁入口）
- 悬浮窗**右上角小锁**（鼠标移上去才显示），点一下直接锁

锁定后的行为：窗口 `setIgnoreMouseEvents(true)`——**鼠标事件完全穿透**，
既点不到也拖不动，打游戏时不会挡住操作。

**两个入口都能解**：

- **底栏「桌词」按钮右上角的 🔒 角标**：锁定时出现，点一下解锁（角标消失）；
  再点同一位置就落在按钮本身 = 关闭悬浮窗。未锁定时点该位置直接关闭。
- **悬浮窗自身**：**鼠标在悬浮窗任意位置连续停留 3 秒**，右上角就会出现 🔓，
  点一下即解；移出窗口后还有 4 秒宽限，不会"刚出现就点不到"。
  （未锁定时同理：鼠标进到右上角小块区域才淡出 🔒，可点锁定，别处划过不出现）

主窗口不再有额外的提示条——桌词上的锁已经说明状态，不重复打扰。

锁定状态存在 localStorage，重开悬浮窗会自动恢复。

**宽度也是自适应的**：短句窗口收窄，长句窗口自动撑宽（上限屏幕宽度）；
句子极长（超过约 60 个汉字）时整体缩小字号，保证**整句完整显示不被截断**。

### 11. 皮肤

设置页「🎨 皮肤」可选三套：**默认（玫瑰粉）/ 海洋（深海蓝＋浪花青）/ 森林（苔藓绿＋暖木金）**。

实现方式是一组 CSS 变量挂在 `<html data-skin="...">` 上：

```css
html[data-skin="ocean"] {
  --accent: #57c8f2;              /* 主题色：按钮/进度条/选中态都吃这个 */
  --skin-surface: rgba(7,32,46,.93);   /* 弹层底色 */
  --skin-border: rgba(110,210,245,.2);
  --skin-ribbon: linear-gradient(90deg, #2ee6c8, #57c8f2, #3a7bd5);  /* 弹层顶部色带 */
}
```

因为组件里早就在用 `var(--accent)`，换皮肤时**按键、进度条、选中态会一起变**，
不是只换背景图。弹层（相关视频 / 旋律 / 音效）统一用 `.glass-panel`，自动跟着换底色与色带。

桌面歌词是独立窗口（`electron/lyrics.html`），拿不到 CSS 变量，所以渲染端会把
当前皮肤色算好通过 `lyric-config` 传过去。改皮肤后需要重开一次悬浮窗。

新增皮肤：在 `index.css` 加一个 `html[data-skin="xxx"]` 块，再在 `frontend/src/skin.ts`
的 `SKINS` 里加一项即可。

### 10. 旋律（音高走向）

底栏「旋律」按钮打开，画的是**主唱的音高随时间变化**：

```
 高 ┃        ▇A4      ▇A4
    ┃   ▇G4      ▇G4
 低 ┃ ▇D4   ▇D4           ▇D4
    └─────────────────────────
      确认的方法 先解下盔甲        ← 当前歌词行
```

**必须先有人声轨**。实测对混音直接跑基频检测会锁定贝斯（《晴天》中位 82Hz，
和人声轨一致性只有 37%），所以只吃 `<音乐目录>/海蜇缓存/人声分离/<歌>_C|G/vocals.flac`。
没分离过的歌会提示「这首歌还没有分离过人声」。

音高检测：**CREPE**（torchcrepe，GPU）优先，失败退 **librosa.pyin**。
实测 4 分 48 秒的歌：CREPE/GPU **23 秒**，pyin **140 秒**，所以 CREPE 是主力。

输出：音符序列（起止/MIDI/音名如 `A4`/音分偏差）+ 按 LRC 逐行分组。
缓存在 `<音乐目录>/海蜇缓存/旋律/<原文件名>.json`，第二次 0.4 秒。

### 9. 歌手简介

进入歌手页时自动拉取，显示在歌曲列表上方：

```
GET /api/artist-info?name=周杰伦
  内存 LRU(8 条) → <音乐目录>/海蜇缓存/歌手简介/<歌手>.json → 网易云接口
    ① api/search/get?s=...&type=100   搜歌手 → id / 头像 / 粉丝数
    ② api/v1/artist/<id>              → briefDesc 中文简介 + 作品数
```

**为什么用网易云**：免费、无需 key、国内可直连、中文简介质量最好（头部歌手 600+ 字）。
对比过：维基百科 REST（国内直连不通）、MusicBrainz（中文简介基本为空）、百度百科（无官方 API，反爬）。

**质量校验**：`briefDesc` 是编辑自己填的，实测陈粒的简介是 `ok…………………………`。
所以过短 / 没中文 / 字符种类过少的直接判为无效，界面显示「暂无简介」，不会展示垃圾文本。

首次约 0.4s，缓存后约 0.1s；查不到的只做 10 分钟内存负缓存，不落盘污染目录。

---

## 📂 项目结构

```
music-player/
├── start.bat                  # 网页版启动
├── start-desktop.bat          # 桌面版启动
├── setup-first-run.bat        # 首次安装：建 .venv + 装依赖 + 可选建快捷方式
├── package.json               # Electron 入口
├── electron-builder.yml       # 打包配置
│
├── backend/
│   ├── main.py                # FastAPI 服务 (端口 18765)
│   ├── scanner.py             # MP3 扫描 · ID3 解析 · 封面预提取 · 拼音索引
│   ├── lyrics.py              # LRC 歌词解析
│   ├── library.py             # 收藏 / 歌单 / 最近播放（<音乐目录>/播放数据.json）
│   ├── lyric_fetch.py         # 歌词补齐（网易云，只补缺失 + 时长校验）
│   ├── deps.py                # 可选依赖探测与按需安装（pip / npm 两套安装器）
│   ├── insights.py            # 曲库画像（分批打标 + 增量缓存 + 推荐校验）
│   ├── melody.py              # 旋律提取（CREPE / pyin）
│   ├── separator.py           # 人声/伴奏分离（任务管理 + 结果索引）
│   ├── relinks.py             # 相关视频检索（B站 / 抖音 / DeepSeek 排序）
│   ├── artist_info.py         # 歌手简介（网易云公开接口 + 落盘缓存）
│   ├── setup_stem_models.py   # 高质量分离模型部署（下载 + PoPE 补丁）
│   ├── haizhe-backend.spec    # PyInstaller 打包配置
│   ├── haizhe-backend.spec    # PyInstaller 打包配置
│   ├── config.example.json    # 配置示例（config.json 首次运行生成，不入库）
│   ├── requirements.txt       # 必需依赖
│   ├── requirements-optional.txt  # 可选功能依赖（旋律 / 分离）
│   └── tests/                 # pytest（40 例：解析 / 搜索 / 歌单 / 画像容错 / 依赖路径 / 四轨模型 / 音域边界）
│
├── frontend/
│   ├── src/
│   │   ├── main.tsx           # React 入口
│   │   ├── App.tsx            # 路由 + 全局布局 + 背景初始化
│   │   ├── store.tsx          # 播放器状态管理 (useReducer + Context)
│   │   ├── libraryStore.tsx   # 收藏 / 歌单状态（跨页面同步）
│   │   ├── fx.ts              # 音效引擎（倍速 / 升降 KEY / 小黄人）
│   │   ├── bandStage.ts       # 乐手团：解码 + FFT + 频段能量块
│   │   ├── pipLock.ts         # 桌面歌词锁定状态同步
│   │   ├── api.ts             # 后端 API 调用
│   │   ├── types.ts           # TypeScript 类型定义
│   │   ├── components/
│   │   │   ├── Sidebar.tsx    # 侧边栏（收藏 / 最近 / 歌单 / 画像 / 搜索）
│   │   │   ├── PlayerBar.tsx  # 播放栏 + 全屏歌词页 + 桌面歌词
│   │   │   ├── FxPanel.tsx    # 音效面板（倍速/KEY/小黄人/音轨）
│   │   │   ├── MelodyPanel.tsx      # 旋律钢琴卷帘
│   │   │   ├── RelinkPanel.tsx      # 相关视频面板（双击歌名触发）
│   │   │   ├── SongList.tsx / SongMenu.tsx  # 列表与行内菜单（多页面复用）
│   │   │   ├── Onboarding.tsx       # 首次启动三步引导
│   │   │   ├── DepsMissing.tsx      # 缺组件时的一键安装卡片
│   │   │   ├── MediaSessionBridge.tsx  # 系统媒体键 / SMTC
│   │   │   └── TitleBar.tsx         # 自定义标题栏（Electron 环境）
│   │   └── pages/
│   │       ├── AllSongsPage.tsx    # 全部歌曲（A-Z 分组）
│   │       ├── ArtistsPage.tsx     # 歌手列表
│   │       ├── ArtistSongsPage.tsx # 歌手歌曲
│   │       ├── LibraryPage.tsx     # 我喜欢 / 最近播放 / 歌单
│   │       ├── InsightsPage.tsx    # 音乐画像
│   │       ├── BandPage.tsx        # 乐手团（夜间草坪舞台）
│   │       ├── SearchPage.tsx      # 搜索页
│   │       └── SettingsPage.tsx    # 设置（曲库/组件/歌词/皮肤/背景/字体）
│   └── public/bg/{main,sidebar,player}/   # 默认背景图
│
├── tools/
│   ├── media-test.ps1         # 媒体会话检测 / 媒体键模拟
│   └── fix-app-name.ps1       # 修复媒体卡片显示"未知应用"
│
├── electron/
│   ├── main.js                # Electron 主进程 · 窗口管理 · 子进程生命周期
│   ├── preload.js             # contextBridge IPC 暴露
│   └── lyrics.html            # 桌面歌词独立窗口
│
└── release/win-unpacked/      # electron-builder 打包输出
    └── HaiZhe Music.exe
```

---

## 🚀 快速开始

### 环境要求

- **Python 3.9+**
- **Node.js 18+**（桌面版必需）
- **Windows / macOS / Linux**

### 1. 一键安装（推荐）

```
双击 setup-first-run.bat
```

它会依次完成：

1. 在项目目录建 `.venv` 虚拟环境（不污染系统 Python）
2. 装后端依赖 `backend/requirements.txt`
3. 装 Electron 与前端依赖（`npm install` + `frontend/npm install`）
4. 生成 `backend/config.json`（若不存在）
5. 询问是否创建桌面快捷方式

国内网络会先问你「是否使用国内镜像」——pip 走清华源、npm 走 npmmirror、
Electron 二进制走 npmmirror，能避开大部分下载卡住的问题。

手动安装（等价）：

```bash
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r backend/requirements.txt   # Windows
# source .venv/bin/activate && pip install -r backend/requirements.txt  # macOS/Linux

npm install
cd frontend && npm install
```

### 2. 首次启动：三步向导

首次打开（曲库为空）会自动弹出向导：

| 步骤 | 内容 | 必填 |
|---|---|---|
| 1/3 音乐目录 | 填路径或「浏览…」→ 保存并扫描，显示扫到多少首 | 是（可跳过） |
| 2/3 AI 密钥 | DeepSeek 一个框即可；不填则相关视频只搜 B站 | 否 |
| 3/3 完成 | 显示曲库数量 + 开始听歌 | — |

**跳过也没关系**：「全部歌曲」页会显示醒目的「设置音乐目录」按钮，
随时可以从那里或设置页重新进入。

### 3. 启动

```bash
# 桌面版（推荐）：双击桌面「HaiZhe Music」快捷方式（无终端窗口）
# 或调试：双击 start-desktop.bat（日志写入 desktop.log）

# 网页版：双击 start.bat
#   - 已在运行的后端会被复用，不会去杀端口上的其它程序
#   - 前端固定用项目内的 vite，不依赖全局 npx
```

- **PC 访问**：`http://localhost:5173`
- **手机访问**：`http://<你的电脑IP>:5173`（同 WiFi；需把 vite 的 `--host` 改为 `0.0.0.0`）

### 4. 可选功能（默认不装）

旋律、人声分离依赖较大的模型，**不随程序下载**，只听歌完全不需要：

> 打开 **设置 → 🧩 功能组件**，缺什么点「安装」即可；装完自动重试，不用重启。

| 功能 | 依赖 | 体积 |
|---|---|---|
| 旋律（音高走向图） | `librosa`（`torchcrepe` 为加速项） | 约 150MB（不含 torch） |
| 人声 / 伴奏分离 | `torch` + `audio-separator` | 约 2.5GB（CPU 版约 200MB）；FLAC 母带可另存/覆盖为 320k MP3，也可重分离 FLAC 恢复双版本 |
| 四轨分离（鼓/贝斯/其他/人声） | Demucs v4 ft 权重 | 约 320MB（首次分离时自动下载）；结果 192k MP3，约 20MB/首 |
| 桌面模式（Electron） | `electron`（npm） | 约 120MB；只影响桌面壳，不装也能用浏览器版 |

**一个入口，两边一致**。界面按钮和命令行都走同一个安装器：

```bash
python backend/deps.py status          # 看组件状态、GPU / torch 实际版本、磁盘占用
python backend/deps.py install stems --cuda   # CUDA 版（N 卡）
python backend/deps.py install stems --cpu    # CPU 版（体积小、慢 10-30 倍）
python backend/deps.py install melody
python backend/deps.py clean stems     # 清分离结果缓存
```

**为什么必须选 CPU / CUDA**：Windows 上从 PyPI（以及清华等镜像）拿到的 torch
**一定是 CPU 版**，CUDA 版只在 `download.pytorch.org`。不区分就会出现
"装好了、界面显示已安装，但 `torch.cuda.is_available()` 永远 False"。
安装器会在装完回读真实版本，装错变体会直接报错而不是静默通过。

**依赖装在哪（它不是虚拟环境）**：默认 `%LOCALAPPDATA%\Haizhe\deps`，
是一个用 `pip --target` 写入的**裸目录**，后端启动时挂到 `sys.path`。
它没有独立的 `python.exe`，也不做环境隔离 —— 别的项目看不到它，
`pip list` 也列不出来。想换位置（比如 D 盘）：

```bash
python backend/deps.py dir D:\Haizhe\deps    # 写入 config.json，重启后端生效
# 或设环境变量 HAIZHE_DEPS_DIR，优先级更高
```

换目录**不会自动搬运**已装的包；要么重装，要么手动移动整个目录后改配置。

**GPU 加速**（NVIDIA，高质量模型约 30-60 秒/首；CPU 需 20-40 分钟）：
按上面 `--cuda` 安装即可。已经装错的，重新执行一次 `install ... --cuda` 会覆盖。

**四轨（Demucs v4 ft）**：效果 → 音轨 → 选「4 轨」，首次会下载约 320MB 权重。
产出 `drums / bass / other / vocals`，外加合成的 `instrumental`（三者相加）。
GPU 上 2–3 分钟的歌约 30–50 秒；CPU 约 10–20 分钟。
权重来自 Meta 的 CDN，配置 yaml 由程序自己生成（不依赖 GitHub 连通性）。

**高质量模型（BS PolarFormer 102MB）**：在「效果 → 音轨」选「高质量」时，
若模型未下载，按钮会变成「下载高质量模型」，点一下即可（内置脚本，幂等）。
命令行等价：`python backend/setup_stem_models.py`。

分离结果持久化在 `<音乐目录>/海蜇缓存/人声分离/<文件名>_C|G/`，随曲库迁移。

### 4.1 磁盘占用：什么在 C 盘，什么在 D 盘

这个项目**默认只把极小的东西放 C 盘**，重型文件都在你自己的目录里：

| 位置 | 典型大小 | 说明 |
|---|---|---|
| `%APPDATA%\haizhe-music` | 约 100MB | Electron 缓存（Cache / Code Cache / GPUCache），可再生 |
| `D:\Haizhe\deps`（可配置） | 约 7.1GB | 功能组件（torch/audio-separator 等），**不在源码树** |
| `D:\Haizhe\models`（可配置） | 约 1.2GB | 高质量/四轨分离模型 |
| `<音乐目录>\海蜇缓存` | 随使用增长 | 分离结果 / 旋律 / 画像 / 封面缩略图，跟着曲库走 |
| `<项目>\backend\vendor` | 旧版位置 | 已迁移；新机器不再使用，存在时后端仍兼容 |

想彻底不让依赖落 C 盘：

```bash
python backend/deps.py dir D:\Haizhe\deps    # 写进 config.json，重启后端生效
```

> 只有 `deps_dir` 指向的位置会收到 pip 安装的包。旧版 `backend/vendor`
> 可用 `python backend/migrate_storage.py` 一次性搬到标准目录（不会动歌曲/缓存）。
> 本机已迁到 `D:\Haizhe\deps`，因此设置页不再出现「旧版组件目录」。

模型目录由 `models_dir` 控制（默认 `<deps 的父目录>/models`），
封面缩略图在 `<音乐目录>/海蜇缓存/封面`；两者都不属于可清理缓存。

---

### 5. 国内网络：镜像切换

一键安装脚本会询问，手动安装时可用：

```bash
# pip
pip install -r backend/requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple

# npm（含 Electron 二进制）
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm install --registry=https://registry.npmmirror.com
```

若 `node_modules/electron/dist/electron.exe` 不存在（二进制没下下来），
重跑 `setup-first-run.bat` 或按上面设置 `ELECTRON_MIRROR` 后 `npm install electron`。

### 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 双击快捷方式黑屏 | 看 `logs/backend.log`，多半是解释器选错或后端依赖没装；重跑 `setup-first-run.bat` |
| 只有浏览器版、没有桌面窗口 | Electron 二进制没下下来（受限网络常见）：设置 → 🧩 功能组件 → 「桌面模式（Electron）」→ 安装（自动走镜像） |
| 曲库一直 0 首 | 目录里没有 mp3（会扫子目录）；确认后点列表页右上角「刷新」 |
| 相关视频只有 B站 | 没配 DeepSeek key 时的正常降级 |
| 歌手简介空白 | 少数歌手（如陈粒）官方就是空的；配了 DeepSeek key 会用 AI 补一段并标注 |
| 旋律/分离提示缺组件 | 设置 → 🧩 功能组件 → 安装（见第 4 节） |
| 有 N 卡但分离很慢 | 装成了 CPU 版 torch：设置 → 功能组件 顶部会显示「当前是 CPU 版」，重装选 CUDA 版 |
| 想单独听/去掉鼓或贝斯 | 效果 → 音轨 → 选「4 轨」分离一次，之后可切「鼓组/贝斯/其他/人声」 |
| 想给依赖换个盘 | `python backend/deps.py dir D:\Haizhe\deps`，重启后端 |

---

### 音乐画像（彩蛋）

侧边栏「音乐画像」用 DeepSeek 给曲库打风格标签，汇总成风格占比饼图、偏好标签、
常听歌手，并生成「可能想听」推荐。

- **只上传歌名与歌手**，不上传音频、不上传文件路径
- 曲库按 **45 首/批** 分批分析：740 首约 17 批、3–4 分钟，进度实时可见
- 标签按歌曲 id **增量缓存**在 `<音乐目录>/海蜇缓存/曲库分析/标签.json`，
  新增歌曲只补跑增量；分析中断也不会白跑（每批落盘一次）
- 「可能想听」= 口味画像 + 随机场景主题 → 8 首候选 → **逐条到网易云校验**，
  曲库里已有的歌会被过滤；点「换一批」换主题重生成
- 没配 DeepSeek Key 时整块功能置灰，不影响播放；花费约几分钱/千首（按 DeepSeek 计费）

---

## 🎛️ 配置与自定义

### 背景图

三区域独立背景（主页/侧边栏/全屏播放页）：

1. 将图片放入 `frontend/public/bg/{main|sidebar|player}/`
2. 应用内点击侧边栏 ⚙️ **设置** → 可视化选择背景
3. 支持本地上传替换，选择保存在浏览器本地

### 字体

设置页提供 8 款中文字体选择：思源黑体、ZCOOL 快乐圆体、小薇体、马山手写、志莽行楷、Noto Serif SC、Noto Sans SC、系统默认。

### 桌面歌词

设置页可调节：背景深度（完全透明 ~ 深色）、字体颜色、字号、字体。

---

## 📦 打包分发

```bash
npx electron-builder --win --x64
```

输出在 `release/win-unpacked/`，复制给朋友即可使用：

1. 运行 `setup-first-run.bat`（安装 Python 依赖）
2. 修改 `resources/backend/config.json` 指向自己的音乐目录
3. 双击 `HaiZhe Music.exe` → 开听

> **局限**：当前打包版仍需目标电脑有 Python 3.9+。完全免 Python 的独立 exe 需要用 PyInstaller 编译后端，当前 Anaconda 环境有兼容问题，待后续解决。

---

## 📋 迭代精华

以下是开发过程中解决的关键技术问题：

### 内存管理攻坚

| 版本 | 问题 | 根因 | 修复 |
|------|------|------|------|
| V8-V9 | 听 1 小时内存 → 2GB+ | 676 张 1000×1000 封面全量解码到 GPU | 150px 磁盘缓存缩略图 |
| V9 | 切歌内存持续上涨 | `removeAttribute('src')` 不释放音频缓冲 | `audio.src = ''` |
| V10 | 全屏"词"缓慢泄漏 | 原图无释放机制 | `key={songId}` 强制卸载 + `src=''` cleanup |
| V10 | `key` on `<img>` 反而爆内存 | React key 变化触发重新解码管线 | 改用 `ref` + cleanup 中 `src=''` |
| V10.1 | 676 行列表每 500ms 重渲染 | 1690 闭包/秒 → GC 跟不上 | `SongListContent` memo 隔离 |

**最终稳定基线**：500MB 空闲 → 播放中 500-800MB → 不再单边上涨。

### 播放体验优化

| 问题 | 修复 |
|------|------|
| 第一首歌卡 20s | 应用启动时后台预热：fetch 歌曲列表 + 创建隐藏 `<audio>` 加载第一首到 `canplay` |
| 切歌播放延迟 | `canplay` 事件驱动播放，去掉 50ms 人为延迟 |
| 悬浮窗歌词不同步 | `useEffect` 依赖从 `currentTime` 改为 `[pipOn, songId]`，通过 `timeRef` 读实时位置 |
| 桌面歌词始终"等待播放" | IPC 消息在窗口加载完成前到达被丢弃 → `lyricReady` 标志位 + 暂存 `pendingLyricCfg` |

### 桌面体验攻坚（V11）

| 问题 | 根因 | 修复 |
|------|------|------|
| 双击快捷方式总弹终端，关终端 = 杀应用 | VBS 误用批处理语法 `%~dp0`（VBS 不展开）；VBS 内 UTF-8 中文注释被 wscript 按 GBK 解析出错 | VBS 改纯 ASCII；快捷方式指向 `wscript.exe` |
| 任务栏显示 Electron 官方图标 | 缺 AppUserModelID | `icon` + `setAppUserModelId('com.haizhe.music')` |
| 退出后 18765/5173 端口仍被占 | `shell:true` 的 `kill()` 只杀 cmd 壳，python/vite 变孤儿 | 同步 `taskkill /T /F` 杀进程树 |
| 重复启动开多个窗口 | 无单实例锁 | `requestSingleInstanceLock()` + 聚焦已有窗口 |

### 音效与音轨（V12）

| 问题 | 根因 | 修复 |
|------|------|------|
| 移调后原曲音质受损 | `createMediaElementSource` 不可逆，建了图就永久改道 | 不建图时位透明直通；移调归零立刻切回 |
| 重启后移调导致静音 | 无手势时 AudioContext 处于 suspended，会吞掉音频 | 非手势不建图，首次手势后 `gestureApply()` 补建 |
| 切歌后倍速掉回 1x | `src` 重载触发 load 算法，把 `playbackRate` 重置为 `defaultPlaybackRate` | 两个属性同步设置 + `loadedmetadata` 后补应用 |
| 主线程卡顿时变调爆音 | SoundTouch 跑在 ScriptProcessor（主线程） | 换 Signalsmith Stretch（WASM + AudioWorklet，音频线程） |
| 单曲循环播完绕回同首歌不重载 | `id`/`stem` 都没变，effect 不触发 | 引入 `playToken` 自增令牌 |

### 多歌手拆分

```python
# scanner.py
ARTIST_SPLIT_RE = re.compile(r"[、,，/&]|\bfeat\.?\b", re.IGNORECASE)

"徐良、阿悄" → ["徐良", "阿悄"]   # 两个独立歌手
"汪苏泷 / BY2" → ["汪苏泷", "BY2"]
"周杰伦 feat. 蔡依林" → ["周杰伦", "蔡依林"]
```

一首歌同时出现在所有合作歌手的页面中，不会重复计数。

---

## 🔮 后续规划

- [ ] PyInstaller 打包 → 完全免 Python 的独立 .exe（`backend/haizhe-backend.spec` 已备好，打包链路待打通）
- [ ] 音效：均衡器（EQ）、混响
- [ ] 批量人声分离（当前全局串行，一次一首）
- [ ] 系统托盘 + 最小化到托盘
- [ ] 全局快捷键（播放/暂停/切歌）
- [ ] 播放历史 + 收藏
- [ ] macOS / Linux 测试与适配

---

## 📄 许可

MIT License

---

Made in China, Nan
