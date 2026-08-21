import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { AnalysisConfigService } from './analysis-config.service';
import {
  AcousticAnalysisError,
  AcousticServiceUnavailableError,
} from './errors';
import { GeminiService } from './gemini.service';
import {
  AcousticAnalysis,
  AcousticAnalysisCore,
  AcousticHealth,
  AcousticSegmentInput,
  TranscriptSegment,
} from './types';

interface FetchResult {
  status: number;
  text: string;
  headers: Headers;
  json(): any;
}

async function toFetchResult(res: Response): Promise<FetchResult> {
  const text = await res.text();
  return {
    status: res.status,
    text,
    headers: res.headers,
    json: () => JSON.parse(text),
  };
}

// A private copy, matching gemini.service.ts and sarvam.service.ts which each carry
// their own. Extracting a shared http.util.ts would mean touching the 1200-line
// sarvam.service.ts for no functional gain — a worthwhile separate cleanup, not this one.
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutSeconds: number,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return await toFetchResult(res);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Client for the Python acoustic sidecar (see acoustic-service/README.md).
 *
 * The DSP stack it wraps — librosa pYIN, openSMILE eGeMAPSv02, SpeechBrain
 * wav2vec2-IEMOCAP — has no TypeScript equivalent, and keeping the ~1.2 GB emotion
 * model resident in a long-lived process avoids a 10-20s torch cold start per call.
 *
 * The contract that matters: acoustic analysis is a *nice-to-have* on the upload path.
 * `computeCoreBestEffort` and `attachInsightsBestEffort` never throw, so no acoustic
 * failure can ever fail a call analysis. The throwing variants exist for a future
 * explicit re-analyze endpoint.
 */
@Injectable()
export class AcousticService implements OnModuleInit {
  private readonly logger = new Logger(AcousticService.name);

  constructor(
    private readonly config: AnalysisConfigService,
    private readonly gemini: GeminiService,
  ) {}

  /**
   * Log sidecar reachability once at boot so a misconfigured deployment is obvious
   * immediately rather than showing up as silently missing acoustic data. Deliberately
   * not awaited and never allowed to throw — this must not delay or block startup.
   */
  onModuleInit(): void {
    if (!this.isEnabled()) {
      this.logger.log(
        'Acoustic analysis is disabled (ACOUSTIC_ENABLED=false); skipping health probe.',
      );
      return;
    }

    void this.health()
      .then((health) => {
        const detail = health.model_error
          ? ` model_error=${health.model_error}`
          : '';
        this.logger.log(
          `Acoustic sidecar ${health.status} at ${this.config.acousticServiceUrl} ` +
            `(model_loaded=${health.model_loaded}, opensmile_ready=${health.opensmile_ready}, ` +
            `v${health.version})${detail}`,
        );
        if (!health.model_loaded) {
          this.logger.warn(
            'Acoustic sidecar is up but the emotion model is not resident yet. It may ' +
              'still be downloading (~1.2GB on first run); DSP metrics will work, ' +
              'per-segment emotion will carry an error until it finishes.',
          );
        }
      })
      .catch((exc) => {
        this.logger.warn(
          `Acoustic sidecar not reachable at ${this.config.acousticServiceUrl}: ${exc}. ` +
            'Calls will be analyzed without acoustic data. See acoustic-service/README.md.',
        );
      });
  }

  isEnabled(): boolean {
    return this.config.acousticEnabled;
  }

  /** Throws AcousticServiceUnavailableError when the sidecar cannot be reached. */
  async health(): Promise<AcousticHealth> {
    return this.post<AcousticHealth>(
      '/health',
      undefined,
      this.config.acousticHealthTimeoutSeconds,
      'health probe',
      'GET',
    );
  }

  /**
   * Run the DSP pipeline. Throws on any failure — use computeCoreBestEffort on the
   * upload path.
   */
  async analyze(
    audioFilePath: string,
    segments: TranscriptSegment[],
    callId?: string | null,
  ): Promise<AcousticAnalysisCore> {
    const payloadSegments = this.toSidecarSegments(segments);
    if (!payloadSegments.length) {
      throw new AcousticAnalysisError(
        'No usable speaker segments for acoustic analysis.',
        'Acoustic analysis requires diarized segments with text and a positive duration.',
      );
    }

    return this.post<AcousticAnalysisCore>(
      '/analyze',
      {
        audio_path: audioFilePath,
        segments: payloadSegments,
        call_id: callId ?? null,
      },
      this.config.acousticTimeoutSeconds,
      'analysis',
    );
  }

  /**
   * Best-effort DSP: returns null instead of throwing, for the inline upload path.
   *
   * Short-circuits before any HTTP call when the feature is disabled, the audio was
   * never persisted, or there are no usable segments.
   */
  async computeCoreBestEffort(
    audioFilePath: string | null,
    segments: TranscriptSegment[],
    callId?: string | null,
  ): Promise<AcousticAnalysisCore | null> {
    if (!this.isEnabled()) {
      this.logger.debug('Acoustic analysis disabled; skipping.');
      return null;
    }

    if (!audioFilePath) {
      this.logger.warn(
        'Skipping acoustic analysis: the audio file was not persisted for this call.',
      );
      return null;
    }

    const payloadSegments = this.toSidecarSegments(segments);
    if (!payloadSegments.length) {
      this.logger.warn(
        'Skipping acoustic analysis: no usable diarized segments. Acoustic analysis ' +
          'needs speaker-labelled, timestamped segments (ENABLE_DIARIZATION).',
      );
      return null;
    }

    try {
      const core = await this.post<AcousticAnalysisCore>(
        '/analyze',
        {
          audio_path: audioFilePath,
          segments: payloadSegments,
          call_id: callId ?? null,
        },
        this.config.acousticTimeoutSeconds,
        'analysis',
      );
      return core;
    } catch (exc) {
      // Deliberately swallowed: an upload must never fail because of acoustic analysis.
      this.logger.warn(`Acoustic analysis unavailable for this call: ${exc}`);
      return null;
    }
  }

