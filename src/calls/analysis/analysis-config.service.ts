import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Centralised settings reader for the analysis pipeline, ported from call-analyzer/app/config.py. */
@Injectable()
export class AnalysisConfigService {
  constructor(private readonly config: ConfigService) {}

  get sarvamApiKey(): string | null {
    return this.config.get<string>('SARVAM_API_KEY') || null;
  }

  get geminiApiKey(): string | null {
    return this.config.get<string>('GEMINI_API_KEY') || null;
  }

  get maxUploadSizeMb(): number {
    return Number(this.config.get('MAX_UPLOAD_SIZE_MB', '75'));
  }

  get tempUploadDir(): string {
    return this.config.get<string>(
      'TEMP_UPLOAD_DIR',
      './tmp/call_analyzer_uploads',
    );
  }

  get requestTimeoutSeconds(): number {
    return Number(this.config.get('REQUEST_TIMEOUT_SECONDS', '60'));
  }

  get sttTimeoutSeconds(): number {
    return Number(this.config.get('STT_TIMEOUT_SECONDS', '120'));
  }

  get llmProvider(): 'sarvam' | 'gemini' | 'auto' {
    const value = this.config.get<string>('LLM_PROVIDER', 'auto');
    return value === 'sarvam' || value === 'gemini' ? value : 'auto';
  }

  get geminiMaxRetries(): number {
    return Number(this.config.get('GEMINI_MAX_RETRIES', '5'));
  }

  get geminiRetryBaseSeconds(): number {
    return Number(this.config.get('GEMINI_RETRY_BASE_SECONDS', '3.0'));
  }

  get sarvamSttModel(): string {
    return this.config.get<string>('SARVAM_STT_MODEL', 'saaras:v3');
  }

  get sarvamChatModel(): string {
    return this.config.get<string>('SARVAM_CHAT_MODEL', 'sarvam-105b');
  }

  get sarvamChatMaxTokens(): number {
    // sarvam-105b is a reasoning model that can spend a large share of its budget on
    // reasoning_content before emitting the final JSON answer; too low a budget makes
    // it hit finish_reason "length" mid-answer, especially on low-signal transcripts.
    return Number(this.config.get('SARVAM_CHAT_MAX_TOKENS', '6144'));
  }

  get sarvamChatMaxTokensCap(): number {
    return Number(this.config.get('SARVAM_CHAT_MAX_TOKENS_CAP', '8192'));
  }

  get geminiModel(): string {
    return this.config.get<string>('GEMINI_MODEL', 'gemini-3.5-flash-lite');
  }

  get evaluationConcurrency(): number {
    return Number(this.config.get('EVALUATION_CONCURRENCY', '5'));
  }

  get ffmpegPath(): string {
    return this.config.get<string>('FFMPEG_PATH', 'ffmpeg');
  }

  get audioStorageDir(): string {
    return this.config.get<string>('AUDIO_STORAGE_DIR', './tmp/audio_files');
  }

  get enableDiarization(): boolean {
    return this.config.get<string>('ENABLE_DIARIZATION', 'true') !== 'false';
  }

  get diarizationNumSpeakers(): number {
    return Number(this.config.get('DIARIZATION_NUM_SPEAKERS', '2'));
  }

  get agentSpeakerIndex(): number {
    return Number(this.config.get('AGENT_SPEAKER_INDEX', '0'));
  }

  /**
   * How the Agent/Customer role is decided for each diarized speaker id.
   * 'llm' (default): ask the evaluator LLM, falling back to the heuristic score below
   * confidence threshold or on error. 'heuristic': skip the LLM call entirely. 'static':
   * go straight to AGENT_SPEAKER_INDEX, matching the old behavior.
   */
  get roleResolutionMode(): 'llm' | 'heuristic' | 'static' {
    const value = this.config.get<string>('ROLE_RESOLUTION_MODE', 'llm');
    return value === 'heuristic' || value === 'static' ? value : 'llm';
  }

  get roleLlmMinConfidence(): number {
    return Number(this.config.get('ROLE_LLM_MIN_CONFIDENCE', '0.6'));
  }

  get roleLlmMaxTurns(): number {
    return Number(this.config.get('ROLE_LLM_MAX_TURNS', '20'));
  }

  get sarvamBaseUrl(): string {
    return 'https://api.sarvam.ai';
  }

  get sarvamTranscribeUrl(): string {
    return 'https://api.sarvam.ai/speech-to-text';
  }

  get sarvamTranslateUrl(): string {
    return 'https://api.sarvam.ai/speech-to-text-translate';
  }

  get sarvamChatUrl(): string {
    return 'https://api.sarvam.ai/v1/chat/completions';
  }

