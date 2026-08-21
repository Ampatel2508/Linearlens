import { Injectable, Logger } from '@nestjs/common';
import * as path from 'node:path';
import * as fsp from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { AcousticService } from './acoustic.service';
import { AnalysisConfigService } from './analysis-config.service';
import { GeminiService } from './gemini.service';
import { SarvamService } from './sarvam.service';
import { RubricsService } from './rubrics.service';
import { SpeakerRolesService } from './speaker-roles.service';
import { safeUnlink, saveTempBytes } from './audio.util';
import {
  CallAnalyzerError,
  GeminiAuthError,
  GeminiRateLimitError,
  GeminiUnavailableError,
  MalformedEvaluatorResponseError,
  SarvamAnalysisError,
  SarvamRateLimitError,
  SarvamTimeoutError,
  ValidationError,
} from './errors';
import {
  AcousticAnalysis,
  AnalyzeCallResult,
  CoverageResult,
  DiscoveredQuestion,
  SuggestionLanguage,
  TeamQuestionInput,
  TopicDict,
  TopicItem,
  TranscriptSegment,
} from './types';

const ENGLISH_LANGUAGE_PREFIXES = ['en'];
const SARVAM_LLM_ERROR_TYPES = [
  MalformedEvaluatorResponseError,
  SarvamAnalysisError,
  SarvamRateLimitError,
  SarvamTimeoutError,
];
const GEMINI_TRANSIENT_ERROR_TYPES = [
  GeminiRateLimitError,
  GeminiUnavailableError,
  GeminiAuthError,
  MalformedEvaluatorResponseError,
  SarvamAnalysisError,
  SarvamTimeoutError,
];

export interface AnalyzeCallInput {
  filename: string;
  contentType: string | null;
  audioBytes: Buffer;
  customQuestions: string[];
  suggestionLanguage: SuggestionLanguage | null;
  rubricIds: string[];
  callContext: string | null;
  teamQuestions: TeamQuestionInput[];
  /** Real agent name, used only as a signal to the speaker-role resolver (self-
   * introduction matching); optional, resolver works fine without it. */
  agentName?: string | null;
}

function isInstanceOfAny(
  exc: unknown,
  classes: (new (...args: any[]) => Error)[],
): boolean {
  return classes.some((cls) => exc instanceof cls);
}

export function buildDefaultScoringGuide(
  description: string,
): Record<string, string> {
  const desc = description.trim() || 'this criterion';
  return {
    '9-10': `Fully addressed: ${desc}. Agent demonstrated clear, complete, and effective behavior.`,
    '6-8': `Mostly addressed: ${desc}. Agent covered the key points but missed some details or nuance.`,
    '3-5': `Partially addressed: ${desc}. Agent touched on it but incompletely, vaguely, or with errors.`,
    '0-2': `Not addressed: ${desc}. Agent did not mention or skipped this entirely.`,
  };
}

/**
 * Strips the `[MM:SS][Speaker]: ` prefix the evaluator is shown on every
 * transcript line. Applied to the model's quote as well as to the lines: the
 * prompt renders lines in exactly that format, so models routinely copy the
 * prefix into `evidence_quote`, and comparing a prefixed quote against
 * prefix-stripped line text could never match.
 */
function stripSpeakerPrefix(text: string): string {
  return text
    .replace(/^\s*(?:\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)?/, '')
    .replace(/^\s*(?:\[[^\]]{1,40}\]\s*:?\s*)?/, '')
    .trim();
}

/**
 * Canonical form for comparing a model quote against a transcript line.
 *
 * NFKC + case-folding + punctuation stripping + whitespace collapsing. A model
 * asked to copy "verbatim" still routinely re-punctuates (smart quotes, a
 * trailing full stop, `।` vs `.`, doubled spaces); matching on the raw strings
 * made any one of those cosmetic edits enough to fail verification and zero an
 * otherwise-correct score.
 *
 * The class is unicode-aware (`\p{L}\p{N}` with the `u` flag) — the previous
 * `[^\w\s]` was ASCII-only, so every character of a Hindi or Gujarati quote was
 * stripped as "punctuation", leaving an empty string. On this Indic-language
 * corpus that silently disabled matching for entire calls.
 */
function normalizeForMatch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const EVIDENCE_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'to',
  'of',
  'in',
  'on',
  'for',
  'with',
  'this',
  'that',
  'you',
  'your',
  'i',
  'we',
  'they',
  'he',
  'she',
  'it',
  'sir',
  'madam',
  'yes',
  'no',
  'ok',
  'okay',
  'please',
  'thank',
  'thanks',
  'call',
  'calling',
  'hello',
  'hi',
]);

/** Content words of an already-normalized string. */
function tokenizeForMatch(normalized: string): Set<string> {
  return new Set(
    normalized
      .split(' ')
      .filter((w) => w.length >= 3 && !EVIDENCE_STOPWORDS.has(w)),
  );
}

/**
 * Builds the evidence haystack for a transcript that carries no diarization.
 *
 * Splits on newlines, then on sentence terminators (including the Devanagari
 * danda `।`). Sentence granularity matters twice over: findEvidenceLine scores
 * token overlap per line, so a single multi-thousand-character line dilutes
 * every quote far below threshold, and the matched line is what surfaces to the
 * user as `evidence_lines` — the proof for a score has to be the sentence that
 * supports it, not the entire call.
 *
 * Only ever applied to undiarized transcripts, which carry no `[MM:SS][Speaker]:`
 * prefixes, so splitting mid-line cannot detach a line from its speaker.
 */
