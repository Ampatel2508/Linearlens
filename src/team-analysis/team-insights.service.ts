import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { GeminiService } from '../calls/analysis/gemini.service';

interface InsightsCache {
  insights: string[];
  generatedAt: string;
  teamId: string;
}

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

@Injectable()
export class TeamInsightsService {
  private readonly logger = new Logger(TeamInsightsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gemini: GeminiService,
  ) {}

  async getOrRefreshInsights(teamId: string): Promise<string[]> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { cachedAIInsights: true },
    });

    if (team?.cachedAIInsights) {
      const cache = team.cachedAIInsights as unknown as InsightsCache;
      if (cache.generatedAt) {
        const age = Date.now() - new Date(cache.generatedAt).getTime();
        if (age < EIGHT_HOURS_MS) {
          return cache.insights ?? [];
        }
      }
    }

    return this.generateAndCacheInsights(teamId);
  }

  async generateAndCacheInsights(teamId: string): Promise<string[]> {
    try {
      // Get active agent IDs for this team
      const teamMembers = await this.prisma.teamMember.findMany({
        where: { teamId, isActive: true },
        include: {
          workspaceMember: {
            select: { agentId: true, status: true },
          },
        },
      });

      const agentIds = teamMembers
        .filter((m) => m.workspaceMember?.status === 'ACTIVE')
        .map((m) => m.workspaceMember.agentId);

      if (!agentIds.length) {
        return this.writeCacheAndReturn(teamId, []);
      }

      // Fetch last 50 completed calls with transcripts
      const calls = await this.prisma.call.findMany({
        where: {
          agent_id: { in: agentIds },
          processing_status: 'completed',
        },
        include: { transcript: { select: { ai_generated_suggestions: true } } },
        orderBy: { call_date: 'desc' },
        take: 50,
      });

      // Collect all per-call coaching suggestions
      const allSuggestions: string[] = [];
      for (const call of calls) {
        const sugg = call.transcript?.ai_generated_suggestions;
        if (Array.isArray(sugg)) {
          allSuggestions.push(...(sugg as string[]));
        }
      }

      if (!allSuggestions.length) {
        return this.writeCacheAndReturn(teamId, []);
      }

      // Deduplicate and limit
      const unique = [...new Set(allSuggestions)].slice(0, 200);

      // Call Gemini
      const insights = await this.gemini.generateTeamInsights(unique);

      return this.writeCacheAndReturn(teamId, insights);
    } catch (err) {
      this.logger.error(`Error generating insights for team ${teamId}: ${err}`);
      return [];
    }
  }

  private async writeCacheAndReturn(
    teamId: string,
    insights: string[],
  ): Promise<string[]> {
    const cache: InsightsCache = {
      insights,
      generatedAt: new Date().toISOString(),
      teamId,
    };
    try {
      await this.prisma.team.update({
        where: { id: teamId },
        data: { cachedAIInsights: cache as any },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to write insights cache for team ${teamId}: ${err}`,
      );
    }
    return insights;
  }
}
