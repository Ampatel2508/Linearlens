/** Domain-specific exceptions for clean error propagation, ported from call-analyzer/app/services/exceptions.py. */

export class CallAnalyzerError extends Error {
  errorCode: string;
  detail: string | null;

  constructor(
    message: string,
    errorCode: string,
    detail: string | null = null,
  ) {
    super(message);
    this.name = new.target.name;
    this.errorCode = errorCode;
    this.detail = detail;
  }
}

export class ValidationError extends CallAnalyzerError {
  constructor(message: string, detail: string | null = null) {
    super(message, 'VALIDATION_ERROR', detail);
  }
}

export class SarvamTranscriptionError extends CallAnalyzerError {
  constructor(message: string, detail: string | null = null) {
    super(message, 'TRANSCRIPTION_ERROR', detail);
  }
}

export class SarvamAnalysisError extends CallAnalyzerError {
  constructor(message: string, detail: string | null = null) {
    super(message, 'ANALYSIS_ERROR', detail);
  }
}

export class SarvamAuthError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super(
      'Sarvam authentication failed. Check SARVAM_API_KEY.',
      'AUTH_ERROR',
      detail,
    );
  }
}

export class SarvamTimeoutError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super('Request to Sarvam API timed out.', 'TIMEOUT_ERROR', detail);
  }
}

export class SarvamRateLimitError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super(
      'Sarvam API rate limit reached. Please retry after a moment.',
      'RATE_LIMIT_ERROR',
      detail,
    );
  }
}

export class GeminiRateLimitError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super(
      'Gemini API rate limit reached. Please retry after a moment.',
      'GEMINI_RATE_LIMIT_ERROR',
      detail,
    );
  }
}

export class GeminiUnavailableError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super(
      'Gemini API is temporarily unavailable. Please try again in a moment.',
      'GEMINI_UNAVAILABLE_ERROR',
      detail,
    );
  }
}

export class GeminiAuthError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super(
      'Gemini authentication failed. Check GEMINI_API_KEY.',
      'GEMINI_AUTH_ERROR',
      detail,
    );
  }
}

/**
 * The acoustic sidecar was reached but could not complete the analysis (bad audio,
 * path rejected, DSP failure).
 *
 * On the inline upload path these acoustic errors never reach the exception filter —
 * AcousticService catches everything so an acoustic failure cannot fail an upload.
 * They exist as typed errors so that a future explicit re-analyze endpoint gets the
 * correct HTTP status mapping for free.
 */
export class AcousticAnalysisError extends CallAnalyzerError {
  constructor(message: string, detail: string | null = null) {
    super(message, 'ACOUSTIC_ANALYSIS_ERROR', detail);
  }
}

/** The acoustic sidecar could not be reached at all, or it timed out. */
export class AcousticServiceUnavailableError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super(
      'The acoustic analysis service is unavailable.',
      'ACOUSTIC_UNAVAILABLE_ERROR',
      detail,
    );
  }
}

export class MalformedEvaluatorResponseError extends CallAnalyzerError {
  constructor(detail: string | null = null) {
    super(
      'The AI evaluator returned an unexpected response format.',
      'MALFORMED_EVALUATOR_RESPONSE',
      detail,
    );
  }
}

export const SARVAM_LLM_ERRORS = [
  MalformedEvaluatorResponseError,
  SarvamAnalysisError,
  SarvamRateLimitError,
  SarvamTimeoutError,
];

export const GEMINI_TRANSIENT_ERRORS = [
  GeminiRateLimitError,
  GeminiUnavailableError,
  GeminiAuthError,
  MalformedEvaluatorResponseError,
  SarvamAnalysisError,
  SarvamTimeoutError,
];

export function isInstanceOfAny(
  err: unknown,
  classes: (new (...args: any[]) => Error)[],
): boolean {
  return classes.some((cls) => err instanceof cls);
}
