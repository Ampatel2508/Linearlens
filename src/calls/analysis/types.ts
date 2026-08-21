export type TopicSource = 'custom' | 'rubric' | 'team_question';

export type SuggestionLanguage = 'english' | 'hindi' | 'gujarati';

export interface TranscriptSegment {
  speaker: string; // "Agent" | "Customer"
  start_sec: number;
  end_sec: number;
  text: string;
  /** Raw Sarvam diarization id this turn came from (chunk-namespaced on the chunked STT
   * path, e.g. "2:0"). Optional so historical rows persisted before this field existed
   * still parse; kept separately from `speaker` so a wrong role can be corrected later
   * without re-transcribing. */
  speaker_id?: string;
  /** How `speaker` was decided for this turn: 'llm' | 'heuristic' | 'static_index'. */
  role_method?: string;
}

/** How a diarized speaker id was resolved to 'Agent' | 'Customer'. */
export type SpeakerRoleMethod = 'llm' | 'heuristic' | 'static_index';

export interface SpeakerRoleResolution {
  /** speaker_id -> resolved label */
  map: Record<string, 'Agent' | 'Customer'>;
  method: SpeakerRoleMethod;
  confidence: number;
}

export interface TopicItem {
  id: string;
  name?: string | null;
  text: string;
  language: string;
  source: TopicSource;
  covered: boolean;
  /** Verified verbatim transcript quote only — never translated/paraphrased text. */
  evidence?: string | null;
  /** Model's explanation, in whatever language suggestionLanguage requested. */
  reasoning?: string | null;
  evidence_timestamp?: string | null;
  evidence_lines: string[];
  score?: number | null;
  weight: number;
  requires_evidence?: boolean;
  critical?: boolean;

  // Internal use only — not returned to the client.
  llm_context?: string | null;
  scoring_guide: Record<string, string>;
}

export interface RubricParameter {
  id: string;
  name: string;
  weight: number;
  description: string;
  scoring_guide: Record<string, string>;
  requires_evidence: boolean;
  critical?: boolean;
}

export interface Rubric {
  rubric_id: string;
  team_type: string;
  version: string;
  calibration_examples: unknown[];
  parameters: RubricParameter[];
}

export interface FileMetadata {
  filename: string;
  content_type: string;
  size_bytes: number;
}

export interface TeamQuestionInput {
  id?: string;
  text: string;
  name?: string | null;
  description?: string | null;
  weight?: number | null;
  scoringGuide?: Record<string, string> | null;
}

export interface GeneratedQuestionItem {
  id: string;
  name: string;
  weight: number;
  description: string;
  scoring_guide: Record<string, string>;
  requires_evidence: boolean;
  critical?: boolean;
}

export interface GeneratedTeamRubricResult {
  domain_inferred: string;
  call_direction_inferred: string;
  questions: GeneratedQuestionItem[];
}

export interface DiscoveredQuestion {
  text: string;
  context: string | null;
}

export interface AnalyzeCallResult {
  file_metadata: FileMetadata;
  detected_language: string | null;
  transcript: string;
  normalized_transcript: string | null;
  diarized_transcript: TranscriptSegment[];
  audio_file_path: string | null;
  /**
   * Best-effort: null whenever acoustic analysis was disabled, the sidecar was
   * unreachable, or there was no usable audio/diarization. Never blocks an upload.
   *
   * Kept on the internal result so it can reach persistAnalysisResult, but stripped
   * from the HTTP response body — the client lazy-loads it from
   * GET /customer/calls/:id/acoustic instead of paying for it on every upload.
   */
  acoustic_analysis: AcousticAnalysis | null;
  topics: TopicItem[];
  covered_count: number;
  total_count: number;
  score_out_of_5: number;
  score_out_of_10: number | null;
  suggestions: string[];
  summary: string | null;
  discovered_questions: DiscoveredQuestion[];
  call_id: string | null;
}

