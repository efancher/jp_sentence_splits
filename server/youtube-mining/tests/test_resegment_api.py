"""POST /resegment — the stateless endpoint the in-app "Re-segment captions"
flow calls to fix an already-imported source without re-downloading."""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.main import app
from app.readings import reading_engine_available

client = TestClient(app)


def test_resegment_merges_cutoff_fragment_then_splits() -> None:
    resp = client.post(
        "/resegment",
        json={
            "sentences": [
                {"japanese": "さすがです。水希。たったの", "startMs": 0, "endMs": 1000},
                {"japanese": "1ヶ月だよ。変わんないじゃん。", "startMs": 1000, "endMs": 2000},
            ],
            "generateKana": False,
        },
    )
    assert resp.status_code == 200
    cues = resp.json()
    assert [c["japanese"] for c in cues] == [
        "さすがです。",
        "水希。",
        "たったの1ヶ月だよ。",
        "変わんないじゃん。",
    ]
    assert all(c["sourceIndexes"] == [0, 1] for c in cues)
    # Contiguous timing that stays within the input span.
    assert cues[0]["startMs"] == 0
    assert cues[-1]["endMs"] == 2000


def test_resegment_annotate_only_leaves_punctuationless_lyrics_alone() -> None:
    resp = client.post(
        "/resegment",
        json={
            "sentences": [
                {"japanese": "なあ 全身全霊で", "startMs": 0, "endMs": 1000},
                {"japanese": "ぶつかろうぜ 輝くために", "startMs": 1000, "endMs": 2000},
            ],
            "merge": False,
            "split": False,
            "generateKana": False,
        },
    )
    assert resp.status_code == 200
    cues = resp.json()
    assert [c["japanese"] for c in cues] == ["なあ 全身全霊で", "ぶつかろうぜ 輝くために"]
    assert [c["sourceIndexes"] for c in cues] == [[0], [1]]


def test_resegment_rejects_empty_sentences() -> None:
    assert client.post("/resegment", json={"sentences": []}).status_code == 422


def test_resegment_generates_readings_and_tokens_when_available() -> None:
    resp = client.post(
        "/resegment",
        json={"sentences": [{"japanese": "映画を見た。", "startMs": 0, "endMs": 1000}]},
    )
    assert resp.status_code == 200
    cue = resp.json()[0]
    if reading_engine_available():
        assert cue["reading"] and "えいが" in cue["reading"]
        assert cue["tokens"] and any(t["surface"] == "映画" for t in cue["tokens"])
    else:
        assert cue["reading"] is None
        assert cue["tokens"] is None


def test_resegment_reads_bare_watashi_as_watashi_not_watakushi() -> None:
    """unidic-lite lemmatizes the pronoun 私 as ワタクシ; READING_OVERRIDES
    corrects the standalone-token case to わたし (see readings.py)."""
    if not reading_engine_available():
        return
    resp = client.post(
        "/resegment",
        json={"sentences": [{"japanese": "私と同い年です。", "startMs": 0, "endMs": 1000}]},
    )
    assert resp.status_code == 200
    cue = resp.json()[0]
    assert "わたし" in cue["reading"]
    assert "わたくし" not in cue["reading"]
    watashi = next(t for t in cue["tokens"] if t["surface"] == "私")
    assert watashi["reading"] == "わたし"


def test_resegment_reads_nihon_as_nihon_not_nippon() -> None:
    """unidic-lite lemmatizes 日本 as ニッポン; READING_OVERRIDES corrects
    it to にほん, the reading actually used in this corpus (see readings.py)."""
    if not reading_engine_available():
        return
    resp = client.post(
        "/resegment",
        json={"sentences": [{"japanese": "日本に住んでいます。", "startMs": 0, "endMs": 1000}]},
    )
    assert resp.status_code == 200
    cue = resp.json()[0]
    assert "にほん" in cue["reading"]
    assert "にっぽん" not in cue["reading"]
    nihon = next(t for t in cue["tokens"] if t["surface"] == "日本")
    assert nihon["reading"] == "にほん"


def test_resegment_reads_nani_before_ka_ga_wo_mo_but_nan_before_counter() -> None:
    """unidic-lite always reads 何 as ナン; nani_override fixes 何か/何を etc."""
    if not reading_engine_available():
        return
    resp = client.post(
        "/resegment",
        json={"sentences": [
            {"japanese": "何かを書いたりする紙です。", "startMs": 0, "endMs": 1000},
            {"japanese": "何歳ですか。", "startMs": 1000, "endMs": 2000},
        ]},
    )
    assert resp.status_code == 200
    first, second = resp.json()
    assert next(t for t in first["tokens"] if t["surface"] == "何")["reading"] == "なに"
    assert first["reading"].startswith("なにか")
    assert next(t for t in second["tokens"] if t["surface"] == "何")["reading"] == "なん"


