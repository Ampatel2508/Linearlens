import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { resolveAnalysisDateRange } from '../common/analysis-date-range.util';
import { WorkspaceInsightsService } from './workspace-insights.service';
import type {
  WorkspaceAnalysisResponseDto,
  LeaderboardEntryDto,
  TeamPerformanceDto,
  TrendPointDto,
  RecentCallDto,
} from './dto/workspace-analysis-response.dto';

const NEEDS_COACHING_THRESHOLD = 5.5;

@Injectable()
export class WorkspaceAnalysisService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly insights: WorkspaceInsightsService,
  ) {}

  async getWorkspaceAnalysis(
    workspaceId: string,
    timeFilter: string,
    tzOffsetMinutes?: number,
  ): Promise<WorkspaceAnalysisResponseDto> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }

    const teams = await this.prisma.team.findMany({
      where: { workspaceId, isActive: true },
      select: { id: true, name: true, teamType: true },
    });

    const workspaceCallWhere = { workspaceId };

    const { dateLimitUtc, startOfToday } = resolveAnalysisDateRange(
      timeFilter,
      tzOffsetMinutes,
    );

    const callsToday = await this.prisma.call.count({
      where: { ...workspaceCallWhere, call_date: { gte: startOfToday } },
    });

    const completedCalls = await this.prisma.call.findMany({
      where: {
        ...workspaceCallWhere,
        call_date: { gte: dateLimitUtc },
        processing_status: 'completed',
      },
      include: { agent: { select: { id: true, name: true } } },
    });

    // KPIs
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

    // Team performance
    const teamScoresMap: Record<string, number[]> = {};
    const teamCallCountMap: Record<string, number> = {};
    for (const call of completedCalls) {
      if (!call.teamId) continue;
      teamCallCountMap[call.teamId] = (teamCallCountMap[call.teamId] ?? 0) + 1;
      if (call.overall_score !== null && call.overall_score !== undefined) {
        teamScoresMap[call.teamId] = teamScoresMap[call.teamId] ?? [];
        teamScoresMap[call.teamId].push(call.overall_score);
      }
    }
    const team_performance: TeamPerformanceDto[] = teams.map((t) => {
      const scs = teamScoresMap[t.id] ?? [];
      return {
        team_id: t.id,
        team_name: t.name,
        team_type: t.teamType.toLowerCase(),
        call_count: teamCallCountMap[t.id] ?? 0,
        avg_score: scs.length
          ? Math.round((scs.reduce((a, b) => a + b, 0) / scs.length) * 10) / 10
          : 0,
      };
    });

    // Leaderboard (per agent, across the whole workspace)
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

    const allEntries: LeaderboardEntryDto[] = Object.entries(
      agentScoresMap,
    ).map(([aid, scs]) => ({
      id: aid,
      name: agentNamesMap[aid] ?? 'Unknown',
      score:
        Math.round((scs.reduce((a, b) => a + b, 0) / scs.length) * 10) / 10,
      call_count: scs.length,
      top_call_id: agentTopCallMap[aid]?.id ?? null,
    }));

    const leaderboard = [...allEntries]
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    const needs_coaching = [...allEntries]
      .filter((e) => e.score < NEEDS_COACHING_THRESHOLD)
      .sort((a, b) => a.score - b.score)
      .slice(0, 5);

    // Trends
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

    // Recent calls (latest 10, all statuses, workspace-wide)
    const recentDbCalls = await this.prisma.call.findMany({
      where: workspaceCallWhere,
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

    const ai_insights = await this.insights.getOrRefreshInsights(workspaceId);

    return {
      calls_today: callsToday,
      avg_score: avgScore,
      avg_sentiment: avgSentiment,
      avg_duration: avgDuration,
      team_performance,
      leaderboard,
      needs_coaching,
      trends,
      recent_calls,
      ai_insights,
    };
  }
}
