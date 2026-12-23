"""逐字歌词抓取与缓存（V15.39）

来源优先级：
1. 本地 LX Music 数据库缓存（%APPDATA%/lx-music-desktop/LxDatas/lx.data.db）
   —— 只读打开，按下载记录里的文件路径映射到歌曲 id，再取 type='lxlyric' 的逐字歌词。
   用户曲库就是 LX Music 下载的，这份缓存与音频版本天然对应。
2. QQ 音乐 QRC（GetPlayLyricInfo，crypt=1 + qrc=1，定制 3DES + zlib 解密）
3. 酷狗音乐 KRC（XOR + zlib 解密）
4. 网易云音乐 YRC（/api/song/lyric/v1，只有部分歌曲有）

安全约束：
- 只写 <音乐目录>/海蜇缓存/逐字歌词/<song_id>.json
- 不碰音频文件、不改 .lrc、不写 LX 的数据库（只读连接）
"""
from __future__ import annotations

import base64
import html
import json
import os
import re
import sqlite3
import ssl
import threading
import time
import urllib.parse
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
from pathlib import Path

import cache_paths

CACHE_NAME = "逐字歌词"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")
REQ_TIMEOUT = 8.0
DUR_TOL = 8.0     # 秒；>4s 时还要求标题与歌手高度一致（见 _pick_candidate）
_SSL_UNVERIFIED = ssl._create_unverified_context()
_lx_lock = threading.Lock()
_write_lock = threading.Lock()

# ══════════════════════════════════════════════════════════════════
# 缓存读写
# ══════════════════════════════════════════════════════════════════

def cache_dir() -> Path:
    return cache_paths.sub(CACHE_NAME)


def _cache_path(song_id: str) -> Path:
    safe = re.sub(r"[^0-9a-zA-Z_-]", "_", song_id)
    return cache_dir() / f"{safe}.json"


def get_cached(song_id: str) -> dict | None:
    p = _cache_path(song_id)
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict) or not data.get("lines"):
        return None
    return data


