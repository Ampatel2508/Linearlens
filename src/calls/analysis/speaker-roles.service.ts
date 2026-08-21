import { Injectable, Logger } from '@nestjs/common';

import { AnalysisConfigService } from './analysis-config.service';
import { GeminiService } from './gemini.service';
import { SarvamService } from './sarvam.service';
import { DiarizedEntry, SpeakerRoleResolution } from './types';

const OBJECTION_WORDS = [
  'too expensive',
  'not interested',
  'call me later',
  'call you back',
  'busy right now',
  "don't want",
  'cancel',
  'refund',
];

/**
 * Resolves which diarized speaker id is the Agent, replacing the old
 * `speaker_id == AGENT_SPEAKER_INDEX` string comparison (analysis.service.ts) with
 * evidence: first an LLM read of the opening turns, falling back to a deterministic
 * heuristic score, and only as a last resort the static config index.
 *
 * The static index is unreliable because Sarvam numbers speakers by order of first
 * appearance — it only agrees with reality when the agent happens to speak first.
 */
@Injectable()
export class SpeakerRolesService {
  private readonly logger = new Logger(SpeakerRolesService.name);

  constructor(
    private readonly config: AnalysisConfigService,
    private readonly gemini: GeminiService,
    private readonly sarvam: SarvamService,
  ) {}

  async resolveSpeakerRoles(
    entries: DiarizedEntry[],
    opts: { agentName?: string | null } = {},
  ): Promise<SpeakerRoleResolution> {
    const speakerIds = Array.from(
      new Set(entries.map((e) => String(e.speaker_id ?? '0'))),
    );

    if (speakerIds.length <= 1) {
      const only = speakerIds[0] ?? '0';
      return {
        map: { [only]: 'Agent' },
        method: 'static_index',
        confidence: 1,
      };
    }

    const mode = this.config.roleResolutionMode;

    if (mode !== 'static') {
      if (mode === 'llm') {
        const llmResult = await this.tryLlmResolve(entries, speakerIds, opts);
        if (llmResult) {
          this.logger.log(
            `Speaker roles resolved via llm (confidence=${llmResult.confidence}): ${JSON.stringify(llmResult.map)}`,
          );
          return llmResult;
        }
      }

      const heuristicResult = this.heuristicResolve(entries, speakerIds, opts);
      this.logger.log(
        `Speaker roles resolved via heuristic: ${JSON.stringify(heuristicResult.map)}`,
      );
      return heuristicResult;
    }

    return this.staticIndexResolve(speakerIds);
  }

  // ---------------------------------------------------------------------------
  // Static index — last resort, matches the old global-config behavior.
  // ---------------------------------------------------------------------------

  private staticIndexResolve(speakerIds: string[]): SpeakerRoleResolution {
    const agentSpeakerId = String(this.config.agentSpeakerIndex);
    this.logger.warn(
      `Speaker roles resolved via static AGENT_SPEAKER_INDEX=${agentSpeakerId}; this is unreliable whenever the customer speaks first.`,
    );
    const map: Record<string, 'Agent' | 'Customer'> = {};
    for (const id of speakerIds) {
      map[id] = id === agentSpeakerId ? 'Agent' : 'Customer';
    }
    return { map, method: 'static_index', confidence: 0 };
  }

  // ---------------------------------------------------------------------------
  // LLM classification
  // ---------------------------------------------------------------------------

  private async tryLlmResolve(
    entries: DiarizedEntry[],
    speakerIds: string[],
    opts: { agentName?: string | null },
  ): Promise<SpeakerRoleResolution | null> {
    const maxTurns = Math.max(1, this.config.roleLlmMaxTurns);
    const window = this.sampleTurns(entries, speakerIds, maxTurns);
    const turnsText = window
      .map((e) => `Speaker ${String(e.speaker_id ?? '0')}: ${e.transcript}`)
      .join('\n');

    try {
      // Mirror AnalysisService.shouldUseGeminiFirst(): Gemini unless the deployment is
      // pinned to Sarvam-only, or Gemini isn't configured.
      const sarvamOnly = this.config.llmProvider === 'sarvam';
      const useGeminiFirst = !sarvamOnly && this.gemini.isEnabled();
      const raw = useGeminiFirst
        ? await this.gemini.classifySpeakerRoles(
            turnsText,
            opts.agentName ?? null,
          )
        : await this.sarvam.classifySpeakerRoles(
            turnsText,
            opts.agentName ?? null,
          );

      if (!raw) return null;

      const rolesRaw = raw.roles ?? {};
      const agentIds = speakerIds.filter(
        (id) => String(rolesRaw[id] ?? '').toLowerCase() === 'agent',
      );
      if (agentIds.length !== 1) {
        this.logger.warn(
          `LLM speaker-role classification returned ${agentIds.length} agent id(s); expected exactly 1. Falling back.`,
        );
        return null;
      }

      const confidence =
        typeof raw.confidence === 'number' ? raw.confidence : 0;
      if (confidence < this.config.roleLlmMinConfidence) {
        this.logger.warn(
          `LLM speaker-role classification confidence ${confidence} below threshold ${this.config.roleLlmMinConfidence}. Falling back.`,
        );
        return null;
      }

      const agentId = agentIds[0];
      const map: Record<string, 'Agent' | 'Customer'> = {};
      for (const id of speakerIds) {
        map[id] = id === agentId ? 'Agent' : 'Customer';
      }
      return { map, method: 'llm', confidence };
    } catch (exc) {
      this.logger.warn(`LLM speaker-role classification failed: ${exc}`);
      return null;
    }
  }