/** TopicItem with the internal-only `llm_context` / `scoring_guide` fields removed. */
export type PublicTopicItem = Omit<TopicItem, 'llm_context' | 'scoring_guide'>;

/**
 * What POST /customer/calls/analyze actually returns.
 *
 * The acoustic blob is deliberately omitted: it is persisted server-side and served by
 * GET /customer/calls/:id/acoustic. The client redirects straight to the call detail
 * page after an upload, so inlining a payload that grows with segment count — and
 * repeats the full transcript text once per segment — would be pure waste on the wire.
 *
 * `topics` uses PublicTopicItem rather than TopicItem: `llm_context` and `scoring_guide`
 * are documented as internal-only and are stripped before this shape is built.
 */
export type AnalyzeCallResponse = Omit<
  AnalyzeCallResult,
  'acoustic_analysis' | 'topics'
> & { topics: PublicTopicItem[] };

export interface CoverageResult {
  parameter_id?: string;
  id?: string;
  score?: number | boolean | null;
  evidence_quote?: string | null;
  evidence_timestamp?: string | null;
  coaching_note?: string | null;
  reasoning?: string | null;
  /**
   * Internal use only — not returned to the client. Set when this result is a
   * placeholder produced after the evaluator gave up on this topic, so the
   * orchestrator can retry it with a fallback provider instead of relying on
   * string-matching `reasoning`.
   */
  _failed?: boolean;
  /**
   * Internal use only — not returned to the client. Set by applyCoverageResults
   * when the model returned a candidate evidence_quote that could not be
   * located verbatim in the transcript (e.g. it was translated), so this
   * distinguishable-from-"no evidence" failure mode is visible in logs.
   */
  _evidence_unverified?: boolean;
}

export interface TopicDict {
  id: string;
  name: string;
  description: string;
  scoring_guide_json: string;
}

export interface DiarizedEntry {
  transcript: string;
  start_time_seconds: number;
  end_time_seconds: number;
  speaker_id: string;
}

export interface SttResult {
  transcript: string;
  language_code: string | null;
  diarized_transcript?: { entries: DiarizedEntry[] };
}

// ---------------------------------------------------------------------------
// Acoustic analysis
//
// Produced by the Python sidecar at ACOUSTIC_SERVICE_URL (a near-verbatim port of
// call-analyzer/app/acoustic/), enriched with Gemini insights here in NestJS, and
// persisted verbatim to Transcript.acoustic_analysis.
//
// Field names are snake_case to match the rest of the analysis payload.
//
// Almost every numeric is nullable, and that is not defensive over-typing: feature
// extraction is best-effort *per segment*, so a failed openSMILE pass or an unvoiced
// segment legitimately yields nulls while its neighbours succeed.
// ---------------------------------------------------------------------------

/** Segment shape the sidecar expects — note start/end, not start_sec/end_sec. */
export interface AcousticSegmentInput {
  speaker: string;
  start: number;
  end: number;
  text: string;
}

/** <100 WPM => Slow, >160 WPM => Fast, else Normal (acoustic/config.py). */
export type AcousticSpeechRateLabel = 'Slow' | 'Normal' | 'Fast';

/** IEMOCAP classes after mapping: neu->neutral, ang->angry, hap->happy, sad->sad. */
export type AcousticEmotionLabel = 'neutral' | 'angry' | 'happy' | 'sad';

/** Known labels get autocomplete; unexpected label-encoder output still type-checks. */
export type AcousticEmotionScores = Partial<
  Record<AcousticEmotionLabel, number>
> &
  Record<string, number>;

