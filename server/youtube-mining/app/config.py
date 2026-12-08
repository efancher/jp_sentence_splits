import os

API_HOST = os.environ.get("MINING_API_HOST", "127.0.0.1")
API_PORT = int(os.environ.get("MINING_API_PORT", "8003"))

# The jp_sentence_splits frontend (deployed origin + local dev). Safe to
# allow-list explicitly rather than wildcard — this service is also only
# reachable at all over the Tailscale tailnet (see shadowing-analysis-api's
# app/config.py for the same reasoning), CORS is an extra layer, not the
# only one.
ALLOWED_ORIGINS = os.environ.get(
    "MINING_ALLOWED_ORIGINS",
    "https://efancher.github.io,http://localhost:5173,http://127.0.0.1:5173",
).split(",")

# Where each job's scratch directory (downloaded audio, subtitles, clips)
# lives. One subdirectory per job id, swept on a timer (see app/jobs.py).
JOBS_ROOT = os.environ.get("MINING_JOBS_ROOT", "/tmp/youtube-mining-jobs")
# Idle TTL: a job is swept once it has gone this long without a single
# client request (every GET/POST bumps `touched_at`). The staged mining
# wizard (docs/mining-wizard-spec.md) keeps a job live across an
# interactive review that can span a sitting; a wizard tab left polling
# never ages out, and one closed overnight is rehydrated from its on-disk
# checkpoint (see app/jobs.py `_write_checkpoint`). A job still mid-pipeline
# (transcription can run the better part of an hour) is never swept on the
# idle TTL — only on the hard ceiling below.
JOB_TTL_SECONDS = int(os.environ.get("MINING_JOB_TTL_SECONDS", str(6 * 60 * 60)))
# Absolute ceiling from job creation, regardless of activity or stage — the
# backstop for a job wedged in a non-terminal stage (a hung download thread)
# that the idle TTL would never touch. Also when the job's checkpoint is
# discarded, so a resume is no longer possible past this age.
JOB_HARD_TTL_SECONDS = int(
    os.environ.get("MINING_JOB_HARD_TTL_SECONDS", str(48 * 60 * 60))
)
JOB_SWEEP_INTERVAL_SECONDS = int(
    os.environ.get("MINING_JOB_SWEEP_INTERVAL_SECONDS", "600")
)

# Fail a job whose downloaded source audio peaks below this (dBFS) — it's
# silent. YouTube serves a valid-looking but silent stream to yt-dlp
# requests it doesn't trust (stale/untrusted cookies from a datacenter
# IP), and clipping that yields a book of soundless reference audio with
# no other error. -80 dB is well below real speech (~-20) and well above
# digital silence (~-91). Set to -inf to disable the check.
SILENT_SOURCE_MAX_DB = float(
    os.environ.get("MINING_SILENT_SOURCE_MAX_DB", "-80")
)

# YouTube blocks datacenter/cloud IPs (this box included) with a bot-check
# unless yt-dlp presents cookies from a real logged-in browser session —
# export a cookies.txt (e.g. the "Get cookies.txt LOCALLY" browser
# extension, or `yt-dlp --cookies-from-browser <browser> --cookies
# cookies.txt --skip-download <watch-url>`, which writes the jar to that
# file) and point this at it. Unset by default: most local-dev machines
# don't need
# it, only cloud-hosted deployments do.
YTDLP_COOKIES_FILE = os.environ.get("MINING_YTDLP_COOKIES_FILE") or None

# yt-dlp player client(s), comma-separated. Empty = let yt-dlp choose.
#
# History: `web`/`tv` hit "The page needs to be reloaded." (yt-dlp #17389)
# so this was pinned to `web_safari,mweb` — but those now only offer
# progressive audio behind a GVS PO token, so `bestaudio` falls through to
# a combined video format (or nothing). yt-dlp's own default currently
# resolves a real audio-only format (tested 2026-08-30). Revisit if the
# reload bug resurfaces on the default; `tv` is the usual next try but was
# still broken as of that date.
#
# If a job fails with "source audio is silent" (SILENT_SOURCE_MAX_DB),
# YouTube served a poison silent stream — refresh the cookies first.
YTDLP_PLAYER_CLIENT = os.environ.get(
    "MINING_YTDLP_PLAYER_CLIENT", ""
).strip()

