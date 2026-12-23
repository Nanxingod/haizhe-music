"""音乐目录下的缓存根：所有可再生数据统一放在 <音乐目录>/海蜇缓存/。

历史版本把缓存散在音乐目录顶层（人声分离/旋律/曲库分析/...）。
这里做一次惰性迁移：首次访问某个子目录时，如果旧目录存在且新目录不存在，
直接 os.replace 改名（同盘瞬间完成）。改不动（文件被占用）就继续用旧路径，
不影响播放，下次启动再试。
"""
from __future__ import annotations

import os
import threading
from pathlib import Path

import scanner

ROOT_NAME = "海蜇缓存"
_lock = threading.Lock()
NAMES = ("人声分离", "旋律", "乐手团", "曲库分析", "歌手简介", "相关视频", "逐字歌词")


def root() -> Path:
    return scanner.MUSIC_DIR / ROOT_NAME


def sub(name: str) -> Path:
    new = root() / name
    old = scanner.MUSIC_DIR / name
    if new.exists():
        return new
    with _lock:
        if new.exists():
            return new
        if old.exists():
            try:
                root().mkdir(parents=True, exist_ok=True)
                os.replace(old, new)
            except OSError:
                return old
    return new


def migrate_all() -> None:
    """启动时把 6 个旧顶层缓存目录一次性搬进海蜇缓存/。"""
    for name in NAMES:
        sub(name)
