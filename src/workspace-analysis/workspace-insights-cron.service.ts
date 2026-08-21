import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceInsightsService } from './workspace-insights.service';

@Injectable()
export class WorkspaceInsightsCronService {
  private readonly logger = new Logger(WorkspaceInsightsCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly insights: WorkspaceInsightsService,
  ) {}

  // Fires at minute 30 of hours 0, 8, 16 UTC — offset from the team-insights
  // cron (which runs at minute 0) so the two jobs don't hit Gemini together.
  @Cron('30 0,8,16 * * *')
  async refreshAllWorkspaceInsights(): Promise<void> {
    this.logger.log('Starting 8-hour workspace insights refresh...');
    try {
      const workspaces = await this.prisma.workspace.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true },
      });
      this.logger.log(
        `Refreshing insights for ${workspaces.length} active workspaces`,
      );

      for (const ws of workspaces) {
        try {
          await this.insights.generateAndCacheInsights(ws.id);
        } catch (err) {
          this.logger.error(
            `Failed to refresh insights for workspace ${ws.id}: ${err}`,
          );
        }
        // 2-second inter-workspace delay to respect Gemini rate limits
        await new Promise((r) => setTimeout(r, 2000));
      }
      this.logger.log('Workspace insights refresh complete.');
    } catch (err) {
      this.logger.error(`Cron job failed: ${err}`);
    }
  }
}