export function splitTranscriptForEvidence(transcript: string): string[] {
  return transcript
    .split(/\r?\n/)
    .flatMap((line) => line.split(/(?<=[.!?।])\s+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function findEvidenceLine(
  quote: string,
  evalLines: string[],
): string | null {
  if (!quote || !evalLines || evalLines.length === 0) return null;

  const sentinel = quote
    .trim()
    .toLowerCase()
    .replace(/^[“"']+|[”"']+$/g, '')
    .trim();
  if (
    !sentinel ||
    sentinel === 'none' ||
    sentinel === 'not found' ||
    sentinel === 'null' ||
    sentinel === 'n/a'
  ) {
    return null;
  }

  const normQuote = normalizeForMatch(stripSpeakerPrefix(quote.trim()));
  if (!normQuote) return null;

  const cleanedLines = evalLines.map((line) => ({
    line,
    spoken: normalizeForMatch(stripSpeakerPrefix(line)),
  }));

  // 1. Containment on the normalized forms.
  //
  // NOTE: deliberately one-directional — item.spoken.includes(normQuote) only.
  // The reverse (normQuote.includes(item.spoken)) used to also match here, which
  // let any short transcript line (a greeting, "yes sir", an IVR filler phrase)
  // that happened to appear as a substring of a long/paraphrased model quote win
  // as "evidence" for whichever topic asked — and it returned the first such line
  // in transcript order rather than the best one, so one filler line ended up
  // cited across multiple unrelated topics.
  for (const item of cleanedLines) {
    if (item.spoken.length > 5 && item.spoken.includes(normQuote)) {
      return item.line;
    }
  }

  // 2. Token overlap match (Jaccard + coverage score), stopword-filtered so
  // short function words (the/you/for/your/sir/call/...) can't carry a match
  // on their own — that was the second path by which an unrelated filler line
  // cleared the old, looser thresholds.
  const quoteWords = tokenizeForMatch(normQuote);
  if (quoteWords.size === 0) return null;

  let bestLine: string | null = null;
  let bestScore = 0;

  for (const item of cleanedLines) {
    const lineWords = tokenizeForMatch(item.spoken);
    if (lineWords.size === 0) continue;

    let matchCount = 0;
    for (const w of quoteWords) {
      if (lineWords.has(w)) matchCount++;
    }

    const quoteCoverage = matchCount / quoteWords.size;
    const unionSize = new Set([...quoteWords, ...lineWords]).size;
    const jaccard = unionSize > 0 ? matchCount / unionSize : 0;
    const combinedScore = quoteCoverage * 0.7 + jaccard * 0.3;

    if (quoteCoverage >= 0.6 && combinedScore > bestScore) {
      bestScore = combinedScore;
      bestLine = item.line;
    }
  }

  return bestScore >= 0.55 ? bestLine : null;
}

/** Orchestrates the full analysis pipeline, ported from call-analyzer/app/services/analysis.py. */
@Injectable()
export class AnalysisService {
  private readonly logger = new Logger(AnalysisService.name);

  constructor(
    private readonly config: AnalysisConfigService,
    private readonly sarvam: SarvamService,
    private readonly gemini: GeminiService,
    private readonly rubrics: RubricsService,
    private readonly acoustic: AcousticService,
    private readonly speakerRoles: SpeakerRolesService,
  ) {}

  /** Exposed so CallsService can bound the blob before writing it to Mongo. */
  shrinkAcousticForStorage(analysis: AcousticAnalysis): AcousticAnalysis {
    return this.acoustic.shrinkForStorage(analysis);
  }

  /**
   * Runs the acoustic sidecar + Gemini insights pass outside the full analyzeCall
   * pipeline. Used to backfill a cache hit whose stored acoustic_analysis is null
   * (e.g. the sidecar was down during the original analysis).
   */
  async computeAcousticBestEffort(
    audioFilePath: string,
    segments: TranscriptSegment[],
    callId?: string | null,
  ): Promise<AcousticAnalysis | null> {
    const core = await this.acoustic.computeCoreBestEffort(
      audioFilePath,
      segments,
      callId,
    );
    return this.acoustic.attachInsightsBestEffort(core);
  }

  private isEnglishLanguage(languageCode: string | null | undefined): boolean {
    if (!languageCode) return false;
    const code = languageCode.toLowerCase();
    // en-IN (Indian English) is often code-mixed with Hindi/Hinglish.
    // We do not treat it as pure English so that it gets translated and normalized to clean English.
    if (code === 'en-in') return false;
    return ENGLISH_LANGUAGE_PREFIXES.some((p) => code.startsWith(p));
  }

  private llmProviderGeminiOnly(): boolean {
    return this.config.llmProvider === 'gemini';
  }

  private llmProviderSarvamOnly(): boolean {
    return this.config.llmProvider === 'sarvam';
  }

  private llmGeminiFallbackEnabled(): boolean {
    return this.config.llmProvider === 'auto' && this.gemini.isEnabled();
  }

  private shouldUseGeminiFirst(): boolean {
    if (this.llmProviderSarvamOnly()) return false;
    return this.gemini.isEnabled();
  }

  /**
   * Applies evaluator coverage results onto topic items, gating score/coverage on
   * verified evidence: a topic only earns credit when its evidence_quote actually
   * locates a real line in the transcript via findEvidenceLine — an unverified LLM
   * claim of a score is not proof.
   */
  applyCoverageResults(
    topicItems: TopicItem[],
    coverageResults: CoverageResult[],
    evalLines: string[],
  ): void {
    const coverageMap = new Map<string, CoverageResult>();
    for (const r of coverageResults) {
      const key = r.parameter_id ?? r.id;
      if (key) coverageMap.set(key, r);
    }

    for (const topic of topicItems) {
      const result = coverageMap.get(topic.id) ?? {};

      const evQuote = result.evidence_quote;
      const hasCandidateQuote =
        Boolean(evQuote) && String(evQuote).toLowerCase() !== 'none';
      const matchedLine = hasCandidateQuote
        ? findEvidenceLine(String(evQuote), evalLines)
        : null;

      // A candidate quote that failed to match a real transcript line is a
      // distinct failure mode from "the model reported no evidence at all"
      // (e.g. it was translated per suggestionLanguage and can no longer be
      // located verbatim). Mark it so it is diagnosable in logs instead of
      // being indistinguishable from a genuine, honestly-uncovered topic.
      if (hasCandidateQuote && !matchedLine) {
        result._evidence_unverified = true;
        this.logger.warn(
          `Evidence quote for topic "${topic.id}" did not match the transcript ` +
            `verbatim; scoring as unverified. quote="${String(evQuote).slice(0, 120)}"`,
        );
      }

      // requires_evidence defaults to true for rubric/team topics (all three
      // static rubrics set it explicitly); only an explicit `false` relaxes
      // the verified-match requirement.
      const requiresEvidence = topic.requires_evidence !== false;
      const evidenceOk =
        !result._failed && (!requiresEvidence || Boolean(matchedLine));

      let scoreValue: number;
      if (typeof result.score === 'number') {
        scoreValue = Math.max(0, Math.min(10, Math.round(result.score)));
      } else if (typeof result.score === 'boolean') {
        scoreValue = Math.max(
          0,
          Math.min(10, Math.round(Number(result.score))),
        );
      } else {
        scoreValue = 0;
      }
      if (!evidenceOk) scoreValue = 0; // No proof = no credit.

      const isScored =
        (topic.source === 'rubric' || topic.source === 'team_question') &&
        topic.weight > 0;
      const covered =
        evidenceOk && (isScored ? scoreValue >= 5 : scoreValue > 0);

      topic.covered = covered;
      topic.score = isScored ? scoreValue : null;
      // `evidence` is the verified verbatim transcript quote only — never the
      // (possibly translated, per suggestionLanguage) model reasoning. The
      // human-readable explanation, in whatever language was requested, lives
      // on `reasoning` instead so the two are never conflated in the response.
      topic.evidence = evidenceOk ? String(evQuote) : null;
      topic.reasoning = result.reasoning ?? null;
      topic.evidence_timestamp = evidenceOk
        ? (result.evidence_timestamp ?? null)
        : null;

      if (matchedLine) {
        topic.evidence_lines = [matchedLine];
        if (!topic.evidence_timestamp) {
          const tsMatch = matchedLine.match(/^\[(\d{2}:\d{2})\]/);
          if (tsMatch) {
            topic.evidence_timestamp = tsMatch[1];
          }
        }
      } else {
        topic.evidence_lines = [];
      }
    }
  }

  computeOverallScores(
    topicItems: TopicItem[],
    hasRubric: boolean,
  ): [number, number | null] {
    const coveredCount = topicItems.filter((t) => t.covered).length;
    const totalCount = topicItems.length;
    const coverageScoreOutOf5 =
      totalCount > 0
        ? Math.round((coveredCount / totalCount) * 5 * 10) / 10
        : 0.0;

    if (!hasRubric) return [coverageScoreOutOf5, null];

    const rubricTopics = topicItems.filter(
      (t) =>
        (t.source === 'rubric' || t.source === 'team_question') && t.weight > 0,
    );
    const totalWeight = rubricTopics.reduce((sum, t) => sum + t.weight, 0);
    if (totalWeight <= 0) return [coverageScoreOutOf5, null];

    const weightedScoreOutOf10 =
      Math.round(
        (rubricTopics.reduce(
          (sum, t) => sum + ((t.score ?? 0) / 10.0) * t.weight,
          0,
        ) /
          totalWeight) *
          10 *
          10,
      ) / 10;
    const weightedScoreOutOf5 =
      Math.round((weightedScoreOutOf10 / 2) * 10) / 10;
    return [weightedScoreOutOf5, weightedScoreOutOf10];
  }

  /**
   * Merge topics from team questions, custom inputs, and optionally a rubric.
   *
   * A selected rubric SCOPES the analysis: when rubricIds resolves to at least
   * one rubric, the topic list is that rubric's parameters plus any
   * customQuestions — team questions are dropped entirely. This is deliberate:
   * previously a rubric was appended on top of the team's own questions, so
   * selecting e.g. the QA rubric for a team seeded with generic team questions
   * produced a combined topic list dominated by unrelated questions instead of
   * the ten QA parameters the caller asked for.
   *
   * With no rubric selected, behaviour is unchanged: team questions -> custom
   * questions, deduplicated by normalised text.
   *
   * rubricIds are canonicalised via RubricsService.resolveRubricIds, which
   * accepts both a rubric_id ("qa_v1") and a team_type alias ("qa") and throws
   * ValidationError (-> HTTP 400) on an unknown id, rather than silently
   * ignoring it as before.
   */
  buildTopicList(
    rubricIds: string[],
    customQuestions: string[],
    teamQuestions: TeamQuestionInput[],
  ): [TopicItem[], boolean] {
    const resolvedRubricIds = this.rubrics.resolveRubricIds(rubricIds);
    const items: TopicItem[] = [];
    const seenTexts = new Set<string>();

    const hasRubric =
      resolvedRubricIds.length > 0 ||
      teamQuestions.some((tq) => Number(tq.weight ?? 0) > 0);

    // 1. Team questions — only when no rubric was explicitly selected.
    if (resolvedRubricIds.length === 0) {
      teamQuestions.forEach((tq, idx) => {
        const text = (tq.text || '').trim();
        if (!text) return;

        const tqName = tq.name || `Team Question ${idx + 1}`;
        const tqDesc = tq.description || text;
        const tqWeight = Number(tq.weight ?? 5.0);
        const tqScoringGuide =
          tq.scoringGuide && Object.keys(tq.scoringGuide).length > 0
            ? tq.scoringGuide
            : buildDefaultScoringGuide(tqDesc);

        const guideStr = Object.entries(tqScoringGuide)
          .map(([k, v]) => `[${k}]: ${v}`)
          .join('\n');
        const llmContext = `${tqDesc}\nScoring Guide:\n${guideStr}`;

        const key = text.toLowerCase();
        if (!seenTexts.has(key)) {
          seenTexts.add(key);
          items.push({
            id: tq.id || `team_q_${idx}`,
            name: tqName,
            text: tqDesc,
            language: 'en',
            source: 'team_question',
            covered: false,
            evidence_lines: [],
            weight: tqWeight,
            llm_context: llmContext,
            scoring_guide: tqScoringGuide,
          });
        }
      });
    }

    // 2. Custom / ad-hoc topics — always included alongside either team
    // questions or a selected rubric.
    customQuestions.forEach((rawText, idx) => {
      const text = rawText.trim();
      if (!text) return;
      const key = text.toLowerCase();
      if (!seenTexts.has(key)) {
        seenTexts.add(key);
        items.push({
          id: `custom_${idx}`,
          text,
          language: 'en',
          source: 'custom',
          covered: false,
          evidence_lines: [],
          weight: 0,
          scoring_guide: {},
        });
      }
    });

    // 3. Rubric parameters — the whole point of selecting a rubric, so these
    // are never dropped in favour of team questions.
    for (const rid of resolvedRubricIds) {
      const rubric = this.rubrics.getRubric(rid);
      if (!rubric) continue;
      for (const param of rubric.parameters) {
        const guideStr = Object.entries(param.scoring_guide)
          .map(([k, v]) => `[${k}]: ${v}`)
          .join('\n');
        const llmContext = `${param.description}\nScoring Guide:\n${guideStr}`;

        // Dedupe on both name and description: team questions register their
        // description/text, rubric params their name — checking only one side
        // let a rubric param whose name collided with an earlier question's
        // text (or vice versa) drop silently.
        const nameKey = param.name.toLowerCase();
        const descKey = param.description.toLowerCase();
        if (!seenTexts.has(nameKey) && !seenTexts.has(descKey)) {
          seenTexts.add(nameKey);
          seenTexts.add(descKey);
          items.push({
            id: param.id,
            name: param.name,
            text: param.description,
            language: 'en',
            source: 'rubric',
            covered: false,
            evidence_lines: [],
            weight: param.weight,
            requires_evidence: param.requires_evidence,
            critical: param.critical,
            llm_context: llmContext,
            scoring_guide: param.scoring_guide,
          });
        }
      }
    }

    return [items, hasRubric];
  }

  private validateFile(
    filename: string,
    contentType: string | null,
    sizeBytes: number,
  ): void {
    if (!filename) {
      throw new ValidationError('Uploaded file has no filename.');
    }
    const ext = path.extname(filename).toLowerCase();
    if (!this.config.allowedAudioExtensions.includes(ext)) {
      throw new ValidationError(
        `Unsupported file type '${ext}'. Allowed: ${this.config.allowedAudioExtensions.join(', ')}`,
      );
    }
    if (sizeBytes === 0) {
      throw new ValidationError('Uploaded file is empty.');
    }
    if (
      contentType &&
      !this.config.allowedAudioTypes.includes(contentType) &&
      !contentType.startsWith('audio/')
    ) {
      this.logger.warn(
        `Unexpected content-type ${contentType} for ${filename}`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Provider fallback chains
  // ---------------------------------------------------------------------------

  /**
   * Best-effort label for the "Call type" the evaluator prompt is told it's
   * scoring (e.g. "support"), derived from the rubric(s) actually selected —
   * so a support-team call is no longer silently evaluated under the
   * hardcoded "sales call" framing regardless of which rubric was picked.
   */
  private deriveCallTypeLabel(rubricIds: string[]): string | null {
    const labels = new Set<string>();
    for (const rid of rubricIds) {
      const rubric = this.rubrics.getRubric(rid);
      if (rubric?.team_type) labels.add(rubric.team_type.toLowerCase());
    }
    return labels.size > 0 ? [...labels].join('/') : null;
  }

  private async evaluateCoverageWithFallback(
    transcript: string,
    agentTranscript: string,
    questions: TopicDict[],
    suggestionLanguage: string | null,
    callContext: string | null,
    callType: string | null,
  ): Promise<CoverageResult[]> {
    const geminiFirst = this.shouldUseGeminiFirst();
    const primary = geminiFirst ? this.gemini : this.sarvam;
    const primaryName = geminiFirst ? 'Gemini' : 'Sarvam';
    const secondary = geminiFirst ? this.sarvam : this.gemini;
    const secondaryName = geminiFirst ? 'Sarvam' : 'Gemini';
    const secondaryAvailable = geminiFirst
      ? Boolean(this.config.sarvamApiKey)
      : this.gemini.isEnabled();
    const transientTypes = geminiFirst
      ? GEMINI_TRANSIENT_ERROR_TYPES
      : SARVAM_LLM_ERROR_TYPES;

    let results: CoverageResult[];
    try {
      results = await primary.evaluateCoverage(
        transcript,
        agentTranscript,
        questions,
        suggestionLanguage,
        callContext,
        callType,
      );
    } catch (exc) {
      if (!isInstanceOfAny(exc, transientTypes) || !secondaryAvailable) {
        throw exc;
      }
      this.logger.warn(
        `${primaryName} coverage evaluation failed outright (${(exc as Error).message}); retrying the whole batch with ${secondaryName}.`,
      );
      return secondary.evaluateCoverage(
        transcript,
        agentTranscript,
        questions,
        suggestionLanguage,
        callContext,
        callType,
      );
    }

    if (!secondaryAvailable) return results;

    // evaluateCoverage() never throws per-topic — it swallows individual failures and
    // marks them with `_failed`. Retry just those topics against the other provider
    // rather than accepting a generic failure for the whole call.
    const failedIds = new Set(
      results
        .filter((r) => r._failed)
        .map((r) => r.parameter_id ?? r.id)
        .filter((id): id is string => Boolean(id)),
    );
    if (failedIds.size === 0) return results;

    const retryTopics = questions.filter((q) => failedIds.has(q.id));
    this.logger.warn(
      `Retrying ${retryTopics.length} topic(s) that ${primaryName} failed to evaluate using ${secondaryName}.`,
    );

    let retryResults: CoverageResult[];
    try {
      retryResults = await secondary.evaluateCoverage(
        transcript,
        agentTranscript,
        retryTopics,
        suggestionLanguage,
        callContext,
        callType,
      );
    } catch (exc) {
      this.logger.warn(
        `${secondaryName} fallback for failed topics also failed (${(exc as Error).message}); keeping ${primaryName}'s results.`,
      );
      return results;
    }

    const retryMap = new Map<string, CoverageResult>();
    for (const r of retryResults) {
      const key = r.parameter_id ?? r.id;
      if (key) retryMap.set(key, r);
    }

    return results.map((r) => {
      const key = r.parameter_id ?? r.id;
      return key && retryMap.has(key) ? retryMap.get(key)! : r;
    });
  }

  private async generateSuggestionsWithFallback(
    transcript: string,
    missedQuestions: { id: string; text: string }[],
    suggestionLanguage: string | null,
  ): Promise<string[]> {
    if (!missedQuestions.length) return [];

    if (this.shouldUseGeminiFirst()) {
      try {
        return await this.gemini.generateSuggestions(
          transcript,
          missedQuestions,
          suggestionLanguage,
        );
      } catch (exc) {
        if (!isInstanceOfAny(exc, GEMINI_TRANSIENT_ERROR_TYPES)) throw exc;
        if (!this.config.sarvamApiKey) throw exc;
        this.logger.warn(
          `Gemini suggestions unavailable; retrying with Sarvam. (${(exc as Error).message})`,
        );
        return this.sarvam.generateSuggestions(
          transcript,
          missedQuestions,
          suggestionLanguage,
        );
      }
    }

    try {
      return await this.sarvam.generateSuggestions(
        transcript,
        missedQuestions,
        suggestionLanguage,
      );
    } catch (exc) {
      if (!isInstanceOfAny(exc, SARVAM_LLM_ERROR_TYPES)) throw exc;
      const result = await this.fallbackToGemini(
        'suggestions',
        exc as CallAnalyzerError,
        transcript,
        missedQuestions,
        suggestionLanguage,
      );
      return result as string[];
    }
  }

  private async fallbackSummaryToSarvam(
    transcript: string,
    coveredCount: number,
    totalCount: number,
    suggestionLanguage: string | null,
    reason: string,
  ): Promise<string> {
    if (!this.config.sarvamApiKey) {
      throw new SarvamAnalysisError(
        'Summary generation failed and Sarvam fallback is not configured.',
        reason,
      );
    }
    this.logger.warn(
      `Gemini summary unavailable; retrying with Sarvam. (${reason})`,
    );
    return this.sarvam.generateSummary(
      transcript,
      coveredCount,
      totalCount,
      suggestionLanguage,
    );
  }

  private async generateSummaryWithFallback(
    transcript: string,
    coveredCount: number,
    totalCount: number,
    suggestionLanguage: string | null,
  ): Promise<string> {
    if (this.shouldUseGeminiFirst()) {
      try {
        return await this.gemini.generateSummary(
          transcript,
          coveredCount,
          totalCount,
          suggestionLanguage,
        );
      } catch (exc) {
        if (!(exc instanceof CallAnalyzerError)) throw exc;
        return this.fallbackSummaryToSarvam(
          transcript,
          coveredCount,
          totalCount,
          suggestionLanguage,
          exc.message,
        );
      }
    }

    try {
      return await this.sarvam.generateSummary(
        transcript,
        coveredCount,
        totalCount,
        suggestionLanguage,
      );
    } catch (exc) {
      if (!isInstanceOfAny(exc, SARVAM_LLM_ERROR_TYPES)) throw exc;
      if (!this.llmGeminiFallbackEnabled()) throw exc;
      this.logger.warn('Sarvam summary failed; retrying with Gemini fallback.');
      try {
        return await this.gemini.generateSummary(
          transcript,
          coveredCount,
          totalCount,
          suggestionLanguage,
        );
      } catch (exc2) {
        if (!(exc2 instanceof CallAnalyzerError)) throw exc2;
        if (this.llmProviderSarvamOnly()) throw exc2;
        return this.fallbackSummaryToSarvam(
          transcript,
          coveredCount,
          totalCount,
          suggestionLanguage,
          exc2.message,
        );
      }
    }
  }

  private generateFallbackSummary(
    coveredCount: number,
    totalCount: number,
    _transcript: string,
    suggestionLanguage: string | null,
  ): string {
    const coveragePercent = Math.trunc(
      totalCount > 0 ? (coveredCount / totalCount) * 100 : 0,
    );
    const lang = (suggestionLanguage || 'english').toLowerCase();
    let summary: string;

    if (lang === 'hindi') {
      if (coveragePercent >= 80)
        summary = `इस कॉल में ${coveragePercent}% आवश्यक विषयों को कवर किया गया और प्रदर्शन मज़बूत रहा।`;
      else if (coveragePercent >= 60)
        summary = `इस कॉल में ${coveragePercent}% आवश्यक विषयों को कवर किया गया। कुछ क्षेत्रों में सुधार की आवश्यकता है।`;
      else if (coveragePercent >= 40)
        summary = `इस कॉल में केवल ${coveragePercent}% विषयों को संबोधित किया गया। महत्वपूर्ण सुधार आवश्यक है।`;
      else
        summary = `इस कॉल में केवल ${coveragePercent}% विषयों को कवर किया गया। प्रमुख क्षेत्रों पर तत्काल ध्यान देने की जरूरत है।`;
      summary += ` (${coveredCount} में से ${totalCount} विषय कवर हुए।)`;
    } else if (lang === 'gujarati') {
      if (coveragePercent >= 80)
        summary = `આ કૉલમાં ${coveragePercent}% જરૂરી વિષયો આવરી લેવામાં આવ્યા અને પ્રદર્શન મજબૂત રહ્યું.`;
      else if (coveragePercent >= 60)
        summary = `આ કૉલમાં ${coveragePercent}% જરૂરી વિષયો આવરી લેવામાં આવ્યા. કેટલાક ક્ષેત્રોમાં સુધારો જરૂરી છે.`;
      else if (coveragePercent >= 40)
        summary = `આ કૉલમાં માત્ર ${coveragePercent}% વિષયોને આવરી લેવામાં આવ્યા. નોંધપાત્ર સુધારો જરૂરી છે.`;
      else
        summary = `આ કૉલમાં માત્ર ${coveragePercent}% વિષયો આવરી લેવાયા. મહત્ત્વના ક્ષેત્રો પર તાત્કાલિક ધ્યાન આપવું જરૂરી છે.`;
      summary += ` (${totalCount} વિષયોમાંથી ${coveredCount} આવરી લેવાયા.)`;
    } else {
      if (coveragePercent >= 80)
        summary = `Call met ${coveragePercent}% of the required topics with strong execution.`;
      else if (coveragePercent >= 60)
        summary = `Call covered ${coveragePercent}% of required topics. Some gaps to address.`;
      else if (coveragePercent >= 40)
        summary = `Call addressed ${coveragePercent}% of topics. Significant improvement needed.`;
      else
        summary = `Call covered only ${coveragePercent}% of topics. Major focus areas need attention.`;
      summary += ` (${coveredCount} out of ${totalCount} topics covered).`;
    }

    this.logger.log(
      `Generated fallback summary (coverage: ${coveredCount}/${totalCount} = ${coveragePercent}%) with language=${lang}`,
    );
    return summary;
  }

  private async generateSummaryBestEffort(
    transcript: string,
    coveredCount: number,
    totalCount: number,
    suggestionLanguage: string | null,
  ): Promise<string> {
    try {
      return await this.generateSummaryWithFallback(
        transcript,
        coveredCount,
        totalCount,
        suggestionLanguage,
      );
    } catch (exc) {
      this.logger.warn(
        `LLM summary generation failed (${exc}); using statistics-based fallback.`,
      );
      return this.generateFallbackSummary(
        coveredCount,
        totalCount,
        transcript,
        suggestionLanguage,
      );
    }
  }

  private async generateSuggestionsBestEffort(
    transcript: string,
    missedQuestions: { id: string; text: string }[],
    suggestionLanguage: string | null,
  ): Promise<string[]> {
    try {
      return await this.generateSuggestionsWithFallback(
        transcript,
        missedQuestions,
        suggestionLanguage,
      );
    } catch (exc) {
      this.logger.warn(
        `LLM suggestions generation failed (${exc}); using fallback checklist suggestions.`,
      );
      return missedQuestions.map((q) => {
        const topicName = (q.text || 'topic').slice(0, 50);
        return suggestionLanguage === 'hindi'
          ? `कृपया इस विषय पर चर्चा करें: ${topicName}`
          : `Make sure to address the topic: ${topicName}`;
      });
    }
  }

  private async fallbackToGemini(
    task: 'coverage evaluation' | 'suggestions',
    originalExc: CallAnalyzerError,
    transcript: string,
    payload: TopicDict[] | { id: string; text: string }[],
    suggestionLanguage: string | null,
    callContext?: string | null,
    agentTranscript?: string | null,
    callType?: string | null,
  ): Promise<CoverageResult[] | string[]> {
    if (!this.llmGeminiFallbackEnabled()) throw originalExc;

    this.logger.warn(`Sarvam ${task} failed; retrying with Gemini fallback.`);

    try {
      if (task === 'coverage evaluation') {
        return await this.gemini.evaluateCoverage(
          transcript,
          agentTranscript || transcript,
          payload as TopicDict[],
          suggestionLanguage,
          callContext ?? null,
          callType ?? null,
        );
      }
      return await this.gemini.generateSuggestions(
        transcript,
        payload as { id: string; text: string }[],
        suggestionLanguage,
      );
    } catch (exc) {
      if (!isInstanceOfAny(exc, GEMINI_TRANSIENT_ERROR_TYPES)) throw exc;
      if (this.llmProviderSarvamOnly()) throw exc;
      this.logger.warn(
        `Gemini unavailable during ${task}; retrying with Sarvam.`,
      );
      if (task === 'coverage evaluation') {
        return this.sarvam.evaluateCoverage(
          transcript,
          agentTranscript || transcript,
          payload as TopicDict[],
          suggestionLanguage,
          callContext ?? null,
          callType ?? null,
        );
      }
      return this.sarvam.generateSuggestions(
        transcript,
        payload as { id: string; text: string }[],
        suggestionLanguage,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Public entry point
  // ---------------------------------------------------------------------------

  async analyzeCall(input: AnalyzeCallInput): Promise<AnalyzeCallResult> {
    const languageValue = input.suggestionLanguage ?? null;
    let audioFilePathStr: string | null = null;

    // --- Step 1: Validate file ---
    this.validateFile(
      input.filename,
      input.contentType,
      input.audioBytes.length,
    );

    // --- Step 2: Merge & deduplicate topics ---
    const [topicItems, hasRubric] = this.buildTopicList(
      input.rubricIds,
      input.customQuestions,
      input.teamQuestions,
    );
    if (topicItems.length === 0) {
      throw new ValidationError(
        'No topics provided. Supply at least one custom_question or rubric_id.',
      );
    }

    // --- Step 3: Save to temp ---
    const tempPath = await saveTempBytes(
      this.config.tempUploadDir,
      input.audioBytes,
      input.filename,
    );
    const fileSize = input.audioBytes.length;

    try {
      // --- Step 3.5: Persist audio file for acoustic analysis ---
      // Only tempPath is unlinked in the `finally` below; this copy outlives the request
      // and its absolute path is stored on the Call row. Deliberately done here rather
      // than after the LLM steps: it depends on nothing but tempPath, and the acoustic
      // sidecar (Step 5.5) needs the persisted path to exist before it can start.
      try {
        await fsp.mkdir(this.config.audioStorageDir, { recursive: true });
        const persistentName = `${randomUUID().replace(/-/g, '')}${path.extname(tempPath)}`;
        const persistentPath = path.join(
          this.config.audioStorageDir,
          persistentName,
        );
        await fsp.copyFile(tempPath, persistentPath);
        audioFilePathStr = path.resolve(persistentPath);
        this.logger.log(
          `Persisted audio file for acoustic analysis at: ${audioFilePathStr}`,
        );
      } catch (exc) {
        this.logger.error(`Failed to persist audio file: ${exc}`);
        audioFilePathStr = null;
      }

      // --- Step 4 & 5: Transcribe & Translate concurrently ---
      this.logger.log(
        'Starting STT transcription and STT translation concurrently …',
      );
      const sttPromise = this.sarvam.transcribeAudioWithDiarization(tempPath);
      const translatePromise = this.sarvam
        .transcribeAndTranslate(tempPath)
        .catch((err) => {
          // Consumed lazily below; swallow here so an unused rejection never surfaces as unhandled.
          return { __error: err };
        });

      const sttResult = await sttPromise;
      const transcriptFlat = (sttResult.transcript || '').trim();
      const detectedLanguage = sttResult.language_code ?? null;

      this.logger.log(
        `STT complete. language=${detectedLanguage} transcript_len=${transcriptFlat.length} diarized_entries=${sttResult.diarized_transcript?.entries.length ?? 0}`,
      );
      if (!transcriptFlat) {
        this.logger.warn(
          'STT returned empty transcript — evaluation will likely score 0/10.',
        );
      }

      const diarizedEntries = sttResult.diarized_transcript?.entries ?? [];
      const diarizedSegments: TranscriptSegment[] = [];

      const roleResolution = await this.speakerRoles.resolveSpeakerRoles(
        diarizedEntries,
        { agentName: input.agentName },
      );
      const flatLines: string[] = [];
      let evalLines: string[] = [];
      const isDiarized = diarizedEntries.length > 1;

      for (const entry of diarizedEntries) {
        const rawSpeakerId = String(entry.speaker_id ?? '0');
        const speakerLabel = roleResolution.map[rawSpeakerId] ?? 'Customer';
        const text = (entry.transcript || '').trim();
        const start = Number(entry.start_time_seconds ?? 0);
        const end = Number(entry.end_time_seconds ?? 0);

        if (!text) continue;

        diarizedSegments.push({
          speaker: speakerLabel,
          start_sec: start,
          end_sec: end,
          text,
          speaker_id: rawSpeakerId,
          role_method: roleResolution.method,
        });

        if (isDiarized) {
          flatLines.push(`[${speakerLabel}]: ${text}`);
          const mm = Math.floor(Math.round(start) / 60);
          const ss = Math.round(start) % 60;
          evalLines.push(
            `[${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}][${speakerLabel}]: ${text}`,
          );
        } else {
          flatLines.push(text);
          evalLines.push(text);
        }
      }

      // --- Step 5.5: Start acoustic DSP concurrently with the LLM scoring below ---
      // Runs against the persisted copy from Step 3.5, so it depends on nothing that
      // follows. Kicking it off here hides its 30-90s behind coverage/suggestions/summary
      // instead of adding it to the request's critical path.
      const acousticCorePromise = this.acoustic
        .computeCoreBestEffort(audioFilePathStr, diarizedSegments)
        // computeCoreBestEffort already guarantees this, but mirror the translatePromise
        // guard above so an unused rejection can never surface as unhandled.
        .catch(() => null);

      const transcript =
        flatLines.length > 0 ? flatLines.join('\n') : transcriptFlat;

      let normalizedTranscript: string | null = null;
      if (this.isEnglishLanguage(detectedLanguage)) {
        this.logger.log(
          'Detected English audio; skipping STT-Translate result.',
        );
        normalizedTranscript = transcript;
      } else {
        this.logger.log('Awaiting concurrent STT-Translate result …');
        const translateResult = await translatePromise;
        if (translateResult && (translateResult as any).__error) {
          this.logger.warn(
            'STT-Translate failed; falling back to original transcript for evaluation.',
          );
          normalizedTranscript = null;
        } else {
          normalizedTranscript = (translateResult as any).transcript ?? null;
        }
      }

      // Use diarized+timestamped transcript for evaluation when available.
      // Fall back to normalized (English) transcript, then original flat transcript.
      let evalTranscript: string;
      if (isDiarized) {
        evalTranscript = evalLines.join('\n');
      } else if (normalizedTranscript) {
        evalTranscript = normalizedTranscript;
      } else {
        evalTranscript = transcript;
      }

      // INVARIANT: evalLines is the haystack findEvidenceLine verifies quotes
      // against, so it must always be the same text the evaluator was shown.
      // Only the diarized branch builds evalLines from that text; in the other
      // two branches evalLines still holds the raw diarized entries, which is
      // either the wrong text (raw vs. translated — a quote copied from the
      // translated transcript can never be found in the raw one) or, when Sarvam
      // returned no diarization at all, an empty array. An empty haystack makes
      // findEvidenceLine return null for every topic, so the evidence gate below
      // zeroes all of them no matter how well the call actually scored.
      if (!isDiarized) {
        evalLines = splitTranscriptForEvidence(evalTranscript);
      }

      if (evalLines.length === 0) {
        this.logger.error(
          'Evidence haystack is empty while the evaluator transcript is ' +
            `${evalTranscript.length} chars — every topic will fail evidence ` +
            'verification and score 0. This is a bug, not a low-quality call.',
        );
      }

      // --- Step 6: Evaluate coverage ---
      this.logger.log(`Evaluating coverage for ${topicItems.length} topics …`);

      const agentLines = diarizedSegments
        .filter((s) => s.speaker === 'Agent')
        .map((s) => {
          const mm = Math.floor(Math.round(s.start_sec) / 60);
          const ss = Math.round(s.start_sec) % 60;
          return `[${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}][${s.speaker}]: ${s.text}`;
        });
      const agentTranscript =
        agentLines.length > 0 ? agentLines.join('\n') : evalTranscript;

      const topicDicts: TopicDict[] = topicItems.map((topic) => ({
        id: topic.id,
        name: topic.name || topic.text.slice(0, 30),
        description: topic.text,
        scoring_guide_json: Object.keys(topic.scoring_guide).length
          ? JSON.stringify(topic.scoring_guide)
          : '{}',
      }));

      const callTypeLabel = this.deriveCallTypeLabel(input.rubricIds);
      const coverageResults = await this.evaluateCoverageWithFallback(
        evalTranscript,
        agentTranscript,
        topicDicts,
        languageValue,
        input.callContext,
        callTypeLabel,
      );

      this.applyCoverageResults(topicItems, coverageResults, evalLines);

      // Make the evidence gate observable. In the response, a call the evaluator
      // scored well but whose quotes could not be verified is indistinguishable
      // from a genuinely bad call — both are just zeroes. Logging the split is
      // the difference between "the agent scored 0" and "scoring is broken".
      const unverifiedCount = coverageResults.filter(
        (r) => r._evidence_unverified,
      ).length;
      const failedCount = coverageResults.filter((r) => r._failed).length;
      if (unverifiedCount || failedCount) {
        this.logger.warn(
          `Evidence gate zeroed ${unverifiedCount + failedCount}/${topicItems.length} topic(s): ` +
            `${unverifiedCount} had an unverifiable quote, ${failedCount} failed evaluation outright.`,
        );
      }

      // --- Step 7: Compute score ---
      const coveredCount = topicItems.filter((t) => t.covered).length;
      const totalCount = topicItems.length;
      const [score, scoreOutOf10] = this.computeOverallScores(
        topicItems,
        hasRubric,
      );

      // --- Step 8: Suggestions + summary (concurrent) ---
      const missed = topicItems
        .filter((t) => !t.covered)
        .map((t) => ({ id: t.id, text: t.text }));
      this.logger.log(
        `Generating suggestions and summary concurrently for coverage ${coveredCount}/${totalCount} topics`,
      );

      const [suggestions, summary] = await Promise.all([
        this.generateSuggestionsBestEffort(
          evalTranscript,
          missed,
          languageValue,
        ),
        this.generateSummaryBestEffort(
          transcript,
          coveredCount,
          totalCount,
          languageValue,
        ),
      ]);
      this.logger.log('Suggestions and summary generated successfully.');

      // --- Step 8.6: Discover new universal questions from transcript ---
      let discoveredQuestions: DiscoveredQuestion[] = [];
      try {
        const teamQuestionTexts = input.teamQuestions
          .map((tq) => tq.text)
          .filter((t): t is string => Boolean(t));
        discoveredQuestions = await this.gemini.discoverNewQuestions(
          evalTranscript,
          teamQuestionTexts,
        );
        this.logger.log(
          `Discovered ${discoveredQuestions.length} new universal questions from transcript.`,
        );
      } catch (exc) {
        this.logger.warn(`Error discovering new questions: ${exc}`);
        discoveredQuestions = [];
      }

      // --- Step 8.7: Acoustic analysis (best effort — never fails the request) ---
      // Awaits the DSP started back in Step 5.5, then adds the Gemini coaching scores.
      // The LLM half is deliberately serialised after Step 8 rather than run alongside
      // it: firing it while the per-topic coverage fan-out is already saturating Gemini
      // would add rate-limit pressure for what is a nice-to-have.
      const acousticAnalysis = await this.acoustic.attachInsightsBestEffort(
        await acousticCorePromise,
      );
      if (acousticAnalysis) {
        this.logger.log(
          `Acoustic analysis complete: ${Object.keys(acousticAnalysis.speakers).length} speaker(s), ` +
            `${acousticAnalysis.pauses.length} pause(s), ` +
            `duration=${acousticAnalysis.audio_duration_sec}s, dsp=${acousticAnalysis.analysis_ms}ms`,
        );
      }

      // --- Step 10: Return ---
      return {
        file_metadata: {
          filename: input.filename || 'upload',
          content_type: input.contentType || 'application/octet-stream',
          size_bytes: fileSize,
        },
        detected_language: detectedLanguage,
        transcript,
        normalized_transcript: normalizedTranscript,
        diarized_transcript: diarizedSegments,
        audio_file_path: audioFilePathStr,
        acoustic_analysis: acousticAnalysis,
        topics: topicItems,
        covered_count: coveredCount,
        total_count: totalCount,
        score_out_of_5: score,
        score_out_of_10: scoreOutOf10,
        suggestions,
        summary,
        discovered_questions: discoveredQuestions,
        call_id: null,
      };
    } finally {
      // --- Step 9: Clean up temp file ---
      await safeUnlink(tempPath);
    }
  }
}
