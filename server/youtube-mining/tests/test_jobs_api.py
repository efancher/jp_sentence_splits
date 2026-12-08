"""End-to-end job lifecycle test against the FastAPI app.

Network (yt-dlp) and ffmpeg/ffprobe calls are monkeypatched out so this
runs anywhere without those binaries/network access — the pure pipeline
logic (subtitle parsing, resegmentation, alignment, boundary math) is
exercised for real; only the I/O edges are faked.
"""

from __future__ import annotations

import base64
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import asr_client, clip, exit_node, jobs, source_cache, youtube
from app.main import app

JA_VTT = """WEBVTT

00:00:00.000 --> 00:00:01.000
こんにちは。

00:00:01.000 --> 00:00:02.000
元気ですか。
"""

EN_VTT = """WEBVTT

00:00:00.000 --> 00:00:01.000
Hello.

00:00:01.000 --> 00:00:02.000
How are you?
"""


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs.config, "JOBS_ROOT", str(tmp_path))
    # _JOBS is a module-level dict; isolate it per test so create_job's
    # reuse-by-video-id doesn't reconnect to a prior test's job.
    jobs._JOBS.clear()
    monkeypatch.setattr(source_cache, "get", lambda _video_id: None)

    def fake_fetch_audio(url: str, job_dir: Path) -> Path:
        audio_path = job_dir / "source_audio.m4a"
        audio_path.write_bytes(b"fake-audio")
        return audio_path

    def fake_download_subtitles(url: str, job_dir: Path, langs=None) -> list[Path]:
        subtitle_dir = job_dir / "subtitles"
        subtitle_dir.mkdir(parents=True, exist_ok=True)
        (subtitle_dir / "video.ja.vtt").write_text(JA_VTT, encoding="utf-8")
        (subtitle_dir / "video.en.vtt").write_text(EN_VTT, encoding="utf-8")
        return sorted(subtitle_dir.glob("*.vtt"))

    def fake_inspect_url(url: str) -> dict:
        return {
            "id": "vid12345678",
            "title": "Fixture Video",
            "channel": "Fixture Channel",
            "duration": 2.0,
            "webpage_url": url,
        }

    def fake_probe_duration_ms(path: Path) -> int:
        return 5000

    def fake_clip_audio(source_path, output_path, *, start_ms, end_ms, fade_ms=20) -> int:
        Path(output_path).write_bytes(b"fake-clip")
        return end_ms - start_ms

    monkeypatch.setattr(youtube, "fetch_audio", fake_fetch_audio)
    monkeypatch.setattr(youtube, "download_subtitles", fake_download_subtitles)
    monkeypatch.setattr(youtube, "inspect_url", fake_inspect_url)
    monkeypatch.setattr(clip, "probe_duration_ms", fake_probe_duration_ms)
    monkeypatch.setattr(clip, "clip_audio", fake_clip_audio)
    monkeypatch.setattr(clip, "probe_max_volume_db", lambda _path: -18.0)
    # Default: ASR unavailable → caption path. Individual tests override.
    monkeypatch.setattr(asr_client, "transcribe_source", lambda _path, **_kw: None)

    return TestClient(app)


def _wait_until_ready(client: TestClient, job_id: str, timeout_s: float = 5.0) -> dict:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        response = client.get(f"/jobs/{job_id}")
        body = response.json()
        if body["status"] in ("ready", "error"):
            return body
        time.sleep(0.05)
    raise TimeoutError("job did not finish in time")


