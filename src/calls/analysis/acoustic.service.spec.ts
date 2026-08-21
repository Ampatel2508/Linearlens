import { Logger } from '@nestjs/common';

import { AcousticService } from './acoustic.service';
import { AnalysisConfigService } from './analysis-config.service';
import {
  AcousticAnalysisError,
  AcousticServiceUnavailableError,
} from './errors';
import { GeminiService } from './gemini.service';
import {
  AcousticAnalysis,
  AcousticAnalysisCore,
  AcousticInsights,
  TranscriptSegment,
} from './types';

/**
 * These tests pin ONE invariant above all others: a call upload can never fail because
 * of acoustic analysis. AnalysisService awaits computeCoreBestEffort/
 * attachInsightsBestEffort inline on the request path, so if either ever throws, an
 * otherwise-successful analysis returns a 5xx to the user.
 *
 * Everything else here is secondary: segment mapping, the Mongo size guard, and the
 * error-type mapping used by the (future) explicit re-analyze endpoint.
 */

interface ConfigOverrides {
  acousticEnabled?: boolean;
  acousticInsightsEnabled?: boolean;
  acousticMaxSegments?: number;
  acousticMaxBlobBytes?: number;
}

function makeConfig(overrides: ConfigOverrides = {}): AnalysisConfigService {
  return {
    acousticEnabled: overrides.acousticEnabled ?? true,
    acousticServiceUrl: 'http://127.0.0.1:8100',
    acousticTimeoutSeconds: 5,
    acousticHealthTimeoutSeconds: 1,
    acousticInsightsEnabled: overrides.acousticInsightsEnabled ?? true,
    acousticMaxSegments: overrides.acousticMaxSegments ?? 800,
    acousticMaxBlobBytes: overrides.acousticMaxBlobBytes ?? 8_000_000,
  } as unknown as AnalysisConfigService;
}

function makeGemini(impl?: () => Promise<AcousticInsights>): {
  service: GeminiService;
  calls: number;
} {
  const state = { calls: 0 };
  const service = {
    generateAcousticInsights: async () => {
      state.calls += 1;
      if (impl) return impl();
      return { speakers: {}, call_summary: 'ok' } as AcousticInsights;
    },
  } as unknown as GeminiService;
  return {
    service,
    get calls() {
      return state.calls;
    },
  };
}

const SEGMENTS: TranscriptSegment[] = [
  { speaker: 'Agent', start_sec: 0, end_sec: 4, text: 'hello there' },
  { speaker: 'Customer', start_sec: 5, end_sec: 9, text: 'a question' },
];