def test_tokenize_context_readings_for_nani_counters_and_nationality() -> None:
    """unidic-lite misreads these; see READING_OVERRIDES / morphology rules."""
    if not reading_engine_available():
        return
    from app.morphology import tokenize_japanese

    def reading_of(sentence: str, surface: str) -> str:
        return next(t.reading for t in tokenize_japanese(sentence) if t.surface == surface)

    assert reading_of("何人いますか。", "何人") == "なんにん"
    assert reading_of("今何時ですか。", "何時") == "なんじ"
    assert reading_of("何か月かかりますか。", "何") == "なん"
    assert reading_of("何かありますか。", "何") == "なに"
    assert reading_of("イタリア人の人は来た。", "人") == "じん"
    # 前 flips マエ/ゼン on context in unidic-lite; ゼン only as a prefix (mae_override).
    assert reading_of("例えばこの前スペインに行った時、", "前") == "まえ"
    assert reading_of("例えばね、この前、押し入れ。", "前") == "まえ"
    assert reading_of("三日前に会った。", "前") == "まえ"
    assert reading_of("駅の前で待つ。", "前") == "まえ"
    assert reading_of("前社長は来た。", "前") == "ぜん"


def test_tokenize_reads_ichigo_ichie_with_rendaku() -> None:
    """unidic-lite splits 一期一会 into 一/期/一会 and reads 期 as き; the
    phrase is いちごいちえ (ichigo_override). Other 期 uses are untouched."""
    if not reading_engine_available():
        return
    from app.morphology import tokenize_japanese
    from app.readings import generate_reading

    def reading_of(sentence: str, surface: str) -> str:
        return next(t.reading for t in tokenize_japanese(sentence) if t.surface == surface)

    sentence = "今日はみなさんに、一期一会という言葉を紹介したいと思います。"
    assert reading_of(sentence, "期") == "ご"
    assert "いちごいちえ" in (generate_reading(sentence) or "")
    assert reading_of("期待しています。", "期待") == "きたい"


def test_tokenize_reads_wagashi_with_rendaku() -> None:
    """unidic-lite splits 和菓子 into 和/菓子 and reads 菓子 as かし; after 和 it
    is がし (wagashi_override). お菓子 is untouched."""
    if not reading_engine_available():
        return
    from app.morphology import tokenize_japanese

    tokens = tokenize_japanese("和菓子は日本のお菓子。")
    assert [t.reading for t in tokens if t.surface == "菓子"] == ["がし", "かし"]


def test_tokenize_reads_ki_ni_iru_as_iru() -> None:
    """unidic-lite reads 入 as はい in 気に入る / お気に入り; there it is い
    (ki_ni_iru_override). 入る elsewhere keeps はい."""
    if not reading_engine_available():
        return
    from app.morphology import tokenize_japanese
    from app.readings import generate_reading

    def reading_of(sentence: str, surface: str) -> str:
        return next(t.reading for t in tokenize_japanese(sentence) if t.surface == surface)

    assert reading_of("このカフェは私のお気に入りです。", "入り") == "いり"
    assert reading_of("この本が気に入った。", "入っ") == "いっ"
    assert reading_of("気に入らない。", "入ら") == "いら"
    assert "おきにいり" in (generate_reading("私のお気に入りの映画。") or "")
    assert reading_of("部屋に入ります。", "入り") == "はいり"


def test_tokenize_reads_wa_counter_after_numeral() -> None:
    """unidic-lite reads 話 as はなし after Arabic digits / fused 第一; the
    episode counter is わ (wa_counter_override). Plain 話 uses are untouched."""
    if not reading_engine_available():
        return
    from app.morphology import tokenize_japanese
    from app.readings import generate_reading

    def reading_of(sentence: str, surface: str) -> str:
        return next(t.reading for t in tokenize_japanese(sentence) if t.surface == surface)

    assert reading_of("第35話も聞いてみてください。", "話") == "わ"
    assert reading_of("第一話を見た。", "話") == "わ"
    assert reading_of("第三十五話も聞いて", "話") == "わ"
    assert "だいさんじゅうごわ" in (generate_reading("第三十五話も聞いて") or "")
    assert reading_of("この話は面白い。", "話") == "はなし"
    assert reading_of("昔話を聞く。", "昔話") == "むかしばなし"
