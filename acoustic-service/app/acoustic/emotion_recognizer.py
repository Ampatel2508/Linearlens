"""
Speech emotion recognition using SpeechBrain's pre-trained IEMOCAP model.
Includes robust cross-platform monkey patches for Windows compatibility.

IMPORTANT: this module MUST be imported before anything else imports torch,
transformers, torchvision or speechbrain submodules. Patches 2 and 4 below only
take effect if they run first. main.py imports it as its first project import.
"""
from __future__ import annotations

import functools
import importlib
import inspect
import logging
import os
import pathlib
import shutil
import sys
import threading
import warnings
from typing import Optional

import numpy as np

# =====================================================================
# MONKEY PATCHES FOR WINDOWS COMPATIBILITY
# =====================================================================

# 1. Mock 'k2' package to prevent ImportError in SpeechBrain 1.0+ on lazy-load
if "k2" not in sys.modules:
    from unittest.mock import MagicMock
    sys.modules["k2"] = MagicMock()

# 2. Disable 'torchvision' to avoid incompatible C++ operator issues on Windows
sys.modules["torchvision"] = None

# 3. Patch pathlib.Path.symlink_to to fallback to copying on Windows
# (Needed since Windows restricts symbolic link creation to Administrator/Developer mode)
#
# NOTE: this is a process-global change to pathlib behaviour. That is acceptable
# here precisely because this is a single-purpose sidecar process; it would not be
# acceptable inside a shared application server.
_original_symlink_to = pathlib.Path.symlink_to

def _robust_symlink_to(self, target, target_is_directory=False):
    try:
        _original_symlink_to(self, target, target_is_directory)
    except OSError:
        src = pathlib.Path(target)
        if not src.is_absolute():
            src = (self.parent / src).resolve()

        if src.is_dir():
            if self.exists():
                shutil.rmtree(self)
            shutil.copytree(src, self)
        else:
            if self.exists():
                self.unlink()
            shutil.copy2(src, self)

pathlib.Path.symlink_to = _robust_symlink_to

# 4. Patch SpeechBrain's LazyModule.ensure_module to fix Windows path separator bug
#
# WARNING: this targets a PRIVATE speechbrain API and is wrapped in a bare except.
# If a speechbrain upgrade moves or changes ensure_module, this patch silently
# becomes a no-op and inference fails later with an obscure AttributeError. That
# is why requirements.txt pins speechbrain EXACTLY. Run the import smoke test in
# README.md after any dependency bump.
try:
    import speechbrain.utils.importutils

    def _robust_ensure_module(self, stacklevel: int):
        importer_frame = None
        try:
            importer_frame = inspect.getframeinfo(sys._getframe(stacklevel + 1))
        except AttributeError:
            pass

        if importer_frame is not None:
            # Normalize backslashes to forward slashes for Windows compatibility
            filename = importer_frame.filename.replace("\\", "/")
            if filename.endswith("/inspect.py"):
                raise AttributeError()

        if self.lazy_module is None:
            try:
                if self.package is None:
                    self.lazy_module = importlib.import_module(self.target)
                else:
                    self.lazy_module = importlib.import_module(
                        f".{self.target}", self.package
                    )
            except Exception as e:
                raise ImportError(f"Lazy import of {repr(self)} failed") from e

        return self.lazy_module

    speechbrain.utils.importutils.LazyModule.ensure_module = _robust_ensure_module
except Exception:
    pass

# =====================================================================
# MONKEY PATCH FOR HUGGINGFACE AUTH TOKEN
# =====================================================================
# huggingface_hub 1.x removed the `use_auth_token` kwarg that speechbrain still
# passes. Same silent-failure caveat as patch 4 above -> exact pin + smoke test.
try:
    import huggingface_hub
    _original_hf_download = huggingface_hub.hf_hub_download

    @functools.wraps(_original_hf_download)
    def _robust_hf_download(*args, **kwargs):
        if "use_auth_token" in kwargs:
            kwargs["token"] = kwargs.pop("use_auth_token")
        return _original_hf_download(*args, **kwargs)

    huggingface_hub.hf_hub_download = _robust_hf_download
