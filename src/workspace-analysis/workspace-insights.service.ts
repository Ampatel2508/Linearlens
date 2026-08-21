import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { GeminiService } from '../calls/analysis/gemini.service';

interface InsightsCache {
  insights: string[];
  generatedAt: string;
  workspaceId: string;
}

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

@Injectable()
export class WorkspaceInsightsService {
  private readonly logger = new Logger(WorkspaceInsightsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gemini: GeminiService,
  ) {}

  async getOrRefreshInsights(workspaceId: string): Promise<string[]> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { cachedAIInsights: true },
    });

    if (workspace?.cachedAIInsights) {
      const cache = workspace.cachedAIInsights as unknown as InsightsCache;
      if (cache.generatedAt) {
        const age = Date.now() - new Date(cache.generatedAt).getTime();
        if (age < EIGHT_HOURS_MS) {
          return cache.insights ?? [];
        }
      }
    }

    return this.generateAndCacheInsights(workspaceId);
  }

  async generateAndCacheInsights(workspaceId: string): Promise<string[]> {
    try {
      // Last 50 completed calls anywhere in the workspace (mirrors
      // TeamInsightsService, generalized from agentIds to workspaceId).
      const calls = await this.prisma.call.findMany({
        where: { workspaceId, processing_status: 'completed' },
        include: { transcript: { select: { ai_generated_suggestions: true } } },
        orderBy: { call_date: 'desc' },
        take: 50,
      });

      const allSuggestions: string[] = [];
      for (const call of calls) {
        const sugg = call.transcript?.ai_generated_suggestions;
        if (Array.isArray(sugg)) {
          allSuggestions.push(...(sugg as string[]));
        }
      }

      if (!allSuggestions.length) {
        return this.writeCacheAndReturn(workspaceId, []);
      }

      const unique = [...new Set(allSuggestions)].slice(0, 200);
      const insights = await this.gemini.generateTeamInsights(unique);

      return this.writeCacheAndReturn(workspaceId, insights);
    } catch (err) {
      this.logger.error(
        `Error generating insights for workspace ${workspaceId}: ${err}`,
      );
      return [];
    }
  }

  private async writeCacheAndReturn(
    workspaceId: string,
    insights: string[],
  ): Promise<string[]> {
    const cache: InsightsCache = {
      insights,
      generatedAt: new Date().toISOString(),
      workspaceId,
    };
    try {
      await this.prisma.workspace.update({
        where: { id: workspaceId },
        data: { cachedAIInsights: cache as any },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to write insights cache for workspace ${workspaceId}: ${err}`,
      );
    }
    return insights;
  }
}
