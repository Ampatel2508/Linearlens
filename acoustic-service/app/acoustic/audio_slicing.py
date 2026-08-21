"""
Utility for slicing a segment (start/end in seconds) out of an already
loaded waveform, and for writing that slice to a temp .wav file when a
downstream tool (like openSMILE) needs a file path rather than an array.
"""
from __future__ import annotations

import tempfile

import numpy as np
import soundfile as sf


def slice_waveform(y: np.ndarray, sr: int, start_sec: float, end_sec: float) -> np.ndarray:
    """Extract the sub-array of y corresponding to [start_sec, end_sec)."""
    start_sample = max(0, int(round(start_sec * sr)))
    end_sample = min(len(y), int(round(end_sec * sr)))
    if end_sample <= start_sample:
        return np.array([], dtype=y.dtype)
    return y[start_sample:end_sample]


def write_temp_wav(y: np.ndarray, sr: int) -> str:
    """Write a waveform slice to a temp .wav file and return its path."""
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".wav")
    sf.write(tmp.name, y, sr)
    return tmp.name
