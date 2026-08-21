"""
LinearLens acoustic sidecar - DSP + emotion recognition over HTTP.

This service is a thin HTTP wrapper around `app/acoustic/`, a near-verbatim port of
call-analyzer/app/acoustic/. It exists because librosa (pYIN), openSMILE
(eGeMAPSv02) and SpeechBrain (wav2vec2-IEMOCAP) have no TypeScript equivalent, and
because keeping the ~1.2 GB emotion model resident in a long-lived process avoids
paying a 10-20 s torch cold start on every call.

It holds NO credentials. The Gemini scoring pass that turns these metrics into
coaching feedback lives in the NestJS caller, which already owns the retrying
Gemini client. This service is a pure (audio, segments) -> features function.

Run it with acoustic-service/ as the working directory:
    uvicorn main:app --host 127.0.0.1 --port 8100 --workers 1
See run.ps1 and README.md.
"""
import os

# OpenMP/MKL read these at *library load* time, so they must be set before torch is
# imported anywhere. (The original set them inside analyze_conversation, which is far
# too late to have any effect.)
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

# MUST be the first project import: importing this module installs the five Windows
# compatibility patches (k2 mock, torchvision disable, symlink_to copy fallback,
# speechbrain LazyModule path fix, hf_hub_download use_auth_token->token) before
# torch/transformers/speechbrain get a chance to load.
from app.acoustic import emotion_recognizer  # noqa: E402  (import order is load-bearing)

import asyncio  # noqa: E402
import logging  # noqa: E402
import time  # noqa: E402
from contextlib import asynccontextmanager  # noqa: E402
from pathlib import Path  # noqa: E402
from typing import Optional  # noqa: E402

from fastapi import FastAPI, Request  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from pydantic import BaseModel, ConfigDict, Field  # noqa: E402

from app.acoustic.audio_io import AudioValidationError, load_audio  # noqa: E402
from app.acoustic.conversation_analyzer import analyze_conversation  # noqa: E402
from app.acoustic.schemas import PauseInfo, PauseSummary, SpeakerProfile  # noqa: E402

SERVICE_VERSION = "1.0.0"