def test_job_lifecycle_fetch_to_clip(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    assert create.status_code == 200
    job_id = create.json()["jobId"]

    status = _wait_until_ready(client, job_id)
    assert status["status"] == "ready"
    # ASR is mocked unavailable → YouTube auto-caption fallback.
    assert status["transcriptSource"] == "auto-caption"
    assert status["source"]["title"] == "Fixture Video"
    assert [cue["japanese"] for cue in status["cues"]] == ["こんにちは。", "元気ですか。"]
    assert status["cues"][0]["englishGuess"] == "Hello."

    # The wizard's commit stage clips each reviewed row by explicit span.
    clip_response = client.post(
        f"/jobs/{job_id}/clip",
        json={
            "japanese": "こんにちは。",
            "english": "Hello.",
            "startMs": 0,
            "endMs": 1000,
            "generateKana": False,
        },
    )
    assert clip_response.status_code == 200
    clip_body = clip_response.json()
    assert clip_body["japanese"] == "こんにちは。"
    assert clip_body["audio"]["durationMs"] > 0
    sentence_id = clip_body["sentenceId"]

    audio_response = client.get(f"/jobs/{job_id}/clips/{sentence_id}/audio")
    assert audio_response.status_code == 200
    assert audio_response.content == b"fake-clip"

    delete_response = client.delete(f"/jobs/{job_id}")
    assert delete_response.status_code == 200


def test_podcast_job_uses_title_override_and_source_type(client: TestClient) -> None:
    """A podcast-episode job supplies its real title from RSS metadata,
    since a bare enclosure URL has no page metadata of its own — see
    docs/ROADMAP.md "Podcast mining"."""
    create = client.post(
        "/jobs",
        json={
            "url": "https://media.example.com/episode-1581.mp3",
            "title": "#1581「きみちゃんが新しい生徒を探しています！！」",
            "sourceType": "podcast",
        },
    )
    assert create.status_code == 200
    job_id = create.json()["jobId"]

    status = _wait_until_ready(client, job_id)
    assert status["status"] == "ready"
    assert status["source"]["title"] == "#1581「きみちゃんが新しい生徒を探しています！！」"
    assert status["source"]["type"] == "podcast"


def test_podcast_job_downloads_through_exit_node(client: TestClient, monkeypatch) -> None:
    """Podcast CDNs can block the box's datacenter IP too (Buzzsprout's
    CloudFront 403s it), so non-YouTube jobs take the same exit-node detour."""
    from contextlib import contextmanager

    events: list[str] = []

    @contextmanager
    def fake_route():
        events.append("on")
        yield
        events.append("off")

    monkeypatch.setattr(exit_node, "routed_for_download", fake_route)
    inner_fetch = youtube.fetch_audio

    def fetch_while_routed(url, job_dir):
        events.append("fetch")
        return inner_fetch(url, job_dir)

    monkeypatch.setattr(youtube, "fetch_audio", fetch_while_routed)

    create = client.post(
        "/jobs",
        json={
            "url": "https://media.example.com/episode-1.mp3",
            "title": "Episode 1",
            "sourceType": "podcast",
        },
    )
    assert create.status_code == 200
    _wait_until_ready(client, create.json()["jobId"])
    assert events[:3] == ["on", "fetch", "off"]


def test_uses_asr_transcript_over_captions_when_available(
    client: TestClient, monkeypatch
) -> None:
    from app.models import Cue

    monkeypatch.setattr(
        jobs.asr_client,
        "transcribe_source",
        lambda _path, **_kw: [
            Cue(index=0, startMs=0, endMs=1800, text="全然違う文だよ。", isAuto=True),
            Cue(
                index=1,
                startMs=1800,
                endMs=3600,
                text="キャプションじゃない。",
                isAuto=True,
                lowConfidence=True,
            ),
        ],
    )
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    status = _wait_until_ready(client, job_id)
    assert status["status"] == "ready"
    assert status["transcriptSource"] == "asr"
    # The ASR text, not こんにちは。/ 元気ですか。 from the caption fixture.
    assert [c["japanese"] for c in status["cues"]] == [
        "全然違う文だよ。",
        "キャプションじゃない。",
    ]
    assert [c["lowConfidence"] for c in status["cues"]] == [False, True]


def test_music_category_uses_lyrics_track_and_skips_asr(
    client: TestClient, monkeypatch
) -> None:
    lyrics_vtt = "WEBVTT\n\n" + "\n\n".join(
        f"00:00:0{i}.000 --> 00:00:0{i + 1}.000\n歌詞の{i}行目"  # no punctuation
        for i in range(4)
    )

    def fake_subs(url: str, job_dir: Path, langs=None):
        d = job_dir / "subtitles"
        d.mkdir(parents=True, exist_ok=True)
        (d / "video.ja.vtt").write_text(lyrics_vtt, encoding="utf-8")
        return sorted(d.glob("*.vtt"))

    monkeypatch.setattr(youtube, "download_subtitles", fake_subs)
    monkeypatch.setattr(
        youtube,
        "inspect_url",
        lambda url: {"id": "vid12345678", "title": "MV", "duration": 4.0,
                     "webpage_url": url, "categories": ["Music"]},
    )
    asr_called = []
    monkeypatch.setattr(
        jobs.asr_client, "transcribe_source", lambda p, **_kw: asr_called.append(p) or None
    )

    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    status = _wait_until_ready(client, create.json()["jobId"])
    assert status["status"] == "ready"
    assert status["transcriptSource"] == "lyrics"
    assert asr_called == []  # Music upload → lyrics track, no ASR
    # Not merged into one cue despite no punctuation.
    assert [c["japanese"] for c in status["cues"]] == [
        "歌詞の0行目", "歌詞の1行目", "歌詞の2行目", "歌詞の3行目",
    ]


def test_human_caption_track_skips_asr(client: TestClient, monkeypatch) -> None:
    human_vtt = "WEBVTT\n\n" + "\n\n".join(
        f"00:00:0{i}.000 --> 00:00:0{i + 1}.000\n文{i}です。" for i in range(6)
    )

    def fake_subs(url: str, job_dir: Path, langs=None):
        d = job_dir / "subtitles"
        d.mkdir(parents=True, exist_ok=True)
        (d / "video.ja.vtt").write_text(human_vtt, encoding="utf-8")
        return sorted(d.glob("*.vtt"))

    monkeypatch.setattr(youtube, "download_subtitles", fake_subs)
    asr_called = []
    monkeypatch.setattr(
        jobs.asr_client,
        "transcribe_source",
        lambda p, **_kw: asr_called.append(p) or None,
    )

    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    status = _wait_until_ready(client, create.json()["jobId"])
    assert status["status"] == "ready"
    assert status["transcriptSource"] == "human-caption"
    assert asr_called == []  # punctuated human track → ASR skipped
    assert all(not c["isAuto"] for c in status["cues"])
    assert status["cues"][0]["japanese"] == "文0です。"


def test_unknown_job_returns_404(client: TestClient) -> None:
    response = client.get("/jobs/does-not-exist")
    assert response.status_code == 404


def _evict(job_id: str) -> None:
    """Simulate the idle sweep: drop the in-memory job + scratch dir, keep
    the checkpoint."""
    import shutil

    jobs._JOBS.pop(job_id, None)
    shutil.rmtree(jobs._job_dir(job_id), ignore_errors=True)


def test_job_resumes_from_checkpoint_after_eviction(client: TestClient) -> None:
    job_id = client.post(
        "/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"}
    ).json()["jobId"]
    _wait_until_ready(client, job_id)
    _evict(job_id)

    # A GET from "another machine" rehydrates the job from its checkpoint.
    resumed = client.get(f"/jobs/{job_id}")
    assert resumed.status_code == 200
    body = resumed.json()
    assert body["status"] == "ready"
    assert body["transcriptSource"] == "auto-caption"  # survives the checkpoint round-trip
    assert [seg["text"] for seg in body["transcript"]] == ["こんにちは。", "元気ですか。"]

    # …and the pipeline is still re-runnable (subtitles were checkpointed).
    _evict(job_id)
    seg = client.post(
        f"/jobs/{job_id}/segment",
        json={"segments": [{"text": "田中さんです。よろしく。", "startMs": 0, "endMs": 2000}]},
    )
    assert seg.status_code == 200
    assert [c["japanese"] for c in seg.json()["cues"]] == ["田中さんです。", "よろしく。"]
    translated = client.post(f"/jobs/{job_id}/translate")
    assert translated.status_code == 200


