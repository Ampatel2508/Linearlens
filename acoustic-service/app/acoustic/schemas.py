"""
Pydantic contract for the acoustic analysis payload.

These models are the response schema for POST /analyze (see main.py), so they are
load-bearing: FastAPI STRIPS any key absent from the model. Any new field added to
the analyzer dicts must also be added here or it silently disappears from the
response with no error anywhere.

PORT DEVIATION vs call-analyzer/app/acoustic/schemas.py: ConversationAnalysisResponse
was removed. Its `filename: str` was required but never produced by the analyzer, so
the model could never validate. main.py's AnalyzeResponse replaces it.
"""
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field


class SegmentInput(BaseModel):
    """
    One diarized transcript segment, as provided by an ASR/diarization
    system (e.g. Sarvam) that already gives you speaker labels,
    timestamps, and text.
    """
    model_config = ConfigDict(populate_by_name=True)

    speaker: str
    start: float = Field(..., alias="start_time", description="Segment start time in seconds")
    end: float = Field(..., alias="end_time", description="Segment end time in seconds")
    text: str


class VoiceQuality(BaseModel):
    jitter: Optional[float] = Field(None, description="Pitch period instability")
    shimmer: Optional[float] = Field(None, description="Amplitude instability (dB)")
    hnr_db: Optional[float] = Field(None, description="Harmonics-to-noise ratio (dB)")
    loudness: Optional[float] = Field(None, description="Perceived loudness")
    low_confidence: bool = Field(False, description="True if segment was too short for reliable estimates")
    error: Optional[str] = None


class AcousticFeatures(BaseModel):
    avg_pitch_hz: Optional[float] = None
    pitch_variation_hz: Optional[float] = None
    voiced_ratio: Optional[float] = None
    rms_energy: Optional[float] = None
    spectral_centroid_hz: Optional[float] = None
    zero_crossing_rate: Optional[float] = None
    duration_sec: Optional[float] = Field(None, description="Duration of the audio segment in seconds")
    sample_rate: Optional[int] = Field(None, description="Sample rate of the audio in Hz")


class EmotionResult(BaseModel):
    dominant_emotion: Optional[str] = None
    confidence: Optional[float] = None
    scores: Optional[dict[str, float]] = None
    low_confidence: bool = False
    error: Optional[str] = None


class EmotionSummary(BaseModel):
    dominant_emotion: Optional[str] = None
    average_confidence: Optional[float] = None
    emotion_distribution: dict[str, float] = Field(default_factory=dict)


class SegmentBreakdown(BaseModel):
    start: float
    end: float
    text: str
    duration_sec: float
    word_count: int
    speech_rate_wpm: Optional[float] = None
    speech_rate_label: Optional[str] = None
    acoustic_features: Optional[AcousticFeatures] = None
    voice_quality: Optional[VoiceQuality] = None
    emotion: Optional[EmotionResult] = None
    error: Optional[str] = None


class SpeechRateStats(BaseModel):
    overall_wpm: Optional[float] = Field(None, description="total_words / total_speaking_time, in minutes")
    overall_label: Optional[str] = Field(None, description="Slow / Normal / Fast")
    per_segment_wpm: list[Optional[float]] = Field(default_factory=list)


class SpeakerPauseStats(BaseModel):
    response_delays_sec: list[float] = Field(
        default_factory=list,
        description="Gaps right before this speaker started talking (after the other speaker finished)",
    )
    average_response_delay_sec: Optional[float] = None
    longest_response_delay_sec: Optional[float] = None
    self_pauses_sec: list[float] = Field(
        default_factory=list,
        description="Gaps between two of this speaker's own consecutive segments",
    )
    average_self_pause_sec: Optional[float] = None
    longest_self_pause_sec: Optional[float] = None
    num_response_delays: int = 0
    num_self_pauses: int = 0


class SpeakerProfile(BaseModel):
    speaker: str
    total_words: int
    total_speaking_time_sec: float
    num_segments: int
    speech_rate: SpeechRateStats
    acoustic_features: AcousticFeatures
    voice_quality: VoiceQuality
    emotion_summary: Optional[EmotionSummary] = None
    pauses: SpeakerPauseStats
    segments: list[SegmentBreakdown]


class PauseInfo(BaseModel):
    from_speaker: str
    to_speaker: str
    gap_start: float
    gap_end: float
    pause_duration_sec: float
    is_speaker_change: bool


class PauseSummary(BaseModel):
    average_pause_sec: Optional[float] = None
    longest_pause_sec: Optional[float] = None
    total_silence_sec: float = 0.0
    average_response_delay_sec: Optional[float] = None
    num_pauses: int = 0


class AcousticSpeakerScores(BaseModel):
    speech_rate: Optional[float] = Field(None, description="Score 0.0 - 10.0 for speech pace and rhythm")
    voice_clarity: Optional[float] = Field(None, description="Score 0.0 - 10.0 for pitch stability and voice quality")
    energy_engagement: Optional[float] = Field(None, description="Score 0.0 - 10.0 for vocal energy and dynamics")
    emotional_stability: Optional[float] = Field(None, description="Score 0.0 - 10.0 for emotion consistency and tone")
    responsiveness: Optional[float] = Field(None, description="Score 0.0 - 10.0 for turn-taking and response delays")


class AcousticSpeakerInsight(BaseModel):
    scores: Optional[AcousticSpeakerScores] = None
    overall_score: Optional[float] = None
    strengths: list[str] = Field(default_factory=list)
    suggestions: list[str] = Field(default_factory=list)
    summary: Optional[str] = None


class AcousticInsights(BaseModel):
    """
    Populated by the NestJS caller (which owns the Gemini credentials), not by
    this service. Kept here so the shape stays documented in one place.
    """
    speakers: dict[str, AcousticSpeakerInsight] = Field(default_factory=dict)
    call_summary: Optional[str] = None
