"""音乐播放器后端 - 数据模型"""
from pydantic import BaseModel
from typing import Optional


class Song(BaseModel):
    id: str
    title: str
    artist: str          # 显示用原始名（如 "徐良、阿悄"）
    artists: list[str]    # 拆分后的独立歌手名（如 ["徐良", "阿悄"]）
    file_path: str
    lrc_path: Optional[str] = None
    has_cover: bool = False
    has_lrc: bool = False
    duration: Optional[float] = None


class Artist(BaseModel):
    name: str
    song_count: int
    cover_song_id: Optional[str] = None


class LyricsWord(BaseModel):
    t: float            # 绝对开始时间（秒）
    d: float            # 持续时长（秒）
    text: str


class LyricsLine(BaseModel):
    time: float
    text: str
    d: Optional[float] = None                     # 行时长（秒），仅逐字歌词带
    words: Optional[list[LyricsWord]] = None      # 逐字时间轴，仅逐字歌词带


class Lyrics(BaseModel):
    lines: list[LyricsLine]
    ti: Optional[str] = None
    ar: Optional[str] = None
    al: Optional[str] = None
    word: bool = False                            # 是否逐字歌词
    source: Optional[str] = None                  # lx / qq / kugou / netease
