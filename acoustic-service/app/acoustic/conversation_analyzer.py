"""
Orchestrates full conversation-level analysis from:
  - a single full-length audio file (already loaded as waveform y, sr)
  - a list of diarized segments (speaker, start, end, text) from an
    ASR/diarization system such as Sarvam

Output is grouped BY SPEAKER: for N speakers you get N profile objects,
each containing that speaker's own speech rate, acoustic features, voice
quality, and pause stats. A separate top-level "pauses" section still
holds the raw turn-by-turn pause list for the whole conversation.

Per segment this computes:
  - speech rate (words/min + Slow/Normal/Fast label)          -> from text+timestamps only
  - acoustic features (pitch, RMS, spectral centroid, ZCR)    -> from the sliced audio
  - voice quality (jitter, shimmer, HNR, loudness via openSMILE) -> from the sliced audio

These are then aggregated per speaker using a duration-weighted mean, so
a speaker's longer segments count proportionally more than short ones.

NOTE on an inherited inconsistency, kept for output parity with the original
implementation: emotion_summary.average_confidence is a PLAIN mean across
segments, while emotion_summary.emotion_distribution is DURATION-WEIGHTED.
"""
from __future__ import annotations

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import os

import numpy as np

from app.acoustic.feature_extractor import (
    extract_all_features,
    compute_features_full_waveform,
    extract_segment_features_from_precomputed,
)
from app.acoustic.pause_detection import build_per_speaker_pause_stats, compute_pauses
from app.acoustic.speech_rate import analyze_segment_speech_rate, classify_speech_rate
from app.acoustic.voice_quality import compute_voice_quality
from app.acoustic.emotion_recognizer import predict_emotion, predict_emotion_batch
from app.acoustic.audio_slicing import slice_waveform

_ACOUSTIC_KEYS = [
    "avg_pitch_hz",
    "pitch_variation_hz",
    "voiced_ratio",
    "rms_energy",
    "spectral_centroid_hz",
    "zero_crossing_rate",
    "duration_sec",
    "sample_rate",
]
_VOICE_QUALITY_KEYS = ["jitter", "shimmer", "hnr_db", "loudness"]


def _analyze_single_segment_optimized(
    y_segment: np.ndarray, sr: int, segment: dict, precomputed: dict, emotion: dict
) -> dict:
    speaker = segment["speaker"]
    start = segment["start"]
    end = segment["end"]
    text = segment["text"]

    rate_stats = analyze_segment_speech_rate(text, start, end)

    result = {
        "speaker": speaker,
        "start": start,
        "end": end,
        "text": text,
        **rate_stats,
        "acoustic_features": None,
        "voice_quality": None,
        "emotion": emotion,
        "error": None,
    }

    if len(y_segment) == 0:
        result["error"] = "No audio found for this segment's time range."
        return result

    try:
        acoustic = extract_segment_features_from_precomputed(precomputed, sr, start, end)
        result["acoustic_features"] = {k: acoustic[k] for k in _ACOUSTIC_KEYS}
    except Exception as exc:
        result["error"] = f"Acoustic feature extraction failed: {exc}"

    result["voice_quality"] = compute_voice_quality(y_segment, sr)

    return result


def _duration_weighted_mean(segs: list[dict], feature_getter) -> float | None:
    """
    Weighted mean of a feature across segments, weighted by each segment's
    duration_sec. Segments where the feature is None are skipped (both from
    the numerator and the weight, so they don't drag the average down).
    """
    total_weight = 0.0
    total = 0.0
    for seg in segs:
        value = feature_getter(seg)
        weight = seg.get("duration_sec") or 0.0
        if value is None or weight <= 0:
            continue
        total += value * weight
        total_weight += weight
    if total_weight == 0:
        return None
    return round(total / total_weight, 5)


