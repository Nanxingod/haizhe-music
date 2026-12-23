"""音乐播放器后端 - FastAPI 服务（V10.1 稳定版）"""

import os
import shutil
import re
import gc
import asyncio
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import StreamingResponse, FileResponse, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware

import deps
deps.ensure_path()          # 可选依赖目录（%LOCALAPPDATA%\Haizhe\deps / 兼容旧 vendor）

import scanner
from scanner import scan_all, search_songs, get_songs_by_artist
from lyrics import parse_lrc
from models import Song, Artist
import separator as stems_mod
import band_cache as band_cache_mod
import cache_paths
import relinks as relink_mod
import artist_info as artist_mod
import melody as melody_mod
import library as lib_mod
import lyric_fetch as lyric_mod
import word_lyrics as word_mod
import insights as insights_mod

ALL_SONGS: list[Song] = []
ARTISTS: list[Artist] = []


@asynccontextmanager
async def lifespan(app: FastAPI):
    """启动/关闭钩子（替代已弃用的 @app.on_event）

    合并了原来两个 startup 的职责：扫描曲库 + 周期性 GC + 后台预热。
    """
    global ALL_SONGS, ARTISTS
    ALL_SONGS, ARTISTS = scan_all()
    cache_paths.migrate_all()   # 旧顶层缓存 → 海蜇缓存/
    # 老式 song_id 命名的分离目录改为「原文件名_C/G」
    stems_mod.migrate_legacy({s.id: s.file_path for s in ALL_SONGS})
    print(f"[Server] 启动完成，{len(ALL_SONGS)} 首歌就绪")

    async def periodic_gc() -> None:
        while True:
            await asyncio.sleep(300)
            collected = gc.collect()
            if collected > 0:
                print(f"[GC] 回收 {collected} 个对象")

    gc_task = asyncio.create_task(periodic_gc())
    # GPU 预检测放后台线程：torch 导入耗时 1-2s，避免首次打开效果面板时阻塞
    threading.Thread(target=stems_mod.has_gpu, daemon=True).start()
    # 相关视频：预热 B站 连接（首次 DNS/TLS 1-2s，别让第一次双击歌名白等）
    threading.Thread(target=relink_mod.warmup, daemon=True).start()
    try:
        yield
    finally:
        gc_task.cancel()


