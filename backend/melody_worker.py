"""Melody CREPE worker：把 torch/CUDA 关进独立进程。

主后端只负责缓存和 API；需要跑旋律分析时通过 stdin/stdout JSON 行发请求。
worker 空闲 60 秒自动退出，torch/CUDA/DLL 由操作系统一次性回收。
算法不在这里改：直接调用 melody._analyze_local()，与原来完全同一条路径。
"""
from __future__ import annotations

import contextlib
import json
import os
import queue
import sys
import threading
import traceback
from pathlib import Path

BACKEND = Path(__file__).resolve().parent
sys.path.insert(0, str(BACKEND))
# 关键：把控制用的 stdin 复制到一个独立 fd，再把 fd 0 指向 DEVNULL。
# 否则 librosa/audioread 拉起的 ffmpeg 会继承“父进程仍开着的 stdin”，
# 在 Popen 持续通信时可能等 stdin 而卡死。
try:
    _CTRL = os.fdopen(os.dup(0), "rb", buffering=0)
    _null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(_null, 0)
    os.close(_null)
except Exception:
    _CTRL = None

# 协议输出必须独占 stdout；业务日志全部丢到 stderr（客户端写入日志文件）
PROTO = sys.stdout
sys.stdout = sys.stderr

import deps  # noqa: E402
deps.ensure_path()

import melody  # noqa: E402

IDLE_SEC = 60


def _reader(q: "queue.Queue") -> None:
    try:
        stream = _CTRL if _CTRL is not None else sys.stdin.buffer
        while True:
            raw = stream.readline()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                q.put(json.loads(line))
            except Exception as e:
                q.put({"_bad": str(e)})
    finally:
        q.put(None)


def main() -> None:
    q: "queue.Queue" = queue.Queue()
    threading.Thread(target=_reader, args=(q,), daemon=True).start()

    while True:
        try:
            req = q.get(timeout=IDLE_SEC)
        except queue.Empty:
            break
        if req is None:
            break
        if req.get("_bad"):
            out = {"ok": False, "error": f"bad request: {req['_bad']}"}
        else:
            try:
                cache_path = req.get("cache_path")
                lrc_path = req.get("lrc_path")
                with contextlib.redirect_stdout(sys.stderr):
                    result = melody._analyze_local(
                        song_id=req["song_id"],
                        filepath=req["filepath"],
                        title=req["title"],
                        lrc_path=lrc_path,
                        has_vocals=bool(req.get("has_vocals")),
                        audio_path=req.get("audio_path"),
                        cache_path=Path(cache_path) if cache_path else None,
                        source=req.get("source", "vocals"),
                    )
                out = {"ok": True, "result": result}
            except Exception as e:
                out = {"ok": False, "error": str(e), "trace": traceback.format_exc()}
        PROTO.write(json.dumps(out, ensure_ascii=False) + "\n")
        PROTO.flush()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc(file=sys.stderr)
        raise
