"""人声/伴奏分离 - 基于 audio-separator（UVR 模型）

依赖（可选，装在 backend/vendor/ 本地目录，不污染系统环境）：
    python -m pip install audio-separator --target backend/vendor
GPU 加速（本机已装 CUDA 版 torch，Roformer 高质量模型自动走 GPU）：
    python -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cu126 --target backend/vendor
- 每首歌产出 FLAC（<音乐目录>/人声分离/<原文件名>_<C|G>/vocals.flac + instrumental.flac，与曲库同处持久化）
- 目录名 = 原歌曲文件名 + 处理方式：C=标准模型(CPU)，G=高质量模型(GPU)
- 质量分级：
    standard: MDX23C-8KFFT-InstVoc_HQ（MDX23C，2023，vocals SDR 11.95；CPU 约 5-15 分钟，
              相比旧 UVR-MDX-NET-Inst_HQ_3(MDX-Net 第一代/2021) 质量明显更高）
    hq:       BS PolarFormer（2025 论文 arXiv:2509.10534，Multisong vocals SDR 11.00，
              102MB float16，比旧 BS-RoFormer Viperx 1297(10.87) 更高且更省显存；
              需先运行 backend/setup_stem_models.py 下载权重并打 PoPE 补丁）
"""

import gc
import importlib.util
import json
import hashlib
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Optional

import deps
import runtime_paths

# 依赖可能已在标准目录（deps），也可能还在旧 backend/vendor
_VENDOR = deps.DEPS_DIR if deps.DEPS_DIR.is_dir() else (Path(__file__).parent / "vendor")
if _VENDOR.exists() and str(_VENDOR) not in sys.path:
    sys.path.insert(0, str(_VENDOR))

# 分离结果持久化在用户音乐目录下的「人声分离」文件夹（与歌曲同处、换机/备份曲库时跟随）。
# scanner 只扫 MUSIC_DIR 顶层的 .mp3 文件，此子目录不会被误认成歌曲。
# 目录可在设置页运行时切换，因此路径必须是动态函数而非模块常量。
import scanner
import cache_paths  # noqa: E402


def stems_dir() -> Path:
    return cache_paths.sub("人声分离")


MODEL_DIR = runtime_paths.models_dir()

# 一次性迁移：老版本把分离结果存在 backend/cache/stems/，启动时搬到新位置
_legacy_stems = Path(__file__).parent / "cache" / "stems"
if _legacy_stems.exists():
    for d in _legacy_stems.iterdir():
        if d.is_dir() and (stems_dir() / d.name / "vocals.flac").exists() is False:
            target = stems_dir() / d.name
            target.parent.mkdir(parents=True, exist_ok=True)
            d.replace(target)
    try:
        _legacy_stems.rmdir()  # 空了才删
    except OSError:
        pass

# 质量分级 → 模型文件（audio-separator 按文件名自动下载，需在 UVR 官方注册表内；
# hq 的 PolarFormer 不在注册表，靠 backend/setup_stem_models.py 一键下载+打补丁后本地加载）
MODELS = {
    "standard": "MDX23C-8KFFT-InstVoc_HQ.ckpt",
    "hq": "model_bs_polarformer_float16.ckpt",
}

_lock = threading.Lock()
# song_id -> {"status": ..., "progress": ..., "error": ..., "quality": ...}
_tasks: dict[str, dict] = {}

_gpu_available: Optional[bool] = None


def _ensure_ffmpeg() -> bool:
    """audio-separator 依赖 ffmpeg。系统没有时尝试用 imageio-ffmpeg 自带的二进制。"""
    if shutil.which("ffmpeg"):
        return True
    try:
        import imageio_ffmpeg
        exe = Path(imageio_ffmpeg.get_ffmpeg_exe())
        # 二进制名形如 ffmpeg-win-x86_64-v7.1.exe，需要复制成 ffmpeg.exe 才能被 which/"ffmpeg" 找到
        standard = exe.parent / "ffmpeg.exe"
        if not standard.exists():
            try:
                os.link(exe, standard)  # 同盘硬链接，不占额外空间
            except OSError:
                shutil.copyfile(exe, standard)
        os.environ["PATH"] = str(exe.parent) + os.pathsep + os.environ.get("PATH", "")
        return shutil.which("ffmpeg") is not None
    except Exception:
        return False


# ── 四轨（Demucs v4 ft）─────────────────────────────────────────
# htdemucs_ft = 4 个微调模型的 bag，官方权重在 Meta 的 CDN（可直连），
# 但 bag 的 yaml 只在 GitHub release 上。这里自己生成 yaml（内容就是签名列表），
# 避免 audio-separator 去 GitHub 拉配置（国内经常连不上）。
FOUR_STEM_MODEL = "htdemucs_ft.yaml"
DEMUCS_BASE = "https://dl.fbaipublicfiles.com/demucs/hybrid_transformer"
DEMUCS_PARTS = ["f7e0c4bc-ba3fe64a", "d12395a8-e57c48e6",
                "92cfc3b6-ef3bcb9c", "04573f0d-f3cf25b2"]
FOUR_STEMS = ["drums", "bass", "other", "vocals"]


