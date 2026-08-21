"""
Utilities for loading and validating audio files before feature extraction.
"""
from __future__ import annotations

import os
from pathlib import Path

import librosa
import numpy as np

from app.acoustic.config import (
    ALLOWED_EXTENSIONS,
    MAX_FILE_SIZE_MB,
    MONO,
    TARGET_SAMPLE_RATE,
)


class AudioValidationError(Exception):
    """Raised when an uploaded/given audio file fails validation."""


def validate_file(path: str) -> None:
    """Check extension and size before we even try to decode the file."""
    ext = Path(path).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise AudioValidationError(
            f"Unsupported file extension '{ext}'. "
            f"Allowed: {sorted(ALLOWED_EXTENSIONS)}"
        )

    size_mb = os.path.getsize(path) / (1024 * 1024)
    if size_mb > MAX_FILE_SIZE_MB:
        raise AudioValidationError(
            f"File too large ({size_mb:.1f} MB). Max allowed is {MAX_FILE_SIZE_MB} MB."
        )


def load_audio(path: str) -> tuple[np.ndarray, int]:
    """
    Load an audio file into a waveform array + sample rate.

    Raises AudioValidationError if the file can't be decoded or is empty/silent
    in a way that would make feature extraction meaningless.
    """
    validate_file(path)

    try:
        y, sr = librosa.load(path, sr=TARGET_SAMPLE_RATE, mono=MONO)
    except Exception as exc:  # librosa/audioread/soundfile can raise various errors
        raise AudioValidationError(f"Could not decode audio file: {exc}") from exc

    if y is None or len(y) == 0:
        raise AudioValidationError("Decoded audio is empty.")

    if not np.isfinite(y).all():
        raise AudioValidationError("Decoded audio contains invalid (NaN/inf) samples.")

    return y, sr