# Cross-check a 固有名詞 (proper-noun) token's reading against JMnedict at
# tokenize time and prefer the dictionary's when it disagrees — UniDic-lite
# fumbles distinctive names and a re-mine never improves them. Data ships in
# app/data/name_readings.json.gz (see app/name_readings.py). Set
# MINING_NAME_READING_CHECK=0 to disable.
NAME_READING_CHECK = os.environ.get("MINING_NAME_READING_CHECK", "1") != "0"

# Transcribe the mined source with ASR (shadowing-analysis-api
# POST /transcribe-source) and use *that* as the cue text, not YouTube's
# Japanese auto-caption track (no reliable kanji, no punctuation — the
# latter being what resegment.py's merge/split needs). Falls back to the
# caption track whenever the analysis service is unreachable or slow.
# See app/asr_client.py. Set MINING_USE_ASR_TRANSCRIPT=0 to force captions.
ANALYSIS_API_BASE = (
    os.environ.get("MINING_ANALYSIS_API_BASE", "http://127.0.0.1:8002").rstrip("/")
)
USE_ASR_TRANSCRIPT = os.environ.get("MINING_USE_ASR_TRANSCRIPT", "1") != "0"
# large-v3-turbo runs ~1.5–3.6x realtime on the analysis box's CPU, and a
# music-heavy track triggers a second no-VAD pass — 30 min covers a long
# source with headroom.
ASR_TIMEOUT_SECONDS = float(os.environ.get("MINING_ASR_TIMEOUT_SECONDS", "1800"))
# Sources longer than ASR_CHUNK_MIN_SECONDS are transcribed in pieces cut at
# silences (target/max length below), each its own request with
# ASR_CHUNK_TIMEOUT_SECONDS, so a slow or abandoned run wastes one chunk, not
# the whole episode, and finished chunks are checkpointed. 0 disables chunking.
ASR_CHUNK_MIN_SECONDS = float(os.environ.get("MINING_ASR_CHUNK_MIN_SECONDS", "900"))
ASR_CHUNK_TARGET_SECONDS = float(os.environ.get("MINING_ASR_CHUNK_TARGET_SECONDS", "480"))
ASR_CHUNK_MAX_SECONDS = float(os.environ.get("MINING_ASR_CHUNK_MAX_SECONDS", "720"))
ASR_CHUNK_TIMEOUT_SECONDS = float(os.environ.get("MINING_ASR_CHUNK_TIMEOUT_SECONDS", "1800"))
# A single sentence clip (a few seconds) on the "base" diagnostic model
# (see app/asr_client.py's transcribe_clip, POST /transcribe rather than
# /transcribe-source) — seconds, not the long-form timeout above.
ASR_CLIP_TIMEOUT_SECONDS = float(
    os.environ.get("MINING_ASR_CLIP_TIMEOUT_SECONDS", "30")
)
# Forced-alignment of a whole short article's audio against its known text
# (app/align_client.py, NHK Easy import) — a single call covering a whole
# article (tens of seconds), not per-sentence, so this needs more headroom
# than ASR_CLIP_TIMEOUT_SECONDS but nowhere near ASR_TIMEOUT_SECONDS's
# long-form scale.
ALIGN_TIMEOUT_SECONDS = float(os.environ.get("MINING_ALIGN_TIMEOUT_SECONDS", "120"))
# Refine each committed clip's cut points by forced-aligning its text against
# a padded window (app/boundary_refine.py). Degrades to the original cut when
# the aligner is unreachable; set to 0 to disable.
REFINE_BOUNDARIES = os.environ.get("MINING_REFINE_BOUNDARIES", "1") != "0"
# An ASR segment is flagged low-confidence (→ review UI marks it) when its
# mean token log-prob is below this or its no-speech probability is above the
# next one. Whisper's typical clean-speech avg_logprob is ~-0.25 to -0.4.
ASR_LOW_CONFIDENCE_LOGPROB = float(
    os.environ.get("MINING_ASR_LOW_CONFIDENCE_LOGPROB", "-0.55")
)
ASR_HIGH_NO_SPEECH_PROB = float(
    os.environ.get("MINING_ASR_HIGH_NO_SPEECH_PROB", "0.6")
)