logging.basicConfig(
    level=os.getenv("ACOUSTIC_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)-8s %(name)s: %(message)s",
)
logger = logging.getLogger("acoustic")

_STARTED_AT = time.monotonic()

# analyze_conversation already fans out over its own ThreadPoolExecutor and pins torch
# to a single thread, so two concurrent analyses would oversubscribe the CPU and roughly
# double both wall times. Requests QUEUE on this semaphore rather than being rejected;
# the caller's AbortController is the backstop.
_SEM = asyncio.Semaphore(int(os.getenv("ACOUSTIC_MAX_CONCURRENCY", "1")))


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------

class AcousticHttpError(Exception):
    """Domain error carrying an HTTP status and the caller's error envelope."""

    def __init__(self, status: int, code: str, message: str, detail: Optional[str] = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.detail = detail


# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------

class AnalyzeSegment(BaseModel):
    """A diarized turn. Note start/end, NOT start_sec/end_sec - the caller maps them."""
    model_config = ConfigDict(extra="ignore")

    speaker: str
    start: float
    end: float
    text: str = ""


class AnalyzeRequest(BaseModel):
    """
    audio_path is an ABSOLUTE path on a filesystem this service can read. The caller
    already persists a copy of every upload (see AUDIO_STORAGE_DIR) and stores that
    absolute path on the Call row, so passing the path avoids shuttling up to 75 MB
    of audio over loopback for no benefit. Paths are checked against
    ACOUSTIC_ALLOWED_AUDIO_ROOTS.
    """
    audio_path: str
    segments: list[AnalyzeSegment] = Field(..., min_length=1)
    call_id: Optional[str] = None  # log correlation only


class AnalyzeResponse(BaseModel):
    speakers: dict[str, SpeakerProfile] = Field(default_factory=dict)
    pauses: list[PauseInfo] = Field(default_factory=list)
    pause_summary: PauseSummary
    audio_duration_sec: Optional[float] = Field(
        None,
        description=(
            "True decoded duration, len(y)/sr. This is wall-clock audio length and is "
            "NOT the same as the sum of speakers[*].total_speaking_time_sec, which "
            "double-counts overlapping speech. Talk-ratio math must divide by this."
        ),
    )
    sample_rate: Optional[int] = None
    analysis_ms: Optional[int] = Field(None, description="Server-side DSP wall time.")


class HealthResponse(BaseModel):
    # model_loaded / model_error collide with Pydantic's protected "model_" namespace.
    # The names are part of the wire contract, so opt out of the guard instead.
    model_config = ConfigDict(protected_namespaces=())

    status: str  # "ok" | "degraded"
    model_loaded: bool
    model_error: Optional[str] = None
    opensmile_ready: bool
    version: str
    uptime_sec: float


# ---------------------------------------------------------------------------
# Path authorization
# ---------------------------------------------------------------------------

def _allowed_roots() -> list[Path]:
    """Parse ACOUSTIC_ALLOWED_AUDIO_ROOTS (';'-separated absolute directories)."""
    raw = os.getenv("ACOUSTIC_ALLOWED_AUDIO_ROOTS", "").strip()
    if not raw:
        return []
    roots = []
    for part in raw.split(";"):
        part = part.strip()
        if not part:
            continue
        try:
            roots.append(Path(part).resolve())
        except Exception:
            logger.warning("Ignoring unresolvable allowed-audio-root: %s", part)
    return roots


def _resolve_and_authorize_path(audio_path: str) -> Path:
    """
    Resolve the requested path and confirm it sits under an allowed root.

    Without this check a reachable sidecar would be an arbitrary-file-read oracle:
    anything the process can read could be requested as "audio". Bind to loopback
    only as well - the allow-list is defence in depth, not the only control.
    """
    if not audio_path or not audio_path.strip():
        raise AcousticHttpError(400, "PATH_REQUIRED", "audio_path is required.")

    try:
        resolved = Path(audio_path).resolve()
    except Exception as exc:
        raise AcousticHttpError(
            400, "PATH_INVALID", "audio_path could not be resolved.", str(exc)
        )

    roots = _allowed_roots()
    if roots and not any(_is_within(resolved, root) for root in roots):
        raise AcousticHttpError(
            400,
            "PATH_NOT_ALLOWED",
            "audio_path is outside the configured allowed audio roots.",
            f"Path: {resolved}. Allowed roots: {[str(r) for r in roots]}. "
            "Set ACOUSTIC_ALLOWED_AUDIO_ROOTS to include the caller's AUDIO_STORAGE_DIR.",
        )

    if not resolved.exists():
        raise AcousticHttpError(
            400,
            "AUDIO_NOT_FOUND",
            "The audio file does not exist on this server.",
            f"Path: {resolved}. The acoustic sidecar must share a filesystem with the API.",
        )
    if not resolved.is_file():
        raise AcousticHttpError(
            400, "AUDIO_NOT_A_FILE", "audio_path is not a file.", f"Path: {resolved}"
        )

    return resolved


def _is_within(candidate: Path, root: Path) -> bool:
    try:
        return candidate == root or candidate.is_relative_to(root)
    except AttributeError:  # pragma: no cover - Python < 3.9
        return str(candidate).startswith(str(root))


# ---------------------------------------------------------------------------
# Warmup / lifespan
# ---------------------------------------------------------------------------

_opensmile_ready = False


def _warm() -> None:
    """
    Load the expensive singletons. Runs in a worker thread so the event loop - and
    therefore /health - stays responsive while a first-run model download proceeds.
    """
    global _opensmile_ready
    try:
        # Importing voice_quality constructs opensmile.Smile at module scope.
        from app.acoustic import voice_quality  # noqa: F401
        _opensmile_ready = True
        logger.info("openSMILE (eGeMAPSv02 Functionals) ready.")
    except Exception as exc:
        logger.error("Failed to initialise openSMILE: %s", exc)

    classifier = emotion_recognizer._get_classifier()
    if classifier is None:
        logger.error(
            "Emotion model unavailable: %s. DSP, speech rate, pauses and voice "
            "quality will still work; per-segment emotion will carry an error.",
            emotion_recognizer.get_load_error(),
        )
    else:
        logger.info("Acoustic sidecar warm: emotion model resident.")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not _allowed_roots():
        logger.warning(
            "ACOUSTIC_ALLOWED_AUDIO_ROOTS is not set - any readable path will be "
            "accepted. Set it (see .env.example) and keep this service bound to "
            "127.0.0.1."
        )

    if os.getenv("ACOUSTIC_WARMUP_ON_START", "true") != "false":
        # Deliberately NOT awaited: awaiting would hold the port closed through the
        # first ~1.2 GB HuggingFace download. /health reports "degraded" until done,
        # and an /analyze that arrives early simply blocks on the same load lock.
        app.state.warm_task = asyncio.create_task(asyncio.to_thread(_warm))

    yield


app = FastAPI(
    title="LinearLens Acoustic Service",
    version=SERVICE_VERSION,
    lifespan=lifespan,
)


@app.exception_handler(AcousticHttpError)
async def _acoustic_error_handler(request: Request, exc: AcousticHttpError):
    """Mirror the NestJS caller's error envelope so both sides' logs read alike."""
    logger.warning("%s: %s (%s)", exc.code, exc.message, exc.detail)
    return JSONResponse(
        status_code=exc.status,
        content={
            "error": {
                "error_code": exc.code,
                "message": exc.message,
                "detail": exc.detail,
            }
        },
    )


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

def _health() -> HealthResponse:
    loaded = emotion_recognizer.is_model_loaded()
    return HealthResponse(
        status="ok" if (loaded and _opensmile_ready) else "degraded",
        model_loaded=loaded,
        model_error=emotion_recognizer.get_load_error(),
        opensmile_ready=_opensmile_ready,
        version=SERVICE_VERSION,
        uptime_sec=round(time.monotonic() - _STARTED_AT, 3),
    )


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    """
    Always HTTP 200, even while degraded. That lets the caller distinguish
    "sidecar down" (the fetch itself rejects) from "sidecar up, model still warming"
    (200 with status="degraded").
    """
    return _health()


@app.post("/warmup", response_model=HealthResponse)
async def warmup() -> HealthResponse:
    """Force the model load and report the result. For deploy/CI scripts."""
    await asyncio.to_thread(_warm)
    return _health()


@app.post("/analyze", response_model=AnalyzeResponse)
async def analyze(req: AnalyzeRequest) -> dict:
    started = time.perf_counter()
    resolved = _resolve_and_authorize_path(req.audio_path)

    label = f"call_id={req.call_id}" if req.call_id else "no call_id"
    logger.info(
        "Analyzing %s (%s, %d segment(s))", resolved.name, label, len(req.segments)
    )

    try:
        y, sr = await asyncio.to_thread(load_audio, str(resolved))
    except AudioValidationError as exc:
        raise AcousticHttpError(
            400,
            "AUDIO_VALIDATION_ERROR",
            "The audio file could not be validated or decoded.",
            str(exc),
        )
    except Exception as exc:
        raise AcousticHttpError(
            500, "AUDIO_LOAD_ERROR", "Unexpected error loading the audio file.", str(exc)
        )

    segments = [
        {"speaker": s.speaker, "start": s.start, "end": s.end, "text": s.text}
        for s in req.segments
    ]

    async with _SEM:
        try:
            result = await asyncio.to_thread(analyze_conversation, y, sr, segments)
        except Exception as exc:
            logger.exception("Acoustic conversation analysis failed")
            raise AcousticHttpError(
                500, "ACOUSTIC_ANALYSIS_FAILED", "DSP feature extraction failed.", str(exc)
            )

    result["audio_duration_sec"] = round(len(y) / sr, 3) if sr else None
    result["sample_rate"] = sr
    result["analysis_ms"] = int((time.perf_counter() - started) * 1000)

    logger.info(
        "Analyzed %s: %d speaker(s), %d pause(s) in %d ms",
        resolved.name,
        len(result.get("speakers") or {}),
        len(result.get("pauses") or []),
        result["analysis_ms"],
    )
    return result
