"""
Pause detection between transcript segments.

Given a list of diarized segments (speaker, start, end) already sorted by
start time, compute the silence gap between each consecutive pair, plus
conversation-level summary stats: average pause, longest pause, total
silence, and response delay between speaker turns.

This uses only the timestamps ASR/diarization already gives you — no
separate silence-detection algorithm is needed unless you also want to
find pauses *within* a single speaker's utterance (not covered here).
"""
from __future__ import annotations

from app.acoustic.config import MIN_PAUSE_DURATION_SEC


def compute_pauses(segments: list[dict]) -> dict:
    """
    segments: list of dicts with keys "speaker", "start", "end" (already
    sorted by start time ascending).

    Returns:
        {
            "pauses": [
                {
                    "from_speaker": "A",
                    "to_speaker": "B",
                    "gap_start": 18.2,
                    "gap_end": 20.4,
                    "pause_duration_sec": 2.2,
                    "is_speaker_change": True,
                },
                ...
            ],
            "summary": {
                "average_pause_sec": ...,
                "longest_pause_sec": ...,
                "total_silence_sec": ...,
                "average_response_delay_sec": ...,  # only speaker-change pauses
                "num_pauses": ...,
            }
        }
    """
    pauses = []

    for prev, curr in zip(segments, segments[1:]):
        gap_start = prev["end"]
        gap_end = curr["start"]
        pause_duration = gap_end - gap_start

        if pause_duration < MIN_PAUSE_DURATION_SEC:
            continue  # negligible/overlapping, not a meaningful pause

        pauses.append(
            {
                "from_speaker": prev["speaker"],
                "to_speaker": curr["speaker"],
                "gap_start": round(gap_start, 3),
                "gap_end": round(gap_end, 3),
                "pause_duration_sec": round(pause_duration, 3),
                "is_speaker_change": prev["speaker"] != curr["speaker"],
            }
        )

    if not pauses:
        return {
            "pauses": [],
            "summary": {
                "average_pause_sec": None,
                "longest_pause_sec": None,
                "total_silence_sec": 0.0,
                "average_response_delay_sec": None,
                "num_pauses": 0,
            },
        }

    durations = [p["pause_duration_sec"] for p in pauses]
    response_delays = [
        p["pause_duration_sec"] for p in pauses if p["is_speaker_change"]
    ]

    summary = {
        "average_pause_sec": round(sum(durations) / len(durations), 3),
        "longest_pause_sec": round(max(durations), 3),
        "total_silence_sec": round(sum(durations), 3),
        "average_response_delay_sec": (
            round(sum(response_delays) / len(response_delays), 3)
            if response_delays
            else None
        ),
        "num_pauses": len(pauses),
    }

    return {"pauses": pauses, "summary": summary}


def _avg(values: list[float]) -> float | None:
    return round(sum(values) / len(values), 3) if values else None


def build_per_speaker_pause_stats(pauses: list[dict], speakers: list[str]) -> dict:
    """
    Break the flat pause list down by speaker into two useful buckets:

      - "response_delays": gaps right before this speaker starts talking,
        i.e. how long they took to respond after the other speaker finished
        (from_speaker != this speaker, to_speaker == this speaker).
      - "self_pauses": gaps between two of this speaker's own consecutive
        segments (from_speaker == to_speaker == this speaker) - e.g. they
        paused mid-thought before continuing.

    Returns: { "A": {...}, "B": {...} }
    """
    result = {}
    for speaker in speakers:
        response_delays = [
            p["pause_duration_sec"]
            for p in pauses
            if p["to_speaker"] == speaker and p["is_speaker_change"]
        ]
        self_pauses = [
            p["pause_duration_sec"]
            for p in pauses
            if p["from_speaker"] == speaker and p["to_speaker"] == speaker
        ]

        result[speaker] = {
            "response_delays_sec": response_delays,
            "average_response_delay_sec": _avg(response_delays),
            "longest_response_delay_sec": round(max(response_delays), 3) if response_delays else None,
            "self_pauses_sec": self_pauses,
            "average_self_pause_sec": _avg(self_pauses),
            "longest_self_pause_sec": round(max(self_pauses), 3) if self_pauses else None,
            "num_response_delays": len(response_delays),
            "num_self_pauses": len(self_pauses),
        }

    return result
