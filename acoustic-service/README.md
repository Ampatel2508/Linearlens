# LinearLens Acoustic Service

A Python sidecar that extracts per-speaker acoustic features from a call recording.
The NestJS API calls it over loopback during call analysis.

It exists as a separate process because the three libraries it depends on have no
TypeScript equivalent:

| Capability | Library |
|---|---|
| Pitch (F0) contour, RMS energy, spectral centroid, zero-crossing rate | `librosa` (pYIN) |
| Jitter, shimmer, HNR, loudness | `openSMILE` (eGeMAPSv02 Functionals) |
| Per-segment emotion (neutral / happy / sad / angry) | `SpeechBrain` (wav2vec2-IEMOCAP) |

Speech rate and pause statistics need no audio at all — they are derived from the
diarized segment timings the caller already has.

**This service holds no credentials.** The Gemini pass that turns these numbers into
coaching scores lives in the NestJS caller. This is a pure
`(audio, segments) -> features` function, which is what makes it safe to bind to
loopback and trivial to test.

## Setup

Python **3.10** is required. `py` defaults to 3.14 on some machines, which has no
wheels for numba/llvmlite/torch — always name the version explicitly.

```powershell
cd D:\linearlens-api\acoustic-service

py -3.10 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip

# CPU torch wheels come from PyTorch's own index and must be installed first.
.\.venv\Scripts\python.exe -m pip install torch==2.12.0 torchaudio==2.11.0 `
    --index-url https://download.pytorch.org/whl/cpu

.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

Confirm you got the expected versions, and that `torchvision` is **absent**:

```powershell
.\.venv\Scripts\python.exe -m pip list |
    Select-String "numpy|scipy|librosa|opensmile|speechbrain|torch|transformers"
```

### One-time model download (~1.2 GB)

Do this **before** the first real upload. Without it, the download happens inside a
user's analysis request and will blow past the caller's timeout.

```powershell
$env:HF_HOME = "$PWD\.hf-cache"
.\.venv\Scripts\python.exe -c "from app.acoustic.emotion_recognizer import _get_classifier; print('loaded:', _get_classifier() is not None)"
```

Expect `loaded: True` and a new `pretrained_models\CustomEncoderWav2vec2Classifier`
directory (created by the `symlink_to` → `shutil.copy2` fallback, since Windows
restricts symlinks to Administrator/Developer mode).

If it prints `loaded: False`, read the logged exception **now** — debugging it later
through two HTTP hops is much harder.

