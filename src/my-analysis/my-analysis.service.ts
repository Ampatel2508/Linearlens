import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { resolveAnalysisDateRange } from '../common/analysis-date-range.util';
import { GeminiService } from '../calls/analysis/gemini.service';
import type {
  MyAnalysisResponseDto,
  TrendPointDto,
  RecentCallDto,
} from './dto/my-analysis-response.dto';

@Injectable()
export class MyAnalysisService {
  private readonly logger = new Logger(MyAnalysisService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gemini: GeminiService,
  ) {}

  async getMyAnalysis(
    agentId: string,
    workspaceId: string,
    timeFilter: string,
    tzOffsetMinutes?: number,
  ): Promise<MyAnalysisResponseDto> {
    const member = await this.prisma.workspaceMember.findFirst({
      where: { agentId, workspaceId, status: 'ACTIVE' },
    });
    if (!member) {
      throw new ForbiddenException('You do not have access to this workspace.');
    }

    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { name: true },
    });
    const agentName = agent?.name ?? 'Unknown';

    const agentCallWhere = { workspaceId, agent_id: agentId };

    const { dateLimitUtc, startOfToday } = resolveAnalysisDateRange(
      timeFilter,
      tzOffsetMinutes,
    );
    const callsToday = await this.prisma.call.count({
      where: { ...agentCallWhere, call_date: { gte: startOfToday } },
    });

    const completedCalls = await this.prisma.call.findMany({
      where: {
        ...agentCallWhere,
        call_date: { gte: dateLimitUtc },
        processing_status: 'completed',
      },
      include: { transcript: { select: { acoustic_analysis: true } } },
    });

    const scores = completedCalls
      .map((c) => c.overall_score)
      .filter((s): s is number => s !== null && s !== undefined);
    const avgScore = scores.length
      ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) /
        10
      : 0;

    let avgSentiment: string;
    if (avgScore >= 7.5) avgSentiment = 'Positive';
    else if (avgScore >= 5.5) avgSentiment = 'Neutral';
    else avgSentiment = 'Negative';

    const durations = completedCalls
      .map((c) => c.duration_seconds)
      .filter((d): d is number => d !== null && d !== undefined);
    const avgDurSec = durations.length
      ? Math.floor(durations.reduce((a, b) => a + b, 0) / durations.length)
      : 0;
    const avgDuration = `${Math.floor(avgDurSec / 60)}:${String(avgDurSec % 60).padStart(2, '0')}`;

    const pitchValues: number[] = [];
    const speechRates: number[] = [];
    for (const call of completedCalls) {
      const ac = call.transcript?.acoustic_analysis as any;
      if (ac?.speakers) {
        for (const sp of Object.values<any>(ac.speakers)) {
          const wpm = sp?.speech_rate?.overall_wpm;
          if (typeof wpm === 'number') speechRates.push(wpm);
          const pitch = sp?.acoustic_features?.avg_pitch_hz;
          if (typeof pitch === 'number') pitchValues.push(pitch);
        }
      }
    }
    const avgPitch = pitchValues.length
      ? `${Math.round(pitchValues.reduce((a, b) => a + b, 0) / pitchValues.length)} Hz`
      : 'Normal';
    const avgSpeechRate = speechRates.length
      ? `${Math.round(speechRates.reduce((a, b) => a + b, 0) / speechRates.length)} WPM`
      : '130 WPM';

    const trendMap: Record<string, { calls: number; scores: number[] }> = {};
    for (const call of completedCalls) {
      const day = call.call_date.toISOString().slice(0, 10);
      trendMap[day] = trendMap[day] ?? { calls: 0, scores: [] };
      trendMap[day].calls += 1;
      if (call.overall_score !== null && call.overall_score !== undefined) {
        trendMap[day].scores.push(call.overall_score);
      }
    }
    const trends: TrendPointDto[] = Object.keys(trendMap)
      .sort()
      .map((day) => ({
        date: day,
        calls: trendMap[day].calls,
        avg_score: trendMap[day].scores.length
          ? Math.round(
              (trendMap[day].scores.reduce((a, b) => a + b, 0) /
                trendMap[day].scores.length) *
                10,
            ) / 10
          : 0,
      }));

    const recentDbCalls = await this.prisma.call.findMany({
      where: agentCallWhere,
      orderBy: { call_date: 'desc' },
      take: 10,
    });

    const recent_calls: RecentCallDto[] = recentDbCalls.map((c) => {
      const durSec = c.duration_seconds ?? 0;
      const score =
        c.overall_score !== null && c.overall_score !== undefined
          ? Math.round(c.overall_score * 10) / 10
          : null;
      let sentiment: string;
      if ((c.overall_score ?? 0) >= 7.5) sentiment = 'Positive';
      else if ((c.overall_score ?? 0) >= 5.5) sentiment = 'Neutral';
      else sentiment = 'Negative';
      return {
        id: c.id,
        agent_name: agentName,
        duration: `${Math.floor(durSec / 60)}:${String(durSec % 60).padStart(2, '0')}`,
        score,
        sentiment,
        status: c.processing_status,
        date: c.call_date.toISOString(),
      };
    });

    const ai_insights = await this.getInsights(completedCalls);

    return {
      calls_today: callsToday,
      avg_score: avgScore,
      avg_pitch: avgPitch,
      avg_speech_rate: avgSpeechRate,
      avg_sentiment: avgSentiment,
      avg_duration: avgDuration,
      trends,
      recent_calls,
      ai_insights,
    };
  }

  private async getInsights(
    completedCalls: Array<{ id: string }>,
  ): Promise<string[]> {
    try {
      const callIds = completedCalls.map((c) => c.id).filter(Boolean);
      if (!callIds.length) return [];

      const transcripts = await this.prisma.transcript.findMany({
        where: { call_id: { in: callIds } },
        select: { ai_generated_suggestions: true },
      });

      const allSuggestions: string[] = [];
      for (const t of transcripts) {
        const sugg = t.ai_generated_suggestions;
        if (Array.isArray(sugg)) {
          allSuggestions.push(...(sugg as string[]));
        }
      }
      if (!allSuggestions.length) return [];

      const unique = [...new Set(allSuggestions)].slice(0, 200);
      return await this.gemini.generateTeamInsights(unique);
    } catch (err) {
      this.logger.error(`Error generating my-analysis insights: ${err}`);
      return [];
    }
  }
}
