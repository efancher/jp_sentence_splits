"""Pydantic models shared across the mining pipeline and the HTTP API.

Adapted from ~/projects/shadowing/cli/src/shadowmine/models.py — copied
rather than imported so this service has no runtime dependency on that
sibling repo (see docs/ARCHITECTURE.md).
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

TranscriptStatus = Literal[
    "unverified", "auto-caption", "manually-corrected", "verified"
]

# Where a job's transcript came from — surfaced so the wizard can warn when
# it's `auto-caption` (YouTube's ASR: no punctuation, timestamps rounded to
# whole seconds, so every boundary is ±0.5 s).
TranscriptSource = Literal["asr", "human-caption", "auto-caption", "lyrics"]


class CueWord(BaseModel):
    text: str
    startMs: int
    endMs: int


class Cue(BaseModel):
    index: int
    startMs: int
    endMs: int
    text: str
    isAuto: bool = False
    # Original-input positions this cue descends from, set by resegment.py's
    # merge/split passes; None until a provenance-tracking pass runs.
    sourceIndexes: list[int] | None = None
    # True when this cue (or, after merge/split, any of its source segments)
    # came from a low-confidence ASR segment — the review UI marks it for a
    # careful listen. Set by app/asr_client.py, OR'd through merge/split.
    lowConfidence: bool = False
    # Whisper per-word timings (ASR only), carried so split_multi_sentence_cues
    # can put a boundary at a real word gap instead of a char-proportional
    # guess. Concatenated on merge. Not sent to the client.
    words: list[CueWord] | None = None


class MorphemeToken(BaseModel):
    surface: str = Field(min_length=1)
    start: int = Field(ge=0)
    end: int = Field(ge=1)
    lemma: str = Field(min_length=1)
    # Reading of the *surface* form (conjugated), for furigana over the text.
    reading: str = ""
    # Reading of the *lemma* (dictionary form), for the vocabulary suggestion —
    # UniDic's kanaBase. "" when the tokenizer can't give one; the client then
    # falls back to deriving it from `reading` + `lemma`.
    lemmaReading: str = ""
    pos: str = ""
    # UniDic accent type — the mora index of the accent nucleus, "0" = heiban.
    # "" when unavailable ("*") or a compound/accent-changing form. Same
    # convention as VocabularyItem.pitchAccentPositions. Only reliable for a
    # single-morpheme content word (names get a bare "1"/"0" default).
    accentType: str = ""


SourceType = Literal["youtube", "podcast"]


class SourceInfo(BaseModel):
    id: str
    type: SourceType = "youtube"
    url: str
    videoId: str
    title: str
    channel: str | None = None
    durationMs: int | None = None


class CueOut(BaseModel):
    """A cue as returned to the browser for per-cue review."""

    index: int
    startMs: int
    endMs: int
    japanese: str
    isAuto: bool
    englishGuess: str | None = None
    lowConfidence: bool = False
    # Transcript-segment positions this cue descends from (resegment.py's
    # merge/split provenance) — the wizard groups rows by this for the
    # translate stage.
    sourceIndexes: list[int] | None = None


JobState = Literal["pending", "fetching", "parsing", "ready", "error"]

# The wizard's re-runnable pipeline position (docs/mining-wizard-spec.md).
# `status` above stays the coarse lifecycle flag the linear review UI polls;
# `stage` is the finer state machine each wizard panel drives.
JobStage = Literal[
    "fetching", "transcript", "segment", "translate", "ready", "error"
]


class TranscriptSegment(BaseModel):
    """One raw ASR/caption segment before resegmentation — what the wizard's
    transcript stage lets the reviewer correct by ear."""

    text: str
    startMs: int
    endMs: int
    isAuto: bool = False
    lowConfidence: bool = False


class TranscriptSegmentInput(BaseModel):
    text: str = Field(min_length=1)
    startMs: int = Field(ge=0)
    endMs: int = Field(ge=1)
    isAuto: bool = False
    lowConfidence: bool = False


class SegmentJobRequest(BaseModel):
    """Accept a corrected transcript and (re-)run resegmentation on it."""

    segments: list[TranscriptSegmentInput] = Field(min_length=1)
    # None → server heuristic (skip the merge pass for a Music upload or a
    # punctuation-free transcript, same as the initial pipeline run).
    merge: bool | None = None
    split: bool = True


DifficultyLevel = Literal["beginner", "intermediate", "advanced"]


class DifficultyScore(BaseModel):
    """Rough "looks beginner/intermediate/advanced" screening readout (see
    docs/ROADMAP.md, "Podcast mining" item 5) — built from content-word
    JMDict-common ratio + average sentence length, computed once by
    app/difficulty.py and shared by the wizard's Transcript stage
    (POST /difficulty) and NHK Easy import. All fields None when there's no
    tokenizable content yet (empty/whitespace-only transcript)."""

    commonWordRatio: float | None = None
    avgSentenceLength: float | None = None
    # None when no audio duration is available yet (text-only transcript
    # stage, or an NHK Easy article whose alignment failed).
    moraePerSecond: float | None = None
    level: DifficultyLevel | None = None


class DifficultyRequest(BaseModel):
    """Stateless — same segment shape the wizard already holds client-side
    before "Apply & segment" fires, so no job/tokenized-sentence state is
    needed to preview a score."""

    segments: list[TranscriptSegmentInput] = Field(min_length=1)


class TranslatedRow(BaseModel):
    index: int
    japanese: str
    english: str | None = None
    startMs: int
    endMs: int


class JobStatusResponse(BaseModel):
    jobId: str
    status: JobState
    stage: JobStage
    # Human-readable progress line (was `stage` before the wizard rework).
    message: str
    # Seconds the current `message` has been showing — lets the wizard render
    # a live "N min elapsed" during the long transcription step.
    elapsedSeconds: float = 0.0
    error: str | None = None
    source: SourceInfo | None = None
    transcript: list[TranscriptSegment] | None = None
    transcriptSource: TranscriptSource | None = None
    cues: list[CueOut] | None = None
    rows: list[TranslatedRow] | None = None


class JobSummary(BaseModel):
    """A resumable job, for the wizard's cross-machine 'resume in progress'
    picker (GET /jobs)."""

    jobId: str
    url: str
    title: str | None = None
    status: JobState
    stage: JobStage
    message: str
    createdAt: float


class CreateJobRequest(BaseModel):
    url: str = Field(min_length=1)
    # Set by the podcast-episode picker, which already knows the real
    # episode title from RSS metadata — yt-dlp's generic extractor has no
    # page metadata for a bare enclosure URL and would otherwise derive an
    # ugly filename-based title (see docs/ROADMAP.md "Podcast mining").
    title: str | None = None
    sourceType: SourceType = "youtube"


class CreateJobResponse(BaseModel):
    jobId: str


class PodcastFeedRequest(BaseModel):
    url: str = Field(min_length=1)


class PodcastEpisode(BaseModel):
    """One RSS <item> with a playable enclosure — the picker's row shape.

    durationSeconds comes from the (optional) itunes:duration tag, not a
    real audio probe, so it's a display hint only. descriptionHtml is the
    raw <description> field when present — a real podcast never needs it
    (the audio itself is the content), but an nhkeasier.com item's
    <description> carries the full furigana-annotated article body
    (app/nhk_easy.py), which POST /nhk-easy/import needs.
    """

    title: str
    url: str
    publishedAt: str | None = None
    durationSeconds: int | None = None
    descriptionHtml: str | None = None


class PodcastFeed(BaseModel):
    title: str
    episodes: list[PodcastEpisode]


class NhkEasyImportRequest(BaseModel):
    """One nhkeasier.com RSS `<item>`'s fields — the client already has
    these from `POST /podcast-feed` against an nhkeasier.com feed URL, this
    endpoint is what turns them into committable sentences (see
    app/nhk_easy.py, app/align_client.py)."""

    title: str = Field(min_length=1)
    descriptionHtml: str = Field(min_length=1)
    audioUrl: str | None = None


class NhkEasySentenceResult(BaseModel):
    japanese: str
    inlineReading: str
    audioBase64: str | None = None
    durationMs: int | None = None
    # UniDic tokens, same shape YouTube-mined sentences carry — feeds the
    # client's existing suggestionsFromTokens (vocabulary picker chips).
    # NHK's own inlineReading (above) is authoritative and kept as-is on
    # commit, not re-derived from these tokens.
    tokens: list[MorphemeToken] | None = None


class NhkEasyImportResponse(BaseModel):
    title: str
    sentences: list[NhkEasySentenceResult]
    # False when audio existed but alignment failed/didn't line up well
    # enough to trust (app/nhk_easy.py's assign_sentence_spans returned
    # None) — every sentence still comes back, just with no audio, rather
    # than failing the whole import.
    audioAligned: bool
    # Rough difficulty readout over the whole article (app/difficulty.py),
    # from the same `tokens` already attached to each sentence above.
    difficulty: DifficultyScore | None = None


class ResegmentSentenceInput(BaseModel):
    japanese: str = Field(min_length=1)
    startMs: int = Field(ge=0)
    endMs: int = Field(ge=0)


class ResegmentRequest(BaseModel):
    sentences: list[ResegmentSentenceInput] = Field(min_length=1)
    # Both default true = full resegmentation (merge cut-off cues, then split
    # bundled ones). Both false = annotate-only: return each input unchanged
    # with its reading/tokens, for lyrics/manual mode where punctuation is not
    # a reliable boundary signal.
    merge: bool = True
    split: bool = True
    generateKana: bool = True


class ResegmentedCue(BaseModel):
    japanese: str
    startMs: int
    endMs: int
    reading: str | None = None
    tokens: list[MorphemeToken] | None = None
    # Indexes into the request's `sentences` that fed this cue.
    sourceIndexes: list[int]


class ClipRequest(BaseModel):
    japanese: str = Field(min_length=1)
    english: str | None = None
    startMs: int | None = Field(default=None, ge=0)
    endMs: int | None = Field(default=None, ge=1)
    generateKana: bool = True
    transcriptStatus: TranscriptStatus = "manually-corrected"


class ReclipCut(BaseModel):
    # Milliseconds relative to the concatenation of this group's clips.
    startMs: int = Field(ge=0)
    endMs: int = Field(ge=1)
    # /source-audio/clip only: the sentence text. When present (and boundary
    # refinement is enabled) the cut is forced-aligned against it first.
    japanese: str | None = None


class ReclipRequest(BaseModel):
    """One group of old clips that a run of new sentences descends from."""

    clipsBase64: list[str] = Field(min_length=1)
    cuts: list[ReclipCut] = Field(min_length=1)
    # Tighten each cut to its spoken span — for re-cutting clips whose
    # source cue timings overshoot the speech (auto-caption drama imports).
    trimSilence: bool = False


class BoundaryRefineInfo(BaseModel):
    """Outcome of forced-alignment boundary refinement for one clip. `flags`
    name why a clip deserves a human look (held-sound, stretched, ...)."""

    status: Literal["refined", "unchanged", "skipped"]
    flags: list[str] = []
    shiftStartMs: int = 0
    shiftEndMs: int = 0
    reason: str | None = None


class ReclipClip(BaseModel):
    audioBase64: str
    mimeType: Literal["audio/mp4"] = "audio/mp4"
    durationMs: int
    # Set when the cut asked for refinement: the (unpadded) speech span that
    # was actually cut, and the refinement outcome.
    cutStartMs: int | None = None
    cutEndMs: int | None = None
    boundaryRefine: BoundaryRefineInfo | None = None


class ReclipResponse(BaseModel):
    clips: list[ReclipClip]


class SourceAudioRequest(BaseModel):
    url: str = Field(min_length=1)


class SourceAudioInfo(BaseModel):
    videoId: str
    mimeType: Literal["audio/ogg"] = "audio/ogg"
    durationMs: int
    sizeBytes: int


class SourceClipRequest(BaseModel):
    """Cut absolute (startMs, endMs) spans out of a video's cached source
    audio — for re-cutting a book's reference clips from the original source
    instead of from lossy fragment clips (see app/source_cache.py)."""

    url: str = Field(min_length=1)
    cuts: list[ReclipCut] = Field(min_length=1)


class SourceRangeRequest(BaseModel):
    """Stream one (startMs, endMs) span of a video's cached source audio —
    for the re-segment page's boundary waveform (the wizard uses the
    job-scoped GET /jobs/{id}/audio instead). Ensures the source first."""

    url: str = Field(min_length=1)
    startMs: int = Field(ge=0)
    endMs: int = Field(ge=1)


class ValidateTranscriptRequest(BaseModel):
    """Cross-check a sentence's stored Japanese against a fresh ASR pass of
    its own reference-audio clip (see app/validate.py). `audioBase64` is the
    clip exactly as stored — no cutting/padding happens here."""

    audioBase64: str = Field(min_length=1)
    mimeType: str = "audio/mp4"
    expectedText: str = Field(min_length=1)


class ValidateTranscriptResponse(BaseModel):
    asrText: str | None
    similarity: float | None
    reason: str | None = None


class WaveformResponse(BaseModel):
    """Down-sampled peak envelope + pause midpoints for a reviewed span —
    what `SegmentationWaveform` draws instead of decoding the audio itself
    (a multi-minute `decodeAudioData` fails on iOS Safari). `peaks` is
    [min, max] per bucket in -1..1; `silenceMidsMs` are absolute
    (startMs-relative) pause centres, for "Snap to pauses"."""

    peaks: list[tuple[float, float]]
    silenceMidsMs: list[int]


class ClipAudioInfo(BaseModel):
    mimeType: Literal["audio/mp4"] = "audio/mp4"
    durationMs: int


class ClipResponse(BaseModel):
    sentenceId: str
    japanese: str
    reading: str | None = None
    english: str | None = None
    startMs: int
    endMs: int
    subtitleStartMs: int
    subtitleEndMs: int
    adjustedStartMs: int
    adjustedEndMs: int
    transcriptStatus: TranscriptStatus
    tokens: list[MorphemeToken] | None = None
    audio: ClipAudioInfo
    boundaryRefine: BoundaryRefineInfo | None = None


class CommitRow(BaseModel):
    japanese: str = Field(min_length=1)
    english: str | None = None
    startMs: int = Field(ge=0)
    endMs: int = Field(ge=1)


class CommitJobRequest(BaseModel):
    """Clip every reviewed row from the source in one request — the wizard's
    commit stage, instead of a per-row round trip."""

    rows: list[CommitRow] = Field(min_length=1)
    generateKana: bool = True


class CommitSentence(ClipResponse):
    """A committed sentence with its clipped audio inline (base64 m4a), so
    the client needs no follow-up per-clip GET."""

    audioBase64: str


class CommitJobResponse(BaseModel):
    sentences: list[CommitSentence]


class ClipBatchStatus(BaseModel):
    """Progress of a background clip batch (`POST/GET /jobs/{id}/clip-batch`).
    `sentences` is set once `status` is done; each clip's audio is fetched
    separately from `GET /jobs/{id}/clips/{sentenceId}/audio`."""

    status: Literal["running", "done", "failed"]
    total: int
    done: int
    error: str | None = None
    sentences: list[ClipResponse] | None = None


AssistBackend = Literal["auto", "codex", "claude", "opencode"]


class AssistRequest(BaseModel):
    prompt: str = Field(min_length=1)
    backend: AssistBackend = "auto"
    # Per-request model/effort for the requested backend only (model comparison runs); a fallback backend uses its
    # configured default. Patterns keep a value from being read as a CLI flag.
    model: str | None = Field(default=None, pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$")
    effort: str | None = Field(default=None, pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$")
    # What the call is for, recorded in the call log only (e.g. "structure sentences 1-10").
    label: str | None = Field(default=None, max_length=200)


class AssistCreateResponse(BaseModel):
    assistId: str


class AssistStatusResponse(BaseModel):
    status: Literal["queued", "running", "done", "error"]
    # Which CLI produced `reply` (or the last one tried, on error).
    backend: str | None = None
    reply: str | None = None
    error: str | None = None
    # Epoch seconds the attempt now running began, the per-attempt timeout, and what each finished attempt did.
    startedAt: float | None = None
    timeoutSeconds: int | None = None
    attempts: list[dict] = Field(default_factory=list)


class AssistRunSegment(BaseModel):
    text: str
    startMs: int
    endMs: int
    isAuto: bool = False
    lowConfidence: bool = False


class AssistRunOptions(BaseModel):
    targets: bool = False
    structure: bool = False
    constructions: bool = False
    walkthroughs: bool = False
    comprehension: bool = False
    particles: bool = False


class AssistRunBookSentence(BaseModel):
    handle: int
    japanese: str
    translation: str = ""


class AssistRunRequest(BaseModel):
    """Start or resume the server-side Quick import assistant run for a mining
    job (see app/assist_run.py). `runId` is the mining job id."""

    runId: str
    transcript: list[AssistRunSegment] = Field(default_factory=list)
    options: AssistRunOptions = Field(default_factory=AssistRunOptions)
    backend: AssistBackend = "auto"
    # Assistant calls in flight at once; the box clamps it to its own cap.
    concurrency: int = Field(default=1, ge=1, le=5)
    # Book-extras mode (existing book): the whole book's sentences plus, per
    # extra kind, the 1-based handles to generate it for. Replaces `transcript`.
    sentences: list[AssistRunBookSentence] | None = None
    selection: dict[str, list[int]] | None = None
    # Book-extras grammar kind: the learner's linkable patterns ({id, name, template?, aliases?}), shown to the assistant.
    grammarPatterns: list[dict] | None = None
    # Word-gloss mode (existing book): sentences ({id, japanese, words:[{expression, reading?, surface?}]})
    # still lacking glosses; one assistant call each. Replies come back in `extraReplies` keyed by id.
    glossSentences: list[dict] | None = None
    # Unattended Quick import: the run script waits for the job's download/ASR
    # to finish, reads the transcript from the job itself, runs the assistant,
    # then cuts every sentence clip. Replaces `transcript`.
    autopilot: bool = False

    @model_validator(mode="after")
    def _needs_input(self):
        if self.autopilot:
            return self
        if self.glossSentences is not None:
            if not self.glossSentences:
                raise ValueError("glossSentences must not be empty")
        elif self.sentences is not None:
            if not self.selection:
                raise ValueError("selection is required with sentences")
        elif not self.transcript:
            raise ValueError("transcript must not be empty")
        return self


class AssistRunStatusResponse(BaseModel):
    status: Literal["running", "done", "failed", "cancelled", "interrupted"]
    phase: Literal["sentences", "extras"] | None = None
    progress: str = ""
    failure: str | None = None
    segmentsDone: int = 0
    segmentsTotal: int = 0
    sentencesReply: str | None = None
    # Merged extras so far: {sentences, pack, structure, comprehension, particles}.
    extras: dict[str, str] | None = None
    # Finished pieces by task id (book-extras mode merges these client-side).
    extraReplies: dict[str, str] | None = None
    # Book-extras runs: the handles each kind was started for and the book's sentence count, so another device can re-attach.
    selection: dict[str, list[int]] | None = None
    sentenceCount: int | None = None
    bookSentences: list[AssistRunBookSentence] | None = None
    # What the assistant call in flight is doing, and a short newest-last activity log (see src/lib/assistRun.ts).
    live: dict | None = None
    log: list[dict] = Field(default_factory=list)
    # Autopilot runs: where the unattended steps after the assistant stand
    # ({stage: waiting|assistant|clipping|ready|failed, done, total, rows}).
    autopilot: dict | None = None
    updatedAt: int = 0


AlignmentBackfillStatus = Literal["running", "done", "error"]


class AlignmentBackfillRequest(BaseModel):
    """Trigger scripts/backfill-reference-alignment.ts as a subprocess,
    optionally scoped to one book (see app/alignment_backfill.py)."""

    bookId: str | None = None


class BoundaryBackfillRequest(BaseModel):
    """Trigger scripts/refine-reference-clip-boundaries.ts for one book
    (see app/boundary_backfill.py). Without `apply` it only reports."""

    bookId: str = Field(min_length=1)
    apply: bool = False


class AlignmentBackfillJobResponse(BaseModel):
    jobId: str


class AlignmentBackfillStatusResponse(BaseModel):
    status: AlignmentBackfillStatus
    message: str
    # Tail of the script's stdout, newest last — the UI shows this as a
    # scrolling progress line, not a full log viewer.
    log: list[str]
    startedAt: float