export interface AcousticFeatures {
  /** Mean pYIN F0 over voiced frames, bounded to 65-2093 Hz. null when no voiced frames. */
  avg_pitch_hz: number | null;
  /** Std dev of voiced F0 — expressiveness vs. monotone. */
  pitch_variation_hz: number | null;
  /** Fraction of frames pYIN considered voiced, 0-1, rounded to 4dp. */
  voiced_ratio: number | null;
  /** Mean frame RMS energy (frame 2048 / hop 512). */
  rms_energy: number | null;
  /** Mean spectral centroid in Hz — perceived brightness. */
  spectral_centroid_hz: number | null;
  /** Mean zero-crossing rate — noisiness. */
  zero_crossing_rate: number | null;
  /**
   * Segment level: end - start. Speaker level: the sum over that speaker's segments.
   * null means no segment reported a duration at all (0 is a real value, not "unknown").
   */
  duration_sec: number | null;
  /** Always 16000 (TARGET_SAMPLE_RATE) in practice. */
  sample_rate: number | null;
}

export interface AcousticVoiceQuality {
  /** openSMILE eGeMAPSv02 jitterLocal_sma3nz_amean — pitch-period instability. */
  jitter: number | null;
  /** shimmerLocaldB_sma3nz_amean — amplitude instability, in dB. */
  shimmer: number | null;
  /** HNRdBACF_sma3nz_amean — harmonics-to-noise ratio in dB. Higher is clearer. */
  hnr_db: number | null;
  /** loudness_sma3_amean — perceptual loudness. */
  loudness: number | null;
  /**
   * Segment level: shorter than MIN_SEGMENT_DURATION_FOR_VOICE_QUALITY_SEC (0.25s),
   * so the eGeMAPS functionals are unreliable.
   * Speaker level: every contributing segment was low-confidence, or none produced
   * a value at all.
   */
  low_confidence: boolean;
  /** openSMILE failure message. At speaker level, the first non-null segment error. */
  error: string | null;
}

export interface AcousticEmotion {
  dominant_emotion: AcousticEmotionLabel | string | null;
  /** Probability of the winning class, rounded to 4dp. */
  confidence: number | null;
  /** Per-class probabilities, rounded to 4dp. null when inference failed. */
  scores: AcousticEmotionScores | null;
  low_confidence: boolean;
  error: string | null;
}

export interface AcousticEmotionSummary {
  /** Modal dominant_emotion by segment count — deliberately not duration-weighted. */
  dominant_emotion: AcousticEmotionLabel | string | null;
  /** Plain mean of segment confidences, rounded to 4dp. */
  average_confidence: number | null;
  /**
   * Duration-weighted mean probability per class, rounded to 4dp; `{}` when no segment
   * produced scores. Note the inherited inconsistency: this is weighted whereas
   * average_confidence above is a plain mean.
   */
  emotion_distribution: AcousticEmotionScores;
}

export interface AcousticSpeechRate {
  /** total_words / (total_speaking_time_sec / 60), rounded to 2dp. */
  overall_wpm: number | null;
  overall_label: AcousticSpeechRateLabel | null;
  /** One entry per segment, in the speaker's segment order. Entries may be null. */
  per_segment_wpm: (number | null)[];
}

export interface AcousticSpeakerPauses {
  /** Gaps immediately before this speaker started (i.e. the other speaker finished). */
  response_delays_sec: number[];
  average_response_delay_sec: number | null;
  longest_response_delay_sec: number | null;
  /** Gaps between two of this speaker's own consecutive segments. */
  self_pauses_sec: number[];
  average_self_pause_sec: number | null;
  longest_self_pause_sec: number | null;
  num_response_delays: number;
  num_self_pauses: number;
}

export interface AcousticSegmentBreakdown {
  start: number;
  end: number;
  text: string;
  /** max(0, end - start), rounded to 3dp. */
  duration_sec: number;
  /** Whitespace-split word count. */
  word_count: number;
  speech_rate_wpm: number | null;
  speech_rate_label: AcousticSpeechRateLabel | null;
  /** null when the segment sliced to zero samples, or DSP slicing threw. */
  acoustic_features: AcousticFeatures | null;
  /** null only when the segment sliced to zero samples. */
  voice_quality: AcousticVoiceQuality | null;
  /** Always present; carries `error` when inference failed. */
  emotion: AcousticEmotion;
  /** Segment-level note, e.g. "No audio found for this segment's time range." */
  error: string | null;
}