def put_cached(song_id: str, payload: dict) -> int:
    d = cache_dir()
    d.mkdir(parents=True, exist_ok=True)
    p = _cache_path(song_id)
    tmp = p.with_name(f"{p.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with _write_lock:
        tmp.write_text(data, encoding="utf-8")
        os.replace(tmp, p)
    return len(data)


def stats(songs: list) -> dict:
    d = cache_dir()
    ids = {s.id for s in songs}
    cached = 0
    if d.is_dir():
        for f in d.glob("*.json"):
            if f.stem in ids:
                cached += 1
    lx_db = _lx_db_path()
    return {
        "total": len(ids),
        "cached": cached,
        "missing": max(0, len(ids) - cached),
        "lx_available": bool(lx_db),
    }


def to_lyrics(payload: dict) -> dict:
    """缓存结构 → 前端 Lyrics 结构（秒 + 每行 words）"""
    out_lines = []
    for row in payload.get("lines") or []:
        try:
            t, d, text, words = row
        except Exception:
            continue
        out_words = []
        for wt, off, wd in words or []:
            out_words.append({
                "t": round((t + off) / 1000.0, 3),
                "d": round(wd / 1000.0, 3),
                "text": wt,
            })
        out_lines.append({
            "time": round(t / 1000.0, 3),
            "d": round(d / 1000.0, 3),
            "text": text,
            "words": out_words,
        })
    return {
        "lines": out_lines,
        "ti": payload.get("ti"),
        "ar": payload.get("ar"),
        "al": payload.get("al"),
        "word": True,
        "source": payload.get("source"),
    }


# ══════════════════════════════════════════════════════════════════
# 统一行结构
# ══════════════════════════════════════════════════════════════════

def _assemble(raw_lines: list[dict], ti=None, ar=None, al=None) -> list[list] | None:
    """把各来源解析出的行整理成紧凑存储格式 [[t, d, text, [[wt, off, wd], ...]]]"""
    items = sorted(raw_lines, key=lambda x: x["t"])
    out: list[list] = []
    for i, ln in enumerate(items):
        t = max(0, int(ln["t"]))
        words = ln.get("words") or []
        if not words:
            text = (ln.get("text") or "").strip()
            if not text:
                continue
            nxt = items[i + 1]["t"] if i + 1 < len(items) else t + 2000
            words = [(t, max(0, int(nxt) - t), text)]
        fixed = []
        # 按时间排序但保留文本顺序（正常来源本身就是顺序的）
        for at, wd, wt in words:
            if wt == "":
                continue
            off = max(0, int(at) - t)
            fixed.append([wt, off, max(0, int(wd))])
        if not fixed:
            continue
        text = "".join(w[0] for w in fixed).strip()
        if not text:
            continue
        end = max((w[1] + w[2]) for w in fixed)
        nxt = items[i + 1]["t"] if i + 1 < len(items) else t + end
        d = max(end, max(0, int(nxt) - t)) if end <= 0 else end
        out.append([t, int(d), text, fixed])
    return out or None


def _build_payload(song_id: str, source: str, raw_lines: list[dict], matched: dict,
                   ti=None, ar=None, al=None) -> dict | None:
    lines = _assemble(raw_lines, ti, ar, al)
    if not lines or len(lines) < 2:
        return None
    word_total = sum(len(l[3]) for l in lines)
    if word_total < 4:
        return None
    return {
        "v": 1,
        "song_id": song_id,
        "source": source,
        "matched": matched,
        "ti": ti,
        "ar": ar,
        "al": al,
        "fetched_at": int(time.time()),
        "lines": lines,
    }


# ══════════════════════════════════════════════════════════════════
# LX Music 本地缓存（只读）
# ══════════════════════════════════════════════════════════════════

def _lx_db_path() -> Path | None:
    cands = []
    env = os.environ.get("HAIZHE_LX_DB")
    if env:
        cands.append(Path(env))
    appdata = os.environ.get("APPDATA")
    if appdata:
        cands.append(Path(appdata) / "lx-music-desktop" / "LxDatas" / "lx.data.db")
    home = os.environ.get("HOME") or os.path.expanduser("~")
    cands.append(Path(home) / ".config" / "lx-music-desktop" / "LxDatas" / "lx.data.db")
    for p in cands:
        try:
            if p.is_file():
                return p
        except OSError:
            pass
    return None


_lx_cache: dict = {"path": None, "mtime": 0.0, "map": None}


def _lx_connect(path: Path) -> sqlite3.Connection | None:
    last = None
    for suffix in ("?mode=ro", "?mode=ro&immutable=1"):
        try:
            uri = path.as_uri() + suffix
            con = sqlite3.connect(uri, uri=True, timeout=1.5)
            con.execute("SELECT 1 FROM lyric LIMIT 1").fetchone()
            return con
        except Exception as e:
            last = e
    return None


def _lx_download_map() -> dict[str, str]:
    """下载记录：本地文件（全路径/文件名）→ LX 歌曲 id（如 tx_xxx）"""
    path = _lx_db_path()
    if not path:
        return {}
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    with _lx_lock:
        if _lx_cache["path"] == str(path) and _lx_cache["mtime"] == mtime and _lx_cache["map"] is not None:
            return _lx_cache["map"]
        mapping: dict[str, str] = {}
        con = _lx_connect(path)
        if con is not None:
            try:
                rows = con.execute(
                    "SELECT filePath, musicInfo FROM download_list WHERE isComplate = 1"
                ).fetchall()
                for fp, mi in rows:
                    try:
                        mid = json.loads(mi).get("id") if mi else None
                    except Exception:
                        mid = None
                    if not fp or not mid:
                        continue
                    key_full = os.path.normcase(os.path.normpath(fp))
                    mapping[key_full] = mid
                    mapping["name:" + os.path.basename(fp).lower()] = mid
            except Exception:
                mapping = {}
            finally:
                try:
                    con.close()
                except Exception:
                    pass
        _lx_cache.update({"path": str(path), "mtime": mtime, "map": mapping})
        return mapping


def _lx_id_for_song(song) -> str | None:
    mapping = _lx_download_map()
    if not mapping:
        return None
    fp = getattr(song, "file_path", "") or ""
    mid = mapping.get(os.path.normcase(os.path.normpath(fp)))
    if mid:
        return mid
    return mapping.get("name:" + os.path.basename(fp).lower())


def _lx_raw_text(song) -> tuple[str | None, str | None]:
    mid = _lx_id_for_song(song)
    if not mid:
        return None, None
    path = _lx_db_path()
    if not path:
        return None, None
    con = _lx_connect(path)
    if con is None:
        return None, None
    try:
        row = con.execute(
            "SELECT text FROM lyric WHERE id = ? AND source = 'raw' AND type = 'lxlyric' LIMIT 1",
            (mid,),
        ).fetchone()
    except Exception:
        row = None
    finally:
        try:
            con.close()
        except Exception:
            pass
    if not row or not row[0]:
        return None, mid
    txt = row[0]
    # 缓存里的歌词是 base64(utf-8)；少数版本可能直接存明文
    try:
        dec = base64.b64decode(txt + "=" * ((4 - len(txt) % 4) % 4)).decode("utf-8")
        if "[" in dec:
            return dec, mid
    except Exception:
        pass
    return txt, mid


_LX_LINE_RE = re.compile(r"^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\](.*)$")
_LX_WORD_RE = re.compile(r"<(\d+),(\d+)>")


def parse_lxlyric(text: str) -> list[dict]:
    """LX Music 逐字歌词：[mm:ss.mmm]<相对行起点ms,时长ms>字..."""
    raw_lines: list[dict] = []
    offset = 0
    for raw in text.splitlines():
        s = raw.strip()
        if not s:
            continue
        mo = re.match(r"^\[offset:([+-]?\d+)\]$", s, re.I)
        if mo:
            offset = int(mo.group(1))
            continue
        m = _LX_LINE_RE.match(s)
        if not m:
            continue
        mins, secs = int(m.group(1)), int(m.group(2))
        frac = m.group(3) or "0"
        ms = int(frac.ljust(3, "0")[:3])
        t = mins * 60000 + secs * 1000 + ms + offset
        body = m.group(4)
        if not body.strip():
            continue
        stamps = list(_LX_WORD_RE.finditer(body))
        if stamps:
            words = []
            for i, st in enumerate(stamps):
                end = stamps[i + 1].start() if i + 1 < len(stamps) else len(body)
                wt = body[st.end():end]
                if wt == "":
                    continue
                rel, wd = int(st.group(1)), int(st.group(2))
                words.append((t + rel, wd, wt))
            raw_lines.append({"t": t, "words": words, "text": ""})
        else:
            raw_lines.append({"t": t, "words": [], "text": body.strip()})
    return raw_lines


def _from_lx(song) -> dict | None:
    text, mid = _lx_raw_text(song)
    if not text:
        return None
    raw = parse_lxlyric(text)
    if not raw:
        return None
    return _build_payload(song.id, "lx", raw, {"lx_id": mid})


# ══════════════════════════════════════════════════════════════════
# 匹配（避免翻唱 / Live / 钢琴版错配）
# ══════════════════════════════════════════════════════════════════

_BRACKET_RE = re.compile(r"[\(（\[【].*?[\)）\]】]")
_PUNCT_RE = re.compile(r"[\s\u3000·・,，.。!！?？:：;；'\"“”‘’\-_/\\|~～&＆+＋]")
_LATIN_TAGS = ("live", "remix", "dj", "cover", "karaoke", "instrumental", "demo", "acoustic", "piano")
_CN_TAGS = ("现场", "演唱会", "伴奏", "纯音乐", "钢琴", "翻唱", "片段", "铃声", "加速", "降调", "升调", "完整版", "重制")


def _norm_base(s: str) -> str:
    return _PUNCT_RE.sub("", _BRACKET_RE.sub("", s or "").lower())


def _norm_full(s: str) -> str:
    return _PUNCT_RE.sub("", (s or "").lower())


def _tag_set(s: str) -> set[str]:
    low = (s or "").lower()
    tags = set()
    for w in _LATIN_TAGS:
        if re.search(r"(?<![a-z])" + w + r"(?![a-z])", low):
            tags.add(w)
    for w in _CN_TAGS:
        if w in low:
            tags.add(w)
    return tags


def _title_sim(a: str, b: str) -> float:
    na, nb = _norm_base(a), _norm_base(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    fa, fb = _norm_full(a), _norm_full(b)
    r = SequenceMatcher(None, na, nb).ratio()
    if fa == fb:
        r = max(r, 0.98)
    return r


def _artist_sim(local_artist: str, cand_artists: list[str]) -> float:
    local = [x.strip() for x in re.split(r"[/、,&，;；]+", local_artist or "") if x.strip()]
    if not local:
        local = [local_artist or ""]
    best = 0.0
    for la in local:
        na = _norm_full(la)
        if not na:
            continue
        for ca in cand_artists or []:
            nb = _norm_full(ca)
            if not nb:
                continue
            if na == nb:
                best = max(best, 1.0)
            elif na in nb or nb in na:
                best = max(best, 0.85)
            else:
                best = max(best, SequenceMatcher(None, na, nb).ratio() * 0.9)
    return best


def _pick_candidate(song, cands: list[dict]) -> dict | None:
    """cands: {title, artists, dur, ...}；按时长/标题/歌手/版本标签打分"""
    local_dur = float(getattr(song, "duration", 0) or 0)
    local_tags = _tag_set(song.title)
    best = None
    best_score = 1e9
    for c in cands:
        title = c.get("title") or ""
        dur = float(c.get("dur") or 0)
        if not title:
            continue
        dur_diff = abs(dur - local_dur) if (local_dur > 0 and dur > 0) else 0.0
        if local_dur > 0 and dur > 0 and dur_diff > DUR_TOL:
            continue
        if _tag_set(title) - local_tags:
            continue
        ts = _title_sim(song.title, title)
        if ts < 0.72:
            continue
        asim = _artist_sim(song.artist, c.get("artists") or [])
        if asim < 0.35 and not (ts >= 0.96 and dur_diff <= 1.5):
            continue
        # 4~8 秒差：只放行标题/歌手都高度一致的（部分 MP3 头尾有静音或时长元数据偏差）
        if dur_diff > DUR_TOL and not (ts >= 0.98 and asim >= 0.8):
            continue
        score = (1.0 - ts) * 10.0 + (1.0 - asim) * 2.0 + dur_diff * 0.5
        if score < best_score:
            best_score = score
            best = c
    return best


# ══════════════════════════════════════════════════════════════════
# HTTP
# ══════════════════════════════════════════════════════════════════

def _http_json(url: str, data: bytes | None = None, headers: dict | None = None,
               timeout: float = REQ_TIMEOUT, ctx=None) -> dict:
    h = {"User-Agent": UA}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, data=data, headers=h)
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


# ══════════════════════════════════════════════════════════════════
# QQ 音乐 QRC
# ══════════════════════════════════════════════════════════════════

# 以下 DES 表与流程移植自 lx-music-desktop（qrcDecode.js，Apache-2.0）：
# QQ QRC 使用非标准 DES 变体（S2[23]=15、S4[53]=10），不能用标准 DES 库替代。
_SBOX = [
    [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12,
     11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1,
     7, 5, 11, 3, 14, 10, 0, 6, 13],
    [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1,
     10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15,
     4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
    [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5,
     14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6,
     9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
    [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2,
     12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10,
     10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
    [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15,
     10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14,
     2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
    [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13,
     14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5,
     15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
    [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5,
     12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4,
     10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
    [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6,
     11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10,
     8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
]
_KEY_RND_SHIFT = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
_KEY_PERM_C = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35]
_KEY_PERM_D = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3]
_KEY_COMPRESSION = [13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36, 46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31]
_QRC_KEY = b"!@#)(*$%123ZXC!@!@#)(NHL"
_M = 0xFFFFFFFF


def _u32(x: int) -> int:
    return x & _M


def _bitnum(a: bytes, b: int, c: int) -> int:
    idx = (b // 32) * 4 + 3 - ((b % 32) // 8)
    return (((a[idx] >> (7 - (b % 8))) & 1) << c) & _M


def _bitnum_intr(a: int, b: int, c: int) -> int:
    return ((a >> (31 - b)) & 1) << c


def _bitnum_intl(a: int, b: int, c: int) -> int:
    return ((_u32(a << b) & 0x80000000) >> c)


def _sbox_bit(a: int) -> int:
    return (a & 32) | ((a & 31) >> 1) | ((a & 1) << 4)


def _initial_permutation(inp: bytes) -> tuple[int, int]:
    s0 = (
        _bitnum(inp, 57, 31) | _bitnum(inp, 49, 30) | _bitnum(inp, 41, 29) | _bitnum(inp, 33, 28) |
        _bitnum(inp, 25, 27) | _bitnum(inp, 17, 26) | _bitnum(inp, 9, 25) | _bitnum(inp, 1, 24) |
        _bitnum(inp, 59, 23) | _bitnum(inp, 51, 22) | _bitnum(inp, 43, 21) | _bitnum(inp, 35, 20) |
        _bitnum(inp, 27, 19) | _bitnum(inp, 19, 18) | _bitnum(inp, 11, 17) | _bitnum(inp, 3, 16) |
        _bitnum(inp, 61, 15) | _bitnum(inp, 53, 14) | _bitnum(inp, 45, 13) | _bitnum(inp, 37, 12) |
        _bitnum(inp, 29, 11) | _bitnum(inp, 21, 10) | _bitnum(inp, 13, 9) | _bitnum(inp, 5, 8) |
        _bitnum(inp, 63, 7) | _bitnum(inp, 55, 6) | _bitnum(inp, 47, 5) | _bitnum(inp, 39, 4) |
        _bitnum(inp, 31, 3) | _bitnum(inp, 23, 2) | _bitnum(inp, 15, 1) | _bitnum(inp, 7, 0)
    )
    s1 = (
        _bitnum(inp, 56, 31) | _bitnum(inp, 48, 30) | _bitnum(inp, 40, 29) | _bitnum(inp, 32, 28) |
        _bitnum(inp, 24, 27) | _bitnum(inp, 16, 26) | _bitnum(inp, 8, 25) | _bitnum(inp, 0, 24) |
        _bitnum(inp, 58, 23) | _bitnum(inp, 50, 22) | _bitnum(inp, 42, 21) | _bitnum(inp, 34, 20) |
        _bitnum(inp, 26, 19) | _bitnum(inp, 18, 18) | _bitnum(inp, 10, 17) | _bitnum(inp, 2, 16) |
        _bitnum(inp, 60, 15) | _bitnum(inp, 52, 14) | _bitnum(inp, 44, 13) | _bitnum(inp, 36, 12) |
        _bitnum(inp, 28, 11) | _bitnum(inp, 20, 10) | _bitnum(inp, 12, 9) | _bitnum(inp, 4, 8) |
        _bitnum(inp, 62, 7) | _bitnum(inp, 54, 6) | _bitnum(inp, 46, 5) | _bitnum(inp, 38, 4) |
        _bitnum(inp, 30, 3) | _bitnum(inp, 22, 2) | _bitnum(inp, 14, 1) | _bitnum(inp, 6, 0)
    )
    return s0, s1


def _inverse_permutation(s0: int, s1: int) -> bytes:
    out = bytearray(8)
    out[3] = (_bitnum_intr(s1, 7, 7) | _bitnum_intr(s0, 7, 6) | _bitnum_intr(s1, 15, 5) | _bitnum_intr(s0, 15, 4) |
              _bitnum_intr(s1, 23, 3) | _bitnum_intr(s0, 23, 2) | _bitnum_intr(s1, 31, 1) | _bitnum_intr(s0, 31, 0)) & 0xff
    out[2] = (_bitnum_intr(s1, 6, 7) | _bitnum_intr(s0, 6, 6) | _bitnum_intr(s1, 14, 5) | _bitnum_intr(s0, 14, 4) |
              _bitnum_intr(s1, 22, 3) | _bitnum_intr(s0, 22, 2) | _bitnum_intr(s1, 30, 1) | _bitnum_intr(s0, 30, 0)) & 0xff
    out[1] = (_bitnum_intr(s1, 5, 7) | _bitnum_intr(s0, 5, 6) | _bitnum_intr(s1, 13, 5) | _bitnum_intr(s0, 13, 4) |
              _bitnum_intr(s1, 21, 3) | _bitnum_intr(s0, 21, 2) | _bitnum_intr(s1, 29, 1) | _bitnum_intr(s0, 29, 0)) & 0xff
    out[0] = (_bitnum_intr(s1, 4, 7) | _bitnum_intr(s0, 4, 6) | _bitnum_intr(s1, 12, 5) | _bitnum_intr(s0, 12, 4) |
              _bitnum_intr(s1, 20, 3) | _bitnum_intr(s0, 20, 2) | _bitnum_intr(s1, 28, 1) | _bitnum_intr(s0, 28, 0)) & 0xff
    out[7] = (_bitnum_intr(s1, 3, 7) | _bitnum_intr(s0, 3, 6) | _bitnum_intr(s1, 11, 5) | _bitnum_intr(s0, 11, 4) |
              _bitnum_intr(s1, 19, 3) | _bitnum_intr(s0, 19, 2) | _bitnum_intr(s1, 27, 1) | _bitnum_intr(s0, 27, 0)) & 0xff
    out[6] = (_bitnum_intr(s1, 2, 7) | _bitnum_intr(s0, 2, 6) | _bitnum_intr(s1, 10, 5) | _bitnum_intr(s0, 10, 4) |
              _bitnum_intr(s1, 18, 3) | _bitnum_intr(s0, 18, 2) | _bitnum_intr(s1, 26, 1) | _bitnum_intr(s0, 26, 0)) & 0xff
    out[5] = (_bitnum_intr(s1, 1, 7) | _bitnum_intr(s0, 1, 6) | _bitnum_intr(s1, 9, 5) | _bitnum_intr(s0, 9, 4) |
              _bitnum_intr(s1, 17, 3) | _bitnum_intr(s0, 17, 2) | _bitnum_intr(s1, 25, 1) | _bitnum_intr(s0, 25, 0)) & 0xff
    out[4] = (_bitnum_intr(s1, 0, 7) | _bitnum_intr(s0, 0, 6) | _bitnum_intr(s1, 8, 5) | _bitnum_intr(s0, 8, 4) |
              _bitnum_intr(s1, 16, 3) | _bitnum_intr(s0, 16, 2) | _bitnum_intr(s1, 24, 1) | _bitnum_intr(s0, 24, 0)) & 0xff
    return bytes(out)


def _des_f(state: int, key: bytes) -> int:
    state &= _M
    t1 = (
        _bitnum_intl(state, 31, 0) | ((state & 0xf0000000) >> 1) | _bitnum_intl(state, 4, 5) |
        _bitnum_intl(state, 3, 6) | ((state & 0x0f000000) >> 3) | _bitnum_intl(state, 8, 11) |
        _bitnum_intl(state, 7, 12) | ((state & 0x00f00000) >> 5) | _bitnum_intl(state, 12, 17) |
        _bitnum_intl(state, 11, 18) | ((state & 0x000f0000) >> 7) | _bitnum_intl(state, 16, 23)
    ) & _M
    t2 = (
        _bitnum_intl(state, 15, 0) | _u32((state & 0x0000f000) << 15) | _bitnum_intl(state, 20, 5) |
        _bitnum_intl(state, 19, 6) | _u32((state & 0x00000f00) << 13) | _bitnum_intl(state, 24, 11) |
        _bitnum_intl(state, 23, 12) | _u32((state & 0x000000f0) << 11) | _bitnum_intl(state, 28, 17) |
        _bitnum_intl(state, 27, 18) | _u32((state & 0x0000000f) << 9) | _bitnum_intl(state, 0, 23)
    ) & _M
    lrg = [
        (t1 >> 24) & 0xff, (t1 >> 16) & 0xff, (t1 >> 8) & 0xff,
        (t2 >> 24) & 0xff, (t2 >> 16) & 0xff, (t2 >> 8) & 0xff,
    ]
    for i in range(6):
        lrg[i] ^= key[i]
    s = (
        (_SBOX[0][_sbox_bit(lrg[0] >> 2)] << 28) |
        (_SBOX[1][_sbox_bit(((lrg[0] & 0x03) << 4) | (lrg[1] >> 4))] << 24) |
        (_SBOX[2][_sbox_bit(((lrg[1] & 0x0f) << 2) | (lrg[2] >> 6))] << 20) |
        (_SBOX[3][_sbox_bit(lrg[2] & 0x3f)] << 16) |
        (_SBOX[4][_sbox_bit(lrg[3] >> 2)] << 12) |
        (_SBOX[5][_sbox_bit(((lrg[3] & 0x03) << 4) | (lrg[4] >> 4))] << 8) |
        (_SBOX[6][_sbox_bit(((lrg[4] & 0x0f) << 2) | (lrg[5] >> 6))] << 4) |
        _SBOX[7][_sbox_bit(lrg[5] & 0x3f)]
    ) & _M
    return (
        _bitnum_intl(s, 15, 0) | _bitnum_intl(s, 6, 1) | _bitnum_intl(s, 19, 2) | _bitnum_intl(s, 20, 3) |
        _bitnum_intl(s, 28, 4) | _bitnum_intl(s, 11, 5) | _bitnum_intl(s, 27, 6) | _bitnum_intl(s, 16, 7) |
        _bitnum_intl(s, 0, 8) | _bitnum_intl(s, 14, 9) | _bitnum_intl(s, 22, 10) | _bitnum_intl(s, 25, 11) |
        _bitnum_intl(s, 4, 12) | _bitnum_intl(s, 17, 13) | _bitnum_intl(s, 30, 14) | _bitnum_intl(s, 9, 15) |
        _bitnum_intl(s, 1, 16) | _bitnum_intl(s, 7, 17) | _bitnum_intl(s, 23, 18) | _bitnum_intl(s, 13, 19) |
        _bitnum_intl(s, 31, 20) | _bitnum_intl(s, 26, 21) | _bitnum_intl(s, 2, 22) | _bitnum_intl(s, 8, 23) |
        _bitnum_intl(s, 18, 24) | _bitnum_intl(s, 12, 25) | _bitnum_intl(s, 29, 26) | _bitnum_intl(s, 5, 27) |
        _bitnum_intl(s, 21, 28) | _bitnum_intl(s, 10, 29) | _bitnum_intl(s, 3, 30) | _bitnum_intl(s, 24, 31)
    ) & _M


def _des_crypt(inp: bytes, schedule: list[bytes]) -> bytes:
    s0, s1 = _initial_permutation(inp)
    for i in range(15):
        prev = s1
        s1 = (_des_f(s1, schedule[i]) ^ s0) & _M
        s0 = prev
    s0 = (_des_f(s1, schedule[15]) ^ s0) & _M
    return _inverse_permutation(s0, s1)


def _key_schedule(key: bytes, decrypt: bool) -> list[bytes]:
    schedule = [bytearray(6) for _ in range(16)]
    c = 0
    d = 0
    for i in range(28):
        c = _u32(c | _bitnum(key, _KEY_PERM_C[i], 31 - i))
        d = _u32(d | _bitnum(key, _KEY_PERM_D[i], 31 - i))
    for i in range(16):
        sh = _KEY_RND_SHIFT[i]
        c = _u32((_u32(c << sh) | (c >> (28 - sh))) & 0xfffffff0)
        d = _u32((_u32(d << sh) | (d >> (28 - sh))) & 0xfffffff0)
        togen = 15 - i if decrypt else i
        for j in range(24):
            schedule[togen][j >> 3] |= _bitnum_intr(c, _KEY_COMPRESSION[j], 7 - (j % 8))
        for j in range(24, 48):
            schedule[togen][j >> 3] |= _bitnum_intr(d, _KEY_COMPRESSION[j] - 27, 7 - (j % 8))
    return [bytes(x) for x in schedule]


_QRC_SCHEDULES: list[list[bytes]] | None = None


def _qrc_schedules() -> list[list[bytes]]:
    global _QRC_SCHEDULES
    if _QRC_SCHEDULES is None:
        key = _QRC_KEY
        _QRC_SCHEDULES = [
            _key_schedule(key[16:24], True),
            _key_schedule(key[8:16], False),
            _key_schedule(key[0:8], True),
        ]
    return _QRC_SCHEDULES


def qrc_decrypt(value: str) -> str | None:
    clean = re.sub(r"\s+", "", value or "")
    if not clean or len(clean) % 2 or not re.fullmatch(r"[0-9a-fA-F]+", clean):
        return None
    enc = bytes.fromhex(clean)
    schedules = _qrc_schedules()
    out = bytearray()
    for i in range(0, len(enc), 8):
        block = enc[i:i + 8]
        if len(block) < 8:
            block = block + bytes(8 - len(block))
        cur = block
        for sch in schedules:
            cur = _des_crypt(cur, sch)
        out += cur
    try:
        dec = zlib.decompressobj()
        raw = dec.decompress(bytes(out)) + dec.flush()
        return raw.decode("utf-8", "replace")
    except Exception:
        return None


_QRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_QRC_WORD_RE = re.compile(r"\((\d+),(\d+)\)")


def parse_qrc(text: str) -> list[dict]:
    raw_lines: list[dict] = []
    for raw in text.splitlines():
        s = raw.strip()
        if not s:
            continue
        m = _QRC_LINE_RE.match(s)
        if not m:
            continue
        t, body = int(m.group(1)), m.group(3)
        if not body.strip():
            continue
        stamps = list(_QRC_WORD_RE.finditer(body))
        if not stamps:
            raw_lines.append({"t": t, "words": [], "text": body.strip()})
            continue
        # ⚠️ QRC 与其它格式相反：文字在前、时间戳在后，如「晴(0,160)天(160,160)」
        words = []
        prev = 0
        for st in stamps:
            wt = body[prev:st.start()]
            prev = st.end()
            if wt == "":
                continue
            words.append((int(st.group(1)), int(st.group(2)), wt))
        raw_lines.append({"t": t, "words": words, "text": ""})
    return raw_lines


def _qq_search(song) -> list[dict]:
    q = f"{song.title} {song.artist}".strip()
    url = "https://c.y.qq.com/soso/fcgi-bin/client_search_cp?" + urllib.parse.urlencode({
        "w": q, "format": "json", "p": 1, "n": 8,
    })
    d = _http_json(url, headers={"Referer": "https://y.qq.com/"})
    lst = (((d.get("data") or {}).get("song") or {}).get("list") or [])
    out = []
    for x in lst:
        try:
            out.append({
                "title": x.get("songname") or "",
                "artists": [a.get("name", "") for a in (x.get("singer") or [])],
                "dur": float(x.get("interval") or 0),
                "mid": x.get("songmid"),
                "sid": x.get("songid") or 0,
            })
        except Exception:
            continue
    return out


def _from_qq(song) -> dict | None:
    cand = _pick_candidate(song, _qq_search(song))
    if not cand or not cand.get("mid"):
        return None
    body = {
        "comm": {"ct": 24, "cv": 4747474, "uin": "0", "format": "json"},
        "req_0": {
            "module": "music.musichallSong.PlayLyricInfo",
            "method": "GetPlayLyricInfo",
            "param": {
                "songMID": cand["mid"], "songID": cand.get("sid") or 0,
                "qrc": 1, "crypt": 1, "trans": 0, "roma": 0,
            },
        },
    }
    d = _http_json(
        "https://u.y.qq.com/cgi-bin/musicu.fcg",
        data=json.dumps(body).encode("utf-8"),
        headers={"Referer": "https://y.qq.com/", "Content-Type": "application/json"},
    )
    data = (d.get("req_0") or {}).get("data") or {}
    lyric = data.get("lyric") or ""
    if not lyric:
        return None
    if not (len(lyric) > 200 and re.fullmatch(r"[0-9a-fA-F]+", lyric.strip())):
        return None                       # 只有普通 LRC，不算逐字
    plain = qrc_decrypt(lyric)
    if not plain:
        return None
    mc = re.search(r'LyricContent="(.*?)"\s*/?>', plain, re.S)
    content = html.unescape(mc.group(1)) if mc else plain
    raw = parse_qrc(content)
    if not raw:
        return None
    m = re.search(r"\[ti:([^\]]*)\]", content)
    a = re.search(r"\[ar:([^\]]*)\]", content)
    return _build_payload(song.id, "qq", raw, {
        "title": cand["title"], "mid": cand["mid"],
        "delta_sec": round(cand["dur"] - float(song.duration or 0), 1),
    }, ti=(m.group(1) if m else None), ar=(a.group(1) if a else None))


# ══════════════════════════════════════════════════════════════════
# 酷狗 KRC
# ══════════════════════════════════════════════════════════════════

_KRC_KEY = bytes([64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105])


def decode_krc(content: str) -> str | None:
    try:
        raw = base64.b64decode(content)
    except Exception:
        return None
    if len(raw) <= 4 or raw[:4] != b"krc1":
        return None
    buf = bytearray(len(raw) - 4)
    for i in range(4, len(raw)):
        buf[i - 4] = raw[i] ^ _KRC_KEY[(i - 4) % 16]
    try:
        return zlib.decompress(bytes(buf)).decode("utf-8", "replace")
    except Exception:
        return None


_KRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_KRC_WORD_RE = re.compile(r"<(\d+),(\d+),\d+>")


def parse_krc(text: str) -> tuple[list[dict], str | None, str | None]:
    raw_lines: list[dict] = []
    ti = ar = None
    for raw in text.splitlines():
        s = raw.strip()
        if not s:
            continue
        mt = re.match(r"^\[(ti|ar|al|by):([^\]]*)\]$", s, re.I)
        if mt:
            key, val = mt.group(1).lower(), mt.group(2)
            if key == "ti":
                ti = val
            elif key == "ar":
                ar = val
            continue
        m = _KRC_LINE_RE.match(s)
        if not m:
            continue
        t, body = int(m.group(1)), m.group(3)
        if not body.strip():
            continue
        stamps = list(_KRC_WORD_RE.finditer(body))
        words = []
        if stamps:
            for i, st in enumerate(stamps):
                end = stamps[i + 1].start() if i + 1 < len(stamps) else len(body)
                wt = body[st.end():end]
                if wt == "":
                    continue
                words.append((t + int(st.group(1)), int(st.group(2)), wt))
        raw_lines.append({"t": t, "words": words, "text": "" if words else body.strip()})
    return raw_lines, ti, ar


def _from_kugou(song) -> dict | None:
    q = f"{song.title} {song.artist}".strip()
    url = "https://mobilecdn.kugou.com/api/v3/search/song?" + urllib.parse.urlencode({
        "keyword": q, "page": 1, "pagesize": 8, "showtype": 1,
    })
    d = _http_json(url, ctx=_SSL_UNVERIFIED)
    info = ((d.get("data") or {}).get("info") or [])
    cands = []
    for x in info:
        fn = x.get("filename") or ""
        parts = fn.split(" - ", 1)
        if len(parts) == 2:
            artist, title = parts
        else:
            artist, title = "", fn
        cands.append({
            "title": title.strip(), "artists": [z.strip() for z in artist.split("、") if z.strip()],
            "dur": float(x.get("duration") or 0), "hash": x.get("hash"), "filename": fn,
        })
    cand = _pick_candidate(song, cands)
    if not cand or not cand.get("hash"):
        return None
    dur_ms = int(round(float(song.duration or cand["dur"]) * 1000))
    ks = _http_json("https://krcs.kugou.com/search?" + urllib.parse.urlencode({
        "ver": 1, "man": "yes", "client": "mobi", "keyword": q,
        "duration": dur_ms, "hash": cand["hash"],
    }), ctx=_SSL_UNVERIFIED)
    kcands = ks.get("candidates") or []
    if not kcands:
        return None
    last = None
    for c in kcands[:2]:
        last = c
        try:
            dl = _http_json("https://lyrics.kugou.com/download?" + urllib.parse.urlencode({
                "ver": 1, "client": "pc", "id": c["id"], "accesskey": c["accesskey"],
                "fmt": "krc", "charset": "utf8",
            }), ctx=_SSL_UNVERIFIED)
        except Exception:
            continue
        plain = decode_krc(dl.get("content") or "")
        if not plain:
            continue
        raw, ti, ar = parse_krc(plain)
        if not raw:
            continue
        payload = _build_payload(song.id, "kugou", raw, {
            "title": cand["title"], "filename": cand.get("filename"),
            "delta_sec": round(cand["dur"] - float(song.duration or 0), 1),
        }, ti=ti, ar=ar)
        if payload:
            return payload
    return None


# ══════════════════════════════════════════════════════════════════
# 网易云 YRC
# ══════════════════════════════════════════════════════════════════

_YRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_YRC_WORD_RE = re.compile(r"\((\d+),(\d+),\d+\)")


def parse_yrc(text: str) -> list[dict]:
    raw_lines: list[dict] = []
    for raw in text.splitlines():
        s = raw.strip()
        if not s:
            continue
        if s.startswith("{"):
            try:
                obj = json.loads(s)
                t = int(obj.get("t") or 0)
                txt = "".join(str(x.get("tx") or "") for x in (obj.get("c") or []))
                if txt.strip():
                    raw_lines.append({"t": t, "words": [], "text": txt.strip()})
            except Exception:
                pass
            continue
        m = _YRC_LINE_RE.match(s)
        if not m:
            continue
        t, body = int(m.group(1)), m.group(3)
        if not body.strip():
            continue
        stamps = list(_YRC_WORD_RE.finditer(body))
        if not stamps:
            raw_lines.append({"t": t, "words": [], "text": body.strip()})
            continue
        words = []
        for i, st in enumerate(stamps):
            end = stamps[i + 1].start() if i + 1 < len(stamps) else len(body)
            wt = body[st.end():end]
            if wt == "":
                continue
            words.append((int(st.group(1)), int(st.group(2)), wt))
        raw_lines.append({"t": t, "words": words, "text": ""})
    return raw_lines


def _from_netease(song) -> dict | None:
    q = f"{song.title} {song.artist}".strip()
    d = _http_json(
        "https://music.163.com/api/cloudsearch/pc?" + urllib.parse.urlencode({
            "s": q, "type": 1, "offset": 0, "limit": 8,
        }), headers={"Referer": "https://music.163.com"},
    )
    songs = ((d.get("result") or {}).get("songs") or [])
    cands = []
    for x in songs:
        cands.append({
            "title": x.get("name") or "",
            "artists": [a.get("name", "") for a in (x.get("ar") or [])],
            "dur": float(x.get("dt") or 0) / 1000.0,
            "id": x.get("id"),
        })
    cand = _pick_candidate(song, cands)
    if not cand or not cand.get("id"):
        return None
    lyr = _http_json(
        "https://music.163.com/api/song/lyric/v1?" + urllib.parse.urlencode({
            "id": cand["id"], "lv": -1, "kv": -1, "yv": -1,
        }), headers={"Referer": "https://music.163.com"},
    )
    y = ((lyr.get("yrc") or {}).get("lyric") or "").strip()
    if not y:
        return None
    raw = parse_yrc(y)
    if not raw:
        return None
    return _build_payload(song.id, "netease", raw, {
        "title": cand["title"], "id": cand["id"],
        "delta_sec": round(cand["dur"] - float(song.duration or 0), 1),
    })


# ══════════════════════════════════════════════════════════════════
# 对外入口
# ══════════════════════════════════════════════════════════════════

_NET_SOURCES = (("qq", _from_qq), ("kugou", _from_kugou), ("netease", _from_netease))


def _summary(song, payload: dict, cached: bool) -> dict:
    return {
        "ok": True,
        "cached": cached,
        "song_id": song.id,
        "source": payload.get("source"),
        "lines": len(payload.get("lines") or []),
    }


def fetch_network(song) -> dict:
    """跳过 LX 本地缓存，直接查网络。"""
    errors = {}
    for name, fn in _NET_SOURCES:
        try:
            payload = fn(song)
        except Exception as e:
            errors[name] = f"{type(e).__name__}: {e}"[:120]
            continue
        if payload:
            put_cached(song.id, payload)
            return _summary(song, payload, False)
        errors[name] = "no-word-lyric"
    return {"ok": False, "song_id": song.id, "message": "没找到匹配的逐字歌词", "errors": errors}


def fetch_one(song, force: bool = False, allow_lx: bool = True) -> dict:
    if not force:
        cached = get_cached(song.id)
        if cached:
            return _summary(song, cached, True)
    if allow_lx:
        try:
            payload = _from_lx(song)
        except Exception:
            payload = None
        if payload:
            put_cached(song.id, payload)
            return _summary(song, payload, False)
    return fetch_network(song)


def fill_batch(songs: list, limit: int = 20, force: bool = False) -> dict:
    """补齐缺失的逐字歌词。先批量查 LX 本地（快、准），剩余再联网（4 线程）。"""
    missing = [s for s in songs if force or get_cached(s.id) is None]
    todo = missing[:max(1, min(int(limit or 20), 200))]
    results: list[dict] = []
    net_todo: list = []

    if todo:
        # 阶段 1：LX 本地缓存
        for s in todo:
            if not force:
                try:
                    payload = _from_lx(s)
                except Exception:
                    payload = None
                if payload:
                    put_cached(s.id, payload)
                    results.append({**_summary(s, payload, False)})
                    continue
            net_todo.append(s)

        # 阶段 2：网络源
        if net_todo:
            def work(s):
                try:
                    return s, fetch_network(s)
                except Exception as e:
                    return s, {"ok": False, "song_id": s.id, "message": f"{type(e).__name__}: {e}"[:120]}
            with ThreadPoolExecutor(max_workers=4) as ex:
                for s, r in ex.map(work, net_todo):
                    results.append(r)

    ok_results = [r for r in results if r.get("ok")]
    by_source: dict[str, int] = {}
    for r in ok_results:
        src = r.get("source") or "?"
        by_source[src] = by_source.get(src, 0) + 1
    remaining = max(0, len(missing) - len(todo))
    return {
        "checked": len(todo),
        "filled": len(ok_results),
        "failed": len(results) - len(ok_results),
        "remaining": remaining,
        "by_source": by_source,
        "results": results[:40],
    }
