# 旋律/音符的音域边界（V15.8）
#
# 贝斯复用 melody 的 f0→音符，但默认 FMIN=65（C2），
# 不放开音域的话，贝斯低音会被整段丢掉（实测 CREPE 只剩 19% 有效帧）。

import numpy as np

import melody


def test_segment_filters_below_default_fmin():
    # 50Hz ≈ G1，低于默认 FMIN=65
    f0 = np.full(120, 50.0)
    assert melody._segment(f0) == []


def test_segment_keeps_bass_when_range_opened():
    f0 = np.full(120, 50.0)
    notes = melody._segment(f0, 30.0, 400.0)
    assert notes, "放开音域后应该保留 G1"
    assert notes[0]["midi"] == 31
    # 10ms 一帧 × 120 帧 ≈ 1.2s，量化后不应是碎点
    assert notes[0]["d"] > 0.5


def test_mix_cache_is_separate_from_vocal_cache():
    # 混音估计不能覆盖人声轨的旋律缓存
    a = melody._cache_path("D:/m/abc.mp3", "abc")
    b = melody._mix_cache_path("D:/m/abc.mp3", "abc")
    assert a != b
    assert b.name.endswith("_mix.json")