app = FastAPI(title="小海蜇音乐播放器", version="2.3.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(GZipMiddleware, minimum_size=500)

# ═══ 可选依赖：能力探测 + 按需安装（V15）════════════════════════════

@app.get("/api/deps")
def deps_status():
    return deps.status()


@app.post("/api/deps/install")
def deps_install(body: dict):
    """variant: auto | cpu | cuda（只有需要 torch 的功能才有意义）"""
    r = deps.install(str(body.get("feature") or ""), str(body.get("variant") or "auto"))
    if not r.get("ok"):
        raise HTTPException(400, r.get("error") or "安装启动失败")
    return {"started": True, "variant": r.get("variant", "")}


@app.post("/api/deps/clean")
def deps_clean(body: dict):
    """清理可再生缓存（分离结果 / 旋律 / 画像 / 封面缩略图）"""
    r = deps.clean(str(body.get("target") or ""))
    if not r.get("ok"):
        raise HTTPException(400, r.get("error") or "清理失败")
    return r


@app.get("/api/deps/job")
def deps_job():
    return deps.job()

# ═══ 歌词补齐（V15，备用功能：只补缺失，不覆盖已有）══════════════

@app.get("/api/lyrics/missing")
def lyrics_missing(limit: int = Query(default=50, ge=1, le=500)):
    miss = [s for s in ALL_SONGS if not s.has_lrc]
    return {
        "count": len(miss),
        "songs": [{"id": s.id, "title": s.title, "artist": s.artist} for s in miss[:limit]],
    }


@app.post("/api/lyrics/fetch/{song_id}")
def lyrics_fetch_one(song_id: str):
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    return lyric_mod.fetch_one(song)


@app.post("/api/lyrics/fetch-missing")
def lyrics_fetch_missing(body: dict):
    limit = int(body.get("limit") or 20)
    return lyric_mod.fetch_missing(ALL_SONGS, limit=limit)

# ═══ 收藏 / 歌单 / 最近播放（V14.8）═══════════════════════════════

def _songs_by_id() -> dict:
    return {s.id: s for s in ALL_SONGS}


@app.get("/api/library")
def get_library():
    """导航栏用：收藏数、歌单列表（含数量）、最近播放条数"""
    return lib_mod.summary()


@app.get("/api/library/list")
def get_library_list(type: str = Query(default="favorites"), id: str = Query(default=""),
                     limit: int = Query(default=1000, ge=1, le=2000)):
    if type == "favorites":
        ids, title = lib_mod.playlist_songs(lib_mod.FAV_ID), lib_mod.FAV_NAME
    elif type == "recent":
        ids, title = lib_mod.recent_ids(limit), "最近播放"
    elif type == "playlist":
        ids, title = lib_mod.playlist_songs(id), lib_mod.playlist_name(id)
        if ids is None:
            raise HTTPException(404, "歌单不存在")
    else:
        raise HTTPException(400, "type 只能是 favorites / recent / playlist")

    by_id = _songs_by_id()
    songs = [by_id[i] for i in (ids or []) if i in by_id]
    return {"title": title, "songs": songs, "missing": len([i for i in (ids or []) if i not in by_id])}


@app.post("/api/library/favorite")
def toggle_favorite(body: dict):
    song_id = str(body.get("song_id") or "")
    if not song_id:
        raise HTTPException(400, "缺少 song_id")
    return {"on": lib_mod.toggle_favorite(song_id)}


@app.post("/api/library/playlist")
def create_playlist(body: dict):
    return lib_mod.create_playlist(str(body.get("name") or ""))


@app.patch("/api/library/playlist/{pid}")
def rename_playlist(pid: str, body: dict):
    if not lib_mod.rename_playlist(pid, str(body.get("name") or "")):
        raise HTTPException(400, "歌单不存在或名称为空")
    return {"ok": True}


@app.delete("/api/library/playlist/{pid}")
def delete_playlist(pid: str):
    if not lib_mod.delete_playlist(pid):
        raise HTTPException(404, "歌单不存在")
    return {"ok": True}


@app.post("/api/library/playlist/{pid}/toggle")
def toggle_in_playlist(pid: str, body: dict):
    song_id = str(body.get("song_id") or "")
    if not song_id:
        raise HTTPException(400, "缺少 song_id")
    on = lib_mod.toggle_in_playlist(pid, song_id)
    if on is None:
        raise HTTPException(404, "歌单不存在")
    return {"on": on}


@app.get("/api/library/song/{song_id}")
def song_playlists(song_id: str):
    """这首歌在哪些歌单里 + 是否已收藏（行内菜单用）"""
    return {"playlists": lib_mod.playlists_of(song_id), "favorite": lib_mod.is_favorite(song_id)}


@app.post("/api/library/playlist/{pid}/add")
def add_to_playlist(pid: str, body: dict):
    song_id = str(body.get("song_id") or "")
    if not song_id:
        raise HTTPException(400, "缺少 song_id")
    if lib_mod.add_to_playlist(pid, song_id) is None:
        raise HTTPException(404, "歌单不存在")
    return {"on": True}


@app.post("/api/library/playlist/{pid}/remove")
def remove_from_playlist(pid: str, body: dict):
    song_id = str(body.get("song_id") or "")
    if not song_id:
        raise HTTPException(400, "缺少 song_id")
    if lib_mod.remove_from_playlist(pid, song_id) is None:
        raise HTTPException(404, "歌单不存在")
    return {"on": False}


@app.post("/api/library/play")
def record_play(body: dict):
    """前端每次开始播放一首歌时上报（库内做 3 分钟去重）"""
    song_id = str(body.get("song_id") or "")
    if song_id:
        lib_mod.record_play(song_id)
    return {"ok": True}

@app.get("/api/insights")
def insights_state():
    """曲库画像：缓存结果 + 任务进度（前端轮询）"""
    return insights_mod.state(ALL_SONGS)


@app.post("/api/insights/analyze")
def insights_analyze(body: dict):
    """启动一次分析（后台分批打标）。body.limit 仅用于调试/试跑。"""
    return insights_mod.analyze(ALL_SONGS, limit=int(body.get("limit") or 0))


@app.post("/api/insights/recommend")
def insights_recommend(body: dict):
    """换一批「可能想听」：口味画像 + 随机主题 → LLM → 网易云逐条校验"""
    try:
        return insights_mod.recommend(ALL_SONGS, count=int(body.get("count") or 8))
    except RuntimeError as e:
        raise HTTPException(400, str(e))


@app.get("/api/artists")
async def get_artists():
    return ARTISTS


@app.get("/api/artists/{artist_name}")
async def get_artist_songs(artist_name: str):
    songs = get_songs_by_artist(ALL_SONGS, artist_name)
    if not songs:
        raise HTTPException(404, f"歌手不存在: {artist_name}")
    return [_song_public(s) for s in songs]


def _song_public(s: Song) -> dict:
    return {
        "id": s.id, "title": s.title, "artist": s.artist,
        "artists": s.artists, "has_cover": s.has_cover,
        "has_lrc": s.has_lrc, "duration": s.duration,
    }


@app.get("/api/songs")
async def get_songs(
    search: str = Query(default=""),
    limit: int = Query(default=100, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
):
    if search:
        results = search_songs(ALL_SONGS, search)
    else:
        results = ALL_SONGS
    total = len(results)
    return {
        "total": total,
        "songs": [_song_public(s) for s in results[offset : offset + limit]],
    }


@app.get("/api/songs/{song_id}")
async def get_song(song_id: str):
    for s in ALL_SONGS:
        if s.id == song_id:
            return s
    raise HTTPException(404, f"歌曲不存在: {song_id}")


STREAM_BUF = 128 * 1024


@app.get("/api/stream/{song_id}")
async def stream_audio(song_id: str, request: Request, stem: str = Query(default=""),
                       variant: str = Query(default="")):
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")

    # V12: 支持播放分离出的人声/伴奏音轨（FLAC 缓存）
    if stem in ("vocals", "instrumental", "drums", "bass", "other"):
        f = (stems_mod.preview_path(song_id, stem, variant) if variant
             else stems_mod.stems_path(song_id, stem))
        if not f or not f.exists():
            raise HTTPException(404, f"该歌曲没有可试听的{stem}音轨")
        filepath = str(f)
        mime = "audio/mpeg" if f.suffix.lower() == ".mp3" else "audio/flac"
    else:
        filepath, mime = song.file_path, "audio/mpeg"

    file_size = os.path.getsize(filepath)
    range_header = request.headers.get("range")

    if not range_header:
        return FileResponse(
            filepath, media_type=mime,
            headers={"Accept-Ranges": "bytes", "Cache-Control": "public, max-age=3600"},
        )

    range_match = re.match(r"bytes=(\d+)-(\d*)", range_header)
    if not range_match:
        return Response(status_code=416)

    start = int(range_match.group(1))
    end_str = range_match.group(2)
    end = int(end_str) if end_str else file_size - 1

    if start >= file_size or end >= file_size:
        return Response(status_code=416)

    chunk_size = end - start + 1

    def file_iterator():
        try:
            with open(filepath, "rb") as f:
                f.seek(start)
                remaining = chunk_size
                while remaining > 0:
                    buf = f.read(min(STREAM_BUF, remaining))
                    if not buf:
                        break
                    remaining -= len(buf)
                    yield buf
        except Exception as e:
            # V10.3: 磁盘 I/O 异常（杀软拦截/文件锁定）会导致流媒体静默中断
            # 浏览器端只看到截断的响应，不会触发 error 事件 → 播放器卡死无声
            print(f"[Stream] 流媒体传输中断: {e}")

    return StreamingResponse(
        file_iterator(), status_code=206, media_type=mime,
        headers={
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Accept-Ranges": "bytes",
            "Content-Length": str(chunk_size),
            "Cache-Control": "public, max-age=3600",
        },
    )


# --- 封面接口（V10.1 原版：150px 缓存 / 原图按需）---

def _extract_raw_cover(filepath: str):
    """从 MP3 提取原始封面。返回 (data, mime) 或 None。"""
    try:
        from mutagen.id3 import ID3
        tags = ID3(filepath)
        for tag in tags.values():
            if tag.FrameID == "APIC":
                return tag.data, (tag.mime or "image/jpeg")
    except Exception:
        pass
    return None


@app.get("/api/cover/{song_id}")
async def get_cover(song_id: str, size: int = Query(default=150, ge=50, le=800)):
    """提取封面。size<800=磁盘缓存缩略图(毫秒级), size=800=MP3原图(仅全屏用)"""
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    if not song.has_cover:
        raise HTTPException(404, "该歌曲没有封面")

    # 缩略图：从磁盘缓存直接返回（扫描时已预提取为 150px JPEG）
    if size < 800:
        thumb = scanner.COVER_CACHE_DIR / f"{song_id}.jpg"
        if thumb.exists():
            return FileResponse(
                thumb, media_type="image/jpeg",
                headers={"Cache-Control": "public, max-age=86400"},
            )
        raw = _extract_raw_cover(song.file_path)
        if raw:
            return Response(content=raw[0], media_type=raw[1],
                          headers={"Cache-Control": "public, max-age=86400"})
        raise HTTPException(404, "该歌曲没有封面")

    # 全屏大图：从 MP3 按需读取
    raw = _extract_raw_cover(song.file_path)
    if raw:
        return Response(content=raw[0], media_type=raw[1],
                      headers={"Cache-Control": "public, max-age=3600"})
    raise HTTPException(404, "该歌曲没有封面")


def _cache_dir_size(path) -> tuple[int, int]:
    """(bytes, files)"""
    total = 0
    count = 0
    if path and path.exists():
        for f in path.rglob("*"):
            if f.is_file():
                try:
                    total += f.stat().st_size
                    count += 1
                except OSError:
                    pass
    return total, count


def _cache_items(path, limit: int = 60) -> list[dict]:
    items = []
    if not path or not path.exists():
        return items
    def _mtime(x):
        try:
            return x.stat().st_mtime if x.is_file() else 0
        except OSError:
            return 0
    for f in sorted(path.rglob("*"), key=_mtime, reverse=True):
        if not f.is_file():
            continue
        try:
            items.append({"name": str(f.relative_to(path)), "size_mb": round(f.stat().st_size / 1048576, 2)})
        except OSError:
            pass
        if len(items) >= limit:
            break
    return items


@app.get("/api/cache/overview")
def cache_overview():
    """设置页缓存总览：每个子目录的体积/数量/最近文件。"""
    cats = []

    stems = stems_mod.list_ready()
    titles = {s.id: s.title for s in ALL_SONGS}
    stem_size = sum(int(x.get("size_mb", 0) * 1048576) for x in stems)
    cats.append({
        "key": "stems",
        "name": "人声分离",
        "path": str(stems_mod.stems_dir()),
        "size_mb": round(stem_size / 1048576, 1),
        "count": len(stems),
        "items": [{
            "id": x["song_id"],
            "name": titles.get(x["song_id"], x["song_id"]),
            "size_mb": x.get("size_mb", 0),
            "meta": " · ".join(str(v) for v in (
                {"flac": "FLAC", "mp3": "MP3"}.get(x.get("format") or "", ""),
                (x.get("bitrate") or ""),
                ("四轨" if x.get("mode") == "4" else "两轨"),
                (x.get("quality") or ""),
            ) if v),
        } for x in stems][:60],
    })

    for key, name, sub in (
        ("melody", "旋律", "旋律"),
        ("band", "乐手团分析", "乐手团"),
        ("insights", "曲库画像", "曲库分析"),
        ("artist", "歌手简介", "歌手简介"),
        ("relinks", "相关视频", "相关视频"),
    ):
        path = cache_paths.sub(sub)
        size, count = _cache_dir_size(path)
        items = _cache_items(path)
        if key == "band":
            for it in items:
                base = it["name"].split("_")[0]
                it["name"] = f"{titles.get(base, base)} · {it['name'].rsplit('_', 1)[-1].replace('.json','')}"
        cats.append({
            "key": key, "name": name, "path": str(path),
            "size_mb": round(size / 1048576, 1), "count": count, "items": items,
        })

    covers = scanner.COVER_CACHE_DIR
    csize, ccount = _cache_dir_size(covers)
    cats.append({
        "key": "covers", "name": "封面缩略图", "path": str(covers),
        "size_mb": round(csize / 1048576, 1), "count": ccount,
        "items": _cache_items(covers),
    })

    wl_path = word_mod.cache_dir()
    wsize, wcount = _cache_dir_size(wl_path)
    cats.append({
        "key": "wordlyrics", "name": "逐字歌词", "path": str(wl_path),
        "size_mb": round(wsize / 1048576, 1), "count": wcount,
        "items": _cache_items(wl_path),
    })

    total = sum(c["size_mb"] for c in cats)
    return {"root": str(cache_paths.root()), "total_mb": round(total, 1), "categories": cats}


@app.post("/api/cache/clear")
def cache_clear(kind: str = Query(default="")):
    """只清可再生缓存；不动音乐文件。"""
    if kind == "stems":
        if stems_mod.is_busy():
            raise HTTPException(409, "有分离任务正在进行，完成后再清理")
        items = stems_mod.list_ready()
        for x in items:
            stems_mod.delete_stems(x["song_id"])
        return {"ok": True, "removed": len(items)}
    mapping = {
        "melody": "旋律", "band": "乐手团", "insights": "曲库分析",
        "artist": "歌手简介", "relinks": "相关视频", "wordlyrics": "逐字歌词",
    }
    if kind == "covers":
        path = scanner.COVER_CACHE_DIR
    elif kind in mapping:
        path = cache_paths.sub(mapping[kind])
    else:
        raise HTTPException(400, "未知缓存类型")
    before, count = _cache_dir_size(path)
    if path and path.exists():
        shutil.rmtree(path, ignore_errors=True)
    return {"ok": True, "removed": count, "freed_mb": round(before / 1048576, 1)}


@app.get("/api/band/cache/{song_id}")
def band_cache_get(song_id: str, mode: str = Query(default="basic")):
    """乐手团分析缓存（基础班/进阶班）"""
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    data = band_cache_mod.get(song_id, mode)
    if data is None:
        raise HTTPException(404, "没有缓存")
    return data


@app.put("/api/band/cache/{song_id}")
def band_cache_put(song_id: str, body: dict, mode: str = Query(default="basic")):
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    size = band_cache_mod.put(song_id, mode, body)
    return {"ok": True, "bytes": size}


@app.get("/api/lyrics/{song_id}")
async def get_lyrics(song_id: str):
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    # 逐字歌词缓存优先（只读缓存；没有就用本地 .lrc）
    word = word_mod.get_cached(song.id)
    if word:
        try:
            return word_mod.to_lyrics(word)
        except Exception:
            pass
    if not song.lrc_path:
        raise HTTPException(404, "该歌曲没有歌词文件")
    try:
        return parse_lrc(song.lrc_path)
    except Exception as e:
        raise HTTPException(500, f"歌词解析失败: {e}")


# ═══ 逐字歌词（V15.39）：LX 本地缓存 → QQ QRC → 酷狗 KRC → 网易云 YRC ═══
# 只写 海蜇缓存/逐字歌词/*.json；不改音频、不改 .lrc。
@app.get("/api/word-lyrics/stats")
def word_lyrics_stats():
    return word_mod.stats(ALL_SONGS)


@app.post("/api/word-lyrics/fetch/{song_id}")
def word_lyrics_fetch(song_id: str, force: bool = Query(default=False)):
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    return word_mod.fetch_one(song, force=force)


@app.post("/api/word-lyrics/fill")
def word_lyrics_fill(body: dict):
    limit = int((body or {}).get("limit") or 20)
    force = bool((body or {}).get("force"))
    r = word_mod.fill_batch(ALL_SONGS, limit=limit, force=force)
    r["stats"] = word_mod.stats(ALL_SONGS)
    return r


# --- 背景图：默认图（frontend/public）+ 自定义上传（backend/cache/bg）---

_BG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
_BG_AREAS = ("main", "sidebar", "player")


def _bg_custom_dir(area: str) -> Path:
    return Path(__file__).parent / "cache" / "bg" / area


def _bg_public_dir(area: str) -> Path:
    return Path(__file__).parent.parent / "frontend" / "public" / "bg" / area


@app.get("/api/bg-images/{area}")
async def list_bg_images(area: str):
    """合并列出默认图（/bg/... 静态路径）与自定义上传图（/api/bg-image/... 路径）。"""
    if area not in _BG_AREAS:
        raise HTTPException(400, "area 必须是 main / sidebar / player")
    items = []
    pub = _bg_public_dir(area)
    if pub.exists():
        items += [{"name": f.stem, "file": f.name, "path": f"/bg/{area}/{f.name}", "custom": False}
                  for f in sorted(pub.iterdir()) if f.is_file() and f.suffix.lower() in _BG_EXTS]
    cus = _bg_custom_dir(area)
    if cus.exists():
        items += [{"name": f.stem, "file": f.name, "path": f"/api/bg-image/{area}/{f.name}", "custom": True}
                  for f in sorted(cus.iterdir()) if f.is_file() and f.suffix.lower() in _BG_EXTS]
    return items


@app.post("/api/bg-images/{area}")
async def upload_bg_image(area: str, request: Request, name: str = Query(default="")):
    """上传自定义背景图。body 为图片二进制，?name= 文件名（含扩展名）。"""
    if area not in _BG_AREAS:
        raise HTTPException(400, "area 必须是 main / sidebar / player")
    # 清理文件名：只留安全字符，防路径穿越
    safe = "".join(c for c in name if c.isalnum() or c in "-_.（）()[]【】 ")
    stem = Path(safe).stem or "custom"
    suffix = Path(safe).suffix.lower()
    if suffix not in _BG_EXTS:
        suffix = ".png"
    data = await request.body()
    if not data:
        raise HTTPException(400, "上传内容为空")
    if len(data) > 20 * 1024 * 1024:
        raise HTTPException(413, "图片超过 20MB 上限")
    d = _bg_custom_dir(area)
    d.mkdir(parents=True, exist_ok=True)
    # 重名时追加序号
    target = d / f"{stem}{suffix}"
    i = 1
    while target.exists():
        target = d / f"{stem}-{i}{suffix}"
        i += 1
    target.write_bytes(data)
    return {"name": target.stem, "path": f"/api/bg-image/{area}/{target.name}", "custom": True}


@app.get("/api/bg-image/{area}/{filename}")
async def get_bg_image(area: str, filename: str):
    if area not in _BG_AREAS:
        raise HTTPException(400, "area 非法")
    f = _bg_custom_dir(area) / Path(filename).name
    if not f.is_file():
        raise HTTPException(404, "图片不存在")
    mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp"}.get(f.suffix.lower(), "image/png")
    return FileResponse(str(f), media_type=mime, headers={"Cache-Control": "public, max-age=3600"})


@app.delete("/api/bg-images/{area}/{filename}")
async def delete_bg_image(area: str, filename: str):
    if area not in _BG_AREAS:
        raise HTTPException(400, "area 非法")
    f = _bg_custom_dir(area) / Path(filename).name
    if not f.is_file():
        raise HTTPException(404, "图片不存在")
    f.unlink()
    return {"ok": True}


@app.get("/api/status")
async def get_status():
    thumb_count = len(list(scanner.COVER_CACHE_DIR.glob("*.jpg"))) if scanner.COVER_CACHE_DIR.exists() else 0
    return {"songs": len(ALL_SONGS), "artists": len(ARTISTS), "music_dir": str(scanner.MUSIC_DIR), "cached_covers": thumb_count}


# --- 音乐目录设置（设置页运行时切换曲库）---

@app.get("/api/config")
async def get_config():
    # 只回 key 的「有没有配」，绝不回明文
    return {"music_dir": str(scanner.MUSIC_DIR), "relink": relink_mod.status()}


@app.post("/api/config")
def set_config(body: dict):
    """两件事共用：切换音乐目录 / 保存检索 key。
    同步 def（FastAPI 自动放线程池），冷扫描 7-14s 期间不阻塞事件循环（流媒体照常）。"""
    global ALL_SONGS, ARTISTS

    # ① 检索 key（可能和 music_dir 一起提交，也可能单独提交）
    if "deepseek_api_key" in body or "tavily_api_key" in body:
        st = relink_mod.save_keys(body.get("deepseek_api_key"), body.get("tavily_api_key"))
        relink_mod.clear_cache()          # key 变了，之前的排序结果作废
        if not str(body.get("music_dir") or "").strip():
            return {"music_dir": str(scanner.MUSIC_DIR), "relink": st,
                    "songs": len(ALL_SONGS), "artists": len(ARTISTS)}

    # ② 切换音乐目录
    new_dir = str(body.get("music_dir") or "").strip()
    if not new_dir:
        raise HTTPException(400, "music_dir 不能为空")
    ok, msg = scanner.set_music_dir(new_dir)
    if not ok:
        raise HTTPException(400, msg)
    ALL_SONGS, ARTISTS = scan_all()
    # 切换目录后必须重置索引（否则还指向旧曲库），再做老目录命名迁移
    stems_mod.reset_index()
    stems_mod.migrate_legacy({s.id: s.file_path for s in ALL_SONGS})
    # 曲库变了 → 相关视频的磁盘索引/内存缓存全部作废（磁盘文件留在原曲库目录里）
    relink_mod.clear_cache()
    artist_mod.clear_cache()
    melody_mod.clear_cache()
    lib_mod.clear_cache()
    band_cache_mod.clear_cache()
    print(f"[Config] 音乐目录已切换: {msg}，共 {len(ALL_SONGS)} 首")
    return {"music_dir": msg, "songs": len(ALL_SONGS), "artists": len(ARTISTS),
            "relink": relink_mod.status()}


# --- 相关视频推荐（V13，AI 检索现场版/翻唱）---

@app.get("/api/relinks/{song_id}")
def get_relinks(song_id: str, refresh: int = Query(default=0)):
    """两段式：首屏约 1-2 秒返回 B站结果（pending=true），
    抖音 + AI 排序在后台补齐，前端轮询本接口直到 pending=false。
    同步 def → FastAPI 放线程池，不阻塞流媒体。"""
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    return relink_mod.get_result(song_id, song.title, song.artist,
                                 filepath=song.file_path, force=bool(refresh))


@app.get("/api/melody/{song_id}")
def get_melody(song_id: str, refresh: int = Query(default=0),
               mix: int = Query(default=0)):
    """旋律：人声轨 → CREPE/pyin → 音符 + 按歌词句分组。
    首次约 20 秒（GPU），结果落盘到 <音乐目录>/旋律/，之后秒开。"""
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    return melody_mod.get(song_id, song.file_path, song.title,
                          song.lrc_path, force=bool(refresh), allow_mix=bool(mix))


@app.get("/api/notes/{song_id}")
def get_stem_notes(song_id: str, stem: str = Query(default="bass")):
    """单声部乐器的音符（贝斯/其他）：复用旋律的 f0→音符，音域按乐器放宽。"""
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    if stem not in ("bass", "other", "vocals"):
        raise HTTPException(400, "只支持 bass / other / vocals")
    return melody_mod.stem_notes(song_id, song.title, stem)


@app.get("/api/artist-relinks")
def get_artist_relinks(name: str = Query(..., min_length=1),
                       refresh: int = Query(default=0)):
    """歌手维度的相关视频（现场/翻唱/MV），逻辑与歌曲检索一致但缓存在 <相关视频>/歌手/。
    单独一条路径是为了不和 /api/relinks/{song_id} 的路径参数冲突。"""
    nm = name.strip()
    return relink_mod.get_result(nm, nm, nm, force=bool(refresh), scope="artist")


# --- 歌手简介（V13.5，网易云公开接口，免费无需 key）---

@app.get("/api/artist-info")
def get_artist_info(name: str = Query(..., min_length=1), refresh: int = Query(default=0)):
    """同步 def → 线程池；简介结果会落盘到 <音乐目录>/歌手简介/。"""
    return artist_mod.get_info(name, force=bool(refresh))


# --- 人声/伴奏分离（V12，依赖可选：pip install audio-separator）---

@app.get("/api/stems")
async def stems_list():
    return {
        "available": stems_mod.is_available(),
        "gpu": stems_mod.has_gpu(),
        "missing": deps.missing("stems"),      # 空 = 环境齐了；非空可直接引导安装
        "hq_ready": stems_mod.hq_ready(),      # 高质量模型（102MB）是否已下载
        "four_ready": stems_mod.four_stem_ready(),  # Demucs 四轨模型（约 320MB）是否已下载
        "items": stems_mod.list_ready(),
    }


@app.get("/api/stems/prepare-hq/job")
def stems_prepare_hq_job():
    """高质量模型准备进度（幂等脚本：打补丁 + 下载 102MB + 生成 yaml）"""
    return stems_mod.prepare_job()


@app.post("/api/stems/prepare-hq")
def stems_prepare_hq():
    return stems_mod.prepare_hq()


@app.get("/api/stems/{song_id}")
async def stems_status(song_id: str):
    task = stems_mod.get_task(song_id)
    ready = stems_mod.stems_path(song_id, "vocals").exists()
    # 进行中的任务优先于旧缓存（如用 HQ 重分离时，旧 standard 缓存仍存在但不能掩盖进度）
    processing = task.get("status") == "processing"
    return {
        "available": stems_mod.is_available(),
        "gpu": stems_mod.has_gpu(),
        "missing": deps.missing("stems"),
        "hq_ready": stems_mod.hq_ready(),
        "four_ready": stems_mod.four_stem_ready(),
        "status": "processing" if processing else ("ready" if ready else task.get("status", "none")),
        "progress": task.get("progress", 0) if processing else (100 if ready else task.get("progress", 0)),
        "stage": task.get("stage", ""),
        "quality": task.get("quality") if processing else (stems_mod.cached_quality(song_id) if ready else None),
        "mode": task.get("mode") if processing else (stems_mod.cached_mode(song_id) if ready else None),
        "stems": ([k for k in stems_mod.FOUR_STEMS + ["instrumental"]
                   if stems_mod.stems_path(song_id, k).exists()] if ready else []),
        "size_mb": stems_mod.cache_info(song_id)["size_mb"],
        "format": stems_mod.cache_info(song_id)["format"],
        "has_preview": stems_mod.cache_info(song_id).get("has_preview", False),
        "sig": stems_mod.stems_sig(song_id),
        "error": task.get("error"),
    }


@app.post("/api/stems/{song_id}/separate")
async def stems_start(song_id: str, quality: str = Query(default="standard"),
                      mode: str = Query(default="2"),
                      force: int = Query(default=0)):
    song = next((s for s in ALL_SONGS if s.id == song_id), None)
    if not song:
        raise HTTPException(404, "歌曲不存在")
    if not stems_mod.is_available():
        raise HTTPException(503, "后端未安装 audio-separator（pip install audio-separator）")
    if quality not in stems_mod.MODELS:
        quality = "standard"
    if mode not in ("2", "4"):
        mode = "2"
    if (not force
            and stems_mod.stems_path(song_id, "vocals").exists()
            and stems_mod.cached_mode(song_id) == mode
            and (mode == "4" or stems_mod.cached_quality(song_id) == quality)):
        return {"status": "ready", "mode": mode}
    err = stems_mod.start_separation(song_id, song.file_path, quality, mode, bool(force))
    if err:
        raise HTTPException(409, err)
    return {"status": "processing", "quality": quality, "mode": mode}


@app.delete("/api/stems/{song_id}/variant")
def stems_delete_variant(song_id: str, kind: str = Query(default="flac")):
    """只删除一个版本（flac 母带 / mp3 副本），让两个版本可独立回退"""
    return stems_mod.delete_variant(song_id, kind)


@app.post("/api/stems/{song_id}/transcode")
def stems_transcode(song_id: str, body: dict):
    """FLAC 母带 → MP3：copy=另存 320k 供 A/B，replace=覆盖省空间"""
    return stems_mod.transcode_stems(
        song_id, str(body.get("bitrate", "320k")), str(body.get("mode", "copy")))


@app.get("/api/stems/{song_id}/preview")
async def stems_preview(song_id: str, request: Request,
                        stem: str = Query(default="vocals")):
    """试听 320k 副本（支持 Range，可在播放器里拖动进度）"""
    return await stream_audio(song_id, request, stem=stem, variant="320")


@app.post("/api/stems/{song_id}/compact")
def stems_compact(song_id: str):
    """把已有的四轨 FLAC 缓存压成 MP3 192k（老缓存一键瘦身，幂等）"""
    return stems_mod.compact_four(song_id)


@app.delete("/api/stems/{song_id}")
async def stems_delete(song_id: str):
    stems_mod.delete_stems(song_id)
    return {"ok": True}


@app.post("/api/refresh")
async def refresh_songs():
    global ALL_SONGS, ARTISTS
    old_count = len(ALL_SONGS)
    ALL_SONGS, ARTISTS = scan_all()
    gc.collect()
    new_count = len(ALL_SONGS)
    print(f"[Refresh] {old_count} -> {new_count} ({(new_count - old_count):+d})")
    return {"songs": new_count, "artists": len(ARTISTS), "delta": new_count - old_count}


if __name__ == "__main__":
    import uvicorn
    import logging
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)
    # V10.2: 移除 limit_max_requests — worker 重启会导致流媒体中断
    # 引发前端 MEDIA_ERR_NETWORK → 错误处理器无限切歌的死亡螺旋
    # 个人音乐播放器无需 worker 回收；Python GC 每 5 分钟运行足够
    uvicorn.run(
        app, host="0.0.0.0", port=18765, log_level="warning",
        timeout_keep_alive=30, limit_concurrency=50,
    )
