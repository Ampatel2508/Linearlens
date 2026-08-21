import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { resolveAnalysisDateRange } from '../common/analysis-date-range.util';
import { TeamInsightsService } from './team-insights.service';
import type {
  TeamAnalysisResponseDto,
  LeaderboardEntryDto,
  TrendPointDto,
  RecentCallDto,
} from './dto/team-analysis-response.dto';

@Injectable()
export class TeamAnalysisService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly insights: TeamInsightsService,
  ) {}

  async getTeamAnalysis(
    teamId: string,
    timeFilter: string,
    tzOffsetMinutes?: number,
  ): Promise<TeamAnalysisResponseDto> {
    // Step 1 & 2: Resolve active agent IDs
    const teamMembers = await this.prisma.teamMember.findMany({
      where: { teamId, isActive: true },
      include: {
        workspaceMember: {
          include: { agent: { select: { id: true, name: true } } },
        },
      },
    });

    const activeMembers = teamMembers.filter(
      (m) => m.workspaceMember?.status === 'ACTIVE',
    );

    const agentIds = activeMembers.map((m) => m.workspaceMember.agentId);

    // Calls are scoped to a team via Call.teamId (set when the call is
    // analyzed/uploaded), which is independent of current team membership.
    // Filtering only by agentIds meant a call stopped showing up as soon as
    // its agent's TeamMember/WorkspaceMember record wasn't active, even
    // though the call itself still belongs to the team.
    const teamCallWhere = { teamId };

    // Step 3 & 4: Date limit / calls_today
    const { dateLimitUtc, startOfToday } = resolveAnalysisDateRange(
      timeFilter,
      tzOffsetMinutes,
    );
    const callsToday = await this.prisma.call.count({
      where: {
        ...teamCallWhere,
        call_date: { gte: startOfToday },
      },
    });

    // Step 5: completed calls in range
    const completedCalls = await this.prisma.call.findMany({
      where: {
        ...teamCallWhere,
        call_date: { gte: dateLimitUtc },
        processing_status: 'completed',
      },
      include: {
        agent: { select: { id: true, name: true } },
        transcript: { select: { acoustic_analysis: true } },
      },
    });

    // Step 6: KPIs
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

    // Step 7: Leaderboard
    const agentScoresMap: Record<string, number[]> = {};
    const agentNamesMap: Record<string, string> = {};
    const agentTopCallMap: Record<string, { id: string; date: Date }> = {};
    for (const call of completedCalls) {
      if (call.overall_score !== null && call.overall_score !== undefined) {
        agentScoresMap[call.agent_id] = agentScoresMap[call.agent_id] ?? [];
        agentScoresMap[call.agent_id].push(call.overall_score);
        agentNamesMap[call.agent_id] = call.agent?.name ?? 'Unknown';
        const current = agentTopCallMap[call.agent_id];
        if (!current || call.call_date > current.date) {
          agentTopCallMap[call.agent_id] = {
            id: call.id,
            date: call.call_date,
          };
        }
      }
    }

    const leaderboard: LeaderboardEntryDto[] = [];
    for (const [aid, scs] of Object.entries(agentScoresMap)) {
      leaderboard.push({
        id: aid,
        name: agentNamesMap[aid] ?? 'Unknown',
        score:
          Math.round((scs.reduce((a, b) => a + b, 0) / scs.length) * 10) / 10,
        call_count: scs.length,
        top_call_id: agentTopCallMap[aid]?.id ?? null,
      });
    }
    // Include zero-call agents
    for (const m of activeMembers) {
      const aid = m.workspaceMember.agentId;
      if (!agentScoresMap[aid]) {
        leaderboard.push({
          id: aid,
          name: m.workspaceMember.agent?.name ?? 'Unknown',
          score: 0,
          call_count: 0,
          top_call_id: null,
        });
      }
    }
    leaderboard.sort((a, b) => b.score - a.score);

    // Step 8: Trends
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

    // Step 9: Recent calls (latest 10, all statuses)
    const recentDbCalls = await this.prisma.call.findMany({
      where: teamCallWhere,
      include: { agent: { select: { name: true } } },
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
        agent_name: c.agent?.name ?? 'Unknown',
        duration: `${Math.floor(durSec / 60)}:${String(durSec % 60).padStart(2, '0')}`,
        score,
        sentiment,
        status: c.processing_status,
        date: c.call_date.toISOString(),
      };
    });

    // Step 10: AI Insights
    const ai_insights = await this.insights.getOrRefreshInsights(teamId);

    return {
      calls_today: callsToday,
      avg_score: avgScore,
      avg_pitch: avgPitch,
      avg_speech_rate: avgSpeechRate,
      avg_sentiment: avgSentiment,
      avg_duration: avgDuration,
      leaderboard,
      trends,
      recent_calls,
      ai_insights,
    };
  }
}