except Exception:
    pass

# =====================================================================
# EMOTION DETECTION LOGIC
# =====================================================================

logger = logging.getLogger(__name__)

# Predefined mappings for IEMOCAP classes
_LABEL_MAPPING = {
    "neu": "neutral",
    "ang": "angry",
    "hap": "happy",
    "sad": "sad",
}

# Module-level singletons
_classifier = None
_load_error: Optional[str] = None

# PORT DEVIATION: the source had no lock. _get_classifier is reached from an
# asyncio.to_thread worker, from the warmup task, and from the per-segment
# fallback path, so two concurrent cache misses would each load a ~1.2 GB model.
_classifier_lock = threading.Lock()

# PORT DEVIATION (memory safety): the source built ONE batch containing every
# segment, padded to the globally longest segment. Cost is
# n_segments * longest_segment_samples * 4 bytes, so a 400-segment call holding a
# single 5-minute monologue needs ~7.7 GB and OOMs. We now bucket segments by
# length so each batch stays under this many total padded samples.
# 16e6 samples @ 16 kHz ~= 1000 seconds of padded audio per batch.
_MAX_BATCH_SAMPLES = int(os.getenv("ACOUSTIC_EMOTION_MAX_BATCH_SAMPLES", "16000000"))


def _get_classifier():
    """Lazily load the classifier once requested, protecting startup time."""
    global _classifier, _load_error

    # Fast path: already resolved one way or the other, no lock needed.
    if _classifier is not None:
        return _classifier
    if _load_error is not None:
        return None

    with _classifier_lock:
        # Re-check inside the lock: another thread may have loaded it while we waited.
        if _classifier is not None:
            return _classifier
        if _load_error is not None:
            return None

        try:
            from speechbrain.inference.interfaces import foreign_class

            # Load the SpeechBrain IEMOCAP model
            _classifier = foreign_class(
                source="speechbrain/emotion-recognition-wav2vec2-IEMOCAP",
                pymodule_file="custom_interface.py",
                classname="CustomEncoderWav2vec2Classifier"
            )
            logger.info("SpeechBrain emotion recognition model loaded successfully.")
        except Exception as exc:
            _load_error = str(exc)
            logger.error(f"Failed to load SpeechBrain emotion recognition model: {exc}")

    return _classifier


def is_model_loaded() -> bool:
    """True once the classifier is resident in memory. Used by GET /health."""
    return _classifier is not None


def get_load_error() -> Optional[str]:
    """The failure message from a previous load attempt, if any."""
    return _load_error


def _resolve_ind2lab(classifier) -> dict:
    """Pull the index->label map off the classifier, with the IEMOCAP default."""
    le = None
    if hasattr(classifier, "label_encoder"):
        le = classifier.label_encoder
    elif hasattr(classifier, "hparams") and hasattr(classifier.hparams, "label_encoder"):
        le = classifier.hparams.label_encoder

    return getattr(le, "ind2lab", {0: 'neu', 1: 'ang', 2: 'hap', 3: 'sad'})


