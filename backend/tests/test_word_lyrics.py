"""逐字歌词解析/解密/匹配 的离线单测（不联网、不写用户曲库）"""
import base64
import zlib
from types import SimpleNamespace

import word_lyrics as wl

# 由测试明文经 QRC 定制 3DES + zlib 生成的夹具（见 test_qrc_decrypt_and_parse）
QRC_HEX = (
    "0c8d67dd3e549974b64ed2680459f138553fe2b7cdeb268e33263ce3ef746059"
    "77e46a86d6e15cc2c6f0f870f1de0b7d71157fdbbeff4a1b2718554ff0bbe50278f"
    "96505214f786278620272bbb783394e106e2a9a0facb1f22295d95b82e130c5fed"
    "35c1bfc9dc69bd536fc749f537053b884e8ca36d84e07217bba426bfe2fbaa111e"
    "7e37695e1"
)


def test_qrc_decrypt_and_parse():
    plain = wl.qrc_decrypt(QRC_HEX)
    assert plain and "晴天" not in plain
    import html
    import re
    m = re.search(r'LyricContent="(.*?)"\s*/>', plain, re.S)
    assert m
    raw = wl.parse_qrc(html.unescape(m.group(1)))
    assert len(raw) == 2
    # QRC 格式是「文字在前、时间戳在后」，且字时间是绝对时间
    assert raw[0]["t"] == 0
    assert raw[0]["words"] == [(0, 500, "你"), (500, 500, "好")]
    assert raw[1]["t"] == 1000
    assert raw[1]["words"] == [(1000, 500, "世"), (1500, 500, "界")]


def test_krc_decode_and_parse():
    text = (
        "[ti:测试]\n[ar:歌手]\n"
        "[0,1000]<0,500,0>你<500,500,0>好\n"
        "[1000,1000]<0,500,0>世<500,500,0>界"
    )
    comp = zlib.compress(text.encode("utf-8"))
    enc = bytearray(b"krc1")
    for i, b in enumerate(comp):
        enc.append(b ^ wl._KRC_KEY[i % 16])
    dec = wl.decode_krc(base64.b64encode(bytes(enc)).decode())
    assert dec == text
    raw, ti, ar = wl.parse_krc(dec)
    assert (ti, ar) == ("测试", "歌手")
    # KRC 的 <偏移,时长,0> 是相对行起点
    assert raw[0]["words"] == [(0, 500, "你"), (500, 500, "好")]
    assert raw[1]["words"] == [(1000, 500, "世"), (1500, 500, "界")]


def test_lxlyric_parse_and_to_lyrics():
    text = "[offset:0]\n[00:01.048]<0,116>词<117,116>：\n[00:02.000]<0,100>你<100,100>好"
    raw = wl.parse_lxlyric(text)
    assert raw[0]["t"] == 1048
    p = wl._build_payload("sid", "lx", raw, {"lx_id": "tx_x"})
    assert p and p["source"] == "lx"
    out = wl.to_lyrics(p)
    assert out["word"] is True and out["source"] == "lx"
    l0, l1 = out["lines"]
    assert l0["time"] == 1.048 and l0["text"] == "词："
    assert l0["words"][0] == {"t": 1.048, "d": 0.116, "text": "词"}
    assert l1["words"] == [
        {"t": 2.0, "d": 0.1, "text": "你"},
        {"t": 2.1, "d": 0.1, "text": "好"},
    ]


def test_yrc_parse():
    text = (
        '{"t":0,"c":[{"tx":"作词: "},{"tx":"某人"}]}\n'
        "[1000,1000](1000,500,0)你(1500,500,0)好"
    )
    raw = wl.parse_yrc(text)
    assert raw[0]["text"] == "作词: 某人"
    assert raw[1]["words"] == [(1000, 500, "你"), (1500, 500, "好")]


def test_candidate_matching_rejects_wrong_versions():
    s = SimpleNamespace(title="晴天", artist="周杰伦", duration=269.0)
    cands = [
        {"title": "晴天 (Live)", "artists": ["周杰伦"], "dur": 249},
        {"title": "晴天 (钢琴版)", "artists": ["周杰伦"], "dur": 269},
        {"title": "像晴天像雨天", "artists": ["汪苏泷"], "dur": 269},
        {"title": "晴天", "artists": ["周杰伦"], "dur": 269.7},
    ]
    c = wl._pick_candidate(s, cands)
    assert c and c["title"] == "晴天" and c["artists"] == ["周杰伦"]

    # 4~8 秒差只放行标题/歌手完全一致的版本；带 Live 等标签一律不要
    s2 = SimpleNamespace(title="平凡的一天", artist="毛不易", duration=276.8)
    assert wl._pick_candidate(s2, [{"title": "平凡的一天", "artists": ["毛不易"], "dur": 270.0}])
    assert wl._pick_candidate(s2, [{"title": "平凡的一天 (Live)", "artists": ["毛不易"], "dur": 281.0}]) is None


def test_cache_path_is_inside_word_cache():
    p = wl._cache_path("abc123")
    assert p.name == "abc123.json"
    assert p.parent.name == "逐字歌词"