def _aggregate_acoustic_features(segs: list[dict]) -> dict:
    result = {
        key: _duration_weighted_mean(
            segs, lambda s, k=key: (s.get("acoustic_features") or {}).get(k)
        )
        for key in _ACOUSTIC_KEYS
        if key not in ("duration_sec", "sample_rate")
    }
    # duration_sec: sum of all segment durations for this speaker
    #
    # PORT DEVIATION: the source wrote `round(sum(...), 4) or None`, which mapped a
    # legitimate total of 0.0 to None via truthiness - indistinguishable from "no data".
    # None now means only one thing: not a single segment reported a duration.
    contributed = [
        d
        for d in ((s.get("acoustic_features") or {}).get("duration_sec") for s in segs)
        if d is not None
    ]
    result["duration_sec"] = round(sum(contributed), 4) if contributed else None
    # sample_rate: constant for the whole conversation; take first non-None value
    for s in segs:
        sr = (s.get("acoustic_features") or {}).get("sample_rate")
        if sr is not None:
            result["sample_rate"] = sr
            break
    else:
        result["sample_rate"] = None
    return result


def _aggregate_voice_quality(segs: list[dict]) -> dict:
    """
    Duration-weighted means of the four eGeMAPS voice-quality metrics, plus
    speaker-level confidence and error signals.

    PORT DEVIATION: the source returned only the four numeric keys, so the
    speaker-level `low_confidence` / `error` fields the UI renders were always
    absent (and, once run through a Pydantic response model, would silently
    default to low_confidence=False - reporting high confidence for a speaker
    whose every segment was too short to measure). Both are now derived:

      low_confidence: True when no segment produced a usable value at all, or
                      when every segment that did contribute was itself flagged
                      low-confidence (i.e. shorter than
                      MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC).
      error:          the first non-null segment error, so a systematic openSMILE
                      failure surfaces instead of vanishing.
    """
    result = {
        key: _duration_weighted_mean(
            segs, lambda s, k=key: (s.get("voice_quality") or {}).get(k)
        )
        for key in _VOICE_QUALITY_KEYS
    }

    # A segment "contributes" when it carries at least one usable metric and a
    # positive duration - i.e. exactly when _duration_weighted_mean would use it.
    contributing = [
        (s.get("voice_quality") or {})
        for s in segs
        if (s.get("duration_sec") or 0.0) > 0
        and any(
            (s.get("voice_quality") or {}).get(k) is not None
            for k in _VOICE_QUALITY_KEYS
        )
    ]

    if contributing:
        result["low_confidence"] = all(
            bool(vq.get("low_confidence")) for vq in contributing
        )
    else:
        result["low_confidence"] = True

    first_error = None
    for s in segs:
        err = (s.get("voice_quality") or {}).get("error")
        if err:
            first_error = err
            break
    result["error"] = first_error

    return result


def _aggregate_emotion(segs: list[dict]) -> dict:
    """
    Aggregate segment emotions for a speaker:
      - dominant_emotion: the most frequent dominant_emotion (by occurrence count, skipping None).
      - average_confidence: the mean confidence across segments (skipping None).
      - emotion_distribution: duration-weighted average of probability scores.
    """
    counts = defaultdict(int)
    confidences = []

    total_duration = 0.0
    weighted_scores = defaultdict(float)

    for seg in segs:
        em = seg.get("emotion") or {}
        dom = em.get("dominant_emotion")
        conf = em.get("confidence")
        dur = seg.get("duration_sec") or 0.0

        if dom:
            counts[dom] += 1
        if conf is not None:
            confidences.append(conf)

        scores = em.get("scores")
        if scores and dur > 0:
            total_duration += dur
            for label, prob in scores.items():
                if prob is not None:
                    weighted_scores[label] += prob * dur

    dominant_emotion = max(counts, key=counts.get) if counts else None
    average_confidence = round(sum(confidences) / len(confidences), 4) if confidences else None

    distribution = {}
    if total_duration > 0:
        for label, total_weighted_prob in weighted_scores.items():
            distribution[label] = round(total_weighted_prob / total_duration, 4)

    return {
        "dominant_emotion": dominant_emotion,
        "average_confidence": average_confidence,
        "emotion_distribution": distribution,
    }


