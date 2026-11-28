# 四轨（Demucs）关键边界测试（V15.7）
#
# 对应的真实问题：
#   ① bag yaml 写 weights: [1,1,1,1] → BagOfModels 里 len(int) 直接崩
#   ② 目录后缀必须和两轨区分，否则 song_id→目录 索引会有歧义
#   ③ 少一个权重文件就不能算就绪（否则推理时才炸）

import separator


def test_mode_suffix_distinguishes_four_stem():
    assert separator._mode("standard") == "C"
    assert separator._mode("hq") == "G"
    assert separator._mode("standard", True) == "C4"
    assert separator._mode("hq", True) == "G4"


def test_demucs_yaml_omits_weights(tmp_path, monkeypatch):
    monkeypatch.setattr(separator, "MODEL_DIR", tmp_path)
    separator._write_demucs_yaml()
    text = (tmp_path / separator.FOUR_STEM_MODEL).read_text(encoding="utf-8")

    assert text.startswith("models: [")
    # 一维 weights 会让 Demucs 崩；这里必须没有这个字段
    assert "weights" not in text
    # bag 里要的是短签名（LocalRepo 用 '-' 前的部分做 key）
    assert "f7e0c4bc" in text
    assert "f7e0c4bc-ba3fe64a" not in text


def test_four_stem_ready_needs_every_weight(tmp_path, monkeypatch):
    monkeypatch.setattr(separator, "MODEL_DIR", tmp_path)
    assert separator.four_stem_ready() is False

    (tmp_path / separator.FOUR_STEM_MODEL).write_text("models: []", encoding="utf-8")
    assert separator.four_stem_ready() is False

    for part in separator.DEMUCS_PARTS[:-1]:
        (tmp_path / f"{part}.th").write_bytes(b"x")
    assert separator.four_stem_ready() is False

    (tmp_path / f"{separator.DEMUCS_PARTS[-1]}.th").write_bytes(b"x")
    assert separator.four_stem_ready() is True


def test_ensure_skips_existing_weights(tmp_path, monkeypatch):
    """已有权重要跳过下载：离线环境不该因为重复下载失败"""
    monkeypatch.setattr(separator, "MODEL_DIR", tmp_path)
    for part in separator.DEMUCS_PARTS:
        (tmp_path / f"{part}.th").write_bytes(b"x" * (1024 * 1024 + 1))

    calls = []
    monkeypatch.setattr(separator.urllib.request, "urlopen",
                        lambda *a, **k: calls.append(a) or (_ for _ in ()).throw(AssertionError("不该联网")))

    separator.ensure_four_stem_model()
    assert calls == []
    assert (tmp_path / separator.FOUR_STEM_MODEL).exists()