def test_list_jobs_includes_checkpointed_job(client: TestClient) -> None:
    job_id = client.post(
        "/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"}
    ).json()["jobId"]
    _wait_until_ready(client, job_id)
    _evict(job_id)

    listed = client.get("/jobs")
    assert listed.status_code == 200
    entries = {j["jobId"]: j for j in listed.json()}
    assert job_id in entries
    assert entries[job_id]["title"] == "Fixture Video"
    assert entries[job_id]["status"] == "ready"


def test_same_url_reconnects_instead_of_duplicating(client: TestClient) -> None:
    url = "https://www.youtube.com/watch?v=vid12345678"
    first = client.post("/jobs", json={"url": url}).json()["jobId"]
    _wait_until_ready(client, first)
    _evict(first)

    second = client.post("/jobs", json={"url": url}).json()["jobId"]
    assert second == first


def test_clip_range_by_explicit_span(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)

    response = client.post(
        f"/jobs/{job_id}/clip",
        json={"japanese": "佐藤ゆうじです。", "startMs": 1500, "endMs": 3200, "generateKana": False},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["startMs"] == 1500
    assert body["endMs"] == 3200
    assert body["audio"]["durationMs"] > 0

    audio_response = client.get(f"/jobs/{job_id}/clips/{body['sentenceId']}/audio")
    assert audio_response.status_code == 200
    assert audio_response.content == b"fake-clip"


def test_silent_source_fails_job(client: TestClient, monkeypatch) -> None:
    monkeypatch.setattr(jobs.clip, "probe_max_volume_db", lambda _path: -91.0)
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    status = _wait_until_ready(client, job_id)
    assert status["status"] == "error"
    assert "silent" in status["error"].lower()


def test_clip_range_requires_timings(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)

    response = client.post(
        f"/jobs/{job_id}/clip",
        json={"japanese": "test", "startMs": 1000, "generateKana": False},
    )
    assert response.status_code == 409


def test_ready_job_exposes_stage_transcript_and_rows(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    body = _wait_until_ready(client, job_id)

    # The auto-advance pipeline lands at the `ready` stage with every
    # stage's payload populated.
    assert body["stage"] == "ready"
    assert body["message"].startswith("Ready")
    assert [seg["text"] for seg in body["transcript"]] == ["こんにちは。", "元気ですか。"]
    assert [row["japanese"] for row in body["rows"]] == ["こんにちは。", "元気ですか。"]
    assert body["rows"][0]["english"] == "Hello."
    # elapsedSeconds tracks how long the current message has been showing.
    assert "elapsedSeconds" in body and body["elapsedSeconds"] >= 0.0


def test_segment_endpoint_reruns_on_corrected_transcript(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)

    # Feed a corrected transcript whose one cue bundles two sentences —
    # resegmentation splits it back into two.
    response = client.post(
        f"/jobs/{job_id}/segment",
        json={
            "segments": [
                {"text": "田中さんです。よろしく。", "startMs": 0, "endMs": 2000},
            ]
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["stage"] == "segment"
    assert [cue["japanese"] for cue in body["cues"]] == ["田中さんです。", "よろしく。"]
    # Re-segmenting drops the stale translation until /translate re-runs.
    assert body["rows"] is None

    translated = client.post(f"/jobs/{job_id}/translate")
    assert translated.status_code == 200
    tbody = translated.json()
    assert tbody["stage"] == "translate"
    assert [row["japanese"] for row in tbody["rows"]] == ["田中さんです。", "よろしく。"]


def test_job_audio_range_endpoint(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)

    resp = client.get(f"/jobs/{job_id}/audio", params={"startMs": 200, "endMs": 1800})
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "audio/mp4"
    assert resp.content == b"fake-clip"
    # Cached — a second request serves the same span without re-clipping.
    assert client.get(f"/jobs/{job_id}/audio", params={"startMs": 200, "endMs": 1800}).status_code == 200

    bad = client.get(f"/jobs/{job_id}/audio", params={"startMs": 1800, "endMs": 200})
    assert bad.status_code == 409

    missing = client.get("/jobs/does-not-exist/audio", params={"startMs": 0, "endMs": 1000})
    assert missing.status_code == 404


def test_job_waveform_endpoint(client: TestClient, monkeypatch) -> None:
    import struct
    import subprocess as sp

    from app import waveform

    monkeypatch.setattr(
        waveform,
        "_run_ffmpeg",
        lambda source_path, start_ms, end_ms: sp.CompletedProcess(
            args=[],
            returncode=0,
            stdout=struct.pack("<4h", 0, 32767, -32768, 0),
            stderr=b"silence_start: 0.20\nsilence_end: 0.40\n",
        ),
    )

    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)

    resp = client.get(f"/jobs/{job_id}/waveform", params={"startMs": 0, "endMs": 2000})
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["peaks"]) > 0
    assert body["silenceMidsMs"] == [300]  # midpoint of the 0.2–0.4 s pause

    bad = client.get(f"/jobs/{job_id}/waveform", params={"startMs": 2000, "endMs": 0})
    assert bad.status_code == 409

    missing = client.get("/jobs/does-not-exist/waveform", params={"startMs": 0, "endMs": 1000})
    assert missing.status_code == 404


def test_commit_endpoint_clips_every_row_inline(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)

    resp = client.post(
        f"/jobs/{job_id}/commit",
        json={
            "generateKana": False,
            "rows": [
                {"japanese": "こんにちは。", "english": "Hello.", "startMs": 0, "endMs": 1000},
                {"japanese": "元気ですか。", "startMs": 1000, "endMs": 2000},
            ],
        },
    )
    assert resp.status_code == 200
    sentences = resp.json()["sentences"]
    assert [s["japanese"] for s in sentences] == ["こんにちは。", "元気ですか。"]
    assert sentences[0]["english"] == "Hello."
    # Audio is inline (base64), no follow-up GET needed.
    assert base64.b64decode(sentences[0]["audioBase64"]) == b"fake-clip"
    # …but the clip is still fetchable the old way too.
    audio = client.get(f"/jobs/{job_id}/clips/{sentences[1]['sentenceId']}/audio")
    assert audio.status_code == 200


def _wait_clip_batch(client: TestClient, job_id: str, timeout_s: float = 5.0) -> dict:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        body = client.get(f"/jobs/{job_id}/clip-batch").json()
        if body["status"] != "running":
            return body
        time.sleep(0.02)
    raise AssertionError("clip batch did not finish")


def test_clip_batch_runs_in_background_and_is_idempotent(client: TestClient) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)
    assert client.get(f"/jobs/{job_id}/clip-batch").status_code == 404

    payload = {
        "generateKana": False,
        "rows": [
            {"japanese": "こんにちは。", "english": "Hello.", "startMs": 0, "endMs": 1000},
            {"japanese": "元気ですか。", "startMs": 1000, "endMs": 2000},
        ],
    }
    first = client.post(f"/jobs/{job_id}/clip-batch", json=payload)
    assert first.status_code == 200
    done = _wait_clip_batch(client, job_id)
    assert done["status"] == "done"
    assert (done["done"], done["total"]) == (2, 2)
    sentences = done["sentences"]
    assert [s["japanese"] for s in sentences] == ["こんにちは。", "元気ですか。"]
    audio = client.get(f"/jobs/{job_id}/clips/{sentences[1]['sentenceId']}/audio")
    assert audio.status_code == 200 and audio.content == b"fake-clip"

    # Same rows again: returns the finished batch, no re-cut (same sentence ids).
    again = client.post(f"/jobs/{job_id}/clip-batch", json=payload).json()
    assert again["status"] == "done"
    assert [s["sentenceId"] for s in again["sentences"]] == [s["sentenceId"] for s in sentences]


def test_clip_batch_reuses_clips_when_rows_are_dropped(client: TestClient, monkeypatch) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)
    rows = [
        {"japanese": "こんにちは。", "english": "Hello.", "startMs": 0, "endMs": 1000},
        {"japanese": "元気ですか。", "startMs": 1000, "endMs": 2000},
        {"japanese": "はい。", "startMs": 2000, "endMs": 3000},
    ]
    real = jobs._clip_range
    calls = {"n": 0}

    def counting(*args, **kwargs):
        calls["n"] += 1
        return real(*args, **kwargs)

    monkeypatch.setattr(jobs, "_clip_range", counting)
    client.post(f"/jobs/{job_id}/clip-batch", json={"generateKana": False, "rows": rows})
    first = _wait_clip_batch(client, job_id)
    assert first["status"] == "done" and calls["n"] == 3

    # The reviewer drops the middle sentence: a new row set, but nothing is re-cut.
    kept = [rows[0], rows[2]]
    client.post(f"/jobs/{job_id}/clip-batch", json={"generateKana": False, "rows": kept})
    second = _wait_clip_batch(client, job_id)
    assert second["status"] == "done" and calls["n"] == 3
    assert [s["sentenceId"] for s in second["sentences"]] == [
        first["sentences"][0]["sentenceId"],
        first["sentences"][2]["sentenceId"],
    ]