def predict_emotion(y_segment: np.ndarray, sr: int) -> dict:
    """
    Run SpeechBrain emotion classifier on a single audio segment.

    Returns a dict conforming to the EmotionResult schema structure:
      {
        "dominant_emotion": "angry" | "happy" | "sad" | "neutral" | None,
        "confidence": float | None,
        "scores": dict[str, float] | None,
        "low_confidence": bool,
        "error": str | None
      }
    """
    from app.acoustic.config import MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC
    from app.acoustic.audio_slicing import write_temp_wav

    duration_sec = len(y_segment) / sr if sr else 0.0
    low_confidence = duration_sec < MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC

    if len(y_segment) == 0:
        return {
            "dominant_emotion": None,
            "confidence": None,
            "scores": None,
            "low_confidence": True,
            "error": "Segment is empty (zero-length after slicing).",
        }

    classifier = _get_classifier()
    if classifier is None:
        return {
            "dominant_emotion": None,
            "confidence": None,
            "scores": None,
            "low_confidence": low_confidence,
            "error": f"Emotion classifier is not loaded: {_load_error}",
        }

    tmp_path = None
    try:
        # Write temporary wav file as classify_file requires a file path
        tmp_path = write_temp_wav(y_segment, sr)

        # Convert backslashes to forward slashes to prevent SpeechBrain's split_path bug on Windows
        tmp_path = tmp_path.replace("\\", "/")

        # Run inference
        # returns: out_prob, score, index, text_lab
        out_prob, score, index, text_lab = classifier.classify_file(tmp_path)

        # Extract predictions
        raw_dominant = text_lab[0]
        dominant_emotion = _LABEL_MAPPING.get(raw_dominant, raw_dominant)
        confidence = round(float(score[0].item()), 4)

        # Build scores mapping
        probs = out_prob[0].tolist()
        ind2lab = _resolve_ind2lab(classifier)

        scores = {}
        for i, prob in enumerate(probs):
            raw_lab = ind2lab.get(i, f"class_{i}")
            mapped_lab = _LABEL_MAPPING.get(raw_lab, raw_lab)
            scores[mapped_lab] = round(float(prob), 4)

        return {
            "dominant_emotion": dominant_emotion,
            "confidence": confidence,
            "scores": scores,
            "low_confidence": low_confidence,
            "error": None,
        }
    except Exception as exc:
        logger.error(f"Emotion recognition failed for segment: {exc}")
        return {
            "dominant_emotion": None,
            "confidence": None,
            "scores": None,
            "low_confidence": low_confidence,
            "error": f"Emotion recognition failed: {exc}",
        }
    finally:
        if tmp_path:
            try:
                pathlib.Path(tmp_path).unlink(missing_ok=True)
            except Exception:
                pass


def _plan_batches(lengths: list[int]) -> list[list[int]]:
    """
    Bucket segment positions into batches whose padded footprint stays under
    _MAX_BATCH_SAMPLES.

    `lengths` is indexed by position within the valid-waveform list. Positions are
    sorted by length ascending first, so within any prefix the largest length is
    the most recently added one - which is exactly the padding target. A single
    oversized segment still gets its own batch rather than being dropped.

    Returns a list of batches, each a list of positions into `lengths`.
    """
    order = sorted(range(len(lengths)), key=lambda i: lengths[i])

    batches: list[list[int]] = []
    current: list[int] = []
    current_max = 0

    for pos in order:
        candidate_max = max(current_max, lengths[pos])
        if current and (len(current) + 1) * candidate_max > _MAX_BATCH_SAMPLES:
            batches.append(current)
            current = [pos]
            current_max = lengths[pos]
        else:
            current.append(pos)
            current_max = candidate_max

    if current:
        batches.append(current)

    return batches


