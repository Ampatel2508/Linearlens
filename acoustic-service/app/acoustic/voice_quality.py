"""
Voice quality analysis via openSMILE (eGeMAPSv02 feature set).

For each speaker segment we extract:
    - Jitter        (pitch period instability -> vocal instability/stress)
    - Shimmer       (amplitude instability -> roughness/breathiness)
    - HNR           (harmonics-to-noise ratio -> voice clarity)
    - Loudness      (perceptual loudness)

These four are pulled out of the full 88-feature eGeMAPS functional set
since they're the ones the reference workflow calls out as useful for
flagging stress, vocal instability, or monotony. The rest of the eGeMAPS
vector is still returned under "raw_features" in case you want to build
on it later (e.g. F0 percentiles, spectral flux, etc.).
"""
from __future__ import annotations

from typing import Optional

import numpy as np
import opensmile

from app.acoustic.config import MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC

# Instantiate once - openSMILE's Smile object is expensive to construct
# and is safe to reuse across calls.
_smile = opensmile.Smile(
    feature_set=opensmile.FeatureSet.eGeMAPSv02,
    feature_level=opensmile.FeatureLevel.Functionals,
)

# Column names in the eGeMAPSv02 Functionals output we care about most.
_JITTER_COL = "jitterLocal_sma3nz_amean"
_SHIMMER_COL = "shimmerLocaldB_sma3nz_amean"
_HNR_COL = "HNRdBACF_sma3nz_amean"
_LOUDNESS_COL = "loudness_sma3_amean"


def _safe_float(value) -> Optional[float]:
    if value is None:
        return None
    value = float(value)
    if not np.isfinite(value):
        return None
    return value


def compute_voice_quality(y_segment: np.ndarray, sr: int) -> dict:
    """
    Run openSMILE on a single audio segment (already sliced to one
    speaker's utterance) and return jitter/shimmer/HNR/loudness plus a
    confidence flag for very short segments.

    Returns a dict; on failure, all feature values are None and "error"
    is populated instead of raising - so one bad segment doesn't blow up
    an entire conversation analysis.
    """
    duration_sec = len(y_segment) / sr if sr else 0.0
    low_confidence = duration_sec < MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC

    if len(y_segment) == 0:
        return {
            "jitter": None,
            "shimmer": None,
            "hnr_db": None,
            "loudness": None,
            "low_confidence": True,
            "error": "Segment is empty (zero-length after slicing).",
        }

    try:
        features = _smile.process_signal(y_segment, sr)

        return {
            "jitter": _safe_float(features[_JITTER_COL].iloc[0]) if _JITTER_COL in features else None,
            "shimmer": _safe_float(features[_SHIMMER_COL].iloc[0]) if _SHIMMER_COL in features else None,
            "hnr_db": _safe_float(features[_HNR_COL].iloc[0]) if _HNR_COL in features else None,
            "loudness": _safe_float(features[_LOUDNESS_COL].iloc[0]) if _LOUDNESS_COL in features else None,
            "low_confidence": low_confidence,
            "error": None,
        }
    except Exception as exc:
        return {
            "jitter": None,
            "shimmer": None,
            "hnr_db": None,
            "loudness": None,
            "low_confidence": True,
            "error": f"openSMILE extraction failed: {exc}",
        }
