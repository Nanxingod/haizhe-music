"""乐手团基础班/进阶班分析结果的磁盘缓存。

为什么不存原始 Float32：包络约 9 轨 × 5000 帧，直接 JSON 是几 MB；
量化成 uint8 后 base64 只有几十 KB，误差 1/255 对画面无感。
路径：<音乐目录>/乐手团/<song_id>_<mode>.json
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path

import scanner
import cache_paths


def _dir() -> Path:
    return cache_paths.sub("乐手团")


def _path(song_id: str, mode: str) -> Path:
    safe_mode = "advanced" if mode == "advanced" else "basic"
    return _dir() / f"{song_id}_{safe_mode}.json"


def get(song_id: str, mode: str) -> dict | None:
    p = _path(song_id, mode)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def put(song_id: str, mode: str, payload: dict) -> int:
    d = _dir()
    d.mkdir(parents=True, exist_ok=True)
    p = _path(song_id, mode)
    # 并发写同一首歌时不要共用 tmp（两个 tab / 预取 + 手动打开）
    tmp = p.with_name(f"{p.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    tmp.write_text(data, encoding="utf-8")
    os.replace(tmp, p)
    return len(data)


def clear_cache() -> None:
    """内存里没有缓存；换曲库时旧文件留在旧目录，不主动删用户数据。"""
    return