  /** First N turns is enough for a single-chunk call, but on chunked transcription
   * (speaker ids are chunk-namespaced, e.g. "2:0") the first N turns are all from
   * chunk 0 and later chunks' speakers never appear in the prompt. Take the first
   * turn seen for each distinct speaker id first, then fill remaining budget with
   * the earliest turns overall. */
  private sampleTurns(
    entries: DiarizedEntry[],
    speakerIds: string[],
    maxTurns: number,
  ): DiarizedEntry[] {
    if (entries.length <= maxTurns) return entries;

    const seen = new Set<string>();
    const picked: DiarizedEntry[] = [];
    for (const entry of entries) {
      const id = String(entry.speaker_id ?? '0');
      if (!seen.has(id) && speakerIds.includes(id)) {
        seen.add(id);
        picked.push(entry);
        if (seen.size === speakerIds.length) break;
      }
    }

    for (const entry of entries) {
      if (picked.length >= maxTurns) break;
      if (!picked.includes(entry)) picked.push(entry);
    }

    return picked.slice(0, maxTurns).sort((a, b) => {
      const ai = entries.indexOf(a);
      const bi = entries.indexOf(b);
      return ai - bi;
    });
  }

  // ---------------------------------------------------------------------------
  // Deterministic heuristic — used when the LLM is disabled, errors, or is unsure.
  // ---------------------------------------------------------------------------

  private heuristicResolve(
    entries: DiarizedEntry[],
    speakerIds: string[],
    opts: { agentName?: string | null },
  ): SpeakerRoleResolution {
    const agentNameLower = (opts.agentName ?? '').trim().toLowerCase();
    const totalDuration = entries.reduce(
      (sum, e) =>
        sum +
        Math.max(
          0,
          Number(e.end_time_seconds ?? 0) - Number(e.start_time_seconds ?? 0),
        ),
      0,
    );

    const scores = new Map<string, number>();
    for (const id of speakerIds) {
      const turns = entries.filter((e) => String(e.speaker_id ?? '0') === id);
      const text = turns.map((t) => t.transcript || '').join(' ');
      const textLower = text.toLowerCase();

      let score = 0;

      // Self-introduction against the known agent name — strongest signal.
      if (agentNameLower && textLower.includes(agentNameLower)) {
        score += 3.0;
      }

      // Question-asking ratio.
      const questionCount = (text.match(/\?/g) || []).length;
      const questionRatio = turns.length > 0 ? questionCount / turns.length : 0;
      score += 2.0 * questionRatio;

      // Talk-time share.
      const speakerDuration = turns.reduce(
        (sum, t) =>
          sum +
          Math.max(
            0,
            Number(t.end_time_seconds ?? 0) - Number(t.start_time_seconds ?? 0),
          ),
        0,
      );
      const talkShare = totalDuration > 0 ? speakerDuration / totalDuration : 0;
      score += 1.5 * talkShare;

      // Objection vocabulary counts against being the agent.
      const objectionHits = OBJECTION_WORDS.filter((w) =>
        textLower.includes(w),
      ).length;
      score -= 1.0 * objectionHits;

      scores.set(id, score);
    }

    let bestId = speakerIds[0];
    let bestScore = -Infinity;
    for (const [id, score] of scores) {
      if (score > bestScore) {
        bestScore = score;
        bestId = id;
      }
    }

    const map: Record<string, 'Agent' | 'Customer'> = {};
    for (const id of speakerIds) {
      map[id] = id === bestId ? 'Agent' : 'Customer';
    }
    return { map, method: 'heuristic', confidence: 0.5 };
  }
}