def four_stem_ready() -> bool:
    """四轨模型是否已就绪（4 个权重 + 生成的 bag yaml）"""
    return ((MODEL_DIR / FOUR_STEM_MODEL).is_file()
            and all((MODEL_DIR / f"{p}.th").is_file() for p in DEMUCS_PARTS))


def _write_demucs_yaml() -> None:
    """生成 Demucs bag 配置：只写模型签名列表。

    不要写 weights：Demucs 期望的是「每个模型一组、每组长度=源数」的二维表，
    写成 [1,1,1,1] 会在 BagOfModels 里触发 len(int) 报错；省略则自动均权。
    """
    sigs = [p.split("-")[0] for p in DEMUCS_PARTS]
    (MODEL_DIR / FOUR_STEM_MODEL).write_text(
        "models: [" + ", ".join(sigs) + "]\n", encoding="utf-8")


def ensure_four_stem_model(progress=None) -> None:
    """下载四轨模型（约 320MB）。已存在的文件跳过，支持中途重试。"""
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    _write_demucs_yaml()   # 很小，直接覆盖，避免旧格式残留

    for i, part in enumerate(DEMUCS_PARTS):
        dst = MODEL_DIR / f"{part}.th"
        # 80MB 左右；小于 1MB 视为上次下载中断
        if dst.exists() and dst.stat().st_size > 1024 * 1024:
            if progress:
                progress((i + 1) / len(DEMUCS_PARTS))
            continue
        url = f"{DEMUCS_BASE}/{part}.th"
        tmp = dst.with_suffix(".th.part")
        with urllib.request.urlopen(url, timeout=120) as r, open(tmp, "wb") as f:
            while True:
                chunk = r.read(1024 * 1024)
                if not chunk:
                    break
                f.write(chunk)
        if tmp.stat().st_size < 1024 * 1024:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(f"模型下载不完整：{part}.th")
        os.replace(tmp, dst)
        if progress:
            progress((i + 1) / len(DEMUCS_PARTS))


# Demucs 的 vendored 代码用了 `match`（3.10+），而一部分用户的运行时还是 3.9。
# 这里做一次幂等补丁：只改这一处语法 + 去掉版本守卫；3.10+ 直接跳过。
_DEMUCS_MATCH_OLD = """            match source_length:
                case 2:
                    self.logger.debug("Setting source map to 2-stem...")
                    self.demucs_source_map = DEMUCS_2_SOURCE_MAPPER
                case 6:
                    self.logger.debug("Setting source map to 6-stem...")
                    self.demucs_source_map = DEMUCS_6_SOURCE_MAPPER
                case _:
                    self.logger.debug("Setting source map to 4-stem...")
                    self.demucs_source_map = DEMUCS_4_SOURCE_MAPPER"""

_DEMUCS_MATCH_NEW = """            if source_length == 2:
                self.logger.debug("Setting source map to 2-stem...")
                self.demucs_source_map = DEMUCS_2_SOURCE_MAPPER
            elif source_length == 6:
                self.logger.debug("Setting source map to 6-stem...")
                self.demucs_source_map = DEMUCS_6_SOURCE_MAPPER
            else:
                self.logger.debug("Setting source map to 4-stem...")
                self.demucs_source_map = DEMUCS_4_SOURCE_MAPPER"""

_DEMUCS_GUARD = """        if model_type == "Demucs" and sys.version_info < (3, 10):
            raise Exception("Demucs models require Python version 3.10 or newer.")"""


def _ensure_demucs_compat() -> None:
    """修 Demucs 的两个兼容问题（幂等）：

    1) torch >= 2.6 默认 weights_only=True，Demucs 的 .th 会被判为不安全拒绝加载；
    2) Python 3.9 不支持 vendored 代码里的 match 语法（3.10+ 跳过这一项）。
    """
    load_old = 'package = torch.load(path, "cpu")'
    load_new = 'package = torch.load(path, "cpu", weights_only=False)'
    states = _VENDOR / "audio_separator" / "separator" / "uvr_lib_v5" / "demucs" / "states.py"
    if states.exists():
        try:
            src = states.read_text(encoding="utf-8")
            if load_old in src:
                states.write_text(src.replace(load_old, load_new, 1), encoding="utf-8")
                print("[Stems] 已修 Demucs 权重加载（torch>=2.6 weights_only）")
        except Exception as e:  # noqa: BLE001
            print(f"[Stems] Demucs 权重加载补丁失败: {e}")

    if sys.version_info >= (3, 10):
        return
    targets = [
        _VENDOR / "audio_separator" / "separator" / "architectures" / "demucs_separator.py",
        _VENDOR / "audio_separator" / "separator" / "separator.py",
    ]
    for f in targets:
        if not f.exists():
            continue
        try:
            src = f.read_text(encoding="utf-8")
            out = src
            if "match source_length:" in out:
                out = out.replace(_DEMUCS_MATCH_OLD, _DEMUCS_MATCH_NEW, 1)
            if _DEMUCS_GUARD in out:
                out = out.replace(_DEMUCS_GUARD, "        # py3.9 兼容：已由 backend/separator.py 打过补丁", 1)
            if out != src:
                f.write_text(out, encoding="utf-8")
                print(f"[Stems] 已为 Python 3.9 打 Demucs 兼容补丁: {f.name}")
        except Exception as e:  # noqa: BLE001
            print(f"[Stems] Demucs 兼容补丁失败 {f.name}: {e}")


