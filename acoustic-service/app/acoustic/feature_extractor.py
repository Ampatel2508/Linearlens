"""
Core DSP logic: given a loaded waveform, compute the requested acoustic
features.

Each private helper returns either a scalar float or None (if the feature
could not be computed, e.g. no voiced frames found for pitch).
"""
from __future__ import annotations

from typing import Optional

import librosa
import numpy as np

from app.acoustic.config import (
    FRAME_LENGTH,
    HOP_LENGTH,
    PITCH_FMAX_HZ,
    PITCH_FMIN_HZ,
)


def _safe_float(value) -> Optional[float]:
    """Convert numpy scalar to python float, guarding against NaN/inf."""
    if value is None:
        return None
    value = float(value)
    if not np.isfinite(value):
        return None
    return value


def compute_pitch_stats(y: np.ndarray, sr: int) -> dict:
    """
    Estimate fundamental frequency (F0) per frame using the pYIN algorithm,
    then summarize into average pitch and pitch variation (std dev).

    Unvoiced frames (where pYIN reports NaN) are excluded from the stats,
    since they don't represent a pitched sound.
    """
    try:
        f0, voiced_flag, voiced_prob = librosa.pyin(
            y,
            fmin=PITCH_FMIN_HZ,
            fmax=PITCH_FMAX_HZ,
            sr=sr,
            frame_length=FRAME_LENGTH,
            hop_length=HOP_LENGTH,
        )
    except Exception:
        return {"avg_pitch_hz": None, "pitch_variation_hz": None, "voiced_ratio": None}

    if f0 is None or np.all(np.isnan(f0)):
        return {"avg_pitch_hz": None, "pitch_variation_hz": None, "voiced_ratio": 0.0}

    voiced_f0 = f0[~np.isnan(f0)]
    voiced_ratio = float(len(voiced_f0)) / float(len(f0)) if len(f0) > 0 else 0.0

    return {
        "avg_pitch_hz": _safe_float(np.mean(voiced_f0)) if len(voiced_f0) else None,
        "pitch_variation_hz": _safe_float(np.std(voiced_f0)) if len(voiced_f0) else None,
        "voiced_ratio": round(voiced_ratio, 4),
    }


def compute_rms_energy(y: np.ndarray) -> Optional[float]:
    """Mean RMS energy across frames (overall loudness indicator)."""
    rms = librosa.feature.rms(y=y, frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH)[0]
    return _safe_float(np.mean(rms))


def compute_spectral_centroid(y: np.ndarray, sr: int) -> Optional[float]:
    """Mean spectral centroid across frames (brightness indicator, in Hz)."""
    centroid = librosa.feature.spectral_centroid(
        y=y, sr=sr, n_fft=FRAME_LENGTH, hop_length=HOP_LENGTH
    )[0]
    return _safe_float(np.mean(centroid))


def compute_zero_crossing_rate(y: np.ndarray) -> Optional[float]:
    """Mean zero-crossing rate across frames (noisiness/percussiveness indicator)."""
    zcr = librosa.feature.zero_crossing_rate(
        y, frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH
    )[0]
    return _safe_float(np.mean(zcr))


def extract_all_features(y: np.ndarray, sr: int) -> dict:
    """
    Compute the full acoustic feature set for a single waveform.

    Returns a flat dict ready to be serialized as JSON / validated against
    the FeatureResponse pydantic schema.
    """
    pitch_stats = compute_pitch_stats(y, sr)

    return {
        "avg_pitch_hz": pitch_stats["avg_pitch_hz"],
        "pitch_variation_hz": pitch_stats["pitch_variation_hz"],
        "voiced_ratio": pitch_stats["voiced_ratio"],
        "rms_energy": compute_rms_energy(y),
        "spectral_centroid_hz": compute_spectral_centroid(y, sr),
        "zero_crossing_rate": compute_zero_crossing_rate(y),
        "duration_sec": round(len(y) / sr, 4) if sr else None,
        "sample_rate": sr,
    }


def compute_features_full_waveform(y: np.ndarray, sr: int) -> dict:
    """
    Computes DSP features (pitch, RMS, spectral centroid, ZCR) once over the entire conversation audio.
    """
    # 1. pYIN pitch
    try:
        f0, voiced_flag, voiced_prob = librosa.pyin(
            y,
            fmin=PITCH_FMIN_HZ,
            fmax=PITCH_FMAX_HZ,
            sr=sr,
            frame_length=FRAME_LENGTH,
            hop_length=HOP_LENGTH,
        )
    except Exception:
        f0 = None

    # 2. RMS
    try:
        rms = librosa.feature.rms(y=y, frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH)[0]
    except Exception:
        rms = None

    # 3. Spectral Centroid
    try:
        centroid = librosa.feature.spectral_centroid(
            y=y, sr=sr, n_fft=FRAME_LENGTH, hop_length=HOP_LENGTH
        )[0]
    except Exception:
        centroid = None

    # 4. Zero Crossing Rate
    try:
        zcr = librosa.feature.zero_crossing_rate(
            y, frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH
        )[0]
    except Exception:
        zcr = None

    return {
        "f0": f0,
        "rms": rms,
        "centroid": centroid,
        "zcr": zcr,
        "duration_sec": len(y) / sr if sr else 0.0,
        "sample_rate": sr
    }


def extract_segment_features_from_precomputed(precomputed: dict, sr: int, start: float, end: float) -> dict:
    """
    Extracts segment-level features from precomputed full-waveform contours by slicing arrays by time.
    """
    f0 = precomputed.get("f0")
    rms = precomputed.get("rms")
    centroid = precomputed.get("centroid")
    zcr = precomputed.get("zcr")

    # Calculate frame range for this segment
    start_frame = max(0, int(librosa.time_to_frames(start, sr=sr, hop_length=HOP_LENGTH)))
    end_frame = max(start_frame + 1, int(librosa.time_to_frames(end, sr=sr, hop_length=HOP_LENGTH)))

    # Slice and compute pitch statistics
    if f0 is not None and len(f0) > start_frame:
        f0_slice = f0[start_frame:end_frame]
        voiced_f0 = f0_slice[~np.isnan(f0_slice)] if len(f0_slice) > 0 else []
        voiced_ratio = float(len(voiced_f0)) / float(len(f0_slice)) if len(f0_slice) > 0 else 0.0
        avg_pitch = _safe_float(np.mean(voiced_f0)) if len(voiced_f0) else None
        pitch_variation = _safe_float(np.std(voiced_f0)) if len(voiced_f0) else None
    else:
        avg_pitch = None
        pitch_variation = None
        voiced_ratio = 0.0

    # Slice other features
    rms_val = _safe_float(np.mean(rms[start_frame:end_frame])) if rms is not None and len(rms) > start_frame else None
    centroid_val = _safe_float(np.mean(centroid[start_frame:end_frame])) if centroid is not None and len(centroid) > start_frame else None
    zcr_val = _safe_float(np.mean(zcr[start_frame:end_frame])) if zcr is not None and len(zcr) > start_frame else None

    return {
        "avg_pitch_hz": avg_pitch,
        "pitch_variation_hz": pitch_variation,
        "voiced_ratio": round(voiced_ratio, 4),
        "rms_energy": rms_val,
        "spectral_centroid_hz": centroid_val,
        "zero_crossing_rate": zcr_val,
        "duration_sec": round(end - start, 4),
        "sample_rate": sr,
    }