export interface AcousticSpeakerProfile {
  /** 'Agent' | 'Customer', as labelled by AGENT_SPEAKER_INDEX during diarization. */
  speaker: string;
  total_words: number;
  /** Sum of segment durations, rounded to 3dp. Overlapping speech double-counts. */
  total_speaking_time_sec: number;
  num_segments: number;
  speech_rate: AcousticSpeechRate;
  /**
   * Duration-weighted means across this speaker's segments (5dp), except
   * duration_sec (a sum) and sample_rate (first non-null).
   */
  acoustic_features: AcousticFeatures;
  /**
   * Duration-weighted means. Segments whose value is null are excluded from both
   * the numerator and the weight, so they don't drag the average down.
   */
  voice_quality: AcousticVoiceQuality;
  emotion_summary: AcousticEmotionSummary;
  pauses: AcousticSpeakerPauses;
  /** May be absent when the blob was shrunk to fit Mongo's document size limit. */
  segments?: AcousticSegmentBreakdown[];
}

export interface AcousticPause {
  from_speaker: string;
  to_speaker: string;
  gap_start: number;
  gap_end: number;
  /** Always >= MIN_PAUSE_DURATION_SEC (0.05); smaller gaps and overlaps are dropped. */
  pause_duration_sec: number;
  is_speaker_change: boolean;
}

export interface AcousticPauseSummary {
  average_pause_sec: number | null;
  longest_pause_sec: number | null;
  /** 0.0 when there are no qualifying pauses. */
  total_silence_sec: number;
  /** Mean of speaker-change gaps only. */
  average_response_delay_sec: number | null;
  num_pauses: number;
}

/** The five Gemini-scored acoustic dimensions, each 0.0-10.0. */
export interface AcousticInsightScores {
  speech_rate: number | null;
  voice_clarity: number | null;
  energy_engagement: number | null;
  emotional_stability: number | null;
  responsiveness: number | null;
}

export interface AcousticSpeakerInsight {
  scores: AcousticInsightScores | null;
  overall_score: number | null;
  strengths: string[];
  suggestions: string[];
  summary: string | null;
}

/** `{ speakers: {}, call_summary: null }` when Gemini is disabled or failed. */
export interface AcousticInsights {
  speakers: Record<string, AcousticSpeakerInsight>;
  call_summary: string | null;
}

/** Exactly what POST {ACOUSTIC_SERVICE_URL}/analyze returns. */
export interface AcousticAnalysisCore {
  /** Keyed by speaker label. `{}` when no usable segments were supplied. */
  speakers: Record<string, AcousticSpeakerProfile>;
  /** Turn-by-turn pause list for the whole conversation. */
  pauses: AcousticPause[];
  pause_summary: AcousticPauseSummary;
  /**
   * True decoded duration (len(y)/sr) — authoritative for Call.duration_seconds.
   *
   * This is wall-clock audio length and is NOT the same as the sum of
   * speakers[*].total_speaking_time_sec, which double-counts overlapping speech.
   * Any talk-ratio must divide by THIS value.
   */
  audio_duration_sec: number | null;
  sample_rate: number | null;
  /** Sidecar-side DSP wall time, for observability. */
  analysis_ms: number | null;
}

/** Persisted to Transcript.acoustic_analysis; served by GET /customer/calls/:id/acoustic. */
export interface AcousticAnalysis extends AcousticAnalysisCore {
  acoustic_insights: AcousticInsights;
}

/** Response shape of the sidecar's GET /health. */
export interface AcousticHealth {
  status: 'ok' | 'degraded';
  model_loaded: boolean;
  model_error: string | null;
  opensmile_ready: boolean;
  version: string;
  uptime_sec: number;
}
