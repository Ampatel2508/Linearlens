"""
Speech rate detection.

Given a transcript segment's word count and duration (both of which come
for free from an ASR system like Sarvam that provides timestamps + text),
compute words-per-minute and classify it.

No audio processing or extra models needed here — this is pure arithmetic
on top of ASR output.
"""
from __future__ import annotations

from app.acoustic.config import WPM_FAST_THRESHOLD, WPM_SLOW_THRESHOLD


def count_words(text: str) -> int:
    """Simple whitespace-based word count, matching the reference formula."""
    return len(text.split())


def compute_speech_rate_wpm(word_count: int, duration_sec: float) -> float | None:
    """
    speech_rate = word_count / (duration_minutes)

    Returns None if duration is zero/negative (can't divide).
    """
    if duration_sec is None or duration_sec <= 0:
        return None
    duration_minutes = duration_sec / 60.0
    return round(word_count / duration_minutes, 2)


def classify_speech_rate(wpm: float | None) -> str | None:
    """
    Typical interpretation:
      < 100 WPM  -> Slow
      100-160    -> Normal
      > 160 WPM  -> Fast
    """
    if wpm is None:
        return None
    if wpm < WPM_SLOW_THRESHOLD:
        return "Slow"
    if wpm > WPM_FAST_THRESHOLD:
        return "Fast"
    return "Normal"


def analyze_segment_speech_rate(text: str, start: float, end: float) -> dict:
    """
    Full speech-rate analysis for a single transcript segment.

    Mirrors the reference implementation:
        duration = end - start
        word_count = len(text.split())
        speech_rate = word_count / (duration / 60)
    """
    duration = max(0.0, end - start)
    word_count = count_words(text)
    wpm = compute_speech_rate_wpm(word_count, duration)
    label = classify_speech_rate(wpm)

    return {
        "word_count": word_count,
        "duration_sec": round(duration, 3),
        "speech_rate_wpm": wpm,
        "speech_rate_label": label,
    }