def test_clip_batch_resumes_after_failure(client: TestClient, monkeypatch) -> None:
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    job_id = create.json()["jobId"]
    _wait_until_ready(client, job_id)
    payload = {
        "generateKana": False,
        "rows": [
            {"japanese": "こんにちは。", "startMs": 0, "endMs": 1000},
            {"japanese": "元気ですか。", "startMs": 1000, "endMs": 2000},
        ],
    }
    real = jobs._clip_range
    calls = {"n": 0}

    def flaky(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("ffmpeg hiccup")
        return real(*args, **kwargs)

    monkeypatch.setattr(jobs, "_clip_range", flaky)
    client.post(f"/jobs/{job_id}/clip-batch", json=payload)
    failed = _wait_clip_batch(client, job_id)
    assert failed["status"] == "failed" and failed["done"] == 1
    assert "ffmpeg hiccup" in failed["error"]

    client.post(f"/jobs/{job_id}/clip-batch", json=payload)
    done = _wait_clip_batch(client, job_id)
    assert done["status"] == "done" and len(done["sentences"]) == 2
    assert calls["n"] == 3  # the finished row was not cut again


def test_asr_failure_without_captions_reports_clear_error(
    client: TestClient, monkeypatch
) -> None:
    # A podcast: no caption track, and the ASR pass timed out (-> None).
    monkeypatch.setattr(jobs.subtitles, "load_cues_from_dir", lambda *_a, **_k: [])
    create = client.post("/jobs", json={"url": "https://www.youtube.com/watch?v=vid12345678"})
    status = _wait_until_ready(client, create.json()["jobId"])
    assert status["status"] == "error"
    assert "no captions to fall back on" in status["error"]


def test_run_job_waits_for_a_free_slot(monkeypatch) -> None:
    import threading


    monkeypatch.setattr(jobs, "_JOB_SLOTS", threading.BoundedSemaphore(1))
    running = 0
    peak = 0
    lock = threading.Lock()

    def fake_locked(job, url) -> None:
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.05)
        with lock:
            running -= 1

    monkeypatch.setattr(jobs, "_run_job_locked", fake_locked)
    fake_jobs = [jobs.Job(id=f"slot-{i}", dir=Path("."), url="u") for i in range(3)]
    for job in fake_jobs:
        monkeypatch.setitem(jobs._JOBS, job.id, job)
    threads = [threading.Thread(target=jobs._run_job, args=(job, "u")) for job in fake_jobs]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert peak == 1