  get sarvamBatchCreateUrl(): string {
    return 'https://api.sarvam.ai/speech-to-text/job/v1';
  }

  get sarvamBatchUploadFilesUrl(): string {
    return 'https://api.sarvam.ai/speech-to-text/job/v1/upload-files';
  }

  sarvamBatchStartUrl(jobId: string): string {
    return `https://api.sarvam.ai/speech-to-text/job/v1/${jobId}/start`;
  }

  sarvamBatchStatusUrl(jobId: string): string {
    return `https://api.sarvam.ai/speech-to-text/job/v1/${jobId}/status`;
  }

  get sarvamBatchDownloadUrl(): string {
    return 'https://api.sarvam.ai/speech-to-text/job/v1/download-files';
  }

  get geminiBaseUrl(): string {
    return this.config.get<string>(
      'GEMINI_BASE_URL',
      'https://generativelanguage.googleapis.com/v1beta',
    );
  }

  get batchPollIntervalSeconds(): number {
    return Number(this.config.get('BATCH_POLL_INTERVAL_SECONDS', '3'));
  }

  get batchMaxWaitSeconds(): number {
    return Number(this.config.get('BATCH_MAX_WAIT_SECONDS', '300'));
  }

  get sarvamMaxRetries(): number {
    return Number(this.config.get('SARVAM_MAX_RETRIES', '3'));
  }

  get sarvamRetryBaseSeconds(): number {
    return Number(this.config.get('SARVAM_RETRY_BASE_SECONDS', '2.0'));
  }

  get sarvamChunkDelaySeconds(): number {
    return Number(this.config.get('SARVAM_CHUNK_DELAY_SECONDS', '0.3'));
  }

  get sarvamChunkConcurrency(): number {
    return Number(this.config.get('SARVAM_CHUNK_CONCURRENCY', '3'));
  }

  get sarvamUseBatchForChunks(): boolean {
    return (
      this.config.get<string>('SARVAM_USE_BATCH_FOR_CHUNKS', 'false') === 'true'
    );
  }

  get allowedAudioTypes(): string[] {
    return [
      'audio/mpeg',
      'audio/mp4',
      'audio/wav',
      'audio/x-wav',
      'audio/ogg',
      'audio/webm',
      'audio/flac',
      'audio/aac',
      'video/mp4',
    ];
  }

  get allowedAudioExtensions(): string[] {
    return ['.mp3', '.mp4', '.wav', '.ogg', '.webm', '.flac', '.aac', '.m4a'];
  }

  // --- Acoustic analysis (Python sidecar; see acoustic-service/README.md) ---

  get acousticEnabled(): boolean {
    return this.config.get<string>('ACOUSTIC_ENABLED', 'true') !== 'false';
  }

  get acousticServiceUrl(): string {
    return this.config.get<string>(
      'ACOUSTIC_SERVICE_URL',
      'http://127.0.0.1:8100',
    );
  }

  /**
   * Generous by design: the sidecar's cost is DSP-bound and independent of the LLM
   * calls, so this can be long without holding up anything else. It is the deliberate
   * abort point — better than letting the socket die.
   *
   * Sized from measurement, not guesswork. On CPU the sidecar costs roughly
   * 0.25x realtime for pitch tracking plus ~0.8s per segment for emotion inference, so
   * a 10-minute recording lands near 290s and a 15-minute one near 430s. 420s lets most
   * realistic calls finish; beyond that the analysis is saved without acoustic data,
   * which is the intended trade for a synchronous request.
   */
  get acousticTimeoutSeconds(): number {
    return Number(this.config.get('ACOUSTIC_TIMEOUT_SECONDS', '420'));
  }

  get acousticHealthTimeoutSeconds(): number {
    return Number(this.config.get('ACOUSTIC_HEALTH_TIMEOUT_SECONDS', '5'));
  }

  get acousticInsightsEnabled(): boolean {
    return (
      this.config.get<string>('ACOUSTIC_INSIGHTS_ENABLED', 'true') !== 'false'
    );
  }

  /** Caps the emotion batch and the openSMILE fan-out on pathologically long calls. */
  get acousticMaxSegments(): number {
    return Number(this.config.get('ACOUSTIC_MAX_SEGMENTS', '800'));
  }

  /**
   * Above this serialized size the per-segment breakdown is dropped before storage.
   * Guards Mongo's 16MB BSON document limit — the Transcript row already holds three
   * transcript representations and the segment list carries a fourth.
   */
  get acousticMaxBlobBytes(): number {
    return Number(this.config.get('ACOUSTIC_MAX_BLOB_BYTES', '8000000'));
  }
}