def _build_speaker_profile(speaker: str, segs: list[dict], pause_stats_for_speaker: dict) -> dict:
    total_words = sum(s["word_count"] for s in segs)
    total_time = round(sum(s["duration_sec"] for s in segs), 3)
    overall_wpm = round(total_words / (total_time / 60.0), 2) if total_time > 0 else None

    return {
        "speaker": speaker,
        "total_words": total_words,
        "total_speaking_time_sec": total_time,
        "num_segments": len(segs),
        "speech_rate": {
            "overall_wpm": overall_wpm,
            "overall_label": classify_speech_rate(overall_wpm),
            "per_segment_wpm": [s["speech_rate_wpm"] for s in segs],
        },
        "acoustic_features": _aggregate_acoustic_features(segs),
        "voice_quality": _aggregate_voice_quality(segs),
        "emotion_summary": _aggregate_emotion(segs),
        "pauses": pause_stats_for_speaker,
        "segments": [
            {
                "start": s["start"],
                "end": s["end"],
                "text": s["text"],
                "duration_sec": s["duration_sec"],
                "word_count": s["word_count"],
                "speech_rate_wpm": s["speech_rate_wpm"],
                "speech_rate_label": s["speech_rate_label"],
                "acoustic_features": s["acoustic_features"],
                "voice_quality": s["voice_quality"],
                "emotion": s["emotion"],
                "error": s["error"],
            }
            for s in segs
        ],
    }


def analyze_conversation(y: np.ndarray, sr: int, segments: list[dict]) -> dict:
    """
    Main entrypoint. segments must be list of dicts with keys:
    speaker, start, end, text.

    Returns:
        {
            "speakers": {
                "A": { ...full profile for speaker A... },
                "B": { ...full profile for speaker B... },
            },
            "pauses": [...],        # raw turn-by-turn pause list, whole conversation
            "pause_summary": {...}, # conversation-wide pause stats
        }
    """
    # 0. Keep native PyTorch from thrashing CPU cores: this analysis already runs
    #    its own ThreadPoolExecutor below, so intra-op parallelism just oversubscribes.
    #
    #    PORT DEVIATION: the source also set OMP_NUM_THREADS / MKL_NUM_THREADS here.
    #    Those are read by OpenMP/MKL at library LOAD time, so setting them after
    #    torch is imported has no effect - it was dead code. They are now set in
    #    main.py before any project import. torch.set_num_threads() does work at
    #    runtime, so it stays.
    import torch
    torch.set_num_threads(1)

    sorted_segments = sorted(segments, key=lambda s: s["start"])

    if not sorted_segments:
        return {
            "speakers": {},
            "pauses": [],
            "pause_summary": {
                "average_pause_sec": None,
                "longest_pause_sec": None,
                "total_silence_sec": 0.0,
                "average_response_delay_sec": None,
                "num_pauses": 0,
            },
        }

    # Phase 1: Precompute full waveform features
    precomputed = compute_features_full_waveform(y, sr)

    # Phase 2: Slice audio waveforms in memory
    y_segments = []
    for seg in sorted_segments:
        y_seg = slice_waveform(y, sr, seg["start"], seg["end"])
        y_segments.append(y_seg)

    # Phase 3: Run batched emotion recognition
    emotions = predict_emotion_batch(y_segments, sr)

    # Phase 4: Run remaining segment analyses concurrently (slicing precomputed, openSMILE, speech rate)
    segment_analyses = [None] * len(sorted_segments)
    max_workers = min(4, os.cpu_count() or 2)
    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = {
            executor.submit(
                _analyze_single_segment_optimized,
                y_segments[i],
                sr,
                seg,
                precomputed,
                emotions[i],
            ): i
            for i, seg in enumerate(sorted_segments)
        }
        for future in as_completed(futures):
            idx = futures[future]
            segment_analyses[idx] = future.result()

    pause_result = compute_pauses(sorted_segments)

    grouped = defaultdict(list)
    for seg in segment_analyses:
        grouped[seg["speaker"]].append(seg)

    speaker_names = list(grouped.keys())
    per_speaker_pause_stats = build_per_speaker_pause_stats(
        pause_result["pauses"], speaker_names
    )

    speakers = {
        speaker: _build_speaker_profile(speaker, segs, per_speaker_pause_stats[speaker])
        for speaker, segs in grouped.items()
    }

    return {
        "speakers": speakers,
        "pauses": pause_result["pauses"],
        "pause_summary": pause_result["summary"],
    }