const CORE: AcousticAnalysisCore = {
  speakers: {},
  pauses: [],
  pause_summary: {
    average_pause_sec: null,
    longest_pause_sec: null,
    total_silence_sec: 0,
    average_response_delay_sec: null,
    num_pauses: 0,
  },
  audio_duration_sec: 73.5,
  sample_rate: 16000,
  analysis_ms: 1234,
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    headers: new Headers(),
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function textResponse(status: number, body: string): Response {
  return {
    status,
    headers: new Headers(),
    text: async () => body,
  } as unknown as Response;
}

describe('AcousticService', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeAll(() => {
    // The service logs warnings on every degraded path by design; keep test output clean.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });

  afterAll(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });

  // ── The invariant ────────────────────────────────────────────────────────

  describe('computeCoreBestEffort never throws', () => {
    it('returns the parsed core on success', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, CORE));
      const service = new AcousticService(makeConfig(), makeGemini().service);

      const result = await service.computeCoreBestEffort(
        '/tmp/a.mp3',
        SEGMENTS,
      );

      expect(result).toEqual(CORE);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('returns null when the sidecar is unreachable', async () => {
      fetchMock.mockRejectedValue(
        Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
        }),
      );
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.computeCoreBestEffort('/tmp/a.mp3', SEGMENTS),
      ).resolves.toBeNull();
    });

    it('returns null when the request times out (AbortError)', async () => {
      fetchMock.mockRejectedValue(
        Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
        }),
      );
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.computeCoreBestEffort('/tmp/a.mp3', SEGMENTS),
      ).resolves.toBeNull();
    });

    it('returns null on a 500 from the sidecar', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(500, {
          error: {
            error_code: 'ACOUSTIC_ANALYSIS_FAILED',
            message: 'boom',
            detail: 'x',
          },
        }),
      );
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.computeCoreBestEffort('/tmp/a.mp3', SEGMENTS),
      ).resolves.toBeNull();
    });

    it('returns null on a 400 (bad audio / rejected path)', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(400, {
          error: {
            error_code: 'PATH_NOT_ALLOWED',
            message: 'nope',
            detail: null,
          },
        }),
      );
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.computeCoreBestEffort('/tmp/a.mp3', SEGMENTS),
      ).resolves.toBeNull();
    });

    it('returns null when the body is not valid JSON', async () => {
      fetchMock.mockResolvedValue(textResponse(200, '<html>gateway</html>'));
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.computeCoreBestEffort('/tmp/a.mp3', SEGMENTS),
      ).resolves.toBeNull();
    });
  });

  describe('computeCoreBestEffort short-circuits without an HTTP call', () => {
    it('when disabled', async () => {
      const service = new AcousticService(
        makeConfig({ acousticEnabled: false }),
        makeGemini().service,
      );

      await expect(
        service.computeCoreBestEffort('/tmp/a.mp3', SEGMENTS),
      ).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('when the audio was never persisted', async () => {
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.computeCoreBestEffort(null, SEGMENTS),
      ).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('when there are no usable segments', async () => {
      const service = new AcousticService(makeConfig(), makeGemini().service);

      // Blank text, zero-length, and inverted ranges are all unusable.
      const unusable: TranscriptSegment[] = [
        { speaker: 'Agent', start_sec: 0, end_sec: 4, text: '   ' },
        { speaker: 'Agent', start_sec: 4, end_sec: 4, text: 'zero length' },
        { speaker: 'Agent', start_sec: 9, end_sec: 5, text: 'inverted' },
      ];

      await expect(
        service.computeCoreBestEffort('/tmp/a.mp3', unusable),
      ).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('attachInsightsBestEffort never throws', () => {
    it('attaches insights on success', async () => {
      const service = new AcousticService(makeConfig(), makeGemini().service);

      const result = await service.attachInsightsBestEffort(CORE);

      expect(result?.acoustic_insights.call_summary).toBe('ok');
      expect(result?.audio_duration_sec).toBe(73.5);
    });

    it('keeps the DSP metrics when Gemini throws', async () => {
      const gemini = makeGemini(async () => {
        throw new Error('gemini exploded');
      });
      const service = new AcousticService(makeConfig(), gemini.service);

      const result = await service.attachInsightsBestEffort(CORE);

      expect(result).not.toBeNull();
      expect(result?.acoustic_insights).toEqual({
        speakers: {},
        call_summary: null,
      });
      expect(result?.analysis_ms).toBe(1234);
    });

    it('skips the LLM entirely when insights are disabled', async () => {
      const gemini = makeGemini();
      const service = new AcousticService(
        makeConfig({ acousticInsightsEnabled: false }),
        gemini.service,
      );

      const result = await service.attachInsightsBestEffort(CORE);

      expect(result?.acoustic_insights).toEqual({
        speakers: {},
        call_summary: null,
      });
      expect(gemini.calls).toBe(0);
    });

    it('passes null straight through', async () => {
      const service = new AcousticService(makeConfig(), makeGemini().service);
      await expect(service.attachInsightsBestEffort(null)).resolves.toBeNull();
    });
  });

  // ── Segment mapping ──────────────────────────────────────────────────────

  describe('segment mapping', () => {
    it('maps start_sec/end_sec to the sidecar start/end and drops unusable turns', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, CORE));
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await service.computeCoreBestEffort(
        '/tmp/a.mp3',
        [
          ...SEGMENTS,
          { speaker: 'Agent', start_sec: 10, end_sec: 10, text: 'drop me' },
        ],
        'call-1',
      );

      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.audio_path).toBe('/tmp/a.mp3');
      expect(body.call_id).toBe('call-1');
      expect(body.segments).toEqual([
        { speaker: 'Agent', start: 0, end: 4, text: 'hello there' },
        { speaker: 'Customer', start: 5, end: 9, text: 'a question' },
      ]);
    });

    it('truncates to acousticMaxSegments', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, CORE));
      const service = new AcousticService(
        makeConfig({ acousticMaxSegments: 2 }),
        makeGemini().service,
      );

      const many: TranscriptSegment[] = Array.from({ length: 5 }, (_, i) => ({
        speaker: 'Agent',
        start_sec: i * 2,
        end_sec: i * 2 + 1,
        text: `turn ${i}`,
      }));

      await service.computeCoreBestEffort('/tmp/a.mp3', many);

      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.segments).toHaveLength(2);
    });
  });

  // ── Storage size guard ───────────────────────────────────────────────────

  describe('shrinkForStorage', () => {
    const withSegments = (): AcousticAnalysis =>
      ({
        ...CORE,
        speakers: {
          Agent: {
            speaker: 'Agent',
            total_words: 10,
            total_speaking_time_sec: 5,
            num_segments: 1,
            speech_rate: {
              overall_wpm: 120,
              overall_label: 'Normal',
              per_segment_wpm: [],
            },
            acoustic_features: {} as never,
            voice_quality: {} as never,
            emotion_summary: {} as never,
            pauses: {} as never,
            segments: [
              {
                start: 0,
                end: 5,
                text: 'x'.repeat(500),
                duration_sec: 5,
                word_count: 1,
                speech_rate_wpm: 120,
                speech_rate_label: 'Normal',
                acoustic_features: null,
                voice_quality: null,
                emotion: {} as never,
                error: null,
              },
            ],
          },
        },
        acoustic_insights: { speakers: {}, call_summary: 'keep me' },
      }) as unknown as AcousticAnalysis;

    it('leaves the blob alone when it is under the limit', () => {
      const service = new AcousticService(makeConfig(), makeGemini().service);
      const input = withSegments();

      const result = service.shrinkForStorage(input);

      expect(result).toBe(input);
      expect(result.speakers.Agent.segments).toHaveLength(1);
    });

    it('drops per-segment breakdowns but keeps aggregates and insights when oversized', () => {
      const service = new AcousticService(
        makeConfig({ acousticMaxBlobBytes: 200 }),
        makeGemini().service,
      );

      const result = service.shrinkForStorage(withSegments());

      expect(result.speakers.Agent.segments).toBeUndefined();
      expect(result.speakers.Agent.total_words).toBe(10);
      expect(result.acoustic_insights.call_summary).toBe('keep me');
      expect(result.audio_duration_sec).toBe(73.5);
    });
  });

  // ── Typed errors, for the future explicit re-analyze endpoint ────────────

  describe('analyze (throwing variant)', () => {
    it('throws AcousticServiceUnavailableError when unreachable', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.analyze('/tmp/a.mp3', SEGMENTS),
      ).rejects.toBeInstanceOf(AcousticServiceUnavailableError);
    });

    it('throws AcousticServiceUnavailableError on timeout', async () => {
      fetchMock.mockRejectedValue(
        Object.assign(new Error('aborted'), { name: 'AbortError' }),
      );
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(
        service.analyze('/tmp/a.mp3', SEGMENTS),
      ).rejects.toBeInstanceOf(AcousticServiceUnavailableError);
    });

    it('throws AcousticAnalysisError carrying the sidecar message on 4xx', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(400, {
          error: {
            error_code: 'AUDIO_VALIDATION_ERROR',
            message: 'could not decode',
            detail: 'bad container',
          },
        }),
      );
      const service = new AcousticService(makeConfig(), makeGemini().service);

      const err = await service
        .analyze('/tmp/a.mp3', SEGMENTS)
        .then(() => null)
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(AcousticAnalysisError);
      expect((err as AcousticAnalysisError).message).toBe('could not decode');
      expect((err as AcousticAnalysisError).detail).toBe('bad container');
      expect((err as AcousticAnalysisError).errorCode).toBe(
        'ACOUSTIC_ANALYSIS_ERROR',
      );
    });

    it('throws AcousticAnalysisError when there are no usable segments', async () => {
      const service = new AcousticService(makeConfig(), makeGemini().service);

      await expect(service.analyze('/tmp/a.mp3', [])).rejects.toBeInstanceOf(
        AcousticAnalysisError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
