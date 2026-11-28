"""运行时重资产路径：依赖目录、分离模型目录。

- 依赖：沿用 deps.py 的 DEPS_DIR（env > config > %LOCALAPPDATA%）
- 模型：env HAIZHE_MODELS_DIR > config.models_dir > <deps 的父目录>/models
  旧位置 backend/cache/stem_models 会在首次访问时惰性搬过去（同盘 os.replace）。
- 这两个都不是“缓存”，不参与设置页的清理。
"""
from __future__ import annotations

import os
from pathlib import Path

import deps

BACKEND = Path(__file__).resolve().parent
LEGACY_MODELS = BACKEND / "cache" / "stem_models"


def models_dir() -> Path:
    raw = (os.environ.get("HAIZHE_MODELS_DIR") or "").strip()
    if not raw:
        raw = str(deps._read_config().get("models_dir") or "").strip()
    target = Path(raw).expanduser() if raw else (deps.DEPS_DIR.parent / "models")

    if not target.exists() and LEGACY_MODELS.exists():
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(LEGACY_MODELS, target)
            print(f"[Paths] 模型目录已迁移: {LEGACY_MODELS} -> {target}")
        except OSError:
            # 文件被占用时继续用旧位置，下次启动再试
            return LEGACY_MODELS
    return target