def _ffmpeg_exe() -> str:
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def _encode_mp3(src: Path, dst: Path, bitrate: str) -> Path:
    """按目标码率编码（CBR），不按比例缩放：码率就是每秒比特数，与曲长无关。"""
    cmd = [
        _ffmpeg_exe(), "-y", "-loglevel", "error",
        "-i", str(src), "-codec:a", "libmp3lame", "-b:a", bitrate, str(dst),
    ]
    subprocess.run(cmd, check=True, timeout=300,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if not dst.exists() or dst.stat().st_size < 4096:
        raise RuntimeError(f"压缩失败：{src.name}")
    return dst


def _to_mp3(src: Path, bitrate: str = "192k") -> Path:
    """FLAC → MP3 编码后删 FLAC（四轨默认 192k，约 100MB → 26MB）"""
    dst = src.with_suffix(".mp3")
    if dst.exists() and dst.stat().st_size > 4096:
        src.unlink(missing_ok=True)
        return dst
    _encode_mp3(src, dst, bitrate)
    src.unlink(missing_ok=True)
    return dst


def preview_path(song_id: str, stem: str, bitrate: str = "320") -> Optional[Path]:
    """设置页「试听」用：优先 320k 另存副本，其次已覆盖的 MP3"""
    d = _song_dir(song_id)
    if not d:
        return None
    for p in (d / f"{stem}.{bitrate}.mp3", d / f"{stem}.mp3"):
        if p.exists():
            return p
    return None


def transcode_stems(song_id: str, bitrate: str = "320k", mode: str = "copy") -> dict:
    """把 FLAC 母带转成 MP3。

    mode=copy    → 另存 name.320.mp3，保留 FLAC 母带（可 A/B 试听）
    mode=replace → 转成 name.mp3 并删除 FLAC（实际使用，省空间）
    """
    if bitrate not in ("192k", "256k", "320k"):
        return {"ok": False, "reason": "码率只支持 192k / 256k / 320k"}
    if mode not in ("copy", "replace"):
        return {"ok": False, "reason": "模式只支持 copy / replace"}
    d = _song_dir(song_id)
    if not d:
        return {"ok": False, "reason": "没有分离缓存"}
    names = (list(FOUR_STEMS) + ["instrumental"]) if cached_mode(song_id) == "4"         else ["vocals", "instrumental"]
    sources = [n for n in names if (d / f"{n}.flac").exists()]
    if not sources:
        return {"ok": False, "reason": "已是 MP3，没有 FLAC 母带；从 192k 升到 320k 不会恢复细节，若要 320k 请重新分离"}

    tag = bitrate.replace("k", "")
    before = sum(f.stat().st_size for f in d.glob("*") if f.suffix in (".flac", ".mp3"))
    try:
        for n in sources:
            src = d / f"{n}.flac"
            dst = d / (f"{n}.{tag}.mp3" if mode == "copy" else f"{n}.mp3")
            if mode == "copy" and dst.exists() and dst.stat().st_size > 4096:
                continue
            _encode_mp3(src, dst, bitrate)
            if mode == "replace":
                src.unlink(missing_ok=True)
                # 之前「另存」的副本也删掉，避免同一份音频存两遍
                (d / f"{n}.{tag}.mp3").unlink(missing_ok=True)
        meta_p = d / "meta.json"
        if meta_p.exists():
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
            if mode == "replace":
                meta["format"] = "mp3"
                meta["bitrate"] = bitrate
            else:
                meta["preview_bitrate"] = bitrate
            meta_p.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "reason": str(e)}
    after = sum(f.stat().st_size for f in d.glob("*") if f.suffix in (".flac", ".mp3"))
    return {"ok": True, "mode": mode, "bitrate": bitrate,
            "before_mb": round(before / 1048576, 1),
            "after_mb": round(after / 1048576, 1)}


def compact_four(song_id: str) -> dict:
    """把已有的四轨 FLAC 缓存压缩成 MP3（幂等，供老缓存一键瘦身）"""
    d = _song_dir(song_id)
    if not d or cached_mode(song_id) != "4":
        return {"ok": False, "reason": "没有四轨缓存"}
    before = sum(f.stat().st_size for f in d.glob("*") if f.suffix in (".flac", ".mp3"))
    try:
        for f in list(d.glob("*.flac")):
            _to_mp3(f)
        meta_p = d / "meta.json"
        if meta_p.exists():
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
            meta["format"] = "mp3"
            meta["bitrate"] = "192k"
            meta_p.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "reason": str(e)}
    after = sum(f.stat().st_size for f in d.glob("*") if f.suffix in (".flac", ".mp3"))
    return {"ok": True, "before_mb": round(before / 1048576, 1),
            "after_mb": round(after / 1048576, 1),
            "freed_mb": round((before - after) / 1048576, 1)}