def _classify_batch(classifier, waveforms: list[np.ndarray], sr: int) -> list[dict]:
    """
    Run one padded batch through the classifier and decode per-segment results.

    Raises on failure so the caller can fall back to single-segment inference for
    just this batch.
    """
    import torch

    from app.acoustic.config import MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC

    lengths = [len(w) for w in waveforms]
    max_len = max(lengths)

    # Pad and normalize signal using audio_normalizer to match classify_file behavior
    normalized_tensors = []
    for y_seg in waveforms:
        # Convert to torch tensor on device
        sig = torch.from_numpy(y_seg).to(classifier.device)
        # Normalize
        norm_sig = classifier.audio_normalizer(sig, sr)
        # Pad to max length
        pad_len = max_len - len(norm_sig)
        if pad_len > 0:
            norm_sig = torch.nn.functional.pad(norm_sig, (0, pad_len))
        normalized_tensors.append(norm_sig)

    # Batch tensors
    wavs_tensor = torch.stack(normalized_tensors)
    wav_lens_tensor = torch.tensor(
        [float(l) / max_len for l in lengths],
        device=classifier.device,
        dtype=torch.float32
    )

    # Run inference in a single batch
    with torch.no_grad():
        out_prob, score, index, text_lab = classifier.classify_batch(wavs_tensor, wav_lens_tensor)

    ind2lab = _resolve_ind2lab(classifier)

    decoded = []
    for i in range(len(waveforms)):
        duration_sec = lengths[i] / sr if sr else 0.0
        low_confidence = duration_sec < MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC

        raw_dominant = text_lab[i]
        dominant_emotion = _LABEL_MAPPING.get(raw_dominant, raw_dominant)
        confidence = round(float(score[i].item()), 4)

        probs = out_prob[i].tolist()
        scores = {}
        for class_idx, prob in enumerate(probs):
            raw_lab = ind2lab.get(class_idx, f"class_{class_idx}")
            mapped_lab = _LABEL_MAPPING.get(raw_lab, raw_lab)
            scores[mapped_lab] = round(float(prob), 4)

        decoded.append({
            "dominant_emotion": dominant_emotion,
            "confidence": confidence,
            "scores": scores,
            "low_confidence": low_confidence,
            "error": None,
        })

    return decoded


def predict_emotion_batch(y_segments: list[np.ndarray], sr: int) -> list[dict]:
    """
    Run SpeechBrain emotion classifier over multiple audio segments, in
    length-bucketed batches (see _MAX_BATCH_SAMPLES).

    Returns a list of dicts matching the EmotionResult schema structure, in the
    same order as y_segments. Never raises: a batch that fails degrades to
    single-segment inference, and a segment that fails carries an "error" string.
    """
    from app.acoustic.config import MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC

    results: list[Optional[dict]] = [None] * len(y_segments)

    classifier = _get_classifier()
    if classifier is None:
        for idx, y_segment in enumerate(y_segments):
            duration_sec = len(y_segment) / sr if sr else 0.0
            low_confidence = duration_sec < MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC
            results[idx] = {
                "dominant_emotion": None,
                "confidence": None,
                "scores": None,
                "low_confidence": low_confidence,
                "error": f"Emotion classifier is not loaded: {_load_error}",
            }
        return results

    # Identify which segments can be processed (non-empty)
    valid_indices: list[int] = []
    valid_waveforms: list[np.ndarray] = []

    for idx, y_segment in enumerate(y_segments):
        if len(y_segment) == 0:
            results[idx] = {
                "dominant_emotion": None,
                "confidence": None,
                "scores": None,
                "low_confidence": True,
                "error": "Segment is empty (zero-length after slicing).",
            }
        else:
            valid_indices.append(idx)
            valid_waveforms.append(y_segment)

    if not valid_waveforms:
        return results

    batches = _plan_batches([len(w) for w in valid_waveforms])
    if len(batches) > 1:
        logger.info(
            f"Emotion inference split into {len(batches)} batches "
            f"across {len(valid_waveforms)} segments (padding budget "
            f"{_MAX_BATCH_SAMPLES} samples)."
        )

    for batch in batches:
        waveforms = [valid_waveforms[pos] for pos in batch]
        try:
            decoded = _classify_batch(classifier, waveforms, sr)
            for pos, result in zip(batch, decoded):
                results[valid_indices[pos]] = result
        except Exception as exc:
            logger.error(
                f"Batched emotion recognition failed for a batch of "
                f"{len(batch)} segment(s); falling back to one-by-one: {exc}"
            )
            # Fallback to single segment predictions for this batch only.
            for pos in batch:
                results[valid_indices[pos]] = predict_emotion(valid_waveforms[pos], sr)

    return results