You can seed the cache from the original project to halve the download:
`call-analyzer\wav2vec2_checkpoints\` already contains
`models--facebook--wav2vec2-base`.

## Running

```powershell
.\run.ps1
Invoke-RestMethod http://127.0.0.1:8100/health | ConvertTo-Json
```

Expect `status: ok`, `model_loaded: true`, `opensmile_ready: true`.

`run.ps1` sets `HF_HOME` and `ACOUSTIC_ALLOWED_AUDIO_ROOTS`, then runs
`uvicorn main:app --host 127.0.0.1 --port 8100 --workers 1`.

- **`--workers 1` is mandatory.** Each worker loads its own ~1.2 GB model and they
  contend for the single torch thread.
- **No `--reload`.** watchfiles re-imports the package on every save, re-running
  warmup and re-installing the import-order-sensitive compatibility patches.
- **Loopback only.** Never expose this port.

## API

### `GET /health`

Always returns **200**, even when degraded. That lets the caller distinguish
"sidecar down" (the fetch itself rejects) from "sidecar up, model still warming"
(200 with `status: "degraded"`).

### `POST /analyze`

```jsonc
{
  "audio_path": "D:\\linearlens-api\\tmp\\audio_files\\abc123.mp3",
  "segments": [
    { "speaker": "Agent",    "start": 0.0, "end": 4.2, "text": "hello how can I help" },
    { "speaker": "Customer", "start": 4.9, "end": 9.1, "text": "a question about my bill" }
  ],
  "call_id": "optional, for log correlation"
}
```

Note `start`/`end`, not `start_sec`/`end_sec` — the caller maps them.

Returns per-speaker profiles (speech rate, duration-weighted acoustic features and
voice quality, emotion summary, pause stats, and a per-segment breakdown), the
conversation-wide pause list and summary, plus `audio_duration_sec`, `sample_rate`
and `analysis_ms`.

`audio_duration_sec` is wall-clock audio length (`len(y)/sr`). It is **not** the same
as the sum of `total_speaking_time_sec`, which double-counts overlapping speech — any
talk-ratio calculation must divide by `audio_duration_sec`.

### `POST /warmup`

Forces the model load and returns the health payload. For deploy/CI scripts.

## Performance

Measured on a 73-second recording with 12 diarized segments, CPU only:

| Stage | Cost | Scales with |
|---|---|---|
| Decode (mp4 via audioread) | 1.9 s — 0.025× realtime | audio length |
| **pYIN + RMS + centroid + ZCR** | **18.5 s — 0.25× realtime** | audio length |
| **Emotion inference** | **~9.8 s — ~0.8 s per segment** | segment count |
| openSMILE | 0.09 s per 3.5 s segment | segment count (4 threads) |

End-to-end that was 30 s for a 73 s recording (0.41× realtime). pYIN and emotion
inference dominate in roughly equal measure at typical segment density; openSMILE is
essentially free. Projected:

| Recording length | ~segments | Projected DSP |
|---|---|---|
| 5 minutes | ~75 | ~145 s |
| 10 minutes | ~150 | ~290 s |
| 15 minutes | ~225 | ~430 s |
| 30 minutes | ~450 | ~850 s |

The caller runs this concurrently with its LLM scoring, so the marginal latency added
to an upload is lower than these figures. Its `ACOUSTIC_TIMEOUT_SECONDS` defaults to
420 s, sized so recordings up to roughly 15 minutes complete; longer ones are saved
without acoustic data rather than holding the request open. Moving call analysis to a
background job is the real fix.

Do not "optimise" this by widening `HOP_LENGTH` or narrowing the pitch range in
`config.py` — those values are what make the output comparable to the original
implementation.

## Audio is passed by path, not uploaded

The caller already persists a copy of every upload into `AUDIO_STORAGE_DIR` and
stores that absolute path on the `Call` row, and `librosa.load` wants a path anyway.
Passing the path avoids shuttling up to 75 MB over loopback to produce a third copy
of a file already on disk, and means a re-analysis needs only the database value.

The cost is that this service must share a filesystem with the API. Two mitigations:

1. **`ACOUSTIC_ALLOWED_AUDIO_ROOTS`** — a `;`-separated allow-list. Without it, a
   reachable sidecar is an arbitrary-file-read oracle. If unset, every path is
   accepted and a warning is logged at startup.
2. **Loopback binding.**

If you containerize this, mount `AUDIO_STORAGE_DIR` at the **same absolute path** in
both containers, since the stored value is absolute.

## Configuration

See `.env.example`. All values have working defaults.

## Maintenance rules

**1. `app/acoustic/emotion_recognizer.py` must be imported before torch.**
It installs five Windows compatibility patches at import time, two of which
(`sys.modules["torchvision"] = None` and the speechbrain `LazyModule` fix) only work
if nothing has already imported torch/transformers/speechbrain. `main.py` imports it
as its first project import — keep it that way.

**2. Two patches fail silently.** The speechbrain `LazyModule.ensure_module` and
`huggingface_hub.hf_hub_download` patches both target private/unstable APIs inside a
bare `except Exception: pass`. If a dependency bump moves them, the patch quietly
becomes a no-op and inference fails later with an obscure `AttributeError` or a
`use_auth_token` `TypeError`. This is why `speechbrain` and `huggingface_hub` are
pinned exactly — and why you should re-run the model download smoke test after **any**
dependency change.

**3. `app/acoustic/schemas.py` strips unknown keys.** FastAPI drops any field absent
from the response model. If you add a field to the analyzer dicts, add it to the
Pydantic model too, or it will vanish from the response with no error anywhere.

## Relationship to the original implementation

`app/acoustic/` is a near-verbatim port of `call-analyzer/app/acoustic/` (11 modules).
Six are byte-identical copies: `audio_io`, `audio_slicing`, `feature_extractor`,
`speech_rate`, `pause_detection`, `voice_quality`. The other five carry deliberate
changes, each marked with a `PORT DEVIATION` comment at the site:

| File | Change | Reason |
|---|---|---|
| `__init__.py` | Import `emotion_recognizer` before `conversation_analyzer` | The patches must land before anything imports torch. Today librosa/openSMILE don't, so the original order worked by accident; this makes it hold by construction. |
| `config.py` | Added `.webm`; dropped the bare `"m4a"` | The caller accepts `.webm`, so those uploads used to pass validation there and fail here. `"m4a"` (no dot) could never match a suffix. |
| `emotion_recognizer.py` | Lock around `_get_classifier()` | Concurrent cache misses would each load a ~1.2 GB model. |
| `emotion_recognizer.py` | Length-bucketed batching | The original padded **every** segment to the globally longest one in a single `torch.stack`: a 400-segment call containing one 5-minute monologue needed ~7.7 GB and OOMed. Measured: 7.7 GB → 51 MB worst case. |
| `conversation_analyzer.py` | `_aggregate_voice_quality` emits `low_confidence` + `error` | The UI reads these at speaker level but the aggregate only returned the four numeric keys, so a speaker whose every segment was too short to measure would be reported as high-confidence. |
| `conversation_analyzer.py` | `duration_sec` distinguishes 0.0 from "no data" | `round(sum(...), 4) or None` mapped a legitimate `0.0` to `None`. `None` now means only that no segment reported a duration. |
| `conversation_analyzer.py` | Moved `OMP/MKL_NUM_THREADS` to `main.py` | OpenMP reads them at library load, so setting them mid-function was dead code. |
| `schemas.py` | Removed `ConversationAnalysisResponse` | Its required `filename` was never produced, so the model could never validate. |

One inherited inconsistency is kept deliberately, for output parity:
`emotion_summary.average_confidence` is a plain mean across segments, while
`emotion_summary.emotion_distribution` is duration-weighted.