def _mix_instrumental(out_dir: Path) -> None:
    """instrumental = drums + bass + other。

    Demucs 只给 4 条 stem，没有现成伴奏；三者相加就是原混音去掉人声。
    用 normalize=0 保持电平，否则 ffmpeg 会按输入数把音量压掉一半。
    """
    cmd = [
        _ffmpeg_exe(), "-y", "-loglevel", "error",
        "-i", str(out_dir / "drums.flac"),
        "-i", str(out_dir / "bass.flac"),
        "-i", str(out_dir / "other.flac"),
        "-filter_complex", "amix=inputs=3:duration=longest:normalize=0",
        "-c:a", "flac", str(out_dir / "instrumental.flac"),
    ]
    subprocess.run(cmd, check=True, timeout=300,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


_gpu_probe_at = 0.0


def has_gpu() -> bool:
    """是否有可用的 CUDA GPU。

    只在子进程探测 torch，绝不在长驻 Web 后端里 import torch：
    torch/CUDA/cudnn 一旦被主进程加载，提交内存会长期占住，
    即使没有真的做分离也一样。
    """
    global _gpu_available, _gpu_probe_at
    now = time.time()
    if _gpu_available is None or now - _gpu_probe_at > 120:
        try:
            _gpu_available = bool(deps.torch_state().get("cuda"))
        except Exception:
            _gpu_available = False
        _gpu_probe_at = now
    return _gpu_available


def is_available() -> bool:
    """只探测包是否安装，不 import audio_separator（它会连带加载 torch）。"""
    try:
        if importlib.util.find_spec("audio_separator") is None:
            return False
        return _ensure_ffmpeg()
    except Exception:
        return False


# ── 高质量模型（PolarFormer）就绪判断 + 一键准备（V15.1）──────────────
# 为什么需要这个：pip 装完 torch/audio-separator 只是"能跑了"，
# 但 hq 模型不在 audio-separator 的注册表里，必须额外下权重 + 打 PoPE 补丁。
# 以前这步只能让用户去命令行跑 setup_stem_models.py —— 对普通用户等于不可用。
HQ_YAML = "model_bs_polarformer_float16.yaml"
SETUP_SCRIPT = Path(__file__).parent / "setup_stem_models.py"

_prep_lock = threading.Lock()
_prep: dict = {"running": False, "done": False, "ok": False, "log": [], "error": ""}


def hq_ready() -> bool:
    """高质量模型是否已就绪（权重要有，修正版 yaml 也要有）"""
    return (MODEL_DIR / MODELS["hq"]).exists() and (MODEL_DIR / HQ_YAML).exists()


def prepare_job() -> dict:
    with _prep_lock:
        return {"running": _prep["running"], "done": _prep["done"],
                "ok": _prep["ok"], "error": _prep["error"], "log": list(_prep["log"])}


def prepare_hq() -> dict:
    """后台准备 hq 模型：打补丁 + 下载 102MB + 生成 yaml（脚本本身幂等）"""
    with _prep_lock:
        if _prep["running"]:
            return {"started": True, "already": True}
        _prep.update({"running": True, "done": False, "ok": False, "log": [], "error": ""})

    def run() -> None:
        import subprocess
        # 打包版（PyInstaller）里脚本不在磁盘上，sys.executable 是 exe 本身 ——
        # 直接跑会得到一句莫名其妙的报错，这里提前说清楚。
        if not SETUP_SCRIPT.exists():
            with _prep_lock:
                _prep.update({"running": False, "done": True, "ok": False,
                              "error": "当前是打包版，自动下载不可用；请手动把模型放到 cache/stem_models/"})
            return
        env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
        try:
            proc = subprocess.Popen(
                [sys.executable, "-u", str(SETUP_SCRIPT)],
                cwd=str(SETUP_SCRIPT.parent),
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace", env=env,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            for line in proc.stdout:
                line = line.rstrip()
                if not line:
                    continue
                with _prep_lock:
                    _prep["log"].append(line[:300])
                    del _prep["log"][:-200]        # 只留最近 200 行
            code = proc.wait()
            ok = (code == 0) and hq_ready()
            err = ""
            if not ok:
                # 把晦涩的 traceback 翻成人话：用户看到 URLError 也不知道该干什么
                tail = "\n".join(_prep["log"][-12:])
                if hq_ready():
                    err = "模型已就绪，无需重复下载"
                elif "URLError" in tail or "Tunnel connection" in tail or "timed out" in tail:
                    err = "网络不通，模型下载失败。请检查代理/网络后重试"
                elif "sha256" in tail:
                    err = "下载文件校验失败（可能被代理拦截），请重试"
                else:
                    err = "退出码 %s，模型文件未就绪" % code
            with _prep_lock:
                _prep.update({"running": False, "done": True, "ok": ok, "error": err})
        except Exception as e:
            with _prep_lock:
                _prep.update({"running": False, "done": True, "ok": False, "error": str(e)})

    threading.Thread(target=run, daemon=True).start()
    return {"started": True}


def _mode(quality: str, four: bool = False) -> str:
    """处理方式标识：standard/CPU → C，hq/GPU → G（用于分离目录命名）。
    四轨用 C4/G4 后缀，和两轨缓存区分开（两轨不会被覆盖）。"""
    base = "G" if quality == "hq" else "C"
    return base + "4" if four else base


# 分离目录名 = 「原文件名_处理方式(C/G)」，无法从目录名反推 song_id，
# 因此用各目录 meta.json 里记录的 song_id 建立索引，按 song_id 快速定位。
_song_dirs: dict[str, Path] = {}
_index_built = False


def _rebuild_index() -> None:
    """扫描 stems_dir，从各目录 meta.json 重建 song_id -> 目录 索引。"""
    global _index_built
    with _lock:
        _song_dirs.clear()
        _index_built = True
        if stems_dir().exists():
            for d in stems_dir().iterdir():
                if not d.is_dir():
                    continue
                try:
                    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
                except Exception:
                    continue
                sid = meta.get("song_id")
                if sid:
                    _song_dirs[sid] = d


def reset_index() -> None:
    """切换音乐目录时调用：清空 song_id→目录 索引与任务表。

    不重置的话 _index_built 仍是 True，_song_dir 会一直返回旧目录，
    切库后播放/状态会指向上一套曲库的分离结果（真实踩到的隐患）。
    """
    global _index_built
    with _lock:
        _song_dirs.clear()
        _tasks.clear()
        _index_built = False


def _song_dir(song_id: str) -> Optional[Path]:
    if not _index_built:
        _rebuild_index()  # 首次访问或音乐目录已切换后重建
    return _song_dirs.get(song_id)


def stems_path(song_id: str, stem: str) -> Path:
    """四轨缓存可能是 flac，也可能已压缩成 mp3；按实际存在的返回。"""
    d = _song_dir(song_id)
    if not d:
        return stems_dir() / f"{stem}.flac"
    # 优先无损母带；只有另存副本时也要能用（否则状态变 none、播放器 404）
    for name in (f"{stem}.flac", f"{stem}.mp3",
                 f"{stem}.320.mp3", f"{stem}.256.mp3", f"{stem}.192.mp3"):
        p = d / name
        if p.exists():
            return p
    return d / f"{stem}.flac"


def cache_info(song_id: str) -> dict:
    """缓存体积与格式（四轨 MP3 化后用于界面展示）"""
    d = _song_dir(song_id)
    if not d or not d.exists():
        return {"size_mb": 0.0, "format": None, "has_preview": False}
    files = [f for f in d.glob("*") if f.is_file()]
    size = sum(f.stat().st_size for f in files if f.suffix in (".flac", ".mp3"))
    fmt = "flac" if any(f.suffix == ".flac" for f in files) else "mp3"
    has_preview = any(f.suffix == ".mp3" and any(tag in f.name for tag in (".320.", ".256.", ".192."))
                      for f in files)
    return {"size_mb": round(size / 1048576, 1), "format": fmt, "has_preview": has_preview}


def _meta_path(song_id: str) -> Path:
    d = _song_dir(song_id)
    return (d / "meta.json") if d else stems_dir() / "meta.json"


def cached_quality(song_id: str) -> Optional[str]:
    """读取已缓存分离结果所用质量。
    旧缓存（质量分级功能之前分离的）视为 standard；无任何缓存返回 None。"""
    if not stems_path(song_id, "vocals").exists():
        return None
    try:
        meta = json.loads(_meta_path(song_id).read_text(encoding="utf-8"))
        q = meta.get("quality")
        if meta.get("mode") == "4":
            return q or "demucs"
        return q if q in MODELS else "standard"
    except Exception:
        return "standard"


def cached_mode(song_id: str) -> Optional[str]:
    """已缓存结果是两轨还是四轨（旧缓存没有 mode 字段，按 '2' 处理）"""
    if not stems_path(song_id, "vocals").exists():
        return None
    try:
        meta = json.loads(_meta_path(song_id).read_text(encoding="utf-8"))
        return "4" if meta.get("mode") == "4" else "2"
    except Exception:
        return "2"


def _md5_file(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _model_valid(name: str) -> bool:
    """本地模型是否可用：文件存在且 MD5 在 UVR 清单里（仅对 .ckpt 校验）。

    不校验的话，损坏/异版本的 ckpt 会让 audio-separator 每次尝试重下，
    GitHub 被墙时直接报 Read timed out。
    """
    p = MODEL_DIR / name
    if not p.is_file() or p.stat().st_size < 1_000_000:
        return False
    # 只有 MDX23C 系列需要 UVR 的 MD5 清单；BS/PolarFormer 是自定义模型
    if name.startswith("MDX23C") and name.lower().endswith(".ckpt"):
        try:
            data = json.loads((MODEL_DIR / "mdx_model_data.json").read_text(encoding="utf-8"))
            return _md5_file(p) in data
        except Exception:
            return False
    return True


def resolve_model(quality: str) -> str:
    """优先本地有效模型；standard 失效时回退到本地 HQ，避免联网重下。"""
    preferred = MODELS.get(quality, MODELS["standard"])
    if _model_valid(preferred):
        return preferred
    for cand in (MODELS["hq"], "model_bs_roformer_ep_317_sdr_12.9755.ckpt"):
        if _model_valid(cand):
            print(f"[Stems] {preferred} 本地校验失败，回退到 {cand}")
            return cand
    return preferred


def _set(song_id: str, **kw) -> None:
    with _lock:
        _tasks.setdefault(song_id, {}).update(kw)
        # 已完成的任务只保留最近 64 条：否则长时间使用会按「分离过的歌数」一直涨
        if len(_tasks) > 64:
            for k in list(_tasks):
                if len(_tasks) <= 64:
                    break
                if _tasks[k].get("status") in ("ready", "error"):
                    _tasks.pop(k, None)


def get_task(song_id: str) -> dict:
    with _lock:
        task = dict(_tasks.get(song_id, {}))
    if not task:
        return {"status": "none", "progress": 0}
    return task


def is_busy() -> bool:
    with _lock:
        return any(t.get("status") == "processing" for t in _tasks.values())


def _new_dir_for(filepath: str, quality: str, song_id: str, four: bool = False) -> Path:
    """为新分离任务确定目标目录：<原文件名>_<C|G|C4|G4>。
    若同名目录已被其他歌占用（meta.song_id 不一致），自动追加序号。"""
    base = stems_dir() / f"{Path(filepath).stem}_{_mode(quality, four)}"
    d = base
    if d.exists():
        try:
            meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
        except Exception:
            meta = {}
        if meta.get("song_id") != song_id:
            i = 2
            while (stems_dir() / f"{base.name}_{i}").exists():
                i += 1
            d = stems_dir() / f"{base.name}_{i}"
    d.parent.mkdir(parents=True, exist_ok=True)
    return d


def start_separation(song_id: str, filepath: str, quality: str = "standard",
                     mode: str = "2", force: bool = False) -> Optional[str]:
    """启动分离任务（后台线程）。成功返回 None，失败返回错误消息。

    mode="2" 人声/伴奏；mode="4" 鼓/贝斯/其他/人声（Demucs）。
    换轨数会替换旧缓存：两份同时存在会让 song_id→目录 的索引产生歧义，也白占空间。
    """
    if mode not in ("2", "4"):
        mode = "2"
    if quality not in MODELS:
        quality = "standard"
    existing = _song_dir(song_id)
    reuse = False
    same_mode = bool(existing) and cached_mode(song_id) == mode
    if existing:
        same_quality = cached_quality(song_id) == quality
        if force and same_mode and mode == "2":
            # 闭环关键：只要轨数相同，force 就复用目录、保留 MP3 版本；
            # 质量不同也只覆盖 FLAC，不能删掉用户已有的 320k 副本。
            reuse = True
            out_dir = existing
        elif same_mode and same_quality:
            return None  # 已有同规格缓存
        else:
            # 明确换轨数（2↔4）才替换整个缓存
            delete_stems(song_id)
            out_dir = _new_dir_for(filepath, quality, song_id, four=(mode == "4"))
    else:
        out_dir = _new_dir_for(filepath, quality, song_id, four=(mode == "4"))
    if is_busy():
        return "已有分离任务在进行中，请等待完成后再试"
    with _lock:
        _tasks[song_id] = {"status": "processing", "progress": 2,
                           "quality": quality, "mode": mode}
    work_dir = out_dir.parent / f"{out_dir.name}_reuse_tmp" if reuse else None
    if work_dir and work_dir.exists():
        shutil.rmtree(work_dir, ignore_errors=True)
    threading.Thread(target=_run,
                     args=(song_id, filepath, quality, out_dir, mode, reuse, work_dir),
                     daemon=True).start()
    return None


def _release_separator() -> None:
    """分离结束后的显式 GC：模型对象由调用方置空，这里清 Python + CUDA cache。"""
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass
    gc.collect()


def _run(song_id: str, filepath: str, quality: str, out_dir: Path,
         mode: str = "2", reuse: bool = False,
         work_dir: Optional[Path] = None) -> None:
    if mode == "4":
        return _run_four(song_id, filepath, out_dir)
    sep = None
    try:
        if not _ensure_ffmpeg():
            raise RuntimeError("ffmpeg 不可用（系统未安装且 imageio-ffmpeg 缺失）")

        from audio_separator.separator import Separator

        work = work_dir or out_dir
        work.mkdir(parents=True, exist_ok=True)
        _set(song_id, status="processing", progress=5)

        # GPU 优先（Roformer 等大模型在 CPU 上极慢）；0.18 的 Separator
        # 自动检测 torch.cuda，这里只负责日志提示
        use_gpu = has_gpu()

        kwargs = {
            "output_dir": str(work),
            "output_format": "FLAC",
            "model_file_dir": str(MODEL_DIR),
        }
        sep = Separator(**kwargs)

        _set(song_id, progress=8)
        model_name = resolve_model(quality)
        sep.load_model(model_name)  # 首次使用自动下载模型
        _set(song_id, progress=15)
        outputs = sep.separate(filepath)
        _set(song_id, progress=90)

        # 归一化输出文件名（audio-separator 返回相对 output_dir 的路径）
        vocals = instrumental = None
        for f in outputs:
            p = Path(f)
            if not p.is_absolute():
                p = work / p.name
            name = p.name.lower()
            if "vocals" in name:
                vocals = p
            elif "instrumental" in name:
                instrumental = p
        if not vocals or not instrumental:
            raise RuntimeError(f"分离输出不完整: {outputs}")

        vocals.replace(work / "vocals.flac")
        instrumental.replace(work / "instrumental.flac")
        # 记录归属（song_id/filepath）与质量标记（供 UI 展示、缓存判断与索引）
        try:
            meta_p = work / "meta.json"
            meta = json.loads(meta_p.read_text(encoding="utf-8")) if meta_p.exists() else {}
            # 复用目录时保留已存在的 MP3 版本信息（bitrate / preview_bitrate）
            meta.update({"song_id": song_id, "filepath": filepath,
                         "quality": quality, "gpu": use_gpu, "mode": "2"})
            meta.pop("format", None)   # format 由实际文件决定，不写死
            meta_p.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
        if reuse and work_dir:
            for name in ("vocals.flac", "instrumental.flac"):
                src = work_dir / name
                if src.exists():
                    src.replace(out_dir / name)
            wm = work_dir / "meta.json"
            if wm.exists():
                wm.replace(out_dir / "meta.json")
            shutil.rmtree(work_dir, ignore_errors=True)
        with _lock:
            _song_dirs[song_id] = out_dir
        _set(song_id, status="ready", progress=100)
        print(f"[Stems] 分离完成: {song_id} -> {out_dir.name} (quality={quality}, gpu={use_gpu})")
    except Exception as e:  # noqa: BLE001
        if work_dir and work_dir.exists():
            # 分离器在临时目录里工作；失败也不会碰到用户已有的 MP3
            shutil.rmtree(work_dir, ignore_errors=True)
        elif not reuse:
            shutil.rmtree(out_dir, ignore_errors=True)
        _set(song_id, status="error", error=str(e))
        print(f"[Stems] 分离失败 {song_id}: {e}")
    finally:
        sep = None
        _release_separator()


def _run_four(song_id: str, filepath: str, out_dir: Path) -> None:
    """四轨分离：Demucs v4 ft → drums / bass / other / vocals (+ 合成的 instrumental)"""
    sep = None
    try:
        if not _ensure_ffmpeg():
            raise RuntimeError("ffmpeg 不可用（系统未安装且 imageio-ffmpeg 缺失）")

        # 首次要下 320MB 权重；放在分离进度里，用户能看到"在下模型"
        if not four_stem_ready():
            _set(song_id, status="processing", progress=4, stage="下载四轨模型（约 320MB）")
            ensure_four_stem_model(lambda p: _set(song_id, progress=4 + int(p * 18)))

        _ensure_demucs_compat()
        from audio_separator.separator import Separator

        out_dir.mkdir(parents=True, exist_ok=True)
        _set(song_id, progress=24, stage="加载模型")
        sep = Separator(output_dir=str(out_dir), output_format="FLAC",
                        model_file_dir=str(MODEL_DIR))
        sep.load_model(FOUR_STEM_MODEL)

        _set(song_id, progress=30, stage="分离中（约 1–2 分钟）")
        outputs = sep.separate(filepath)
        _set(song_id, progress=86, stage="整理音轨")

        found: dict[str, Path] = {}
        for f in outputs:
            p = Path(f)
            if not p.is_absolute():
                p = out_dir / p.name
            name = p.name.lower()
            for key in FOUR_STEMS:
                if f"({key})" in name:
                    found[key] = p
        missing = [k for k in FOUR_STEMS if k not in found]
        if missing:
            raise RuntimeError(f"四轨输出不完整，缺少 {missing}: {outputs}")

        for key, p in found.items():
            p.replace(out_dir / f"{key}.flac")

        # 播放器只认单文件：把 drums+bass+other 合成伴奏
        _set(song_id, progress=92, stage="合成伴奏")
        _mix_instrumental(out_dir)

        # 4 轨 FLAC 一首约 100MB；192k MP3 约 25MB，对看/听足够
        _set(song_id, progress=95, stage="压缩为 MP3 192k")
        for name in FOUR_STEMS + ["instrumental"]:
            src = out_dir / f"{name}.flac"
            if src.exists():
                _to_mp3(src)

        try:
            (out_dir / "meta.json").write_text(
                json.dumps({"song_id": song_id, "filepath": filepath,
                            "quality": "demucs", "mode": "4", "gpu": has_gpu(),
                            "format": "mp3", "bitrate": "192k",
                            "stems": FOUR_STEMS + ["instrumental"]},
                           ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
        with _lock:
            _song_dirs[song_id] = out_dir
        _set(song_id, status="ready", progress=100, stage="")
        print(f"[Stems] 四轨完成: {song_id} -> {out_dir.name}")
    except Exception as e:  # noqa: BLE001
        # 失败就删掉半成品：否则下次 _new_dir_for 会一直追加 _2/_3，越攒越多
        shutil.rmtree(out_dir, ignore_errors=True)
        _set(song_id, status="error", error=str(e), stage="")
        print(f"[Stems] 四轨失败 {song_id}: {e}")
    finally:
        sep = None
        _release_separator()


def stems_sig(song_id: str) -> Optional[str]:
    """分离结果指纹：目录 mtime + 音频文件大小/时间。四轨重分离后必须让
    进阶班分析缓存失效，否则会拿旧轨的包络/音符。"""
    d = _song_dir(song_id)
    if not d or not d.exists():
        return None
    files = [f for f in d.glob("*") if f.suffix in (".flac", ".mp3")]
    if not files:
        return None
    try:
        mt = max(f.stat().st_mtime for f in files)
        sizes = ",".join(f"{f.name}:{f.stat().st_size}" for f in sorted(files))
        return f"{int(mt)}|{sizes}"
    except OSError:
        return None


def delete_variant(song_id: str, kind: str) -> dict:
    """只删除某一个版本：flac=母带，mp3=320k 覆盖版或另存副本。

    两个版本共存时，用户可以独立回退到任意状态，不会被迫全部重来。
    """
    if kind not in ("flac", "mp3"):
        return {"ok": False, "reason": "版本只能是 flac 或 mp3"}
    d = _song_dir(song_id)
    if not d or not d.exists():
        return {"ok": False, "reason": "没有分离缓存"}
    if kind == "flac":
        names = (list(FOUR_STEMS) + ["instrumental"]) if cached_mode(song_id) == "4" \
            else ["vocals", "instrumental"]
        targets = [d / f"{n}.flac" for n in names]
    else:
        targets = list(d.glob("*.mp3"))        # 含 name.320.mp3 另存副本
    existing = [p for p in targets if p.exists()]
    if not existing:
        return {"ok": False, "reason": "该版本不存在"}
    for p in existing:
        p.unlink(missing_ok=True)
    left = [f for f in d.glob("*") if f.suffix in (".flac", ".mp3")]
    if not left:
        delete_stems(song_id)
        return {"ok": True, "deleted": len(existing), "format": None}
    return {"ok": True, "deleted": len(existing),
            "format": "flac" if any(f.suffix == ".flac" for f in left) else "mp3"}


def delete_stems(song_id: str) -> None:
    d = _song_dir(song_id)
    if d and d.exists():
        shutil.rmtree(d, ignore_errors=True)
    with _lock:
        _tasks.pop(song_id, None)
        _song_dirs.pop(song_id, None)


def list_ready() -> list[dict]:
    """列出已分离缓存的歌曲（含磁盘占用 MB 与质量）。"""
    result: list[dict] = []
    if stems_dir().exists():
        for d in stems_dir().iterdir():
            if d.is_dir():
                def has(kind: str) -> bool:
                    return any((d / f"{kind}{ext}").exists()
                               for ext in (".flac", ".mp3", ".320.mp3", ".256.mp3", ".192.mp3"))
                v, i = has("vocals"), has("instrumental")
                if v and i:
                    try:
                        meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
                    except Exception:
                        meta = {}
                    quality = meta.get("quality")
                    mode = "4" if meta.get("mode") == "4" else "2"
                    total = 0
                    for f in list(d.glob("*.flac")) + list(d.glob("*.mp3")):
                        try:
                            total += f.stat().st_size
                        except OSError:
                            pass
                    result.append({
                        "song_id": meta.get("song_id") or d.name,
                        "size_mb": round(total / 1048576, 1),
                        "quality": (quality or "demucs") if mode == "4" else (quality if quality in MODELS else "standard"),
                        "mode": mode,
                        "format": "flac" if any(d.glob("*.flac")) else "mp3",
                        "bitrate": meta.get("bitrate"),
                        "has_preview": any(".mp3" in f.name and
                                           any(tag in f.name for tag in (".320.", ".256.", ".192."))
                                           for f in d.glob("*.mp3")),
                    })
    # 同一首歌可能因历史原因有多个目录（重分离/切轨数）；只保留最优的一条
    dedup: dict[str, dict] = {}
    for item in result:
        prev = dedup.get(item["song_id"])
        if prev is None or (item.get("format") == "flac" and prev.get("format") != "flac"):
            dedup[item["song_id"]] = item
    return sorted(dedup.values(), key=lambda x: x["song_id"])


def migrate_legacy(song_files: dict[str, str]) -> None:
    """一次性迁移：把老式 song_id 命名的分离目录改名为「原文件名_处理方式(C/G)」。
    老目录名即 song_id，meta 只有 quality/gpu；改名后补写 song_id/filepath。"""
    if not stems_dir().exists():
        return
    for d in stems_dir().iterdir():
        if not d.is_dir():
            continue
        meta_p = d / "meta.json"
        try:
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if meta.get("song_id"):
            continue  # 已是新式命名
        filepath = song_files.get(d.name)  # 老目录名即 song_id
        if not filepath:
            continue  # 曲库已无此歌，无法取名，保留原样
        quality = meta.get("quality", "standard")
        if quality not in MODELS:
            quality = "standard"
        new_name = f"{Path(filepath).stem}_{_mode(quality)}"
        target = stems_dir() / new_name
        if target.exists():
            i = 2
            while (stems_dir() / f"{new_name}_{i}").exists():
                i += 1
            target = stems_dir() / f"{new_name}_{i}"
        meta["song_id"] = d.name
        meta["filepath"] = filepath
        try:
            meta_p.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
        d.replace(target)
        print(f"[Stems] 迁移命名: {d.name} -> {target.name}")
    _rebuild_index()