# Persistent per-video source-audio cache (app/source_cache.py). Unlike a
# job's scratch dir this is never swept: a re-segment / audio-repair pass
# months later re-cuts from the original source stashed here instead of from
# a lossy concat of fragment clips. Compressed Opus mono, ~250 KB/min at the
# default 32 kbps; LRU-evicted once the directory passes MAX_BYTES.
SOURCE_CACHE_ROOT = os.environ.get(
    "MINING_SOURCE_CACHE_ROOT",
    os.path.join(os.path.expanduser("~"), ".cache", "youtube-mining", "source-cache"),
)
SOURCE_CACHE_MAX_BYTES = int(
    os.environ.get("MINING_SOURCE_CACHE_MAX_BYTES", str(2 * 1024 * 1024 * 1024))
)
SOURCE_CACHE_OPUS_KBPS = int(os.environ.get("MINING_SOURCE_CACHE_OPUS_KBPS", "32"))

# Durable Supabase Storage mirror of the source cache (app/source_backup.py).
# Off unless both are set; the key comes from an EnvironmentFile the user owns.
SUPABASE_URL = (os.environ.get("SUPABASE_URL") or "").rstrip("/") or None
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or None
SOURCE_BACKUP_BUCKET = os.environ.get("MINING_SOURCE_BACKUP_BUCKET", "source-audio")

# Route yt-dlp + subtitle/info fetches through a Tailscale exit node for the
# duration of each download. YouTube bot-blocks this datacenter IP (see the
# cookies note above); a personal device on a home connection, already on
# the tailnet and advertising an exit node, gives yt-dlp a residential IP
# with none of the cookie fragility. The value is a Tailscale device name
# (as in `tailscale status`, e.g. "eds-macbook-pro") or IP. Requires the
# `tailscale` CLI on PATH and this service's user set as the Tailscale
# operator (`sudo tailscale set --operator=<user>`, one-time). Unset = no
# routing (local dev, or a box with a clean egress IP). Applies to every
# source type, not only YouTube. See app/exit_node.py.
MINING_EXIT_NODE = os.environ.get("MINING_EXIT_NODE") or None
# Used when MINING_EXIT_NODE is offline / not advertising an exit node
# (laptop asleep → fall back to the phone). Optional.
MINING_EXIT_NODE_FALLBACK = os.environ.get("MINING_EXIT_NODE_FALLBACK") or None

# yt-dlp needs an external JavaScript runtime to solve YouTube's `n`
# signature challenge (required since yt-dlp 2025.11.12; without it every
# format is dropped and extraction fails). Node >= 22, Deno, Bun or
# QuickJS all work; the `yt-dlp-ejs` package (in requirements.txt) ships
# the solver scripts. Default runtime name is `node`. If the binary is
# not on the service's PATH, set MINING_YTDLP_JS_RUNTIME_PATH to its
# absolute path (the systemd unit does this for nvm-managed node). Set
# the name to empty to fall back to yt-dlp's own default (`deno`).
YTDLP_JS_RUNTIME = os.environ.get("MINING_YTDLP_JS_RUNTIME", "node").strip()
YTDLP_JS_RUNTIME_PATH = os.environ.get("MINING_YTDLP_JS_RUNTIME_PATH") or None

# --- /status resource page ---------------------------------------------------
# A systemd --user timer runs `python -m app.metrics` every ~15 min to append
# one JSON snapshot to this log; `/status` + `/status.json` read it back.
# RAM + disk for the box, the two FastAPI services, and the source cache —
# enough to notice a leak (e.g. the MFA aligner's memory growth) or a filling
# disk before it bites. Local only, no external calls.
METRICS_LOG = os.environ.get(
    "MINING_METRICS_LOG",
    os.path.join(os.path.expanduser("~"), ".cache", "youtube-mining", "metrics.jsonl"),
)
METRICS_RETENTION_DAYS = int(os.environ.get("MINING_METRICS_RETENTION_DAYS", "10"))
# systemd --user units to sample MemoryCurrent for (cgroup memory, so child
# processes count). Comma-separated "label=unit" or bare "unit".
METRICS_UNITS = [
    part.strip()
    for part in os.environ.get(
        "MINING_METRICS_UNITS",
        "aligner=shadowing-analysis-api.service,mining=youtube-mining-api.service",
    ).split(",")
    if part.strip()
]

