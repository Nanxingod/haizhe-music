"""一次性迁移重资产到标准位置（不碰歌曲/缓存）。

用法（后端必须先停止）：
    python backend/migrate_storage.py [deps_dir] [models_dir]

默认读取 config.json 的 deps_dir/models_dir；没有则用 D:\\Haizhe\\{deps,models}
（同盘迁移，避免 C 盘被 7GB 依赖吃掉）。
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parent
sys.path.insert(0, str(BACKEND))

import deps  # noqa: E402
import runtime_paths  # noqa: E402

CONFIG = BACKEND / "config.json"


def set_config(deps_dir: Path, models_dir: Path) -> None:
    cfg = {}
    if CONFIG.exists():
        try:
            cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
        except Exception:
            cfg = {}
    cfg["deps_dir"] = str(deps_dir)
    cfg["models_dir"] = str(models_dir)
    CONFIG.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> None:
    deps_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(r"D:\Haizhe\deps")
    models_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(r"D:\Haizhe\models")
    deps_dir.mkdir(parents=True, exist_ok=True)
    models_dir.parent.mkdir(parents=True, exist_ok=True)

    # 1) 先把配置写好，再迁移：后续启动直接认新目录
    set_config(deps_dir, models_dir)
    print(f"[migrate] deps_dir   = {deps_dir}")
    print(f"[migrate] models_dir = {models_dir}")

    # 2) 旧 vendor -> 标准 deps
    print(f"[migrate] vendor: {deps.LEGACY_DIR} -> {deps_dir}")
    r = deps.migrate_legacy(deps_dir)
    print(f"[migrate] vendor 结果: {r}")

    # 3) 旧模型目录 -> 标准 models
    legacy_models = runtime_paths.LEGACY_MODELS
    if legacy_models.exists():
        if models_dir.exists() and any(models_dir.iterdir()):
            print("[migrate] 目标模型目录非空，保留旧目录，请手动处理")
        else:
            if models_dir.exists():
                models_dir.rmdir()
            try:
                os.replace(legacy_models, models_dir)
                print(f"[migrate] 模型已迁移: {legacy_models} -> {models_dir}")
            except OSError as e:
                print(f"[migrate] 模型迁移失败（可能被占用）: {e}")
    else:
        print("[migrate] 没有旧模型目录")

    print("[migrate] 完成；歌曲与 海蜇缓存/ 未触碰")


if __name__ == "__main__":
    main()