  /**
   * Attach Gemini coaching scores to a core result. Never throws.
   *
   * Returns null only when `core` is null; a failed or disabled LLM pass still yields
   * the DSP metrics with a typed-empty insights object.
   */
  async attachInsightsBestEffort(
    core: AcousticAnalysisCore | null,
  ): Promise<AcousticAnalysis | null> {
    if (!core) return null;

    if (!this.config.acousticInsightsEnabled) {
      this.logger.log(
        'Acoustic insights disabled (ACOUSTIC_INSIGHTS_ENABLED=false); keeping raw metrics.',
      );
      return {
        ...core,
        acoustic_insights: { speakers: {}, call_summary: null },
      };
    }

    try {
      // generateAcousticInsights already degrades to an empty result internally; this
      // catch covers anything unexpected so the DSP metrics survive regardless.
      const insights = await this.gemini.generateAcousticInsights(core);
      return { ...core, acoustic_insights: insights };
    } catch (exc) {
      this.logger.warn(`Failed to attach acoustic insights: ${exc}`);
      return {
        ...core,
        acoustic_insights: { speakers: {}, call_summary: null },
      };
    }
  }

  /**
   * Drop the per-segment breakdown when the blob would threaten Mongo's 16MB BSON
   * document limit. Aggregates, pauses and insights are always kept — the segments
   * array is by far the largest part, since it repeats the full transcript text.
   */
  shrinkForStorage(analysis: AcousticAnalysis): AcousticAnalysis {
    const limit = this.config.acousticMaxBlobBytes;
    const size = JSON.stringify(analysis).length;
    if (size <= limit) return analysis;

    const speakers: AcousticAnalysis['speakers'] = {};
    for (const [name, profile] of Object.entries(analysis.speakers ?? {})) {
      const { segments: _dropped, ...rest } = profile;
      speakers[name] = rest;
    }

    const shrunk: AcousticAnalysis = { ...analysis, speakers };
    this.logger.warn(
      `Acoustic blob is ${size} bytes (limit ${limit}); dropped per-segment ` +
        `breakdowns to fit, now ${JSON.stringify(shrunk).length} bytes. ` +
        'Speaker aggregates, pauses and insights are unaffected.',
    );
    return shrunk;
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  /**
   * Map pipeline segments to the sidecar's schema (start/end, not start_sec/end_sec),
   * dropping unusable ones and capping the count.
   */
  private toSidecarSegments(
    segments: TranscriptSegment[],
  ): AcousticSegmentInput[] {
    const usable = (segments ?? []).filter(
      (s) =>
        s &&
        typeof s.text === 'string' &&
        s.text.trim().length > 0 &&
        Number.isFinite(s.start_sec) &&
        Number.isFinite(s.end_sec) &&
        s.end_sec > s.start_sec,
    );

    const limit = this.config.acousticMaxSegments;
    if (usable.length > limit) {
      this.logger.warn(
        `Truncating acoustic analysis input from ${usable.length} to ${limit} segments ` +
          '(ACOUSTIC_MAX_SEGMENTS). Later segments will have no acoustic data.',
      );
    }

    return usable.slice(0, limit).map((s) => ({
      speaker: s.speaker,
      start: s.start_sec,
      end: s.end_sec,
      text: s.text,
    }));
  }

  /**
   * One request to the sidecar.
   *
   * No retries by design: the DSP work is expensive and deterministic, so retrying a
   * 90-second analysis that already timed out would just burn the request budget of a
   * call analysis that is otherwise ready to return.
   */
  private async post<T>(
    pathname: string,
    body: unknown,
    timeoutSeconds: number,
    context: string,
    method: 'GET' | 'POST' = 'POST',
  ): Promise<T> {
    const url = `${this.config.acousticServiceUrl.replace(/\/+$/, '')}${pathname}`;

    let response: FetchResult;
    try {
      response = await fetchWithTimeout(
        url,
        {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        timeoutSeconds,
      );
    } catch (exc: any) {
      if (exc?.name === 'AbortError') {
        throw new AcousticServiceUnavailableError(
          `Acoustic ${context} exceeded ${timeoutSeconds}s at ${url}.`,
        );
      }
      throw new AcousticServiceUnavailableError(
        `Could not reach the acoustic service at ${url}: ${exc?.message ?? exc}`,
      );
    }

    if (response.status >= 400) {
      let message = `Acoustic ${context} failed with HTTP ${response.status}.`;
      let detail: string | null = response.text
        ? response.text.slice(0, 500)
        : null;
      try {
        const parsed = response.json();
        if (parsed?.error?.message) {
          message = String(parsed.error.message);
          detail = parsed.error.detail ? String(parsed.error.detail) : detail;
        }
      } catch {
        // Body was not JSON — keep the truncated raw text as the detail.
      }
      throw new AcousticAnalysisError(message, detail);
    }

    try {
      return response.json() as T;
    } catch {
      throw new AcousticAnalysisError(
        'The acoustic service returned a response that was not valid JSON.',
        response.text ? response.text.slice(0, 500) : null,
      );
    }
  }
}