# Text-assist (POST /assist): runs a prompt through the Codex CLI, falling
# back to the Claude CLI (and opencode, when listed), so the frontend can fill in segmentation/
# translation without a copy/paste round trip. Paths default to PATH lookup;
# the systemd user PATH lacks nvm, so set MINING_CODEX_PATH when installed
# via nvm (app/assist.py also puts the binary's own dir on PATH, which is
# where its `node` lives). MINING_ASSIST_BACKENDS is the try-order.
CODEX_PATH = os.environ.get("MINING_CODEX_PATH") or None
CLAUDE_PATH = os.environ.get("MINING_CLAUDE_PATH") or None
OPENCODE_PATH = os.environ.get("MINING_OPENCODE_PATH") or None
ASSIST_BACKENDS = [
    name.strip()
    for name in os.environ.get("MINING_ASSIST_BACKENDS", "codex,claude").split(",")
    if name.strip()
]
# Model and reasoning effort passed to the Claude CLI for assistant calls. The
# CLI's own default is a far bigger model than extras need, and these runs share
# a subscription's usage with interactive coding, so default to Haiku at medium
# effort. Set either to an empty string to fall back to the CLI's own default.
CLAUDE_ASSIST_MODEL = os.environ.get("MINING_CLAUDE_MODEL", "claude-haiku-5-5").strip()
CLAUDE_ASSIST_EFFORT = os.environ.get("MINING_CLAUDE_EFFORT", "medium").strip()
# Codex equivalent of the Haiku default (the box's ~/.codex/config.toml is gpt-6-astra at xhigh,
# far heavier than extras need). Empty strings defer to that config file.
CODEX_ASSIST_MODEL = os.environ.get("MINING_CODEX_MODEL", "gpt-6-luna").strip()
CODEX_ASSIST_EFFORT = os.environ.get("MINING_CODEX_EFFORT", "medium").strip()
# opencode takes provider/model (see `opencode models`); the default is the OpenCode Go plan's Haiku. Effort is
# opencode's provider-specific --variant and is left to the model's default unless set. An empty model defers
# to opencode's own configuration.
OPENCODE_ASSIST_MODEL = os.environ.get("MINING_OPENCODE_MODEL", "opencode-go/claude-haiku-5-5").strip()
OPENCODE_ASSIST_EFFORT = os.environ.get("MINING_OPENCODE_EFFORT", "").strip()
# One JSON line per finished assistant attempt (backend, model, effort, label, outcome, seconds).
ASSIST_CALL_LOG_PATH = os.environ.get("MINING_ASSIST_CALL_LOG") or os.path.join(JOBS_ROOT, "assist-calls.jsonl")
ASSIST_TIMEOUT_SECONDS = int(os.environ.get("MINING_ASSIST_TIMEOUT_SECONDS", "600"))
# Assistant CLI calls allowed at once, across every run. Each call is a node
# process on an 8 GB box, so keep this low; runs asking for more are clamped.
ASSIST_MAX_CONCURRENCY = max(1, int(os.environ.get("MINING_ASSIST_MAX_CONCURRENCY", "3")))
# Mining jobs (download + ASR + segment + translate) allowed to run at once.
# Extra jobs wait in the "fetching" state, so several episodes can be started
# from the phone without exhausting the box's RAM.
MAX_CONCURRENT_JOBS = max(1, int(os.environ.get("MINING_MAX_CONCURRENT_JOBS", "1")))
ASSIST_MAX_PROMPT_CHARS =int(os.environ.get("MINING_ASSIST_MAX_PROMPT_CHARS", "200000"))

# Optional ntfy topic URL for "Quick import is waiting for you" phone
# notifications (assistant run finished/failed, mining job ready/failed).
# Unset disables them. MINING_NTFY_CLICK_BASE_URL (the app's origin) makes a
# tap open the app.
NTFY_URL = os.environ.get("MINING_NTFY_URL") or None
NTFY_CLICK_BASE_URL = (os.environ.get("MINING_NTFY_CLICK_BASE_URL") or "").rstrip("/") or None
