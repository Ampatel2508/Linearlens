import { Injectable, Logger } from '@nestjs/common';

import { AnalysisConfigService } from './analysis-config.service';
import {
  CallAnalyzerError,
  GeminiAuthError,
  GeminiRateLimitError,
  GeminiUnavailableError,
  MalformedEvaluatorResponseError,
  SarvamAnalysisError,
  SarvamTimeoutError,
} from './errors';
import {
  parseLlmJsonObject,
  tryParseTruncatedJsonObject,
} from './llm-json.util';
import { sanitizeSummaryPlaintext } from './summary-text.util';
import {
  ACOUSTIC_INSIGHT_SYSTEM_PROMPT,
  RUBRIC_GENERATOR_SYSTEM_PROMPT,
  buildDiscoverQuestionsPrompt,
  buildEvaluationPrompt,
  buildRubricGeneratorUserPrompt,
  buildSpeakerRolePrompt,
  buildSuggestionSystemPrompt,
  buildSummarySystemPrompt,
  evaluatorEvidenceLanguageInstruction,
  suggestionLanguageInstruction,
  summaryLanguageInstruction,
} from './prompts';
import {
  AcousticAnalysisCore,
  AcousticInsightScores,
  AcousticInsights,
  AcousticSpeakerInsight,
  CoverageResult,
  DiscoveredQuestion,
  GeneratedTeamRubricResult,
  TopicDict,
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

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/** Gemini client layer for evaluator/suggestions fallback, ported from call-analyzer/app/services/gemini_client.py. */
@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);

  constructor(private readonly config: AnalysisConfigService) {}

  isEnabled(): boolean {
    return Boolean(this.config.geminiApiKey);
  }

  async evaluateCoverage(
    transcript: string,
    agentTranscript: string,
    questions: TopicDict[],
    suggestionLanguage: string | null = null,
    callContext: string | null = null,
    callType: string | null = null,
  ): Promise<CoverageResult[]> {
    const languageExtra =
      evaluatorEvidenceLanguageInstruction(suggestionLanguage);

    const evaluateSingle = async (q: TopicDict): Promise<CoverageResult> => {
      let prompt = buildEvaluationPrompt({
        parameter_name: q.name || 'Topic',
        parameter_description: q.description || '',
        scoring_guide_json: q.scoring_guide_json || '{}',
        agent_transcript: agentTranscript,
        full_transcript: transcript,
        parameter_id: q.id,
        call_type: callType,
        call_context: callContext,
      });
      if (languageExtra) prompt += `\n\n${languageExtra}`;

      let raw: string;
      try {
        raw = await this.generateJson(
          prompt,
          'Evaluate the parameter according to the instructions.',
          `coverage evaluation fallback ${q.id}`,
        );
      } catch (exc) {
        this.logger.error(
          `Coverage evaluation failed for topic ${q.id}: ${exc}`,
        );
        return {
          parameter_id: q.id,
          score: 0,
          reasoning: `Evaluation failed: ${(exc as Error)?.message || 'unexpected evaluator error'}.`,
          _failed: true,
        };
      }

      try {
        return parseLlmJsonObject(raw);
      } catch (exc) {
        const salvaged = tryParseTruncatedJsonObject(raw);
        if (salvaged && typeof salvaged.score === 'number') {
          this.logger.warn(
            `Coverage evaluation for ${q.id} salvaged a partial result from truncated output.`,
          );
          return {
            parameter_id: salvaged.parameter_id ?? q.id,
            score: salvaged.score,
            evidence_quote: salvaged.evidence_quote ?? null,
            evidence_timestamp: salvaged.evidence_timestamp ?? null,
            coaching_note:
              salvaged.coaching_note ??
              'Recovered from a truncated model response.',
            reasoning:
              salvaged.reasoning ??
              'Recovered from a truncated model response; some detail may be missing.',
          };
        }
        this.logger.warn(
          `Malformed evaluation result for ${q.id}: ${raw} (${exc})`,
        );
        return {
          parameter_id: q.id,
          score: 0,
          reasoning:
            'Evaluation failed: the model response was not valid JSON.',
          _failed: true,
        };
      }
    };

    // Capped well below the Sarvam path's limit — Gemini's per-minute rate limit is
    // tight enough that 4 concurrent topic evaluations (each retrying) reliably
    // exhausted it mid-call, cascading into repeated 429/503 failures across topics.
    const concurrency = Math.max(
      1,
      Math.min(this.config.evaluationConcurrency, 2),
    );
    return this.mapConcurrent(questions, evaluateSingle, concurrency);
  }

  private async mapConcurrent<T, R>(
    items: T[],
    fn: (item: T) => Promise<R>,
    concurrency: number,
  ): Promise<R[]> {
    if (items.length === 0) return [];
    const results: R[] = new Array(items.length);
    let index = 0;

    const worker = async () => {
      while (true) {
        const i = index++;
        if (i >= items.length) break;
        results[i] = await fn(items[i]);
      }
    };

    const workerCount = Math.min(concurrency, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  async generateSuggestions(
    transcript: string,
    missedQuestions: { id: string; text: string }[],
    suggestionLanguage: string | null = null,
  ): Promise<string[]> {
    if (!missedQuestions.length) return [];

    const langInstr = suggestionLanguageInstruction(suggestionLanguage);
    const systemPrompt = buildSuggestionSystemPrompt(langInstr);

    const userMessage =
      `TRANSCRIPT:\n${transcript}\n\n` +
      `MISSED TOPICS:\n` +
      missedQuestions.map((q) => `- ${q.text}`).join('\n') +
      `\n\nREMINDER: ${langInstr}`;

    const raw = await this.generateJson(
      systemPrompt,
      userMessage,
      'suggestions fallback',
    );

    try {
      const parsed = parseLlmJsonObject(raw);
      return parsed.suggestions ?? [];
    } catch {
      throw new MalformedEvaluatorResponseError(
        `Gemini raw: ${raw.slice(0, 300)}`,
      );
    }
  }

  async generateSummary(
    transcript: string,
    coveredCount: number,
    totalCount: number,
    suggestionLanguage: string | null = null,
    sarvamFallback?: (
      transcript: string,
      covered: number,
      total: number,
      lang: string | null,
    ) => Promise<string>,
  ): Promise<string> {
    if (!this.config.geminiApiKey) {
      if (sarvamFallback) {
        return sarvamFallback(
          transcript,
          coveredCount,
          totalCount,
          suggestionLanguage,
        );
      }
      throw new SarvamAnalysisError(
        'Gemini is not configured and no Sarvam fallback was provided.',
      );
    }

    const langInstr = summaryLanguageInstruction(suggestionLanguage);
    const systemPrompt = buildSummarySystemPrompt(langInstr);

    const userMessage =
      `TRANSCRIPT:\n${transcript}\n\n` +
      `COVERAGE: ${coveredCount}/${totalCount} topics were addressed.\n\n` +
      `REMINDER: ${langInstr}\n` +
      `Begin your summary directly — no English preamble, no labels, no JSON.`;

    const raw = await this.generateText(systemPrompt, userMessage, 'summary');

    const hasScriptChars = (
      s: string,
      script: 'hindi' | 'gujarati' | 'english',
    ): boolean => {
      if (script === 'hindi') return /[ऀ-ॿ]/.test(s);
      if (script === 'gujarati') return /[઀-૿]/.test(s);
      return /[A-Za-z]/.test(s);
    };

    const sanitized = sanitizeSummaryPlaintext(raw, suggestionLanguage);

    if (!sanitized) {
      throw new SarvamAnalysisError(
        'Gemini summary returned empty content after sanitization.',
        raw.slice(0, 300),
      );
    }

    if (suggestionLanguage) {
      const lang = suggestionLanguage.toLowerCase();
      let expect: 'hindi' | 'gujarati' | 'english' | null = null;
      if (lang === 'hindi') expect = 'hindi';
      else if (lang === 'gujarati') expect = 'gujarati';
      else if (lang === 'english') expect = 'english';

      if (expect && !hasScriptChars(sanitized, expect)) {
        throw new SarvamAnalysisError(
          `Gemini summary did not appear to be in requested language: ${suggestionLanguage}`,
          sanitized.slice(0, 300),
        );
      }
    }

    return sanitized;
  }

  async discoverNewQuestions(
    transcript: string,
    existingQuestionTexts: string[],
  ): Promise<DiscoveredQuestion[]> {
    if (!this.isEnabled() || !transcript) return [];

    const existingListStr = existingQuestionTexts.length
      ? existingQuestionTexts.map((q) => `- ${q}`).join('\n')
      : '(None)';
    const systemPrompt = buildDiscoverQuestionsPrompt(
      existingListStr,
      transcript.slice(0, 12000),
    );

    try {
      const raw = await this.generateJson(
        systemPrompt,
        'Analyze transcript and output any universal evaluation parameters missing from the checklist.',
        'question discovery',
      );
      const parsed = parseLlmJsonObject(raw);
      const discovered = parsed.discovered_questions;
      if (Array.isArray(discovered)) {
        const res: DiscoveredQuestion[] = [];
        for (const item of discovered.slice(0, 5)) {
          if (item && typeof item === 'object' && item.text) {
            res.push({
              text: String(item.text).trim(),
              context: item.context ? String(item.context).trim() : null,
            });
          }
        }
        return res;
      }
      return [];
    } catch (exc) {
      this.logger.warn(`Failed to discover questions using Gemini: ${exc}`);
      return [];
    }
  }

  /**
   * Decides which anonymized speaker id in `turnsText` is the Agent. Returns null (never
   * throws) on any failure so the caller falls back to the deterministic heuristic —
   * this classification is an input to role assignment, not a step that should ever
   * fail the whole analysis.
   */
  async classifySpeakerRoles(
    turnsText: string,
    agentNameHint: string | null,
  ): Promise<{
    roles: Record<string, string>;
    confidence: number;
    reason?: string;
  } | null> {
    if (!this.isEnabled() || !turnsText) return null;

    const systemPrompt = buildSpeakerRolePrompt(turnsText, agentNameHint ?? '');

    try {
      const raw = await this.generateJson(
        systemPrompt,
        'Identify which speaker id is the Agent.',
        'speaker role classification',
      );
      const parsed = parseLlmJsonObject(raw);
      if (!parsed || typeof parsed.roles !== 'object' || !parsed.roles) {
        return null;
      }
      return {
        roles: parsed.roles,
        confidence:
          typeof parsed.confidence === 'number' ? parsed.confidence : 0,
        reason: parsed.reason ? String(parsed.reason) : undefined,
      };
    } catch (exc) {
      this.logger.warn(`Speaker role classification failed on Gemini: ${exc}`);
      return null;
    }
  }

  /**
   * Generates a 20-30 parameter structured evaluation rubric for a specific team domain.
   */
  async generateTeamRubric(
    teamType: string,
    customTopic?: string,
  ): Promise<GeneratedTeamRubricResult> {
    if (!this.config.geminiApiKey) {
      throw new GeminiAuthError('Gemini API key is not configured.');
    }

    const userPrompt = buildRubricGeneratorUserPrompt(teamType, customTopic);
    const raw = await this.generateJson(
      RUBRIC_GENERATOR_SYSTEM_PROMPT,
      userPrompt,
      'rubric generation',
    );

    const parsed = parseLlmJsonObject(raw);
    const questionsRaw = Array.isArray(parsed.questions)
      ? parsed.questions
      : Array.isArray(parsed.parameters)
        ? parsed.parameters
        : Array.isArray(parsed.rubric)
          ? parsed.rubric
          : Array.isArray(parsed.checklist)
            ? parsed.checklist
            : Array.isArray(parsed.scoring_parameters)
              ? parsed.scoring_parameters
              : [];

    const questions = questionsRaw.map((q: any, idx: number) => {
      const rawName =
        q.name ||
        q.parameter_name ||
        q.title ||
        q.question ||
        q.parameter ||
        q.text;
      const rawDesc =
        q.description ||
        q.parameter_description ||
        q.prompt ||
        q.details ||
        q.evaluation_prompt ||
        q.text ||
        rawName;
      const name = rawName ? String(rawName).trim() : `Parameter ${idx + 1}`;
      const description = rawDesc ? String(rawDesc).trim() : name;

      return {
        id: q.id || `P-${idx + 1}`,
        name,
        weight: typeof q.weight === 'number' ? q.weight : 5.0,
        description,
        scoring_guide:
          q.scoring_guide && typeof q.scoring_guide === 'object'
            ? q.scoring_guide
            : q.scoringGuide && typeof q.scoringGuide === 'object'
              ? q.scoringGuide
              : {},
        requires_evidence: Boolean(
          q.requires_evidence ?? q.requiresEvidence ?? true,
        ),
        critical: Boolean(q.critical),
      };
    });

    return {
      domain_inferred: parsed.domain_inferred
        ? String(parsed.domain_inferred).trim()
        : teamType,
      call_direction_inferred: parsed.call_direction_inferred
        ? String(parsed.call_direction_inferred).trim()
        : 'inbound',
      questions,
    };
  }

  /**
   * Score each speaker's vocal delivery from the acoustic metrics.
   *
   * Never throws: returns a typed-empty result when Gemini is unconfigured or the call
   * fails, so the DSP metrics are still persisted. (The Python original returned a bare
   * `{}` here; an explicit empty shape saves every consumer a shape check.)
   */
  async generateAcousticInsights(
    acoustic: AcousticAnalysisCore,
  ): Promise<AcousticInsights> {
    const empty: AcousticInsights = { speakers: {}, call_summary: null };

    if (!this.isEnabled()) {
      this.logger.log(
        'Gemini API key not configured; skipping acoustic insights.',
      );
      return empty;
    }

    // Compact payload: the prompt only reasons over aggregates, so per-segment
    // breakdowns are stripped. per_segment_wpm and the raw *_sec pause arrays are
    // dropped too — they are O(segments) numbers the prompt never asks about, and on a
    // long call they would dominate the context window for no benefit.
    const speakersSummary: Record<string, unknown> = {};
    for (const [speaker, p] of Object.entries(acoustic.speakers ?? {})) {
      speakersSummary[speaker] = {
        total_words: p.total_words,
        total_speaking_time_sec: p.total_speaking_time_sec,
        num_segments: p.num_segments,
        speech_rate: {
          overall_wpm: p.speech_rate?.overall_wpm ?? null,
          overall_label: p.speech_rate?.overall_label ?? null,
        },
        acoustic_features: p.acoustic_features,
        voice_quality: p.voice_quality,
        emotion_summary: p.emotion_summary,
        pauses: {
          average_response_delay_sec:
            p.pauses?.average_response_delay_sec ?? null,
          longest_response_delay_sec:
            p.pauses?.longest_response_delay_sec ?? null,
          average_self_pause_sec: p.pauses?.average_self_pause_sec ?? null,
          longest_self_pause_sec: p.pauses?.longest_self_pause_sec ?? null,
          num_response_delays: p.pauses?.num_response_delays ?? 0,
          num_self_pauses: p.pauses?.num_self_pauses ?? 0,
        },
      };
    }

    const compactPayload = {
      speakers: speakersSummary,
      pause_summary: acoustic.pause_summary,
    };

    const userMessage =
      'Here is the acoustic feature summary JSON for the call:\n\n' +
      `${JSON.stringify(compactPayload, null, 2)}\n\n` +
      'Generate the acoustic feature scoring, strengths, suggestions, and call summary as per instructions.';

    try {
      const raw = await this.generateJson(
        ACOUSTIC_INSIGHT_SYSTEM_PROMPT,
        userMessage,
        'acoustic insights',
      );
      return this.normalizeAcousticInsights(parseLlmJsonObject(raw));
    } catch (exc) {
      this.logger.warn(
        `Failed to generate acoustic insights from Gemini: ${exc}`,
      );
      return empty;
    }
  }

  /**
   * Generates aggregated team-level coaching insights from a list of per-call suggestions.
   * Returns 3–5 de-duplicated, actionable insights as a string array.
   */
  async generateTeamInsights(suggestionsList: string[]): Promise<string[]> {
    if (!this.config.geminiApiKey) return [];
    if (!suggestionsList.length) return [];

    const suggestionsText = suggestionsList
      .map((s, i) => `${i + 1}. ${s}`)
      .join('\n');

    const systemPrompt = `You are a call coaching expert. Below is a list of per-call coaching suggestions collected from multiple call analyses for a team.\n\nSUGGESTIONS:\n${suggestionsText}\n\nYour task:\n1. Identify the 3–5 most important, recurring coaching patterns across these suggestions.\n2. Write each as a concise, actionable team-level coaching insight (max 30 words each).\n3. Do not repeat the same idea in different words.\n4. Focus on patterns seen in multiple calls, not one-off issues.\n\nReturn ONLY valid JSON, no preamble:\n{ "insights": ["insight 1", "insight 2", ...] }`;

    const userMessage =
      'Generate team coaching insights from the suggestions above.';

    try {
      const raw = await this.generateJson(
        systemPrompt,
        userMessage,
        'team insights',
      );
      const parsed = parseLlmJsonObject(raw);
      return Array.isArray(parsed.insights) ? parsed.insights.slice(0, 5) : [];
    } catch (err) {
      this.logger.warn(`Failed to generate team insights: ${err}`);
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  /**
   * Coerce the LLM's JSON into AcousticInsights, clamping scores to 0-10.
   *
   * The model is asked for 0-10 but nothing enforces it, and the UI divides by 10 to
   * size progress bars — an out-of-range score would overflow its track.
   */
  private normalizeAcousticInsights(parsed: any): AcousticInsights {
    const clamp = (value: unknown): number | null => {
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) return null;
      return Math.min(10, Math.max(0, num));
    };

    const toStringArray = (value: unknown): string[] => {
      if (!Array.isArray(value)) return [];
      return value
        .filter((v) => v !== null && v !== undefined)
        .map((v) => String(v).trim())
        .filter((v) => v.length > 0);
    };

    const speakers: Record<string, AcousticSpeakerInsight> = {};
    const rawSpeakers = parsed?.speakers;

    if (rawSpeakers && typeof rawSpeakers === 'object') {
      for (const [name, value] of Object.entries<any>(rawSpeakers)) {
        if (!value || typeof value !== 'object') continue;

        let scores: AcousticInsightScores | null = null;
        if (value.scores && typeof value.scores === 'object') {
          scores = {
            speech_rate: clamp(value.scores.speech_rate),
            voice_clarity: clamp(value.scores.voice_clarity),
            energy_engagement: clamp(value.scores.energy_engagement),
            emotional_stability: clamp(value.scores.emotional_stability),
            responsiveness: clamp(value.scores.responsiveness),
          };
        }

        speakers[name] = {
          scores,
          overall_score: clamp(value.overall_score),
          strengths: toStringArray(value.strengths),
          suggestions: toStringArray(value.suggestions),
          summary: value.summary ? String(value.summary).trim() : null,
        };
      }
    }

    return {
      speakers,
      call_summary: parsed?.call_summary
        ? String(parsed.call_summary).trim()
        : null,
    };
  }

  private async generateJson(
    system: string,
    user: string,
    context: string,
  ): Promise<string> {
    if (!this.config.geminiApiKey) {
      throw new SarvamAnalysisError(
        'Gemini fallback is not configured.',
        'Set GEMINI_API_KEY to enable evaluator fallback.',
      );
    }

    const url = `${this.config.geminiBaseUrl}/models/${this.config.geminiModel}:generateContent`;
    const payload = {
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    };

    return this.makeRequest(url, payload, context);
  }

  private async generateText(
    system: string,
    user: string,
    context: string,
  ): Promise<string> {
    if (!this.config.geminiApiKey) {
      throw new SarvamAnalysisError(
        'Gemini is not configured.',
        'Set GEMINI_API_KEY to enable summary generation.',
      );
    }

    const url = `${this.config.geminiBaseUrl}/models/${this.config.geminiModel}:generateContent`;
    const payload = {
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0.7 },
    };

    return this.makeRequest(url, payload, context);
  }

  private retryAfterSeconds(response: FetchResult): number | null {
    const raw = response.headers.get('Retry-After');
    if (!raw) return null;
    const value = parseFloat(raw);
    return Number.isFinite(value) ? Math.max(value, 0.0) : null;
  }

  private async sleepBeforeRetry(
    response: FetchResult,
    attempt: number,
  ): Promise<void> {
    let delay = this.retryAfterSeconds(response);
    if (delay === null) {
      // Cap and jitter the exponential backoff: uncapped 2^attempt growth off a
      // small base still resolves in single-digit seconds by attempt 2, which is
      // far shorter than the ~60s window Gemini's per-minute rate limit resets on,
      // so bursts of concurrent evaluations kept re-tripping the same limit.
      const uncapped = this.config.geminiRetryBaseSeconds * 2 ** attempt;
      const capped = Math.min(uncapped, 30);
      delay = capped * (0.75 + Math.random() * 0.5);
    }
    this.logger.warn(
      `Gemini rate limited or unavailable; retrying in ${delay.toFixed(1)}s (attempt ${attempt + 1}/${this.config.geminiMaxRetries})`,
    );
    await sleep(delay);
  }

  private async makeRequest(
    url: string,
    payload: unknown,
    context: string,
  ): Promise<string> {
    const maxRetries = this.config.geminiMaxRetries;
    let lastError: CallAnalyzerError | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let response: FetchResult;
      try {
        const fullUrl = `${url}?key=${encodeURIComponent(this.config.geminiApiKey!)}`;
        response = await fetchWithTimeout(
          fullUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          this.config.requestTimeoutSeconds,
        );
      } catch (exc: any) {
        if (exc?.name === 'AbortError') {
          lastError = new SarvamTimeoutError(String(exc));
        } else {
          lastError = new SarvamAnalysisError(
            `Network error during Gemini ${context}.`,
            String(exc),
          );
        }
        if (attempt < maxRetries - 1) continue;
        throw lastError;
      }

      if (response.status === 429) {
        lastError = new GeminiRateLimitError(response.text);
        if (attempt < maxRetries - 1) {
          await this.sleepBeforeRetry(response, attempt);
          continue;
        }
        throw lastError;
      }
      if ([502, 503, 504].includes(response.status)) {
        lastError = new GeminiUnavailableError(response.text.slice(0, 500));
        if (attempt < maxRetries - 1) {
          await this.sleepBeforeRetry(response, attempt);
          continue;
        }
        throw lastError;
      }
      if (response.status === 401 || response.status === 403) {
        throw new GeminiAuthError(response.text);
      }
      if (response.status >= 400) {
        throw new SarvamAnalysisError(
          `Gemini API returned HTTP ${response.status} during ${context}.`,
          response.text.slice(0, 500),
        );
      }

      try {
        const data = response.json();
        const candidate = data.candidates?.[0];
        if (!candidate) {
          const blockReason = data.promptFeedback?.blockReason;
          throw new SarvamAnalysisError(
            `Gemini returned no candidates during ${context}${blockReason ? ` (blocked: ${blockReason})` : ''}.`,
            response.text.slice(0, 500),
          );
        }

        const parts = candidate.content?.parts;
        if (!Array.isArray(parts) || parts.length === 0) {
          const finishReason = candidate.finishReason;
          throw new SarvamAnalysisError(
            `Gemini candidate has no content parts during ${context} (finishReason=${finishReason || 'unknown'}).`,
            response.text.slice(0, 500),
          );
        }

        const text = parts.map((part: any) => part.text ?? '').join('');
        if (!text.trim()) {
          throw new SarvamAnalysisError(
            `Gemini returned empty text content during ${context}.`,
            response.text.slice(0, 500),
          );
        }
        return text;
      } catch (exc) {
        if (exc instanceof CallAnalyzerError) throw exc;
        throw new SarvamAnalysisError(
          `Unexpected response shape from Gemini during ${context}: ${exc}`,
          response.text.slice(0, 500),
        );
      }
    }

    if (lastError) throw lastError;
    throw new SarvamAnalysisError(
      `Gemini ${context} failed after retries.`,
      null,
    );
  }
}
